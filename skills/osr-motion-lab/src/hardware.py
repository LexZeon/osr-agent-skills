"""Bounded T-Code output for the Motion Lab's existing six-axis engine.

Coordinates are commanded targets. After connection, a physical device with
unknown position needs an explicit, slow centering request before normal
motion can start. The measured L0 travel determines its software speed cap.
"""

from __future__ import annotations

from collections import deque
from collections.abc import Mapping
import errno
import math
import os
import re
import time
from types import MappingProxyType

try:
    import serial
    from serial.tools import list_ports
except ImportError:
    # The browser preview and SIM work without the optional hardware driver.
    serial = list_ports = None

from measurement import output_window
from motion import AXES, LIMIT, _coupling_gains
from paired import validate_profile, verify_identity


INTERVAL_MS = 25
MAX_STEP = 80
SPEED_MM_S = 150.0
BAUD = 115200
MIN_CENTER_MS = 5000
MAX_CENTER_MS = 30000


def _coordinates(values):
    if not isinstance(values, dict) or set(values) != set(AXES):
        raise ValueError("Expected all six axis coordinates.")
    if any(type(value) is not int or not 0 <= value <= LIMIT
           for value in values.values()):
        raise ValueError("Axis coordinates must be 0–9999 integers.")
    return values


def _ranges(values):
    if not isinstance(values, Mapping) or set(values) != set(AXES):
        raise ValueError("All six working ranges are required.")
    result = {}
    for axis, bounds in values.items():
        if (not isinstance(bounds, (tuple, list)) or len(bounds) != 2
                or any(type(value) is not int for value in bounds)
                or not 0 <= bounds[0] < bounds[1] <= LIMIT):
            raise ValueError(f"Invalid working range for {axis}.")
        # An axis with a range of one coordinate cannot represent an integer
        # midpoint inside the narrowest L0 coupling envelope.
        if axis in ("L1", "L2", "R1", "R2") and bounds[1] - bounds[0] < 2:
            raise ValueError(f"The range for {axis} must include its midpoint.")
        result[axis] = tuple(bounds)
    return result


def _clamp(value, bounds):
    return min(bounds[1], max(bounds[0], value))


def _port_kind(info):
    fields = ("description", "product", "interface", "manufacturer", "hwid", "device")
    label = " ".join(str(getattr(info, field, "") or "") for field in fields)
    if re.search(r"bluetooth|bthenum|bthmodem|rfcomm|蓝牙", label, re.I):
        return "other"
    named = r"\b(?:OSR(?:[236](?:plus)?)?|SR6(?:MB)?|T[- ]?Code(?:ESP32)?)\b"
    if re.search(named, label, re.I):
        return "controller"
    usb = r"\bUSB\b|FTDIBUS|CH34[01]|CP210\d|tty(?:USB|ACM)|cu\.usb"
    if getattr(info, "vid", None) is not None or re.search(usb, label, re.I):
        return "usb"
    return "other"


def _serial_inventory():
    """Use one candidate ranking for the panel, automatic probe and connection."""
    if serial is None:
        return [], []
    ports = []
    named, usb = [], []
    for info in sorted(list_ports.comports(), key=lambda item: item.device):
        kind = _port_kind(info)
        if kind == "controller":
            named.append(info.device)
        elif kind == "usb":
            usb.append(info.device)
        ports.append(dict(device=info.device, description=getattr(info, "description", "") or "",
                          likely=kind in ("controller", "usb")))
    return ports, named or usb


def serial_ports():
    """List serial devices without opening or sending commands to them."""
    ports, candidates = _serial_inventory()
    return {
        "serial_available": serial is not None,
        "ports": ports,
        "auto_port": candidates[0] if len(candidates) == 1 else None,
    }


def _resolve_port(requested):
    if serial is None:
        raise ValueError("A physical port requires pyserial. Install "
                         "Motion Lab's requirements.txt.")
    ports, candidates = _serial_inventory()
    if requested.casefold() != "auto":
        for port in ports:
            if os.path.normcase(port["device"]) == os.path.normcase(requested):
                return port["device"]
        raise ValueError(f"未找到串口 {requested}。请刷新列表后重新选择。")
    if not candidates:
        raise ValueError("未发现 USB 串口。请连接设备后刷新列表。")
    if len(candidates) != 1:
        raise ValueError(f"发现多个候选串口（{', '.join(candidates)}），请指定设备串口。")
    return candidates[0]


