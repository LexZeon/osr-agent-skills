"""OpenCode streaming L0 controller for T-Code v0.3/v0.4 devices."""

from __future__ import annotations

import argparse
from copy import copy
from dataclasses import asdict, dataclass
import hashlib
import hmac
import json
import logging
import math
from multiprocessing import AuthenticationError
from multiprocessing.connection import Client, Listener
import os
from pathlib import Path
import re
import secrets
import signal
import subprocess
import sys
import tempfile
import threading
import time

try:
    import serial
    from serial import SerialException
    from serial.tools import list_ports
except ModuleNotFoundError:
    serial = None
    SerialException = OSError


LOG = logging.getLogger("osr.bridge")
LIMIT = 9999
MAX_MESSAGE = 8192
MAX_SEGMENTS = 24
MAX_PLAN_SECONDS = 86400


def port_kind(info):
    fields = ("description", "product", "interface", "manufacturer",
              "hwid", "device")
    label = " ".join(str(getattr(info, f, "") or "") for f in fields)
    if re.search(r"bluetooth|bthenum|bthmodem|rfcomm|蓝牙", label, re.I):
        return "other"
    named = r"\b(?:OSR(?:[236](?:plus)?)?|SR6(?:MB)?|T[- ]?Code(?:ESP32)?)\b"
    if re.search(named, label, re.I):
        return "controller"
    bridge = r"\bUSB\b|FTDIBUS|CH34[01]|CP210\d|tty(?:USB|ACM)|cu\.usb"
    usb_id = getattr(info, "vid", None)
    if usb_id is not None or re.search(bridge, label, re.I):
        return "usb"
    return "other"


def ports():
    if serial is None:
        return []
    return sorted(list_ports.comports(), key=lambda info: info.device)


class SimulatedPort:
    """A local sink for timed T-Code. It never opens a serial device."""

    port = "SIM"

    def __init__(self):
        self.is_open = True

    def write(self, data):
        if not self.is_open:
            raise OSError("Simulation is closed.")
        return len(data)

    def close(self):
        self.is_open = False


def resolve_port(requested):
    """Select a port from the OS inventory without opening any device."""
    requested_key = requested.casefold()
    if requested_key == "sim":
        return "SIM"
    if serial is None:
        raise ValueError("A physical port requires pyserial. Install "
                         "the package's requirements.txt.")
    catalog = ports()
    if requested_key != "auto":
        for info in catalog:
            if os.path.normcase(info.device) == os.path.normcase(requested):
                return info.device
        raise SerialException(f"未找到串口 {requested}。"
                              "请用 --list-ports 查看当前设备。")
    candidates = [(info.device, port_kind(info)) for info in catalog]
    named = [name for name, kind in candidates if kind == "controller"]
    choices = named or [name for name, kind in candidates if kind == "usb"]
    if not choices:
        raise SerialException("未发现 USB 串口，请连接设备后输入 "
                              "/osr-love-bridge-v4 --list-ports。")
    if len(choices) != 1:
        raise SerialException("发现多个候选串口（" + ", ".join(choices)
                              + "）。请用 /osr-love-bridge-v4 --port COMx "
                              "选择设备。")
    return choices[0]


def open_device(requested):
    name = resolve_port(requested)
    if name == "SIM":
        return SimulatedPort()
    link = serial.Serial(None, 115200, timeout=0.25, write_timeout=1)
    try:
        link.dtr = False
        link.rts = False
        link.port = name
        try:
            link.open()
        except OSError as exc:
            raise SerialException(
                f"无法打开 {name}。如果旧版控制器或其他程序占用串口，请在"
                "原聊天中停止控制器或关闭占用程序后重试。"
                f"可用 --list-ports 查看当前设备。{exc}"
            ) from exc
        link.reset_input_buffer()
        link.osr_firmware = verify_version(link)
        return link
    except BaseException:
        link.close()
        raise


def verify_version(link):
    """Require a supported version response before any physical motion."""
    deadline = time.monotonic() + 4
    next_query = 0
    pattern = rb"T[- ]?Code\s*[:=]?\s*v?0\.[34](?:\.\d+)?"
    while time.monotonic() < deadline:
        if time.monotonic() >= next_query:
            if link.write(b"D1\n") != 3:
                raise SerialException("Incomplete firmware query.")
            next_query = time.monotonic() + 0.8
        reply = link.readline(256).strip()
        if re.fullmatch(pattern, reply, re.I):
            return reply.decode("ascii")
    raise SerialException(f"{link.port} 未返回 T-Code v0.3/v0.4 版本号。"
                          "请检查设备、连接和固件。")


@dataclass(frozen=True)
class MotionState:
    intensity: float
    depth_pref: float
    phase_mode: int
    timestamp: float

    @classmethod
    def parse(cls, value):
        fields = {"intensity", "depth_pref", "phase_mode", "timestamp"}
        if not isinstance(value, dict) or set(value) != fields:
            raise ValueError("Expected intensity, depth_pref, phase_mode "
                             "and timestamp.")
        for key in ("intensity", "depth_pref", "timestamp"):
            number = value[key]
            if type(number) not in (float, int) or not math.isfinite(number):
                raise ValueError(f"{key} must be a finite number.")
        if any(not 0 <= value[k] <= 1 for k in ("intensity", "depth_pref")):
            raise ValueError("intensity and depth_pref must be within [0, 1].")
        mode = value["phase_mode"]
        if type(mode) is not int or mode not in range(4):
            raise ValueError("phase_mode must be an integer from 0 to 3.")
        if value["timestamp"] < 0:
            raise ValueError("timestamp must be Unix time in seconds.")
        return cls(**value)


