"""Open OSR Motion Lab and control a six-axis simulator or USB device."""

import argparse
from collections import deque
from contextlib import contextmanager
import hashlib
from http.client import HTTPException
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
import json
import math
import os
from pathlib import Path
import secrets
from socketserver import TCPServer
import subprocess
import sys
import threading
import time
from urllib.error import HTTPError, URLError
from urllib.parse import parse_qs, urlsplit
from urllib.request import ProxyHandler, Request, build_opener
import webbrowser

from hardware import HardwareSink, check_usb_device, probe_device, serial_ports, usb_pair
from measurement import Measurement, coordinate
from paired import load_profile, shared_owner
from motion import AXES, MODULES, Cycle, Engine, validate_segment
from thinking import read_thinking, write_thinking


WEB = Path(__file__).resolve().parents[1] / "web"
FRAME_S = 0.025
MAX_SEGMENTS = 32
MAX_COMMAND_BYTES = 512 * 1024
HOST_VERSION = 19
LOOPBACK = build_opener(ProxyHandler({}))


def demo_segments():
    """Six-axis examples go through the same validator and frame loop as AI."""
    stroke = dict(low=0.30, high=0.70, up_hz=0.55, down_hz=0.40,
                  accel=0.32, decel=0.32)
    move = dict(x=0.48, y=0.28, hz=0.27, dir=1)
    tilt = dict(x=0.42, y=0.55, hz=0.27, dir=-1, link="move_reverse")
    twist = dict(amp=0.36, hz=0.27, dir=-1, link="move_reverse")
    one = dict(duration_s=8, l0=stroke, move=move, tilt=tilt, twist=twist)
    two = dict(duration_s=8, l0=dict(stroke, accel=0.12, decel=0.18),
               move=dict(move, hz=0.20), tilt=dict(tilt, link="independent",
               hz=0.42), twist=dict(twist, hz=0.16, link="independent"))
    return [validate_segment(item) for item in (one, two)]


def demo_tracks():
    first, second = demo_segments()
    seconds = {"l0": (5, 4), "move": (7, 4), "tilt": (3, 5), "twist": (4, 3)}
    return {name: [dict(duration_s=length, settings=segment[name])
                   for length, segment in zip(seconds[name], (first, second))]
            for name in MODULES}


def generation(value):
    if type(value) is not int or not 0 <= value < 2**53:
        raise ValueError("generation must be a nonnegative integer")
    return value


def serial_settings(path, port):
    """Keep software serial calibration separate from physical device limits."""
    if path is not None and port.strip().casefold() == "sim":
        return path.with_name("sim-serial-measurement.json")
    return path


class PanelPresence:
    """Track browser tabs separately from the long-running host and CLI clients."""

    def __init__(self):
        self.lock = threading.Lock()
        self.tabs = {}
        self.opening_until = 0

    def update(self, panel_id=None, *, closed=False, claim=False, failed=False):
        now = time.monotonic()
        with self.lock:
            # Hidden tabs can have their timers throttled for a full minute.
            self.tabs = {key: seen for key, seen in self.tabs.items() if now - seen < 90}
            if isinstance(panel_id, str) and 0 < len(panel_id) <= 64:
                if closed:
                    self.tabs.pop(panel_id, None)
                elif panel_id in self.tabs or len(self.tabs) < 64:
                    self.tabs[panel_id] = now
                    self.opening_until = 0
            if failed:
                self.opening_until = 0
            launch = claim and not self.tabs and now >= self.opening_until
            if launch:
                # Cover concurrent link messages while the browser starts.
                self.opening_until = now + 8
            return dict(panel_open=bool(self.tabs), launch_browser=launch)