def _verify_version(link):
    """Wait for a supported D1 reply before querying axes or sending motion."""
    now = next_query = time.monotonic()
    deadline = now + 4.0
    pattern = rb"T[- ]?Code\s*[:=]?\s*v?0\.[34](?:\.\d+)?"
    while now < deadline:
        if now >= next_query:
            if link.write(b"D1\n") != 3:
                raise OSError("Incomplete firmware query.")
            next_query = now + 0.8
        reply = link.readline(256).strip()
        if re.fullmatch(pattern, reply, re.I):
            return reply.decode("ascii")
        now = time.monotonic()
    raise ValueError(f"{link.port} 未返回 T-Code v0.3/v0.4 版本号。请检查设备连接和固件。")


def _open_serial(requested):
    return _open_resolved(_resolve_port(requested))


def _open_resolved(name):
    # Windows serial ports are exclusively opened by pyserial. Request an
    # exclusive lock explicitly on POSIX as well.
    options = {} if os.name == "nt" else {"exclusive": True}
    link = serial.Serial(
        None, BAUD, timeout=.25, write_timeout=.25, **options)
    try:
        link.dtr = False
        link.rts = False
        link.port = name
        try:
            link.open()
        except OSError as exc:
            # pyserial on Windows wraps PermissionError inside SerialException.
            if (exc.errno in (errno.EACCES, errno.EBUSY, errno.EPERM)
                    or getattr(exc, "winerror", None) in (5, 32)
                    or re.search(r"PermissionError|access is denied|resource busy|"
                                 r"permission denied|WinError (?:5|32)\b", str(exc), re.I)):
                raise ValueError(f"Serial port {name} is busy or access was denied.") from exc
            raise
        link.reset_input_buffer()
        firmware = _verify_version(link)
        return link, firmware
    except BaseException:
        link.close()
        raise


def _axis_ranges(link):
    """Require every position axis to be advertised by the D2 query."""
    link.reset_input_buffer()
    if link.write(b"D2\n") != 3:
        raise OSError("Incomplete D2 query.")
    deadline = time.monotonic() + 3.0
    pattern = rb"([LR][012])\s+(\d{1,4})\s+(\d{1,4})(?:\s+[^\r\n]+)?"
    result = {}
    while time.monotonic() < deadline:
        response = link.readline(256).strip()
        match = re.fullmatch(pattern, response)
        if not match:
            continue
        axis = match[1].decode("ascii")
        bounds = tuple(map(int, match.groups()[1:]))
        if axis in result and result[axis] != bounds:
            raise ValueError(f"Conflicting D2 ranges for {axis}.")
        result[axis] = bounds
        if set(result) == set(AXES):
            return _ranges(result)
    missing = [axis for axis in AXES if axis not in result]
    raise ValueError("Device did not advertise all six position axes. "
                     + ", ".join(missing))


class SimulatedPort:
    """A serial sink for an explicitly requested SIM session."""

    port = "SIM"
    osr_firmware = "SIM: T-Code v0.4"

    def __init__(self):
        self.is_open = True
        self.frames = deque(maxlen=2048)

    def write(self, data):
        if not self.is_open:
            raise OSError("Simulation port is closed.")
        self.frames.append(data)
        return len(data)

    def close(self):
        self.is_open = False


def _open_controller(port):
    if port.casefold() == "sim":
        link = SimulatedPort()
        return link, link.osr_firmware, dict.fromkeys(AXES, (0, LIMIT))
    link, firmware = _open_serial(port)
    try:
        return link, firmware, _axis_ranges(link)
    except BaseException:
        link.close()
        raise


def probe_device(port):
    """Query firmware and axis ranges, then release the port without positioning."""
    link, firmware, ranges = _open_controller(port)
    try:
        return dict(port=link.port, firmware=firmware, device_ranges=ranges,
                    device_connected=False, source="probe")
    finally:
        link.close()


def usb_pair(value):
    """Parse a user-selected USB vendor/product pair, never a generic port."""
    if not isinstance(value, str) or not re.fullmatch(r"[a-fA-F0-9]{4}:[a-fA-F0-9]{4}", value):
        raise ValueError("Use four hexadecimal digits each for VID:PID.")
    return tuple(int(part, 16) for part in value.split(":"))


def _link_online(link):
    try:
        return link is not None and link.is_open and link.in_waiting >= 0
    except OSError:
        return False