WAITING = MotionState(0.35, 0.5, 3, 0.0)
PRESETS = ((0.32, 0.35), (0.48, 0.50), (1.00, 0.50), (0.15, 0.50))


@dataclass(frozen=True)
class Segment:
    state: MotionState
    duration: float

    @classmethod
    def parse(cls, item, timestamp):
        fields = {"intensity", "depth_pref", "phase_mode", "duration_s"}
        if not isinstance(item, dict) or set(item) != fields:
            raise ValueError("Each segment needs intensity, depth_pref, "
                             "phase_mode and duration_s.")
        data = item.copy()
        duration = data.pop("duration_s")
        if (type(duration) not in (int, float)
                or not 0 < duration <= MAX_PLAN_SECONDS):
            raise ValueError("duration_s must be positive and finite and "
                             "fit the 24-hour plan limit.")
        state = MotionState.parse(dict(data, timestamp=timestamp))
        return cls(state, duration)


@dataclass(frozen=True)
class MotionPlan:
    timestamp: float
    segments: tuple
    on_complete: str | None
    duration: float

    @classmethod
    def parse(cls, value):
        required = {"timestamp", "segments"}
        if (not isinstance(value, dict) or not required.issubset(value)
                or set(value) - required - {"on_complete"}):
            raise ValueError("Expected timestamp, segments and optional "
                             "on_complete.")
        ending = value.get("on_complete", "hold")
        if ending not in ("hold", "stop"):
            raise ValueError("on_complete must be hold or stop.")
        items = value["segments"]
        if not isinstance(items, list) or not 1 <= len(items) <= MAX_SEGMENTS:
            raise ValueError(f"Supply 1 to {MAX_SEGMENTS} segments.")
        segments = tuple(Segment.parse(item, value["timestamp"])
                         for item in items)
        total = math.fsum(s.duration for s in segments)
        if total > MAX_PLAN_SECONDS:
            raise ValueError("A plan may last at most 24 hours.")
        return cls(value["timestamp"], segments, ending, total)


@dataclass(frozen=True)
class StreamEvent:
    stream_id: str
    seq: int
    action: str
    timestamp: float
    segment: Segment | None
    on_complete: str | None

    @classmethod
    def parse(cls, value):
        base = {"stream_id", "seq", "action", "timestamp"}
        if not isinstance(value, dict) or not base.issubset(value):
            raise ValueError("Expected stream_id, seq, action and timestamp.")
        stream_id, seq = value["stream_id"], value["seq"]
        if not isinstance(stream_id, str) or not 1 <= len(stream_id) <= 128:
            raise ValueError("stream_id must contain 1 to 128 characters.")
        if type(seq) is not int or not 0 <= seq <= MAX_SEGMENTS:
            raise ValueError("Invalid stream sequence number.")
        stamp = value["timestamp"]
        if (type(stamp) not in (int, float) or not math.isfinite(stamp)
                or stamp < 0):
            raise ValueError("timestamp must be finite Unix time in seconds.")
        action = value["action"]
        extra = set(value) - base
        segment = ending = None
        if action == "segment" and extra == {"segment"} and seq < MAX_SEGMENTS:
            segment = Segment.parse(value["segment"], stamp)
        elif action == "end" and extra.issubset({"on_complete"}):
            ending = value.get("on_complete", "hold")
            if ending not in ("hold", "stop"):
                raise ValueError("on_complete must be hold or stop.")
        elif action == "cancel" and not extra:
            ending = "hold"
        else:
            raise ValueError("Invalid stream action or unexpected fields.")
        return cls(stream_id, seq, action, stamp, segment, ending)


@dataclass(frozen=True)
class Playback:
    mode: str
    state: MotionState = WAITING
    age: float = 0.0
    index: int | None = None
    remaining: float = 0.0
    deadline: float | None = None


# Standalone phase lengths, in seconds.
DEFAULT_PHASE_SECONDS = (5.0, 6.0, 20.0, 5.0)


def auto_phase(age):
    """Return the standalone phase number and local elapsed seconds."""
    offset = max(0.0, age) % sum(DEFAULT_PHASE_SECONDS)
    for mode, duration in enumerate(DEFAULT_PHASE_SECONDS):
        if offset < duration:
            return mode, offset
        offset -= duration
    return 0, 0.0


def lerp(start, end, progress):
    """Interpolate without extrapolating past either endpoint."""
    return start + (end - start) * min(1.0, max(0.0, progress))