class Playback:
    def __init__(self, session, settings=None, hardware=None, *,
                 hardware_settings=None):
        self.lock = threading.RLock()
        self.session = session
        self.instance = secrets.token_hex(12)
        self.panels = PanelPresence()
        self.usb_check = None
        self.standby = None
        self.usb_cancelled = False
        self.next_usb_poll = 0
        self.usb_done = threading.Event()
        self.usb_done.set()
        self.engine = Engine()
        self.hardware = hardware
        self.hardware_settings = hardware_settings
        if hardware is not None and hardware_settings is None:
            self.hardware_settings, settings = settings, None
        self.connection_done = threading.Event()
        self.connection_done.set()
        self.connection_cancelled = False
        self.closing = False
        self.device_generation = 0
        self.device_error = None
        self.device_profile = None
        self.profile_error = None
        self.manual_target = None
        self.cycle_target = None
        self.simulator_positions = dict.fromkeys(AXES, 5000)
        self.positions = dict(self.simulator_positions)
        self.simulator_measurement = Measurement(settings)
        self.measurement = self.simulator_measurement
        self.mode = "semantic"
        self.l0_only = False
        if hardware:
            settings = serial_settings(self.hardware_settings, hardware.port)
            self.prepare_hardware(hardware, Measurement(settings))
        self.revision = self.frames = self.control_revision = 0
        self.phase = "measuring" if hardware else "waiting"
        self.stream_id = None
        self.generation = self.barrier = -1
        self.sealed = False
        self.last_patch = None
        self.segments = []
        self.cycle = None
        self.index = None
        self.queue = deque()
        self.started = self.accepted_at = self.first_frame_at = None
        self.last_tick = None
        self.last_step_ms = round(FRAME_S * 1000)

    def ticket(self):
        """Identify the observed program and controls, independent of frame time."""
        fields = (self.instance, self.control_revision, self.generation, self.barrier,
                  self.device_generation, self.stream_id)
        return hashlib.sha256(json.dumps(fields).encode()).hexdigest()[:16]

    def state(self, include_tracks=True):
        with self.lock:
            axes = ("L0",) if self.l0_only else AXES
            line = " ".join(f"{a}{self.positions[a]:04d}I{self.last_step_ms}"
                            for a in axes)
            current = self.segments[self.index] if self.index is not None else None
            cycle = self.cycle
            if cycle:
                current = cycle.current()
            result = dict(
                active=True, host_version=HOST_VERSION, session=self.session, mode=self.mode,
                thinking=read_thinking(self.session),
                target="hardware" if self.hardware else "simulator",
                port=self.hardware.port if self.hardware else None,
                device_connected=bool(self.hardware and self.hardware.active),
                device_connecting=not self.connection_done.is_set(),
                device_generation=self.device_generation,
                device_error=self.device_error,
                firmware=self.hardware.firmware if self.hardware else None,
                device_ranges=dict(self.hardware.device_ranges) if self.hardware else None,
                mm_total=self.hardware.mm_total if self.hardware and not self.device_profile else None,
                device_profile=self.device_profile, profile_error=self.profile_error,
                device_armed=bool(self.device_profile and self.hardware.active
                                  and not self.hardware.ready and not self.hardware.centering),
                profile_max_offset=self.hardware.profile_max_offset if self.device_profile else None,
                profile_full_range=bool(self.device_profile and self.hardware.profile_full_range),
                profile_measured=bool(self.device_profile and self.hardware.profile_full_range
                                      and self.hardware.ranges != self.hardware.device_ranges),
                firmware_timed=bool(self.device_profile and self.hardware.firmware_timed),
                travel_ceiling_mm=self.hardware.mm_total if self.device_profile else None,
                device_ready=bool(self.hardware and self.hardware.active and self.hardware.ready),
                device_centering=bool(self.hardware and self.hardware.active and self.hardware.centering),
                centering_phase=self.hardware.centering_phase if self.hardware else None,
                l0_only=self.l0_only, phase=self.phase, revision=self.revision,
                control_revision=self.control_revision,
                stream_id=self.stream_id, generation=self.generation,
                barrier_generation=self.barrier, last_seq=len(self.segments)-1,
                sealed=self.sealed, segment_index=self.index,
                segment_count=len(self.segments), frames=self.frames,
                accepted_at=self.accepted_at, first_frame_at=self.first_frame_at,
                current_segment=current, positions=dict(self.positions),
                current_radii=self.engine.current_radii(),
                tcode=(self.hardware.last_tcode if self.hardware else
                       (self.measurement.last_line or "") if self.measurement.active
                       else line + "\n"),
                measurement=self.measurement.state(), cycling=bool(cycle),
                track_indices=cycle.indices.copy() if cycle else {},
                track_lengths={n: len(t) for n, t in cycle.tracks.items()} if cycle else {},
                track_durations=cycle.durations() if cycle else {},
            )
            if self.usb_check:
                result["usb_check"] = self.usb_check.copy()
            if self.standby:
                result["usb_standby"] = self.standby.info()
            if include_tracks:
                result["ticket"] = self.ticket()
                if cycle:
                    result["tracks"] = cycle.tracks.copy()
            return result

    def align_engine(self):
        self.engine.resume_at({axis: self.measurement.normalized(axis, pos)
                               for axis, pos in self.positions.items()})

    def prepare_hardware(self, sink, measurement, profile=None):
        self.usb_check = None
        self.device_profile = profile
        self.profile_error = None
        self.hardware = sink
        self.device_generation += 1
        self.positions = dict(sink.positions)
        self.measurement = measurement
        measurement.fixed_window = sink.profile_max_offset is not None
        measurement.limits = dict(sink.ranges)
        measurement.select("L0" if self.l0_only else measurement.axis, self.positions)
        measurement.active = not profile
        self.last_step_ms = round(FRAME_S * 1000)
        self.align_engine()

    def release_standby(self, *, lost=False):
        if self.standby:
            owner, self.standby = self.standby, None
            self.usb_check = None
            try:
                owner.close()
            except OSError:
                lost = True
            if lost:
                self.usb_check = dict(status="failed", port=owner.port,
                                      reason="disconnected", checked_at=time.time())

    def check_usb(self, selector, *, retain=False):
        """An explicit read-only check must not pause an active program."""
        pair = usb_pair(selector)
        with self.lock:
            if self.closing or not self.connection_done.is_set() or not self.usb_done.is_set():
                return dict(status="skipped", reason="in_progress")
            if self.hardware:
                if self.hardware.active and self.hardware.port != "SIM":
                    return dict(status="connected", port=self.hardware.port,
                                firmware=self.hardware.firmware, axes=list(AXES))
                return dict(status="skipped", reason="existing_target")
            if self.standby:
                if pair != self.standby.selector:
                    return dict(status="skipped", reason="existing_target")
                if not self.standby.online():
                    self.release_standby(lost=True)
                    return self.usb_check.copy()
                return self.usb_check.copy()
            if self.measurement.active:
                return dict(status="skipped", reason="manual_measurement")
            self.usb_cancelled = False
            self.usb_done.clear()
        owner = None
        try:
            result, owner = check_usb_device(selector, retain=retain)
            result["checked_at"] = time.time()
            with self.lock:
                if self.closing or self.usb_cancelled:
                    return dict(status="skipped", reason="cancelled")
                self.standby, owner = owner, None
                self.usb_check = result
            return result.copy()
        finally:
            try:
                if owner:
                    owner.close()
            finally:
                self.usb_done.set()

    def pair(self, name):
        """Attach on an explicit local profile request, without commanding a pose."""
        with self.lock:
            if self.hardware and self.hardware.active:
                if self.device_profile == name and name:
                    try:
                        self.hardware.verify_online()
                    except OSError as exc:
                        self.close_hardware(error=exc)
                        raise ValueError(str(exc)) from exc
                    return self.state()
                raise ValueError("Another hardware connection is active.")
            if self.closing or not self.connection_done.is_set() or not self.usb_done.is_set():
                raise ValueError("A connection is already being checked.")
            if self.measurement.active or self.phase == "playing":
                raise ValueError("End measurement or stop the simulator before pairing.")
            self.connection_cancelled = False
            self.connection_done.clear()
        owner = sink = None
        try:
            profile = load_profile(name)
            with self.lock:
                if self.standby:
                    if self.standby.selector != usb_pair(profile["usb"]):
                        raise ValueError("Release the other read-only port first.")
                    owner, self.standby = self.standby, None
                    self.usb_check = None
            if owner is None:
                report, owner = check_usb_device(profile["usb"], retain=True)
                if owner is None:
                    reason = report.get("reason", report["status"])
                    raise ValueError(f"Paired USB controller unavailable ({reason}).")
            sink = owner.transfer_profile(profile)
            settings = None
            if sink.profile_full_range and self.hardware_settings:
                identity = [name, profile["usb"].lower(), profile["identity"], profile["firmware"]]
                key = hashlib.sha256(json.dumps(identity).encode()).hexdigest()[:24]
                settings = self.hardware_settings.with_name(f"paired-{key}.json")
            measured = Measurement(settings)
            if settings and settings.is_file():
                sink.restore_ranges(measured.limits)
            with self.lock:
                if self.closing or self.connection_cancelled:
                    raise ValueError("Pairing cancelled.")
                if self.hardware is None:
                    self.simulator_positions = dict(self.positions)
                self.prepare_hardware(sink, measured, name)
                sink = None
                self.device_error = None
                self.barrier = self.generation = self._next_generation()
                self._clear("waiting")
                self.control_revision += 1
        except (OSError, ValueError) as exc:
            with self.lock:
                if not self.connection_cancelled:
                    self.profile_error = str(exc)
            raise ValueError(str(exc)) from exc
        finally:
            try:
                if sink:
                    sink.close()
                if owner:
                    owner.close()
            finally:
                self.connection_done.set()
        return self.state()

    def change_connection(self, data):
        if data == {"action": "disconnect"}:
            with self.lock:
                self.cancel_connection()
                self.release_standby()
                self.device_profile = self.profile_error = None
                if self.hardware is not None:
                    self.close_hardware()
                    self.hardware = self.device_error = None
                    self.positions = dict(self.simulator_positions)
                    self.measurement = self.simulator_measurement
                    self.measurement.active = False
                    self.measurement.last_line = None
                    self.measurement.select(self.measurement.axis, self.positions)
                    self.last_step_ms = round(FRAME_S * 1000)
                    self.align_engine()
                return self.state()
        if data.keys() != {"action", "port", "mm_total"} or data["action"] != "connect":
            raise ValueError("Expected connect with a port and measured L0 travel, or disconnect.")
        port, travel = data["port"], data["mm_total"]
        if not isinstance(port, str) or not port.strip() or len(port) > 256:
            raise ValueError("Choose a serial port or Auto detect.")
        if type(travel) not in (int, float) or not math.isfinite(travel) or travel <= 0:
            raise ValueError("Measured full L0 travel must be positive.")
        with self.lock:
            if self.closing:
                raise ValueError("The preview is closing.")
            if not self.connection_done.is_set() or not self.usb_done.is_set():
                raise ValueError("A connection is already being checked.")
            if self.hardware and self.hardware.active:
                raise ValueError("Disconnect the current device before connecting another.")
            if self.standby and not matches_port(port, self.standby.port):
                raise ValueError("Release the read-only USB port before switching devices.")
            self.connection_cancelled = False
            self.connection_done.clear()
        sink = None
        try:
            settings = serial_settings(self.hardware_settings, port)
            measurement = Measurement(settings)
            saved = settings and settings.is_file()
            limits = measurement.limits if saved else None
            try:
                with self.lock:
                    if self.connection_cancelled:
                        raise ValueError("Connection cancelled.")
                    if self.standby:
                        sink = self.standby.transfer(travel, limits)
                        self.standby = self.usb_check = None
                if sink is None:
                    sink = HardwareSink.open(port.strip(), travel, limits=limits)
            except OSError as exc:
                raise ValueError(str(exc) or "Could not open the serial port.") from exc
            with self.lock:
                if self.connection_cancelled:
                    raise ValueError("Connection cancelled.")
                if self.hardware is None:
                    self.simulator_positions = dict(self.positions)
                self.prepare_hardware(sink, measurement)
                sink = None
                self.device_error = None
                self.barrier = self.generation = self._next_generation()
                self._clear("measuring")
                self.control_revision += 1
        finally:
            try:
                if sink is not None:
                    sink.close()
            finally:
                self.connection_done.set()
        return self.state()

    def cancel_connection(self):
        if not self.usb_done.is_set():
            self.usb_cancelled = True
        if not self.connection_done.is_set():
            self.connection_cancelled = True

    def shutdown_hardware(self):
        with self.lock:
            if not self.closing:
                self.closing = True
                self.cancel_connection()
                self.release_standby()
                if self.hardware and self.hardware.active:
                    self.close_hardware()

    def restore_idle(self, snapshot):
        """Keep an open browser and its held pose across a host update."""
        self.positions = {axis: coordinate(snapshot["positions"][axis]) for axis in AXES}
        self.mode, self.l0_only = snapshot["mode"], snapshot["l0_only"]
        self.frames, self.revision = snapshot["frames"], snapshot["revision"] + 1
        self.phase = snapshot["phase"]
        self.barrier = self.generation = self._next_generation()
        self.sealed = True
        if snapshot.get("current_segment") is not None:
            self.segments = [validate_segment(snapshot["current_segment"])]
            self.index = 0
        self.align_engine()

    def _clear(self, phase):
        self.queue.clear()
        self.segments = []
        self.cycle = None
        self.stream_id = self.index = self.started = self.last_tick = None
        self.accepted_at = self.first_frame_at = None
        self.last_patch = None
        self.manual_target = None
        self.cycle_target = None
        self.sealed = True
        self.phase = phase
        self.revision += 1

    def _next_generation(self):
        return max(self.barrier+1, self.generation+1, time.time_ns()//1_000_000)

    def configure(self, fields):
        if not fields or set(fields) - {"mode", "l0_only", "generation"}:
            raise ValueError("Unknown preview setting")
        mode = fields.get("mode", self.mode)
        single = fields.get("l0_only", self.l0_only)
        if mode not in ("semantic", "free") or type(single) is not bool:
            raise ValueError("Invalid preview setting")
        stamp = fields.get("generation")
        if stamp is not None and generation(stamp) < max(self.barrier, self.generation):
            raise ValueError("This setting has been superseded")
        if (mode, single) == (self.mode, self.l0_only):
            return
        if single != self.l0_only:
            self.cycle_target = None
        self.mode, self.l0_only = mode, single
        if single and self.measurement.active and self.measurement.axis != "L0":
            self.measurement.select("L0", self.positions)
            self.measurement.last_line = None
            self.manual_target = None
        # A deliberate setting change seals additions from the old planner.
        self.barrier = self._next_generation() if stamp is None else stamp
        self.sealed = True
        self.revision += 1

    def set_measurement_limits(self, axis, low, high):
        if not self.hardware:
            self.measurement.set_limits(axis, low, high)
            return
        m = self.measurement
        previous = dict(m.limits)
        previous_value = m.value
        limits = dict(previous)
        limits[axis] = (coordinate(low), coordinate(high))
        self.hardware.set_ranges(limits)
        try:
            m.limits = dict(self.hardware.ranges)
            m.select(m.axis, self.positions)
            m.save()
        except Exception:
            self.hardware.set_ranges(previous)
            m.limits = previous
            m.value = previous_value
            raise
        self.manual_target = None
        self.align_engine()

    def measure(self, data):
        m = self.measurement
        op = data.get("action")
        if self.device_profile and op == "enter" and not self.hardware.ready:
            if not m.active:
                self.hardware.begin_center()
                self.barrier = self.generation = self._next_generation()
                self._clear("measuring")
                m.active = True
                m.select("L0" if self.l0_only else m.axis, self.positions)
            return
        if self.hardware and op == "center_all":
            if not m.active:
                raise ValueError("请先进入测量模式。")
            if self.hardware.centering:
                raise ValueError("Centering is already running.")
            self.hardware.begin_center()
            self.barrier = self.generation = self._next_generation()
            self._clear("measuring")
            return
        if self.hardware and (not self.hardware.ready or self.hardware.centering):
            if op == "enter" and m.active:
                return
            raise ValueError("Complete hardware centering before measuring or starting motion.")
        if op in ("enter", "exit"):
            enter = op == "enter"
            if m.active == enter:
                return
            self.barrier = self.generation = self._next_generation()
            self._clear("measuring" if enter else "holding")
            m.active, m.last_line = enter, None
            if enter:
                m.select("L0" if self.l0_only else m.axis, self.positions)
            else:
                self.align_engine()
                m.save()
            return
        if not m.active:
            raise ValueError("请先进入测量模式。")
        axis = data.get("axis", m.axis)
        if axis not in AXES:
            raise ValueError("无效的测量轴。")
        if op == "limits":
            self.set_measurement_limits(axis, data.get("low"), data.get("high"))
        elif op == "live":
            if type(data.get("value")) is not bool:
                raise ValueError("滑动即发送须选开或关。")
            m.live = data["value"]
            if not m.live:
                self.manual_target = None
            m.save()
        elif self.l0_only and axis != "L0":
            raise ValueError("目前只使用 L0。")
        elif op == "axis":
            m.select(axis, self.positions)
            self.manual_target = None
        elif axis != m.axis:
            raise ValueError("测量轴已切换，请重试。")
        elif op in ("lower", "upper", "position", "send", "center"):
            center = round(sum(m.limits[axis]) / 2) if self.hardware else 5000
            pos = center if op == "center" else coordinate(data.get("value", m.value))
            if self.hardware:
                targets = dict(self.positions)
                targets[axis] = pos
                held = axis == "L0"
                targets = self.hardware.constrain_target(targets, l0_only=held)
                pos = targets[axis]
            else:
                m.value = pos
            if op in ("lower", "upper"):
                low, high = m.limits[axis]
                self.set_measurement_limits(axis, pos if op == "lower" else low,
                                            pos if op == "upper" else high)
            elif self.hardware and (m.live or op in ("send", "center")):
                m.value = pos
                self.manual_target = (targets, held)
            elif m.live or op in ("send", "center"):
                m.value = pos
                self.positions[axis] = pos
                self.last_step_ms = 80
                m.last_line = f"{axis}{pos:04d}I80\n"
                self.frames += 1
            else:
                m.value = pos
        else:
            raise ValueError("未知的测量操作。")
        self.revision += 1

    def add(self, data):
        if (not {"seq", "segment", "stream_id"} <= data.keys()
                or data.keys() - {"seq", "segment", "stream_id", "generation"}):
            raise ValueError("Expected stream_id, seq and a complete segment")
        sid, seq = data["stream_id"], data["seq"]
        if (not isinstance(sid, str) or not 0 < len(sid) <= 150
                or type(seq) is not int or not 0 <= seq < MAX_SEGMENTS):
            raise ValueError("Invalid stream or sequence")
        item = validate_segment(data["segment"])
        if self.cycle and sid == self.stream_id:
            raise ValueError("Cannot add a timed segment to cyclic playback")
        if sid != self.stream_id:
            stamp = generation(data.get("generation"))
            if seq != 0 or stamp <= self.generation or stamp < self.barrier:
                raise ValueError("Obsolete stream or missing first segment")
            self._clear("playing")
            self.stream_id, self.generation = sid, stamp
            self.sealed = False
            self.accepted_at = time.time()
        elif "generation" in data and generation(data["generation"]) != self.generation:
            raise ValueError("Stream generation mismatch")
        if seq < len(self.segments) and self.segments[seq] == item:
            return
        if self.sealed or seq != len(self.segments):
            raise ValueError("Closed stream or unexpected sequence")
        self.segments.append(item)
        self.queue.append(seq)
        self.revision += 1

    def start_cycle(self, data):
        if data.keys() - {"preserve_modules"} != {"generation", "stream_id", "tracks"}:
            raise ValueError("A cycle needs generation, stream_id and tracks")
        stamp, sid = generation(data["generation"]), data["stream_id"]
        if not isinstance(sid, str) or not 0 < len(sid) <= 150:
            raise ValueError("Invalid cycle stream ID")
        preserve = data.get("preserve_modules", [])
        if not isinstance(preserve, list):
            raise ValueError("preserve_modules must be a list")
        program = Cycle(data["tracks"], preserve)
        if sid == self.stream_id:
            if self.cycle and stamp == self.generation and program.initial == self.cycle.initial:
                return
            raise ValueError("Cannot replace an existing stream under the same ID")
        if stamp <= self.generation or stamp < self.barrier:
            raise ValueError("Obsolete cycle generation")
        if self.cycle and preserve:
            program.preserve_from(self.cycle, preserve)
        last_tick = self.last_tick if program.inherited else None
        self._clear("playing")
        self.last_tick = last_tick
        self.stream_id, self.generation, self.cycle = sid, stamp, program
        self.sealed = False
        self.accepted_at = time.time()

    def append_preset(self, data):
        if data.keys() != {"generation", "stream_id", "module", "index", "preset"}:
            raise ValueError("Invalid cycle append record")
        if (self.cycle is None or data["stream_id"] != self.stream_id
                or generation(data["generation"]) != self.generation
                or self.generation < self.barrier):
            raise ValueError("Obsolete cycle")
        name, index, preset = data["module"], data["index"], data["preset"]
        if self.sealed or (isinstance(name, str) and name in self.cycle.inherited):
            # Retransmissions may match but never extend a closed or inherited track.
            if (name not in self.cycle.tracks or type(index) is not int
                    or not 0 <= index < len(self.cycle.tracks[name])):
                raise ValueError("Cycle track is sealed or inherited")
        if self.cycle.append(name, index, preset):
            self.revision += 1

    def patch_cycle(self, data):
        if data.keys() != {"generation", "edits"} or self.cycle is None:
            raise ValueError("A cycle patch needs an active cycle, generation and edits")
        stamp = generation(data["generation"])
        if stamp < max(self.generation, self.barrier):
            raise ValueError("Obsolete cycle patch")
        signature = json.dumps(data["edits"], sort_keys=True, allow_nan=False)
        if stamp == self.generation:
            if signature == self.last_patch:
                return
            raise ValueError("Cycle patch generation already used")
        self.cycle.patch(data["edits"])
        self.cycle_target = None
        self.last_patch = signature
        self.generation, self.sealed = stamp, True
        self.accepted_at, self.first_frame_at = time.time(), None
        self.revision += 1

    def submit_program(self, action, data):
        """Validate and commit an agent's complete decision under the player lock."""
        if data.get("ticket") != self.ticket():
            raise ValueError("Stale or missing ticket. Read status and reassess the request.")
        if not self.connection_done.is_set() or self.closing:
            raise ValueError("The device connection is changing.")
        stamp = self._next_generation()
        if action == "edit":
            if data.keys() != {"ticket", "edits"}:
                raise ValueError("edit expects ticket and edits.")
            self.patch_cycle(dict(generation=stamp, edits=data["edits"]))
            return
        if data.keys() != {"ticket", *MODULES}:
            raise ValueError("play expects ticket, l0, move, tilt and twist.")
        # With one unchanging preset, residence time never resets its clock.
        tracks = {name: ([dict(duration_s=1, settings=data[name])]
                         if isinstance(data[name], dict) else data[name])
                  for name in MODULES}
        self.start_cycle(dict(stream_id=secrets.token_hex(10), generation=stamp,
                              tracks=tracks))
        self.sealed = True

    def command(self, action, data):
        if not isinstance(data, dict):
            raise ValueError("A JSON object is required")
        if action == "connection":
            return self.change_connection(data)
        if action == "thinking":
            if data.keys() != {"enabled"} or type(data["enabled"]) is not bool:
                raise ValueError("Invalid thinking setting")
            write_thinking(self.session, data["enabled"])
            return self.state()
        with self.lock:
            if not self.connection_done.is_set() and action not in ("stop", "config"):
                raise ValueError("The device connection is changing.")
            if self.profile_error and action not in ("stop", "config"):
                raise ValueError("Pairing failed. Retry or disconnect to use the simulator.")
            if self.hardware and not self.hardware.active and action not in ("stop", "config"):
                raise ValueError("Hardware connection closed. Reconnect in the device panel.")
            if (self.hardware and not self.hardware.ready and not self.device_profile
                    and action not in ("stop", "measure", "config")):
                raise ValueError("Complete hardware centering before measuring or starting motion.")
            expected = data.get("expected_controls")
            if "expected_controls" in data:
                if type(expected) is not int or expected != self.control_revision:
                    raise ValueError("预览选项已变更，本轮编排已取消。")
                data = {k: v for k, v in data.items() if k != "expected_controls"}
            old_controls = (self.mode, self.l0_only, self.measurement.active)
            if action == "measure":
                self.measure(data)
            elif self.measurement.active and (action in ("demo", "play", "edit", "segment", "seal",
                                                         "cycle", "cycle_append", "cycle_patch")
                                              or "generation" in data):
                raise ValueError("测量模式中，自动编排已暂停。")
            elif action == "config":
                self.configure(data)
            elif action in ("play", "edit"):
                self.submit_program(action, data)
            elif action == "segment":
                self.add(data)
            elif action == "cycle":
                self.start_cycle(data)
            elif action == "cycle_append":
                self.append_preset(data)
            elif action == "cycle_patch":
                self.patch_cycle(data)
            elif action == "seal":
                if not self.stream_id or data.get("stream_id") != self.stream_id:
                    raise ValueError("Obsolete stream")
                self.sealed = True
            elif action == "stop":
                if ("generation" in data and
                        generation(data["generation"]) < max(self.barrier, self.generation)):
                    raise ValueError("This stop has been superseded")
                self.cancel_connection()
                self.barrier = self.generation = self._next_generation()
                if self.hardware and self.hardware.centering:
                    try:
                        self.hardware.cancel_center()
                        if self.device_profile:
                            self.measurement.active = False
                    except Exception as exc:
                        self.close_hardware(error=exc)
                self._clear("measuring" if self.measurement.active else "stopped")
                if self.hardware and self.hardware.ready:
                    self.align_engine()
            elif action == "demo":
                if self.device_profile:
                    raise ValueError("Select a program explicitly for a paired controller.")
                sid = secrets.token_hex(10)
                stamp = self._next_generation()
                self.barrier = stamp
                self.start_cycle(dict(stream_id=sid, generation=stamp, tracks=demo_tracks()))
                self.sealed = True
            else:
                raise ValueError("Unknown action")
            if (self.device_profile and action in ("play", "cycle", "segment")
                    and not self.hardware.ready and not self.hardware.centering):
                try:
                    self.hardware.begin_center()
                except (OSError, ValueError) as exc:
                    self.close_hardware(error=exc)
                    raise
            if expected is None and (old_controls != (self.mode, self.l0_only, self.measurement.active)
                                     or action in ("demo", "stop")
                                     or action == "measure" and data.get("action") == "center_all"):
                self.control_revision += 1
            return self.state()

    def write_hardware(self, targets, l0_only=False, preview_interval=None):
        """Advance only the commanded positions confirmed by the serial sink."""
        try:
            if preview_interval is None:
                positions, interval = self.hardware.send(targets, l0_only=l0_only)
            else:
                positions, interval = self.hardware.send(
                    targets, l0_only=l0_only, preview_interval=preview_interval)
        except Exception as exc:
            self.close_hardware(error=exc)
            return False
        if interval is None:
            return False
        self.positions = positions
        self.last_step_ms = interval
        self.frames += 1
        return True

    def close_hardware(self, error=None):
        """Release the port and invalidate writes from any previous program."""
        with self.lock:
            if not self.hardware:
                return
            if error is not None:
                self.device_error = str(error) or type(error).__name__
            try:
                if self.hardware.centering:
                    self.hardware.cancel_center()
            except Exception as exc:
                self.device_error = str(exc) or type(exc).__name__
            try:
                self.hardware.close()
            except Exception as exc:
                self.device_error = str(exc) or type(exc).__name__
            self.barrier = self.generation = self._next_generation()
            self.measurement.active = False
            self._clear("stopped")
            self.control_revision += 1

    def tick_centering(self):
        try:
            positions, interval = self.hardware.advance_center()
        except Exception as exc:
            self.close_hardware(error=exc)
            return
        self.positions = positions
        if interval is not None:
            self.last_step_ms = interval
            self.frames += 1
        if self.hardware.ready:
            self.measurement.select(self.measurement.axis, self.positions)
            if self.hardware.firmware_timed:
                self.engine = Engine()
            else:
                self.align_engine()
            self.measurement.save()
            self.revision += 1

    def tick(self, now):
        with self.lock:
            if self.standby and now >= self.next_usb_poll:
                self.next_usb_poll = now + 1
                if not self.standby.online():
                    self.release_standby(lost=True)
            if self.hardware and not self.hardware.active:
                return
            if self.hardware and (now >= self.next_usb_poll or self.hardware.centering):
                self.next_usb_poll = now + 1
                try:
                    self.hardware.verify_online()
                except OSError as exc:
                    self.close_hardware(error=exc)
                    return
            if self.hardware and self.hardware.centering:
                self.tick_centering()
                return
            if self.hardware and not self.hardware.ready:
                return
            if self.measurement.active:
                if self.hardware and self.manual_target is not None:
                    targets, l0_only = self.manual_target
                    self.write_hardware(targets, l0_only)
                    if self.positions == targets:
                        self.manual_target = None
                return
            if self.cycle:
                if self.hardware and not self.hardware.firmware_timed:
                    # Sample the same 25 ms trajectory as the simulator. When a
                    # waypoint needs several bounded writes, finish that waypoint
                    # before advancing any of the four module clocks.
                    if self.hardware.clock() < self.hardware.next_frame:
                        return
                    if self.cycle_target is not None:
                        self.write_hardware(self.cycle_target, self.l0_only)
                        if self.positions == self.cycle_target:
                            self.cycle_target = None
                        return
                    if self.last_tick is not None:
                        now = self.last_tick + FRAME_S
                if self.cycle.advance(now, self.l0_only):
                    self.revision += 1
                segment = self.cycle.current()
            else:
                if (self.started is not None
                        and now-self.started >= self.segments[self.index]["duration_s"]):
                    self.started = None
                    self.phase = "holding"
                if self.started is None:
                    if not self.queue:
                        self.last_tick = None
                        return
                    self.index = self.queue.popleft()
                    self.phase, self.started = "playing", now
                    self.revision += 1
                segment = self.segments[self.index]
            dt = FRAME_S if self.last_tick is None else min(0.1, now-self.last_tick)
            self.last_tick = now
            targets = self.engine.step(segment, dt, l0_only=self.l0_only)
            if self.hardware:
                mapped = {axis: self.measurement.mapped(axis, targets[axis]) for axis in AXES}
                if self.cycle and not self.hardware.firmware_timed:
                    mapped = self.hardware.constrain_target(mapped, self.l0_only)
                interval = max(1, round(dt*1000)) if self.hardware.firmware_timed else None
                if not self.write_hardware(mapped, self.l0_only, interval):
                    return
                if self.cycle and not self.hardware.firmware_timed and self.positions != mapped:
                    self.cycle_target = mapped
            else:
                for axis in (("L0",) if self.l0_only else AXES):
                    self.positions[axis] = self.measurement.mapped(axis, targets[axis])
                self.last_step_ms = max(1, round(dt*1000))
                self.frames += 1
            if self.first_frame_at is None:
                self.first_frame_at = time.time()


def _installation_id(package):
    path = os.path.normcase(str(package))
    return "panel-" + hashlib.sha256(path.encode()).hexdigest()[:24]


def installed_session():
    """Share one default only for OpenBot's two copies in the same workspace."""
    package = Path(__file__).resolve().parents[1]
    workspace = package.parent.parent.parent
    primary = workspace / ".agents" / "skills" / "osr-motion-lab"
    mirror = workspace / ".claude" / "skills" / "osr-motion-lab"
    if (package not in (primary, mirror) or not (workspace / ".openbot").is_dir()
            or not all(root.resolve() == root and (root / "SKILL.md").is_file()
                       and (root / "src" / "lab.py").is_file()
                       for root in (primary, mirror))):
        return _installation_id(package)

    canonical, legacy = _installation_id(primary), _installation_id(mirror)
    # An older release may still own a device under the mirror's previous ID.
    # Require an explicit choice instead of redirecting commands to another host.
    if running(session_dir(legacy, create=False) / "preview.json", legacy):
        raise ValueError("An older .claude panel is still running in this OpenBot "
                         f"workspace. Use --session {legacy} for that panel or "
                         f"--session {canonical} for .agents.")
    return canonical


def session_dir(session, *, create=True):
    if not session or len(session) > 256:
        raise ValueError("Invalid session ID")
    base = Path(os.environ.get("LOCALAPPDATA") or Path.home()/".cache")
    path = base / "osr-motion-lab" / hashlib.sha256(session.encode()).hexdigest()[:32]
    if create:
        path.mkdir(mode=0o700, parents=True, exist_ok=True)
    return path


@contextmanager
def launch_lock(path):
    with path.open("a+b") as handle:
        if os.name == "nt":
            import msvcrt
            if not handle.tell():
                handle.write(b"0")
                handle.flush()
            handle.seek(0)
            msvcrt.locking(handle.fileno(), msvcrt.LK_LOCK, 1)
        else:
            import fcntl
            fcntl.flock(handle, fcntl.LOCK_EX)
        try:
            yield
        finally:
            if os.name == "nt":
                handle.seek(0)
                msvcrt.locking(handle.fileno(), msvcrt.LK_UNLCK, 1)
            else:
                fcntl.flock(handle, fcntl.LOCK_UN)


class PreviewServer(ThreadingHTTPServer):
    """Bind to the numeric loopback address without a reverse DNS lookup."""

    def server_bind(self):
        TCPServer.server_bind(self)
        self.server_name, self.server_port = self.server_address[:2]


class PreviewHandler(SimpleHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    timeout = 15

    def __init__(self, *args, **kwargs):
        super().__init__(*args, directory=str(WEB), **kwargs)

    def handle(self):
        try:
            super().handle()
        except (BrokenPipeError, ConnectionAbortedError, ConnectionResetError):
            # Reloading or closing a tab may drop a polling socket mid-request.
            pass

    def log_message(self, *args):
        pass

    def send_json(self, data, status=200):
        raw = json.dumps(data, allow_nan=False).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Cache-Control", "no-store")
        self.send_header("Content-Length", str(len(raw)))
        if self.close_connection:
            self.send_header("Connection", "close")
        self.end_headers()
        self.wfile.write(raw)

    def reject_with_body(self, code, message=None):
        """Drain short rejected requests before Windows closes the socket."""
        self.close_connection = True
        lengths = self.headers.get_all("Content-Length", [])
        if ("Transfer-Encoding" not in self.headers and len(lengths) == 1
                and len(lengths[0]) <= 5 and lengths[0].isdecimal()):
            self.connection.settimeout(.25)
            try:
                self.rfile.read(min(int(lengths[0]), 8192))
            except OSError:
                pass
        self.send_error(code, message)

    def valid_host(self):
        if self.headers.get("Host") != self.server.authority:
            self.reject_with_body(403)
            return False
        return True

    def valid_read(self):
        if not self.valid_host():
            return False
        lengths = self.headers.get_all("Content-Length", [])
        if "Transfer-Encoding" in self.headers or lengths not in ([], ["0"]):
            self.reject_with_body(400, "Preview reads must not include a request body")
            return False
        return True

    def do_HEAD(self):
        if self.valid_read():
            super().do_HEAD()

    def do_GET(self):
        if not self.valid_read():
            return
        location = urlsplit(self.path)
        path = location.path
        if path == "/api/state":
            detailed = parse_qs(location.query).get("tracks") == ["1"]
            player = self.server.playback
            presence = player.panels.update(self.headers.get("X-OSR-Panel"))
            state = player.state(include_tracks=detailed)
            state["panel_open"] = presence["panel_open"]
            self.send_json(state)
        elif path == "/api/ping":
            self.send_json({"session": self.server.playback.session, "version": HOST_VERSION})
        elif path == "/api/ports":
            try:
                inventory = serial_ports()
            except (ValueError, OSError) as exc:
                self.send_json({"error": str(exc)}, 503)
            else:
                self.send_json(inventory)
        else:
            super().do_GET()

    def do_POST(self):
        # A rejected command can leave its body unread. Only reuse read sockets.
        self.close_connection = True
        if not self.valid_host():
            return
        api = urlsplit(self.path).path
        origin, key = self.headers.get("Origin"), self.headers.get("X-Preview-Key", "")
        trusted = secrets.compare_digest(key, self.server.key)
        if (not trusted and origin != self.server.origin) or not api.startswith("/api/"):
            self.reject_with_body(403)
            return
        action = api[5:]
        if self.headers.get_content_type() != "application/json":
            self.reject_with_body(415)
            return
        closing = action == "close" and trusted
        try:
            lengths = self.headers.get_all("Content-Length", [])
            if "Transfer-Encoding" in self.headers or len(lengths) != 1:
                raise ValueError("Invalid request size")
            size = int(lengths[0])
            if not 0 <= size <= MAX_COMMAND_BYTES:
                raise ValueError("Invalid request size")
            # Drain the bounded body before closing so the local browser
            # receives a rejection instead of a reset on Windows.
            body = self.rfile.read(size)
            private = ("panel-claim", "panel-failed", "check-usb", "attach-usb", "pair")
            if action in private and not trusted:
                self.send_error(403)
                return
            payload = json.loads(body)
            if action == "panel-closed":
                result = self.server.playback.panels.update(payload["panel_id"], closed=True)
            elif action == "panel-claim":
                result = self.server.playback.panels.update(claim=True)
            elif action == "panel-failed":
                result = self.server.playback.panels.update(failed=True)
            elif action == "pair":
                result = self.server.playback.pair(payload["profile"])
            elif action in ("check-usb", "attach-usb"):
                result = self.server.playback.check_usb(
                    payload["selector"], retain=action == "attach-usb")
            elif closing:
                self.server.playback.shutdown_hardware()
                result = {"active": False}
            else:
                result = self.server.playback.command(action, payload)
        except (ValueError, TypeError, KeyError, OverflowError) as exc:
            self.send_json({"error": str(exc)}, 400)
        except OSError:
            self.send_json({"error": "Could not update preview settings."}, 500)
        else:
            try:
                self.send_json(result)
            finally:
                if closing:
                    threading.Thread(target=self.server.shutdown, daemon=True).start()


def serve(session, descriptor, hardware=None, *, port=0):
    handoff = json.loads(os.environ.pop("OSR_LAB_IDLE_HANDOFF", "null"))
    port = handoff["port"] if handoff else port
    server = PreviewServer(("127.0.0.1", port), PreviewHandler)
    server.daemon_threads = True
    server.authority = "127.0.0.1:" + str(server.server_port)
    server.origin = "http://" + server.authority
    server.key = secrets.token_hex(24)
    halt = threading.Event()
    worker = meta = None
    sink = None

    def animate():
        delay = FRAME_S
        while not halt.wait(delay):
            delay = FRAME_S
            with server.playback.lock:
                try:
                    server.playback.tick(time.monotonic())
                    sink = server.playback.hardware
                    if sink and sink.ready and server.playback.cycle:
                        # A full serial packet takes longer than one scheduler
                        # tick. Wake when it clears, not a whole tick later.
                        delay = min(2 * FRAME_S, max(FRAME_S, sink.next_frame - sink.clock()))
                except Exception as exc:
                    if not server.playback.hardware:
                        raise
                    server.playback.close_hardware(error=exc)
    try:
        settings = descriptor.with_name("measurement.json")
        hardware_settings = descriptor.with_name("hardware-measurement.json")
        if hardware:
            saved = serial_settings(hardware_settings, hardware["port"])
            limits = Measurement(saved).limits if saved.is_file() else None
            sink = HardwareSink.open(**hardware, limits=limits)
        server.playback = Playback(session, settings, sink, hardware_settings=hardware_settings)
        if handoff:
            server.playback.restore_idle(handoff["snapshot"])
        meta = dict(url=server.origin, key=server.key, session=session)
        tmp = descriptor.with_suffix(".tmp")
        tmp.write_text(json.dumps(meta), encoding="utf-8")
        tmp.replace(descriptor)
        worker = threading.Thread(target=animate, daemon=True)
        worker.start()
        server.serve_forever(poll_interval=0.1)
    finally:
        halt.set()
        if worker:
            worker.join()
        try:
            if hasattr(server, "playback"):
                server.playback.shutdown_hardware()
                server.playback.connection_done.wait()
                server.playback.usb_done.wait()
            elif sink:
                sink.close()
        finally:
            server.server_close()
            if meta and read_descriptor(descriptor) == meta:
                descriptor.unlink(missing_ok=True)


def read_descriptor(path):
    # Windows may briefly deny reads as the new host publishes preview.json.
    # A busy descriptor must never be interpreted as a missing session.
    for attempt in range(5):
        try:
            return json.loads(path.read_text(encoding="utf-8"))
        except (FileNotFoundError, ValueError):
            return None
        except PermissionError:
            if attempt == 4:
                raise
            time.sleep(.025 * (attempt + 1))


def request(meta, action="state", data=None):
    headers = {"X-Preview-Key": meta["key"], "Content-Type": "application/json"}
    req = Request(meta["url"]+"/api/"+action, headers=headers,
                  data=None if data is None else json.dumps(data).encode())
    try:
        # Windows can take just over two seconds to report a refused local
        # connection. Allow that to complete before classifying a ping timeout.
        timeout = {"connection": 12, "check-usb": 12, "attach-usb": 12,
                   "pair": 12, "ping": 3}.get(action, 2)
        with LOOPBACK.open(req, timeout=timeout) as reply:
            result = json.load(reply)
    except HTTPError as exc:
        message = exc.read().decode(errors="replace")
        try:
            message = json.loads(message)["error"]
        except (TypeError, KeyError, ValueError):
            pass
        raise ValueError(str(message)[:400]) from exc
    result["url"] = meta["url"] + "/"
    return result


def running(descriptor, session):
    """Only allow a replacement when the previous panel is absent or stale."""
    for attempt in range(2):
        meta = read_descriptor(descriptor)
        if (not isinstance(meta, dict) or meta.get("session") != session
                or not isinstance(meta.get("key"), str)):
            return None
        url = meta.get("url")
        if not isinstance(url, str) or not url.startswith("http://127.0.0.1:"):
            return None
        try:
            port = urlsplit(url).port
        except ValueError:
            return None
        if not port or url != f"http://127.0.0.1:{port}":
            return None
        try:
            reply = request(meta, "ping")
            return meta if reply.get("session") == session else None
        except (OSError, HTTPException, ValueError, TypeError) as exc:
            if isinstance(getattr(exc, "reason", exc), ConnectionRefusedError):
                return None
            # A slow panel may still be playing or holding the serial port.
            # Re-read its descriptor in case a concurrent shutdown finished.
            if attempt:
                raise ValueError("Could not verify the existing Motion Lab panel. "
                                 "Retry in a moment.") from exc
            time.sleep(.1)


def matches_port(requested, connected):
    """Auto selects physical devices. SIM always requires explicit selection."""
    requested, connected = requested.strip().casefold(), connected.casefold()
    return requested == connected or (requested == "auto" and connected != "sim")


def start(session, path, hardware=None):
    descriptor = path / "preview.json"
    with launch_lock(path / "launch.lock"):
        meta = running(descriptor, session)
        prior_url = meta["url"] if meta else None
        env = os.environ.copy()
        if meta:
            meta["reused"] = True
            snapshot = request(meta)
            existing_hardware = snapshot.get("target") == "hardware"
            if hardware and not snapshot.get("device_connected", existing_hardware):
                if hardware["confirmed_center"]:
                    raise ValueError("Use the open preview to connect and center the device, "
                                     "or close it before using --centered on initial startup.")
                if snapshot.get("host_version", 0) >= HOST_VERSION:
                    connect_preview(meta, hardware["port"], hardware["mm_total"])
                    return meta
                raise ValueError("This older preview cannot connect in place. "
                                 "Close it and start Motion Lab again.")
            if existing_hardware:
                if hardware:
                    port = hardware["port"]
                    if not matches_port(port, snapshot["port"]):
                        raise ValueError("Close the current hardware connection before changing ports.")
                    mm_total = hardware["mm_total"]
                    if mm_total is not None and mm_total != snapshot.get("mm_total"):
                        raise ValueError("Close the current hardware connection before changing travel.")
                return meta
            if snapshot.get("host_version", 1) >= HOST_VERSION:
                return meta
            if (snapshot["phase"] == "playing" or snapshot.get("usb_standby")
                    or snapshot.get("measurement", {}).get("active")
                    or snapshot.get("device_connecting")):
                return meta
            env["OSR_LAB_IDLE_HANDOFF"] = json.dumps({
                "port": urlsplit(meta["url"]).port, "snapshot": snapshot,
            })
            request(meta, "close", {})
            for _ in range(50):
                if not descriptor.exists():
                    break
                time.sleep(0.05)
            if descriptor.exists():
                raise ValueError("旧版模拟器仍在退出，请稍后重试。")
        cmd = [sys.executable, "-B", str(Path(__file__).resolve()),
               "--session", session, "serve"]
        if hardware:
            port, mm_total = hardware["port"], hardware["mm_total"]
            if port.casefold() != "sim" and mm_total is None:
                raise ValueError("Measure full L0 travel before connecting hardware.")
            if mm_total is None:
                mm_total = 50.0
            cmd.extend(["--hardware", "--port", port, "--mm-total", str(mm_total)])
            if hardware["confirmed_center"]:
                cmd.append("--centered")
        log = path / "preview.log"
        with log.open("w", encoding="utf-8") as output:
            host = subprocess.Popen(cmd, stdin=subprocess.DEVNULL, stdout=output,
                                    stderr=output, close_fds=True, env=env,
                                    creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
                                    start_new_session=os.name != "nt")
        for _ in range(150 if hardware else 50):
            meta = running(descriptor, session)
            if meta:
                # Replacing an idle host on its previous URL keeps the tab.
                if meta["url"] == prior_url:
                    meta["reused"] = True
                return meta
            if host.poll() is not None:
                break
            time.sleep(0.1)
        if host.poll() is None:
            host.terminate()
            host.wait(timeout=5)
        detail = log.read_text(encoding="utf-8", errors="replace").strip()
        if detail:
            raise ValueError("Preview did not start: " + detail.splitlines()[-1])
        raise ValueError(f"Preview did not start. Details in {log}")


def connect_preview(meta, port, travel):
    current = request(meta)
    if current.get("device_connected"):
        same = matches_port(port, current["port"])
        if same and (travel is None or travel == current["mm_total"]):
            return dict(current, reused=True)
        raise ValueError("Disconnect the current device before changing port or travel.")
    if travel is None:
        if port.casefold() != "sim":
            raise ValueError("Measure full L0 travel before connecting hardware.")
        travel = 50.0
    return request(meta, "connection", dict(action="connect", port=port, mm_total=travel))


def probe_session(meta, port):
    if meta:
        current = request(meta)
        if current.get("device_connecting"):
            raise ValueError("A connection is already being checked.")
        if current.get("usb_standby"):
            info = current["usb_standby"]
            if not matches_port(port, info["port"]):
                raise ValueError("This preview is already connected to a different device.")
            return dict(**info, source="standby", device_connected=True, url=current["url"])
        if current.get("device_connected"):
            if not matches_port(port, current["port"]):
                raise ValueError("This preview is already connected to a different device.")
            return dict(port=current["port"], firmware=current["firmware"],
                        device_ranges=current["device_ranges"], device_connected=True,
                        source="session", url=current["url"])
    return probe_device(port)


def open_panel(url):
    """Report whether the OS accepted the request. Keep the URL on failure."""
    try:
        return bool(webbrowser.open(url))
    except (OSError, webbrowser.Error):
        return False


def verify_panel(url):
    """Check the page and all startup assets without opening a serial port."""
    assets = ("app.css", "ui-strings.js", "runtime-strings.js", "locale.js",
              "vendor/osr-emulator.js", "app.js")
    with LOOPBACK.open(url, timeout=3) as page:
        if b'id="viewport"' not in page.read():
            raise ValueError("The Motion Lab page is missing. Extract the full skill.")
    for name in assets:
        with LOOPBACK.open(Request(url + name, method="HEAD"), timeout=3) as reply:
            if not int(reply.headers.get("Content-Length", "0")):
                raise ValueError(f"Empty web asset: {name}")


def read_payload(value):
    if value == "-":
        raw = sys.stdin.buffer.read(MAX_COMMAND_BYTES + 1)
        if len(raw) > MAX_COMMAND_BYTES:
            raise ValueError("The JSON command exceeds the size limit.")
        value = raw.decode("utf-8-sig")
    return json.loads(value)


def panel_summary(state):
    """A fresh, small response for a link-only request, without program data."""
    if not state.get("active"):
        return {"active": False}
    fields = ("url", "active", "panel_ready", "panel_open", "panel_error",
              "browser_opened", "reused", "mode", "phase", "cycling", "l0_only", "frames",
              "profile_error")
    summary = {key: state[key] for key in fields if key in state}
    if state.get("device_profile"):
        summary["profile_measured"] = bool(state.get("profile_measured"))
        for key in ("device_profile", "device_armed", "device_centering", "device_ready",
                    "profile_full_range", "firmware_timed",
                    "profile_max_offset", "travel_ceiling_mm"):
            summary[key] = state[key]
    summary["target"] = "serial_simulator" if state.get("port") == "SIM" else state["target"]
    if summary["target"] == "simulator":
        summary["simulator_ready"] = state.get("panel_ready", True)
    else:
        summary["port"] = state["port"]
        summary["calibration_complete"] = bool(
            state["device_connected"] and state["device_ready"]
            and not state.get("device_profile") and not state["measurement"]["active"])
        if state.get("device_error"):
            summary["device_error"] = state["device_error"]
    summary["physical_device_connected"] = bool(
        summary["target"] == "hardware" and state.get("device_connected"))
    if state.get("usb_standby"):
        summary["usb_standby"] = state["usb_standby"]
        summary["physical_device_connected"] = True
    if state.get("usb_check"):
        summary["usb_check"] = state["usb_check"]
    return summary


def launch_panel(meta, state, open_browser, selector, *, retain=False, profile=None):
    """Handle a repository link in one local call, without altering playback."""
    state.pop("usb_check", None)
    if not state.get("panel_ready"):
        return state
    if state.get("host_version", 0) < 14:
        # A live legacy host can be controlling a device. Leave it in place.
        if open_browser:
            state["browser_opened"] = open_panel(state["url"])
        if selector:
            state["usb_check"] = dict(status="skipped", reason="older_host")
        if profile:
            state["profile_error"] = "This active panel predates USB profiles."
        return state
    claimed = open_browser is None and not state["panel_open"]
    if claimed:
        open_browser = request(meta, "panel-claim", {})["launch_browser"]
    if open_browser:
        state["browser_opened"] = open_panel(state["url"])
        if claimed and not state["browser_opened"]:
            request(meta, "panel-failed", {})
    pairing_error = None
    if profile:
        if state["host_version"] < 16:
            pairing_error = "This active panel predates USB profiles."
        else:
            try:
                request(meta, "pair", {"profile": profile})
            except (OSError, ValueError, HTTPException) as exc:
                pairing_error = str(exc)
    elif selector and retain and state.get("host_version", 0) < 15:
        check = dict(status="skipped", reason="older_host")
    elif selector:
        try:
            action = "attach-usb" if retain else "check-usb"
            check = request(meta, action, {"selector": selector})
            check.pop("url", None)
        except (OSError, ValueError, HTTPException):
            # USB is optional. The simulator and its live link are still usable.
            check = dict(status="failed", reason="check_incomplete")
    if state.get("browser_opened"):
        deadline = time.monotonic() + 2
        while time.monotonic() < deadline:
            if request(meta)["panel_open"]:
                break
            time.sleep(.1)
    # The user may have changed controls while the browser or USB check started.
    live = request(meta, "state?tracks=1")
    latest = live.pop("usb_check", None)
    if pairing_error:
        live["profile_error"] = pairing_error
    for field in ("panel_ready", "reused", "browser_opened"):
        if field in state:
            live[field] = state[field]
    if selector:
        if check.get("status") == "standby" and not live.get("usb_standby"):
            check = latest or dict(status="skipped", reason="connection_changed")
        live["usb_check"] = check
    return live


def panel_reply(summary, language):
    """Render the launch result without treating a USB probe as a live connection."""
    def text(zh, en):
        return zh if language == "zh-CN" else en

    def code(value):
        clean = " ".join(str(value).split()).replace("`", "'")
        return f"`{clean}`"

    if not summary.get("active") or not summary.get("url"):
        return text("无法确认 Motion Lab 面板状态。", "Motion Lab panel status is unavailable.")
    link = f"[{text('Motion Lab 控制面板', 'Motion Lab panel')}]({summary['url']})"
    if not summary.get("panel_ready"):
        return link + text(" · 面板检查失败", " · Panel check failed")

    target = {
        "simulator": text("模拟器", "Simulator"),
        "serial_simulator": text("模拟串口 SIM", "Serial simulator SIM"),
        "hardware": text("真机输出", "Hardware output"),
    }[summary["target"]]
    scope = text("仅 L0", "L0 only") if summary["l0_only"] else text("六轴", "Six axes")
    phase = {
        "waiting": text("等待指令", "Waiting for input"),
        "playing": (text("循环播放中", "Looping") if summary["cycling"]
                    else text("播放中", "Playing")),
        "measuring": text("测量模式", "Measurement mode"),
        "holding": text("保持当前位置", "Holding position"),
        "stopped": text("已停止", "Stopped"),
    }.get(summary["phase"], text("播放状态未知", "Playback status unknown"))
    # A copied reply should be recognizable as an earlier snapshot.
    stamp = time.strftime("%H:%M:%S")
    snapshot = text(f"{stamp} 采样 · {summary['frames']} 帧",
                    f"Sampled at {stamp} · {summary['frames']} frames")
    parts = [link, snapshot, target, scope, phase]
    if summary.get("profile_error"):
        parts.append(text("配对未完成", "Pairing failed") + " " + code(summary["profile_error"]))
    if summary.get("device_profile"):
        if summary.get("profile_full_range"):
            parts.append(text("测量工作范围", "Measured working range")
                         if summary.get("profile_measured")
                         else text("设备全范围", "Full device range"))
            if summary.get("firmware_timed"):
                parts.append(text("模拟器同步", "Preview timing"))
        else:
            parts.append(text("受限输出", "Bounded output") + f" ±{summary['profile_max_offset']}")
        if summary.get("device_armed"):
            parts.append(text("尚未回中，首次运动前将慢速回中",
                              "Not centered yet. First motion starts with slow centering"))
        if summary.get("device_centering"):
            parts.append(text("正在回中", "Centering"))
    standby = summary.get("usb_standby")
    check = summary.get("usb_check") or {}
    if isinstance(standby, dict):
        parts.append(text("真机已连接（只读，运动输出已锁定）",
                          "Hardware connected (read-only, motion output locked)"))
        parts.extend((code(standby["port"]), code(standby["firmware"]),
                      code(" ".join(standby["axes"]))))
    elif summary.get("physical_device_connected"):
        parts.append(text("真机已连接", "Hardware connected") + " " + code(summary["port"]))
    else:
        parts.append(text("真机未连接", "No active hardware connection"))
        status = check.get("status")
        if (status == "verified" and check.get("port") and check["port"] != "SIM"
                and check.get("firmware") and set(check.get("axes", [])) == set(AXES)):
            parts.extend((code(check["port"]), code(check["firmware"]),
                          text("六轴检查通过，串口已释放", "Six-axis check passed, port released")))
        elif check:
            parts.append({
                "busy": text("USB 串口被占用或拒绝访问", "USB port busy or access denied"),
                "ambiguous": text("匹配到多个 USB 设备", "Multiple USB devices matched"),
                "unavailable": (text("未安装 pyserial", "pyserial is missing")
                                if check.get("reason") == "pyserial_missing"
                                else text("未找到匹配的 USB 设备", "No matching USB device")),
                "skipped": text("已跳过 USB 检查", "USB check skipped"),
            }.get(status, text("USB 检查未通过", "USB check failed")))
    if summary.get("browser_opened") is False:
        parts.append(text("请点击链接打开面板", "Use the link to open the panel"))
    return " · ".join(parts)


def cue(args):
    """Encode agent-selected constant values into the normal play/edit protocol."""
    complete = all(getattr(args, name) is not None for name in MODULES)
    modules = {}
    if args.l0:
        modules["l0"] = dict(zip(("low", "high", "up_hz", "down_hz", "accel", "decel"),
                                  args.l0))
    for name in ("move", "tilt", "twist"):
        values = getattr(args, name)
        if not values:
            continue
        speed = values[-1]
        fields = (dict(amp=values[0]) if name == "twist"
                  else dict(x=values[0], y=values[1]))
        fields.update(hz=abs(speed), dir=-1 if speed < 0 else 1)
        modules[name] = fields
    for name in ("tilt", "twist"):
        link = getattr(args, f"{name}_link", None)
        if complete or link is not None:
            modules.setdefault(name, {})["link"] = link or "independent"
    for name in ("move", "tilt"):
        angle = getattr(args, f"{name}_angle", None)
        if angle is not None:
            modules.setdefault(name, {})["angle_deg"] = angle
    if not modules:
        raise ValueError("Supply module settings for cue.")
    # A patch can touch all four modules without supplying four complete presets.
    if complete:
        return "play", dict(ticket=args.payload, **modules)
    return "edit", dict(ticket=args.payload, edits=modules)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--session",
                        help="Stable chat ID. Defaults to one panel for this installation.")
    actions = ("launch", "start", "status", "config", "measure", "segment", "seal", "cycle",
               "cycle_append", "cycle_patch", "stop", "close", "demo", "thinking", "serve",
               "ports", "probe", "connect", "disconnect", "play", "edit", "cue")
    parser.add_argument("action", nargs="?", default="start", choices=actions)
    parser.add_argument("payload", nargs="?", default="{}",
                        help="JSON object or - to read UTF-8 JSON from stdin.")
    output = parser.add_mutually_exclusive_group()
    output.add_argument("--control", action="store_true",
                        help="Compact current controls and program for a local chat agent.")
    parser.add_argument("--l0", nargs=6, type=float,
                        metavar=("LOW", "HIGH", "UP", "DOWN", "ACCEL", "DECEL"))
    parser.add_argument("--move", nargs=3, type=float, metavar=("X", "Y", "SIGNED_HZ"))
    parser.add_argument("--tilt", nargs=3, type=float, metavar=("X", "Y", "SIGNED_HZ"))
    parser.add_argument("--twist", nargs=2, type=float, metavar=("AMP", "SIGNED_HZ"))
    parser.add_argument("--tilt-link", choices=("independent", "move_reverse"))
    parser.add_argument("--twist-link", choices=("independent", "move_reverse", "tilt_reverse"))
    parser.add_argument("--move-angle", type=float, metavar="DEG")
    parser.add_argument("--tilt-angle", type=float, metavar="DEG")
    output.add_argument("--brief", action="store_true",
                        help="Only show live panel and playback details for launch, start or status.")
    output.add_argument("--reply", choices=("zh-CN", "en"),
                        help="With launch, print a one-line Markdown reply instead of JSON.")
    usb = parser.add_mutually_exclusive_group()
    usb.add_argument("--profile", metavar="NAME",
                     help="With launch, attach a locally paired controller without moving it.")
    usb.add_argument("--check-usb", metavar="VID:PID",
                     help="With launch, check one matching USB controller and release it.")
    usb.add_argument("--attach-usb", metavar="VID:PID",
                     help="With launch, hold a matching controller read-only until calibration.")
    browser = parser.add_mutually_exclusive_group()
    browser.add_argument("--open", action="store_true", dest="open_browser",
                         help="Open the panel in the default browser (default for start).")
    browser.add_argument("--no-open", action="store_false", dest="open_browser",
                         help="Return the panel URL without launching a browser.")
    parser.set_defaults(open_browser=None)
    parser.add_argument("--hardware", action="store_true")
    parser.add_argument("--port")
    parser.add_argument("--mm-total", type=float)
    parser.add_argument("--centered", action="store_true")
    args = parser.parse_args()
    cue_options = (*MODULES, "tilt_link", "twist_link", "move_angle", "tilt_angle")
    if args.action != "cue" and any(getattr(args, k) is not None for k in cue_options):
        parser.error("Module arguments require cue.")
    if args.control and args.action not in ("status", "cue", "stop", "play", "edit"):
        parser.error("--control requires status, cue, play, edit or stop.")
    if args.reply and args.action != "launch":
        parser.error("--reply requires launch.")
    if args.brief and args.action not in ("launch", "start", "status"):
        parser.error("--brief is only available for launch, start and status.")
    selector = args.check_usb if args.check_usb is not None else args.attach_usb
    if args.profile is not None and (args.action != "launch" or not args.profile):
        parser.error("--profile requires launch and a local profile name.")
    if selector is not None:
        if args.action != "launch":
            parser.error("--check-usb and --attach-usb require launch.")
        usb_pair(selector)
    if args.action == "launch" and args.payload != "{}":
        parser.error("launch does not accept motion or configuration data.")
    hardware = None
    if args.hardware:
        if args.action not in ("start", "serve"):
            parser.error("--hardware can only be used to start a preview.")
        port = args.port if args.port is not None else "auto"
        hardware = dict(port=port, mm_total=args.mm_total,
                        confirmed_center=args.centered)
        if args.action == "serve" and port.casefold() == "sim" and hardware["mm_total"] is None:
            hardware["mm_total"] = 50.0
    elif (args.port is not None and args.action not in ("probe", "connect")
          or args.mm_total is not None and args.action != "connect"
          or args.centered):
        parser.error("Invalid connection options for this action.")
    if args.action == "ports":
        print(json.dumps(serial_ports()), flush=True)
        return
    if args.session is None:
        owner = shared_owner()
        if owner:
            if args.profile and args.profile != owner["profile"]:
                parser.error("Use an explicit --session for a different profile.")
            args.session = owner["session"]
            if args.action == "launch" and selector is None:
                args.profile = owner["profile"]
        else:
            args.session = installed_session()
    path = session_dir(args.session)
    descriptor = path / "preview.json"
    if args.action == "serve":
        serve(args.session, descriptor, hardware)
        return
    meta = (start(args.session, path, hardware) if args.action in ("start", "launch")
            else running(descriptor, args.session))
    if args.action == "probe":
        result = probe_session(meta, args.port if args.port is not None else "auto")
    elif not meta:
        if args.action not in ("status", "close", "stop"):
            raise ValueError("Start the motion lab in this conversation first.")
        result = {"active": False}
    elif args.action in ("start", "launch", "status"):
        result = request(meta, "state?tracks=1")
    elif args.action == "connect":
        port = args.port if args.port is not None else "auto"
        result = connect_preview(meta, port, args.mm_total)
    elif args.action == "disconnect":
        result = request(meta, "connection", {"action": "disconnect"})
    elif args.action == "cue":
        result = request(meta, *cue(args))
    else:
        result = request(meta, args.action, read_payload(args.payload))
    if args.action in ("start", "launch"):
        result["reused"] = meta.get("reused", False)
        try:
            verify_panel(result["url"])
            result["panel_ready"] = True
        except (OSError, ValueError, HTTPError) as exc:
            result["panel_ready"] = False
            result["panel_error"] = str(exc)
    launch = args.open_browser
    if args.action == "launch":
        result = launch_panel(meta, result, launch, selector, retain=args.attach_usb is not None,
                              profile=args.profile)
        launch = False
    elif launch is None:
        launch = args.action == "start" and not result["reused"]
    if launch and meta and args.action != "close" and result.get("panel_ready", True):
        result["browser_opened"] = open_panel(meta["url"] + "/")
    if args.control:
        keys = ("active", "target", "port", "device_profile", "device_armed", "device_ready",
                "profile_full_range", "profile_measured", "profile_max_offset", "firmware_timed",
                "device_centering", "device_connected", "device_error", "profile_error",
                "mode", "l0_only", "phase", "cycling", "stream_id", "frames", "ticket",
                "current_segment", "track_lengths")
        controls = {k: result[k] for k in keys if result.get(k) is not None}
        if result.get("active") and args.action == "status":
            controls["axes"] = dict(l0="vertical height, absolute endpoints, center 0.5",
                                    move="horizontal radii X left/right, Y front/back",
                                    tilt="inclination radii X left/right, Y front/back",
                                    twist="rotation")
        controls["measurement_active"] = bool(result.get("measurement", {}).get("active"))
        # Centering also increments frames. Only the playback engine sets this timestamp.
        controls["first_frame_at"] = result.get("first_frame_at")
        print(json.dumps(controls), flush=True)
    elif args.reply:
        if hasattr(sys.stdout, "reconfigure"):
            sys.stdout.reconfigure(encoding="utf-8")
        print(panel_reply(panel_summary(result), args.reply), flush=True)
    else:
        print(json.dumps(panel_summary(result) if args.brief else result), flush=True)


def cli():
    try:
        main()
    except (OSError, ValueError, URLError) as error:
        sys.exit(str(error))


if __name__ == "__main__":
    cli()