class UsbStandby:
    """Hold a verified port independently of the motion engine."""

    def __init__(self, selector, link, firmware, ranges):
        self.selector = usb_pair(selector)
        self._link = link
        self.port = link.port
        self.firmware = firmware
        self.ranges = ranges

    def info(self):
        return dict(port=self.port, firmware=self.firmware, axes=list(self.ranges),
                    device_ranges=self.ranges.copy())

    def online(self):
        return _link_online(self._link)

    def close(self):
        link, self._link = self._link, None
        if link is not None:
            link.close()

    def transfer(self, travel, limits):
        if not self.online():
            raise ValueError("The read-only USB connection was lost.")
        sink = HardwareSink.from_verified(self._link, self.firmware, self.ranges,
                                          travel, limits=limits)
        self._link = None
        return sink

    def transfer_profile(self, profile):
        """Keep the verified D2 scale and apply the selected profile limits."""
        validate_profile(profile)
        if self.selector != usb_pair(profile["usb"]) or not self.online():
            raise ValueError("The paired USB controller is unavailable.")
        # D2 may still be streaming accessory axes after R2. Wait for a
        # quiet interval before clearing RX and issuing a distinct D0 query.
        timeout = self._link.timeout
        try:
            self._link.timeout = 0.08
            for _ in range(12):
                if not self._link.read(512):
                    break
            else:
                raise ValueError("D2 response did not end before identity check.")
        finally:
            self._link.timeout = timeout
        verify_identity(self._link, self.firmware, profile)
        if profile.get("firmware_timed"):
            sink = HardwareSink(self._link, self.firmware, self.ranges, None,
                                confirmed_center=False, firmware_timed=True)
            self._link = None
            return sink
        sink = HardwareSink.from_verified(
            self._link, self.firmware, self.ranges, profile["travel_ceiling_mm"])
        if profile.get("use_device_ranges") is True:
            sink.profile_full_range = True
        else:
            offset = profile["max_offset"]
            bounds = {a: (p - offset, p + offset) for a, p in sink.positions.items()}
            if any(lo < self.ranges[a][0] or hi > self.ranges[a][1]
                   for a, (lo, hi) in bounds.items()):
                raise ValueError("Paired window exceeds controller limits.")
            # The travel ceiling applies to the entire D2 span, not this window.
            sink.ranges = MappingProxyType(_ranges(bounds))
            sink.profile_max_offset = offset
        sink._step_limit = profile["max_step"]
        sink.step = {a: min(sink._step_limit, v) for a, v in sink.step.items()}
        self._link = None
        return sink


def check_usb_device(selector, *, retain=False):
    """Return the query result and, only on opt-in, a read-only port owner."""
    vid, pid = usb_pair(selector)
    if serial is None:
        return dict(status="unavailable", reason="pyserial_missing"), None
    try:
        matches = [info.device for info in list_ports.comports()
                   if getattr(info, "vid", None) == vid and getattr(info, "pid", None) == pid
                   and _port_kind(info) != "other"]
    except (OSError, ValueError):
        return dict(status="failed", reason="enumeration"), None
    if not matches:
        return dict(status="unavailable", reason="no_match"), None
    if len(matches) != 1:
        return dict(status="ambiguous", matches=len(matches)), None
    port = matches[0]
    try:
        # The VID:PID selection already resolved a physical device. Never
        # replace it via a second, generic inventory or simulator alias.
        link, firmware = _open_resolved(port)
        try:
            ranges = _axis_ranges(link)
            if retain:
                standby = UsbStandby(selector, link, firmware, ranges)
                report = dict(status="standby", **standby.info())
                link = None
                return report, standby
        finally:
            if link is not None:
                link.close()
    except (OSError, ValueError) as error:
        if "busy or access was denied" in str(error):
            return dict(status="busy", port=port), None
        return dict(status="failed", port=port, reason="handshake"), None
    return dict(status="verified", port=port, firmware=firmware, axes=list(ranges)), None