class MotionGovernor:
    """Plan one timed L0 command. The caller waits its entire interval."""

    def __init__(
        self, min_limit, max_limit, mm_total, max_delta, speed_limit=150.0
    ):
        limits = (min_limit, max_limit, max_delta)
        if not all(type(value) is int for value in limits):
            raise ValueError("Coordinate limits and delta must be integers.")
        if not 0 <= min_limit < max_limit <= 9999 or max_delta < 1:
            raise ValueError("Invalid coordinate range or maximum delta.")
        if not math.isfinite(mm_total) or mm_total <= 0:
            raise ValueError("Travel must be finite and positive.")
        if not math.isfinite(speed_limit) or not 0 < speed_limit <= 150:
            raise ValueError("The speed ceiling must be in (0, 150] mm/s.")
        self.min_limit = min_limit
        self.max_limit = max_limit
        self.max_delta = max_delta
        self.neutral = (min_limit + max_limit) // 2
        self.position = self.neutral
        self.swing_units = 0.0
        self._span = max_limit - min_limit
        self._ms_per_unit = max(1e-9, mm_total / 9999 / speed_limit * 1000)
        if self._ms_per_unit > 2**31 - 1:
            raise ValueError("Step duration exceeds the firmware timer range.")
        self._location = float(self.position)
        self._velocity = 0.0
        self._mode = None
        self._entry = self._location
        self._last_target = self._location
        self._transition_age = 0.0
        self._angle = 0.0
        self._frequency = 0.2
        self._interval = 45.0
        self._last_ms = 45
        self._intensity = 0.5
        self._depth = 0.5
        self._stroke_target = min_limit
        self._hold_time = 0.0

    def _change_phase(self, mode):
        self._mode = mode
        self._entry = self._location
        self._transition_age = 0.0
        self._stroke_target = (
            self.min_limit if self.position <= self.neutral else self.max_limit
        )
        self._hold_time = 0.0
        if mode == -1:
            self._velocity = 0.0

    def _center(self, resting_fraction, amplitude):
        # At the extremes, leave room for both halves of the oscillation.
        middle = lerp(self.min_limit, self.max_limit, resting_fraction)
        if self._depth < 0.5:
            return lerp(self.min_limit + amplitude, middle, 2 * self._depth)
        return lerp(middle, self.max_limit - amplitude, 2 * self._depth - 1)

    def _stroke(self, dt, fast):
        if self.position == self._stroke_target:
            deep = self._stroke_target == self.min_limit
            preference = 1 - self._depth if deep else self._depth
            self._hold_time += dt
            dwell = (1 - fast) * lerp(0.04, 0.28, preference)
            if self._hold_time >= dwell:
                self._stroke_target = (
                    self.max_limit if deep else self.min_limit
                )
                self._hold_time = 0.0
        return self._stroke_target

    def _advance(self, target, interval, pace, fast):
        dt = interval / 1000
        # Round the *integer* physical step budget downward.
        allowed = min(self.max_delta, math.floor(interval / self._ms_per_unit))
        distance = target - self._location
        if not distance:
            self._velocity = 0.0
            return
        clearance = min(
            self._location - self.min_limit, self.max_limit - self._location
        )
        edge = min(1.0, max(0.0, clearance / (0.10 * self._span)))
        smooth = edge * edge * (3 - 2 * edge)
        # The fast profile cruises in the middle and brakes most strongly
        # near the tip of each 10% end zone. Both profiles slow at the ends.
        edge_factor = lerp(lerp(0.20, 1.0, smooth),
                           1.0 - 0.80 * (1.0 - edge) ** 6, fast)
        speed_limit = allowed / dt * pace * edge_factor
        acceleration = allowed / (dt * lerp(0.15, 0.016, fast))
        braking_speed = math.sqrt(2 * acceleration * abs(distance))
        desired = math.copysign(
            min(speed_limit, abs(distance) / dt, braking_speed), distance
        )
        max_change = acceleration * dt
        change = min(max_change, max(-max_change, desired - self._velocity))
        speed = min(speed_limit, max(-speed_limit, self._velocity + change))
        step = speed * dt
        if step * distance > 0 and abs(step) >= abs(distance):
            step = distance
        lower = max(self.min_limit, self.position - allowed)
        upper = min(self.max_limit, self.position + allowed)
        position = min(upper, max(lower, self._location + step))
        self._velocity = (position - self._location) / dt
        self._location = position
        self.position = round(position)

    def frame(self, state, phase_age, returning=False):
        """Return (position, interval_ms), advancing by one planned frame."""
        age = max(0.0, phase_age)
        mode = -1 if returning else state.phase_mode
        if mode is None or mode == "auto":
            mode, age = auto_phase(age)
        if mode not in (-1, 0, 1, 2, 3):
            raise ValueError("Phase must be 0, 1, 2, 3, or auto.")
        if mode != self._mode:
            self._change_phase(mode)

        # Use the prior frame interval for a time-based control filter.
        gain = -math.expm1(-min(self._last_ms, 100) / 180)
        if not returning:
            intensity = min(1.0, max(0.0, state.intensity))
            depth = min(1.0, max(0.0, state.depth_pref))
            self._intensity = lerp(self._intensity, intensity, gain)
            self._depth = lerp(self._depth, depth, gain)
        intensity = self._intensity
        progress = min(1.0, age / DEFAULT_PHASE_SECONDS[0])
        fast = 0.0
        cadence = lerp(60, 15, intensity)
        if mode == 0:
            cadence = lerp(lerp(85, 55, intensity), cadence, progress)
        elif mode == 2:
            # Shorter timed commands make V1 cruise speed possible without
            # increasing the per-frame coordinate budget. Keep the mellow
            # end of the intensity range on its original cadence.
            mix = min(1.0, max(0.0, (intensity - 0.55) / 0.40))
            fast = mix * mix * (3 - 2 * mix)
            step_ms = self._ms_per_unit * min(self.max_delta, self._span)
            cruise_ms = max(2, min(15, int(step_ms)))
            cadence = lerp(15, cruise_ms, fast)
        elif mode == 3:
            cadence = lerp(85, 35, intensity)
        elif mode == -1:
            cadence = 30
        self._interval = lerp(self._interval, cadence, gain)
        interval = max(round(self._interval), math.ceil(self._ms_per_unit))
        dt = interval / 1000

        amplitude = 0.0
        center = self.neutral
        frequency = 0.0
        pace = 1.0
        if mode == 0:
            amplitude = self._span * lerp(0.055, 0.013, intensity) * progress
            center = lerp(self._entry, self._center(0.25, amplitude), progress)
            frequency = lerp(0.12, lerp(0.72, 1.62, intensity), progress)
        elif mode == 1:
            amplitude = self._span * lerp(0.085, 0.019, intensity)
            center = self._center(0.60, amplitude)
            frequency = lerp(0.50, 1.90, intensity)
        elif mode == 2:
            amplitude = self._span / 2
            peak = min(self.max_delta / dt, 1000 / self._ms_per_unit)
            full_rate = peak / (2 * self._span)
            frequency = lerp(lerp(0.50, 1.0, intensity), 1, fast) * full_rate
        elif mode == 3:
            amplitude = self._span * lerp(0.008, 0.004, intensity)
            # Rest stays in the middle fifth even at preference extremes.
            center = lerp(self.neutral, self._center(0.50, amplitude), 0.20)
            frequency = lerp(0.13, 0.23, intensity)

        self.swing_units = lerp(self.swing_units, amplitude, gain)
        self._frequency = lerp(self._frequency, frequency, gain)
        if mode == 2:
            target = self._stroke(dt, fast)
            pace = min(1.0, self._frequency / full_rate)
        else:
            self._angle = (self._angle + math.tau * self._frequency * dt)
            self._angle %= math.tau
            target = center + self.swing_units * math.sin(self._angle)
        if returning:
            target = self.neutral

        self._transition_age += dt
        blend = min(1.0, self._transition_age / 0.35)
        blend = blend * blend * (3 - 2 * blend)
        waypoint = lerp(self._entry, target, blend)
        change = abs(waypoint - self._last_target)
        if change > self.max_delta:
            # Split a steep change across frames. Give this frame extra time
            # in proportion to the fraction of the waypoint change deferred.
            deferred = 1 - self.max_delta / change
            interval = math.ceil(interval * (1 + deferred))
        self._last_target = waypoint
        self._last_ms = interval
        self._advance(waypoint, interval, pace, fast)
        return self.position, interval


def finish_frame(deadline):
    """Wait out the I interval, including time already spent reporting it."""
    left = deadline - time.perf_counter()
    if left <= 0:
        return
    if os.name != "nt" or left >= 0.010:
        time.sleep(left)
        return
    # Windows can oversleep a 2-3 ms frame by a substantial fraction. Sleep
    # for the bulk, then finish at the deadline; never dispatch a frame early.
    if left > 0.0006:
        time.sleep(left - 0.0006)
    while time.perf_counter() < deadline:
        pass


class Bridge:
    def __init__(self, link, governor, idle_timeout, home_ms,
                 wait_for_first_response=False, conversation=False):
        self.link = link
        self.governor = governor
        self.idle_timeout = idle_timeout
        self.home_ms = home_ms
        self.changed = threading.Condition()
        self.command = None
        self.wait_for_first = wait_for_first_response
        self.conversation = conversation
        self.homing = False
        self.plan_start = None
        self.plan_head = 0
        self.stream_events = []
        self.accepted_at = self.first_frame_at = None
        self.motion_frames = 0
        self.first_frame_index = None
        self.first_segment_frame_at = None
        self.generation = 0
        self.last_input = self.phase_start = time.monotonic()
        self.stopping = False
        self.position = None
        self.ready = threading.Event()
        self.error = None
        self.worker = threading.Thread(
            target=self._run, daemon=True, name="L0 motion",
        )

    def _current(self, now):
        """Inspect the timeline while holding the condition lock."""
        command = self.command
        if self.homing:
            return Playback("homing")
        if command is None and self.wait_for_first:
            return Playback("awaiting_response")
        if isinstance(command, MotionPlan):
            start = now if self.plan_start is None else self.plan_start
            age = max(0.0, now - start)
            offset = 0.0
            pending = command.segments[self.plan_head:]
            duration = (command.duration if not self.plan_head
                        else math.fsum(s.duration for s in pending))
            for index, segment in enumerate(pending, self.plan_head):
                end = offset + segment.duration
                if age < end:
                    return Playback("plan", segment.state, age - offset,
                                    index, duration - age, start + end)
                offset = end
            if command.on_complete == "stop":
                return Playback("stopping", command.segments[-1].state)
            if self.conversation or command.on_complete is None:
                return Playback("hold", command.segments[-1].state)
            end = start + duration
            if self.stream_events:
                end = max(end, self.last_input)
            idle = now - end - self.idle_timeout
            if idle < 0:
                return Playback("hold", command.segments[-1].state,
                                deadline=end + self.idle_timeout)
        else:
            if self.conversation and isinstance(command, MotionState):
                return Playback("stream", command, now - self.phase_start)
            idle = now - self.last_input - self.idle_timeout
        if idle >= 0:
            phase, age = auto_phase(idle)
            intensity, depth = PRESETS[phase]
            stamp = command.timestamp if command else 0.0
            state = MotionState(intensity, depth, phase, stamp)
            return Playback("fallback", state, age)
        if command is None:
            return Playback("waiting", deadline=self.last_input
                            + self.idle_timeout)
        return Playback("stream", command, now - self.phase_start)

    def update(self, payload):
        self._replace(MotionState.parse(payload))

    def plan(self, payload):
        self._replace(MotionPlan.parse(payload))

    def stream(self, payload):
        """Return whether this producer advanced the stream."""
        event = StreamEvent.parse(payload)
        with self.changed:
            events = self.stream_events
            now = time.monotonic()
            same = events and event.stream_id == events[0].stream_id
            if not same:
                if event.seq != 0 or event.action != "segment":
                    raise ValueError("The stream is no longer current or "
                                     "has no initial segment.")
                if self.command and event.timestamp <= self.command.timestamp:
                    raise ValueError("A newer timestamp is required.")
                segment = event.segment
                self._replace(MotionPlan(event.timestamp, (segment,), None,
                                         segment.duration))
                self.stream_events.append(event)
                self.accepted_at = time.time()
                return True
            if event.timestamp != events[0].timestamp:
                raise ValueError("The stream timestamp must remain constant.")
            if event.seq < len(events) and event == events[event.seq]:
                return False
            if event.seq != len(events):
                raise ValueError(f"Expected stream sequence {len(events)}.")
            plan = self.command
            if self.stopping or plan.on_complete is not None:
                raise ValueError("The stream has already closed.")
            segments = plan.segments
            duration = plan.duration
            if event.segment is not None:
                segments = (*segments, event.segment)
                duration = math.fsum(s.duration for s in segments)
                if duration > MAX_PLAN_SECONDS:
                    raise ValueError("A plan may last at most 24 hours.")
                if (self.plan_start is not None
                        and self._current(now).mode == "hold"):
                    # The prefix already played. A late suffix gets its own
                    # clock starting at the next available frame boundary.
                    self.plan_head = len(plan.segments)
                    self.plan_start = None
            self.command = MotionPlan(event.timestamp, segments,
                                      event.on_complete, duration)
            events.append(event)
            self.last_input = now
            self.changed.notify_all()
            return True

    def _replace(self, command):
        with self.changed:
            now = time.monotonic()
            if self.stopping or self._current(now).mode == "stopping":
                raise ValueError("The controller is returning to neutral.")
            previous = self.command
            if previous == command:
                return
            if previous and command.timestamp <= previous.timestamp:
                raise ValueError("A newer timestamp is required.")
            if (not isinstance(previous, MotionState)
                    or not isinstance(command, MotionState)
                    or previous.phase_mode != command.phase_mode
                    or (not self.conversation
                        and now - self.last_input >= self.idle_timeout)):
                self.generation += 1
                self.phase_start = now
            self.command = command
            self.plan_start = None
            self.plan_head = 0
            self.stream_events = []
            self.accepted_at = self.first_frame_at = None
            self.first_frame_index = self.first_segment_frame_at = None
            self.last_input = now
            self.changed.notify_all()

    def stop(self):
        with self.changed:
            self.stopping = True
            self.changed.notify_all()

    def status(self):
        with self.changed:
            view = self._current(time.monotonic())
            plan = (self.command if isinstance(self.command, MotionPlan)
                    else None)
            last = self.stream_events[-1] if self.stream_events else None
            return {
                "version": 4, "stream_protocol": 1, "active": True,
                "port": self.link.port,
                "firmware": getattr(self.link, "osr_firmware", None),
                "mode": "stopping" if self.stopping else view.mode,
                "position": self.position, "state": asdict(view.state),
                "segment_index": view.index,
                "segment_count": len(plan.segments) if plan else 0,
                "segment_elapsed_s": (view.age if view.index is not None
                                      else None),
                "plan_remaining_s": (plan.duration if plan and self.homing
                                     else view.remaining),
                "stream_id": last.stream_id if last else None,
                "stream_last_seq": last.seq if last else None,
                "stream_sealed": bool(last and last.action != "segment"),
                "accepted_at": self.accepted_at,
                "first_frame_at": self.first_frame_at,
                "motion_frames": self.motion_frames,
                "first_segment_frame_at": (
                    self.first_segment_frame_at
                    if view.index in (self.first_frame_index, None) else None
                ),
            }

    def _write(self, position, interval):
        frame = f"L0{position:04d}I{interval}\n"
        LOG.debug("TX %s", frame.rstrip())
        encoded = frame.encode("ascii")
        if self.link.write(encoded) != len(encoded):
            raise SerialException("Incomplete motion frame.")
        deadline = time.perf_counter() + interval / 1000
        with self.changed:
            self.position = position
            self.motion_frames += 1
        return deadline

    def _run(self):
        governor = self.governor
        try:
            with self.changed:
                if self.wait_for_first:
                    self.ready.set()
                    self.changed.wait_for(
                        lambda: self.command is not None or self.stopping
                    )
                if self.stopping:
                    return
                self.homing = True
                deadline = self._write(governor.neutral, self.home_ms)
                self.ready.set()
            finish_frame(deadline)
            with self.changed:
                self.homing = False
                if isinstance(self.command, MotionState):
                    self.phase_start = self.last_input = time.monotonic()
            last_phase = None
            next_log = 0
            while True:
                with self.changed:
                    if self.stopping:
                        break
                    now = time.monotonic()
                    if (isinstance(self.command, MotionPlan)
                            and self.plan_start is None):
                        # A replacement starts at the next available frame.
                        self.plan_start = now
                    view = self._current(now)
                    if view.mode == "stopping":
                        self.stop()
                        break
                    if view.mode in ("waiting", "hold"):
                        timeout = (None if view.deadline is None
                                   else max(0, view.deadline - now))
                        self.changed.wait(timeout)
                        continue
                    state = view.state
                    phase = (self.generation, view.mode, state.phase_mode,
                             view.index)
                    # A short remainder holds the last point; never shorten a
                    # timed move that already consumed its speed allowance.
                    trial = copy(governor) if view.deadline else governor
                    if phase != last_phase and trial._mode == state.phase_mode:
                        trial._change_phase(state.phase_mode)
                    pos, interval = trial.frame(state, view.age)
                    if view.deadline is not None:
                        remain = view.deadline - time.monotonic()
                        if interval / 1000 > remain:
                            self.changed.wait(max(0, remain))
                            continue
                    deadline = self._write(pos, interval)
                    if (view.index is not None
                            and view.index != self.first_frame_index):
                        self.first_frame_index = view.index
                        self.first_segment_frame_at = time.time()
                        if self.stream_events and self.first_frame_at is None:
                            self.first_frame_at = self.first_segment_frame_at
                    self.governor = governor = trial
                if phase != last_phase or now >= next_log:
                    letter = "ABCD"[state.phase_mode]
                    jitter = "Active" if state.phase_mode == 1 else "Off"
                    LOG.info("[Phase %s] [Pos: %d] [I: %dms] [Jitter: %s] %s",
                             letter, pos, interval, jitter, view.mode)
                    last_phase, next_log = phase, now + 1
                # Finish this exact timed frame before replanning or returning.
                finish_frame(deadline)
            while governor.position != governor.neutral:
                pos, interval = governor.frame(WAITING, 0, returning=True)
                finish_frame(self._write(pos, interval))
            LOG.info("Neutral position reached in the command sequence.")
        except Exception as exc:
            self.error = str(exc)
            LOG.error("Controller stopped: %s", exc)
        finally:
            self.stop()
            try:
                self.link.close()
            finally:
                self.ready.set()