class HardwareSink:
    """Send bounded positions at a fixed interval; never open an active move."""

    def __init__(self, link, firmware, ranges, mm_total, *, device_ranges=None,
                 confirmed_center=True, clock=time.monotonic, firmware_timed=False):
        self.firmware_timed = firmware_timed is True
        if self.firmware_timed and mm_total is not None:
            raise ValueError("Firmware timing does not use a travel estimate.")
        if not self.firmware_timed and (type(mm_total) not in (int, float)
                                        or not math.isfinite(mm_total) or mm_total <= 0):
            raise ValueError("Measured full L0 travel must be positive.")
        # An interval must permit at least one integer step within the speed
        # ceiling, otherwise the coordinate representation is too coarse.
        working = _ranges(ranges)
        self.device_ranges = MappingProxyType(_ranges(device_ranges or working))
        if any(low < self.device_ranges[axis][0]
               or high > self.device_ranges[axis][1]
               for axis, (low, high) in working.items()):
            raise ValueError("Working ranges exceed the advertised device bounds.")
        stroke_span = working["L0"][1] - working["L0"][0]
        self.calibrated_span = stroke_span
        self.profile_max_offset = None
        self.profile_full_range = self.firmware_timed
        self.mm_total = mm_total
        self._step_limit = MAX_STEP
        step = self._stroke_step(working)
        if step < 1:
            raise ValueError("Full L0 travel exceeds this controller's step resolution.")
        self.link = link
        self.port, self.firmware = link.port, firmware
        self.ranges = MappingProxyType(working)
        self.positions = {
            axis: round((low + high) / 2)
            for axis, (low, high) in self.ranges.items()
        }
        self.active = True
        self.ready = confirmed_center is True
        self._can_restore = not self.ready
        self._center_stage = None
        self._center_intervals = None
        self.last_tcode = ""
        self.clock = clock
        self.next_frame = float("-inf")
        self.step = dict.fromkeys(AXES, MAX_STEP)
        self.step["L0"] = min(MAX_STEP, step)

    @classmethod
    def open(cls, port, mm_total, *, confirmed_center=False, limits=None):
        if not isinstance(port, str) or not port.strip():
            raise ValueError("A hardware port is required.")
        if type(confirmed_center) is not bool:
            raise ValueError("Centered confirmation must be a Boolean.")
        if (type(mm_total) not in (int, float) or not math.isfinite(mm_total)
                or mm_total <= 0):
            raise ValueError("Measured full L0 travel must be positive.")
        requested = _ranges(limits) if limits is not None else None
        link, firmware, advertised = _open_controller(port)
        try:
            return cls.from_verified(link, firmware, advertised, mm_total,
                                     limits=requested, confirmed_center=confirmed_center)
        except BaseException:
            link.close()
            raise

    @classmethod
    def from_verified(cls, link, firmware, advertised, mm_total, *,
                      limits=None, confirmed_center=False):
        effective = advertised
        if limits is not None:
            requested = _ranges(limits)
            effective = {
                axis: (max(advertised[axis][0], requested[axis][0]),
                       min(advertised[axis][1], requested[axis][1]))
                for axis in AXES
            }
        return cls(link, firmware, effective, mm_total, device_ranges=advertised,
                   confirmed_center=confirmed_center)

    def _envelope(self, stroke, ranges=None):
        ranges = self.ranges if ranges is None else ranges
        low, high = ranges["L0"]
        translation, tilt = _coupling_gains((stroke - low) / (high - low))
        bounds = dict(ranges)
        for axis, gain in (("L1", translation), ("L2", translation),
                           ("R1", tilt), ("R2", tilt)):
            center, width = output_window(ranges, axis, self.profile_max_offset is not None)
            half = width * min(1, gain) / 2
            # A very short measured travel can leave just a half-integer center.
            bounds[axis] = (min(round(center), math.ceil(center - half - 1e-9)),
                            max(round(center), math.floor(center + half + 1e-9)))
        return bounds

    def _stroke_step(self, ranges):
        if self.firmware_timed:
            return self._step_limit
        span = min(self.calibrated_span, ranges["L0"][1] - ranges["L0"][0])
        return math.floor(min(self._step_limit, INTERVAL_MS / 1000
                              * SPEED_MM_S * span / self.mm_total))

    def _checked_ranges(self, limits):
        if self.profile_max_offset is not None:
            raise ValueError("A paired device's working window is fixed.")
        if not self.active:
            raise OSError("Hardware connection is closed.")
        proposed = _ranges(limits)
        for axis, (low, high) in proposed.items():
            device_low, device_high = self.device_ranges[axis]
            if low < device_low or high > device_high:
                raise ValueError(f"Calibrated range for {axis} exceeds the device's D2 bounds.")
        step = self._stroke_step(proposed)
        if step < 1:
            raise ValueError("Calibrated L0 range is too narrow for the configured speed ceiling.")
        return MappingProxyType(proposed), step

    def restore_ranges(self, limits):
        """Load saved working ranges before any centering, without commanding a pose."""
        if not self._can_restore or self.ready or self.centering:
            raise ValueError("Restore working ranges before starting hardware centering.")
        self.ranges, self.step["L0"] = self._checked_ranges(limits)
        # These are the pending centering targets, not measured positions.
        self.positions = self._center_pose()

    def set_ranges(self, limits):
        """Adopt measured ranges while retaining the last pose and D2 calibration."""
        proposed, step = self._checked_ranges(limits)
        if not self.ready or self.centering:
            raise ValueError("Complete hardware centering before calibrating ranges.")
        for axis, (low, high) in proposed.items():
            if not low <= self.positions[axis] <= high:
                raise ValueError(f"Calibrated range for {axis} excludes the current commanded position.")
        envelope = self._envelope(self.positions["L0"], proposed)
        for axis in AXES[1:]:
            if not envelope[axis][0] <= self.positions[axis] <= envelope[axis][1]:
                raise ValueError(f"Calibrated range for {axis} violates the current L0 coupling envelope.")
        self.ranges = proposed
        self.step["L0"] = step

    def _stroke_with_fixed_auxiliary(self, desired):
        """Find the nearest permitted stroke without changing other axes.

        Coupling widths are piecewise concave, so feasible stroke positions
        form an interval containing the existing commanded position.
        """
        start = self.positions["L0"]
        direction = 1 if desired >= start else -1
        lo, hi = 0, abs(desired - start)
        while lo < hi:
            mid = (lo + hi + 1) // 2
            bounds = self._envelope(start + direction * mid)
            if all(bounds[a][0] <= self.positions[a] <= bounds[a][1]
                   for a in AXES[1:]):
                lo = mid
            else:
                hi = mid - 1
        return start + direction * lo

    def constrain_target(self, targets, l0_only=False):
        """Apply fixed ranges and the L0-dependent software envelope."""
        values = _coordinates(targets)
        stroke = _clamp(values["L0"], self.ranges["L0"])
        if l0_only:
            return dict(self.positions, L0=self._stroke_with_fixed_auxiliary(stroke))
        bounds = self._envelope(stroke)
        return {axis: _clamp(values[axis], bounds[axis]) for axis in AXES}

    def _slew(self, target, l0_only):
        delta = {a: target[a] - self.positions[a] for a in AXES}
        fraction = min([1.0] + [self.step[a] / abs(d)
                                for a, d in delta.items() if d])
        candidate = {a: self.positions[a] + math.trunc(d * fraction)
                     for a, d in delta.items()}
        # A common interpolation fraction preserves the envelope in continuous
        # coordinates. Reduce L0 travel if quantization makes any auxiliary
        # range infeasible within its own per-frame step budget.
        stroke = candidate["L0"]
        while True:
            bounds = self._envelope(stroke)
            for axis in AXES[1:]:
                step = 0 if l0_only else self.step[axis]
                low, high = bounds[axis]
                bounds[axis] = (max(low, self.positions[axis] - step),
                                min(high, self.positions[axis] + step))
            if all(lo <= hi for lo, hi in bounds.values()):
                candidate["L0"] = stroke
                return {a: _clamp(candidate[a], bounds[a]) for a in AXES}
            start = self.positions["L0"]
            if stroke == start:
                raise ValueError("Current coordinates lie outside the physical envelope.")
            stroke += (1 if stroke < start else -1)

    @property
    def centering(self):
        return self._center_stage is not None

    @property
    def centering_phase(self):
        if self._center_stage in ("pending", "auxiliary"):
            return "auxiliary"
        return self._center_stage

    def _write_bytes(self, data):
        try:
            if self.link.write(data) != len(data):
                raise OSError("Incomplete hardware motion frame.")
        except Exception:
            # A partial command or serial failure invalidates position
            # assumptions and cannot be followed by another command.
            self.active = self.ready = False
            self._center_stage = self._center_intervals = None
            try:
                self.link.close()
            except Exception:
                pass
            raise

    def verify_online(self):
        """Fail closed without writing to a lost USB handle."""
        if self.port != "SIM" and not _link_online(self.link):
            self.active = self.ready = False
            self._center_stage = self._center_intervals = None
            self.last_tcode = ""
            try:
                self.link.close()
            except OSError:
                pass
            raise OSError("USB serial connection lost. Reconnect and recalibrate.")

    def _dispatch(self, candidate, axes, interval, *, streaming=False):
        line = " ".join(f"{axis}{candidate[axis]:04d}I{interval}"
                        for axis in axes) + "\n"
        data = line.encode("ascii")
        self._write_bytes(data)
        self.positions = candidate
        self.last_tcode = line
        # Wait out the entire interval from successful dispatch. Never catch
        # up missed frames after a stalled engine tick or write.
        self.next_frame = self.clock() + len(data) * 10 / BAUD
        if not streaming:
            self.next_frame += interval / 1000
        return dict(self.positions), interval

    def send(self, targets, *, l0_only=False, preview_interval=None):
        """Return last dispatched positions and an interval, if a frame sent."""
        if not self.active:
            raise OSError("Hardware connection is closed.")
        if not self.ready or self.centering:
            raise ValueError("Complete hardware centering before moving.")
        target = self.constrain_target(targets, l0_only)
        if self.clock() < self.next_frame:
            return dict(self.positions), None
        if self.firmware_timed and preview_interval is not None:
            # The preview clock schedules the next sample. The controller
            # interpolates this frame as the next one travels over USB.
            if type(preview_interval) is not int or not 1 <= preview_interval <= 100:
                raise ValueError("Invalid preview frame interval.")
            axes = ("L0",) if l0_only else AXES
            return self._dispatch(target, axes, preview_interval, streaming=True)
        candidate = self._slew(target, l0_only)
        if candidate == self.positions:
            return dict(self.positions), None
        axes = ("L0",) if l0_only else AXES
        return self._dispatch(candidate, axes, INTERVAL_MS)

    def _center_pose(self):
        return {a: round(sum(self.ranges[a]) / 2) for a in AXES}

    def begin_center(self):
        """Queue an explicit midpoint move; dispatch occurs on engine ticks."""
        if not self.active:
            raise OSError("Hardware connection is closed.")
        if self.centering:
            return
        center = self._center_pose()
        # Without position feedback, a device may be anywhere in the full
        # protocol range. Allow for its entire possible path even if the
        # selected working ranges are narrower.
        distance = {a: max(center[a], LIMIT - center[a]) for a in AXES}
        auxiliary_ms = max(MIN_CENTER_MS, math.ceil(
            max(distance[a] for a in AXES[1:]) * INTERVAL_MS / MAX_STEP))
        stroke_ms = max(MIN_CENTER_MS, math.ceil(distance["L0"] * INTERVAL_MS / MAX_STEP))
        if not self.firmware_timed:
            stroke_ms = max(stroke_ms, math.ceil(
                distance["L0"] * self.mm_total / self.calibrated_span / SPEED_MM_S * 1000))
        if stroke_ms > MAX_CENTER_MS:
            raise ValueError("Calibrated L0 centering exceeds the permitted interval.")
        self._center_intervals = (auxiliary_ms, stroke_ms)
        self._can_restore = False
        self._center_stage = "pending"
        self.ready = False

    def advance_center(self):
        """Advance the explicit centering sequence independently of AI motion."""
        if not self.active:
            raise OSError("Hardware connection is closed.")
        if not self.centering or self.clock() < self.next_frame:
            return dict(self.positions), None
        center = self._center_pose()
        if self._center_stage == "pending":
            candidate = dict(center, L0=self.positions["L0"])
            result = self._dispatch(candidate, AXES[1:], self._center_intervals[0])
            self._center_stage = "auxiliary"
            return result
        if self._center_stage == "auxiliary":
            result = self._dispatch(center, ("L0",), self._center_intervals[1])
            self._center_stage = "stroke"
            return result
        self._center_stage = self._center_intervals = None
        self.ready = True
        return dict(self.positions), None

    def cancel_center(self):
        """Cancel an incomplete centering move and discard the pose assumption."""
        if not self.centering:
            return
        self._center_stage = self._center_intervals = None
        self.ready = False
        self.last_tcode = ""
        if self.active:
            self._write_bytes(b"DSTOP\n")
            self.next_frame = self.clock() + len(b"DSTOP\n") * 10 / BAUD

    def close(self):
        """Stop issuing motion; the last bounded interval may finish normally."""
        if self.active:
            try:
                self.cancel_center()
            finally:
                if self.active:
                    self.active = self.ready = False
                    self.link.close()