def stdin_loop(bridge):
    """A producer may disconnect. Keep the idle timer running after EOF."""
    stream_tail = None
    try:
        # A producer can hold its pipe open past Ctrl+C. Give the reader its
        # own descriptor and buffer so shutdown can finalize sys.stdin.
        with os.fdopen(os.dup(sys.stdin.fileno()), "rb") as stream:
            while not bridge.stopping:
                line = stream.readline(MAX_MESSAGE + 1)
                if not line:
                    return
                if len(line) > MAX_MESSAGE:
                    while line and not line.endswith(b"\n"):
                        line = stream.readline(MAX_MESSAGE + 1)
                    LOG.warning("Ignoring an oversized state.")
                    continue
                if not line.strip():
                    continue
                try:
                    data = json.loads(line.decode("utf-8"))
                    if data == {"command": "stop"}:
                        bridge.stop()
                        return
                    if isinstance(data, dict) and "stream_id" in data:
                        if not bridge.stream(data):
                            # A replay does not grant EOF cancellation rights.
                            continue
                        if data["action"] == "segment":
                            stream_tail = {
                                "stream_id": data["stream_id"],
                                "timestamp": data["timestamp"],
                                "seq": data["seq"] + 1, "action": "cancel",
                            }
                        else:
                            stream_tail = None
                    elif isinstance(data, dict) and "segments" in data:
                        bridge.plan(data)
                        stream_tail = None
                    else:
                        bridge.update(data)
                        stream_tail = None
                except (ValueError, OverflowError, RecursionError) as exc:
                    LOG.warning("Invalid state: %s", exc)
    except (OSError, ValueError):
        return
    finally:
        if stream_tail:
            try:
                bridge.stream(stream_tail)
            except ValueError:
                # Another producer advanced or superseded this stream.
                pass


def session_endpoint(session_id):
    """Use a private per-user key and a distinct Windows pipe per chat."""
    if os.name != "nt" or not session_id or len(session_id) > 256:
        raise ValueError("OpenCode management needs Windows and a session ID.")
    root = Path(os.environ["LOCALAPPDATA"]) / "osr-love-bridge-v4"
    root.mkdir(exist_ok=True)
    keyfile = root / "bridge-v4.key"
    if not keyfile.exists():
        with tempfile.NamedTemporaryFile(dir=root, delete=False) as new_key:
            new_key.write(secrets.token_bytes(32))
        try:
            try:
                os.link(new_key.name, keyfile)
            except FileExistsError:
                pass
        finally:
            Path(new_key.name).unlink(missing_ok=True)
    key = keyfile.read_bytes()
    if len(key) != 32:
        raise ValueError("Invalid local bridge key.")
    digest = hmac.digest(key, session_id.encode(), "sha256")
    name = hashlib.sha256(digest).hexdigest()[:40]
    return r"\\.\pipe\osr-love-v4-" + name, digest


def json_bytes(value):
    return json.dumps(value, allow_nan=False).encode("utf-8")


def rpc(endpoint, action, state=None):
    address, key = endpoint
    try:
        with Client(address, family="AF_PIPE", authkey=key) as channel:
            field = action if action in ("plan", "stream") else "state"
            channel.send_bytes(json_bytes({"action": action, field: state}))
            if not channel.poll(10):
                raise TimeoutError("The controller did not answer in time.")
            reply = json.loads(channel.recv_bytes(MAX_MESSAGE))
    except (FileNotFoundError, EOFError, BrokenPipeError,
            ConnectionResetError):
        if action in ("status", "stop"):
            return {"active": False}
        raise ValueError("请在本聊天输入 /osr-love-bridge-v4 连接设备。") from None
    if "error" in reply:
        raise ValueError(reply["error"])
    return reply


def serve_requests(listener, bridge):
    while bridge.worker.is_alive():
        try:
            with listener.accept() as channel:
                if not channel.poll(3):
                    continue
                try:
                    request = json.loads(channel.recv_bytes(MAX_MESSAGE))
                    action = request["action"]
                    if action == "update":
                        bridge.update(request["state"])
                    elif action == "plan":
                        bridge.plan(request["plan"])
                    elif action == "stream":
                        bridge.stream(request["stream"])
                    elif action == "stop":
                        bridge.stop()
                    elif action != "status":
                        raise ValueError("Unknown bridge action.")
                    reply = bridge.status()
                except (TypeError, KeyError, ValueError, OverflowError,
                        RecursionError) as exc:
                    reply = {"error": str(exc)}
                channel.send_bytes(json_bytes(reply))
        except (AuthenticationError, EOFError, OSError):
            if not bridge.worker.is_alive():
                return


def close_session(endpoint):
    status = rpc(endpoint, "stop")
    while status["active"]:
        time.sleep(0.15)
        try:
            status = rpc(endpoint, "status")
        except (EOFError, BrokenPipeError, ConnectionResetError):
            # The process can exit between accepting and answering the request.
            continue
    return status


def announce(value):
    target = os.environ.pop("OSR_BRIDGE_READY_FILE", None)
    if target:
        path = Path(target)
        staging = path.with_suffix(".tmp")
        staging.write_bytes(json_bytes(value))
        staging.replace(path)


def open_console(arguments, endpoint):
    running = rpc(endpoint, "status")
    if running["active"]:
        return running
    command = [sys.executable, str(Path(__file__).resolve())]
    command.extend(a for a in arguments if a != "--open-console")
    with tempfile.TemporaryDirectory(prefix="osr-bridge-") as directory:
        ready = Path(directory) / "ready.json"
        child = subprocess.Popen(
            command, close_fds=True,
            creationflags=subprocess.CREATE_NEW_CONSOLE,
            env={**os.environ, "OSR_BRIDGE_READY_FILE": str(ready)},
        )
        deadline = time.monotonic() + 12
        while not ready.exists():
            if child.poll() is not None and not ready.exists():
                raise OSError("The controller exited before it was ready.")
            if time.monotonic() >= deadline:
                raise TimeoutError("Controller startup timed out; check its "
                                   "window and --status.")
            time.sleep(0.05)
        result = json.loads(ready.read_bytes())
    if "error" in result:
        existing = rpc(endpoint, "status")
        if existing["active"]:
            return existing
        raise ValueError(result["error"])
    return result


def host(options, governor, home_ms, endpoint):
    listener = link = bridge = None
    old_handlers = {}
    try:
        if endpoint:
            address, key = endpoint
            listener = Listener(address, family="AF_PIPE", authkey=key)
        link = open_device(options.port)
        bridge = Bridge(link, governor, options.idle_timeout, home_ms,
                        bool(endpoint) or options.wait_for_first_response,
                        conversation=bool(endpoint))
        for sig in (signal.SIGINT, signal.SIGTERM):
            old_handlers[sig] = signal.signal(sig, lambda *_: bridge.stop())
        bridge.worker.start()
        bridge.ready.wait()
        if bridge.error:
            raise SerialException(bridge.error)
        if listener:
            threading.Thread(target=serve_requests, args=(listener, bridge),
                             daemon=True, name="Chat control").start()
        threading.Thread(target=stdin_loop, args=(bridge,), daemon=True,
                         name="State input").start()
        announce(bridge.status())
        LOG.info("Connected to %s. Accepting JSON states. Ctrl+C returns "
                 "to neutral.", link.port)
        while bridge.worker.is_alive():
            bridge.worker.join(0.2)
        return int(bridge.error is not None)
    finally:
        if bridge:
            bridge.stop()
            if bridge.worker.ident is not None:
                bridge.worker.join()
        if listener:
            listener.close()
        if link and link.is_open:
            link.close()
        for sig, handler in old_handlers.items():
            signal.signal(sig, handler)


def parser():
    cli = argparse.ArgumentParser(description=__doc__, allow_abbrev=False)
    cli.add_argument("--port", default="auto",
                     help="auto (default), a T-Code serial port, or SIM")
    cli.add_argument("--mm-total", type=float, default=65.0,
                     help="measured travel over 0..9999, in mm (default 65)")
    cli.add_argument("--max-delta", type=int, default=80,
                     help="maximum coordinate change per frame (default 80)")
    cli.add_argument("--min-limit", type=int, default=1500)
    cli.add_argument("--max-limit", type=int, default=9800)
    cli.add_argument("--idle-timeout", type=float, default=40.0,
                     help="seconds without a state before fallback")
    cli.add_argument("--speed-override", type=float, default=150.0,
                     help="calibrated velocity ceiling in mm/s (maximum 150)")
    cli.add_argument("--debug", action="store_true", help="log raw frames")
    cli.add_argument("--session", help="OpenCode chat ID (Windows)")
    cli.add_argument("--wait-for-first-response", action="store_true",
                     help="wait for the first accepted plan/state before "
                          "homing or moving")
    action = cli.add_mutually_exclusive_group()
    action.add_argument("--list-ports", action="store_true")
    action.add_argument("--preflight", action="store_true",
                        help="validate settings and select a port without "
                             "opening it")
    action.add_argument("--open-console", action="store_true")
    action.add_argument("--update-json", metavar="STATE")
    action.add_argument("--plan-json", metavar="PLAN")
    action.add_argument("--stream-json", metavar="EVENT")
    action.add_argument("--stop", action="store_true")
    action.add_argument("--status", action="store_true")
    return cli


def main(arguments=None):
    arguments = sys.argv[1:] if arguments is None else arguments
    options = parser().parse_args(arguments)
    logging.basicConfig(stream=sys.stdout, format="%(message)s",
                        level=logging.DEBUG if options.debug else logging.INFO)
    try:
        if options.list_ports:
            print("SIM  Built-in motion simulator")
            for port in ports():
                print(f"{port.device}  {port.description}")
            return 0
        # The preview also asks for hardware status on portable installations.
        # A Windows named-pipe controller cannot be active on another OS.
        if options.status and options.session and os.name != "nt":
            print(json.dumps({"active": False}))
            return 0
        endpoint = (session_endpoint(options.session)
                    if options.session else None)
        management = (options.open_console or options.status or options.stop
                      or options.update_json is not None
                      or options.plan_json is not None
                      or options.stream_json is not None)
        if management and not endpoint:
            raise ValueError("Specify --session for this action.")
        if options.update_json is not None:
            payload = json.loads(options.update_json)
            MotionState.parse(payload)
            result = rpc(endpoint, "update", payload)
        elif options.plan_json is not None:
            payload = json.loads(options.plan_json)
            MotionPlan.parse(payload)
            result = rpc(endpoint, "plan", payload)
        elif options.stream_json is not None:
            payload = json.loads(options.stream_json)
            StreamEvent.parse(payload)
            result = rpc(endpoint, "stream", payload)
        elif options.stop:
            result = close_session(endpoint)
        elif options.status:
            result = rpc(endpoint, "status")
        else:
            governor = MotionGovernor(
                options.min_limit, options.max_limit, options.mm_total,
                options.max_delta, options.speed_override,
            )
            if not (0 < options.idle_timeout <= threading.TIMEOUT_MAX):
                raise ValueError("--idle-timeout must be positive and finite "
                                 "and fit the system timer.")
            # No position feedback at startup. Budget the worst-case distance
            # to neutral at both the physical limit and the per-frame pace.
            distance = max(governor.neutral, LIMIT - governor.neutral)
            home_ms = max(
                1, math.ceil(distance / options.max_delta) * 30,
                math.ceil(distance / LIMIT * options.mm_total
                          / options.speed_override * 1000),
            )
            if home_ms > 2**31 - 1:
                raise ValueError("Initial travel exceeds the firmware timer.")
            if options.preflight:
                result = {"port": resolve_port(options.port)}
            elif not options.open_console:
                return host(options, governor, home_ms, endpoint)
            else:
                result = open_console(arguments, endpoint)
        print(json.dumps(result), flush=True)
        return 0
    except (ValueError, OverflowError, OSError, EOFError,
            AuthenticationError) as exc:
        announce({"error": str(exc)})
        print(f"Controller error: {exc}", file=sys.stderr, flush=True)
        return 1


if __name__ == "__main__":
    sys.exit(main())
