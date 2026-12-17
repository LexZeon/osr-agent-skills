"""Exercise profile transfer and serial limits entirely in memory."""

from collections import deque
from pathlib import Path
import sys
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "src"))
from hardware import AXES, UsbStandby, _axis_ranges
from lab import Playback, demo_tracks
from measurement import Measurement


class FakeUSB:
    port = "FAKE_USB"
    timeout = 0.25
    in_waiting = 0
    is_open = True

    def __init__(self, ranges):
        self.ranges = ranges
        self.responses = deque()
        self.writes = []

    def write(self, data):
        self.writes.append(data)
        if data == b"D2\n":
            for axis, (low, high) in self.ranges.items():
                self.responses.append(f"{axis} {low} {high}\n".encode("ascii"))
            self.responses.append(b"V0 0 9999\n")
        elif data == b"D0\n":
            self.responses.append(b"Test controller\r\n")
        return len(data)

    def read(self, size):
        return self.responses.popleft()[:size] if self.responses else b""

    readline = read

    def reset_input_buffer(self):
        self.responses.clear()

    def close(self):
        self.is_open = False


class FullProfileTests(unittest.TestCase):
    def setUp(self):
        self.ranges = {axis: (100 + 50 * i, 8100 + 100 * i)
                       for i, axis in enumerate(AXES)}
        self.profile = dict(usb="0001:0002", firmware="TCode v0.4",
                            identity="Test controller", travel_ceiling_mm=1000,
                            use_device_ranges=True, max_step=80)
        self.link = FakeUSB(self.ranges)
        self.owner = UsbStandby(self.profile["usb"], self.link,
                                self.profile["firmware"], _axis_ranges(self.link))
        self.addCleanup(self.owner.close)

    def transfer(self, profile):
        sink = self.owner.transfer_profile(profile)
        self.addCleanup(sink.close)
        self.assertEqual(self.link.writes, [b"D2\n", b"D0\n"])
        self.assertEqual(self.link.timeout, 0.25)
        self.assertFalse(sink.ready)
        self.assertFalse(self.owner.online())
        self.assertTrue(self.link.is_open)
        return sink

    def firmware_sink(self):
        profile = {k: self.profile[k] for k in ("usb", "identity", "firmware")}
        return self.transfer(dict(profile, use_device_ranges=True, firmware_timed=True))

    def center(self, sink):
        now = 0
        sink.clock = lambda: now
        sink.begin_center()
        for _ in range(3):
            now += 35
            sink.advance_center()
        self.assertTrue(sink.ready)

    def test_full_profile_keeps_real_ranges_and_stroke_speed_guard(self):
        sink = self.transfer(self.profile)
        self.assertTrue(sink.profile_full_range)
        self.assertIsNone(sink.profile_max_offset)
        self.assertEqual(sink.ranges, self.ranges)
        self.assertEqual(sink.device_ranges, self.ranges)
        # L0 spans 8000 codes. At 1000 mm and 150 mm/s, 25 ms permits 30 codes.
        self.assertEqual(sink.step, dict(dict.fromkeys(AXES, 80), L0=30))
        now = 0
        sink.clock = lambda: now
        sink.begin_center()
        for _ in range(3):
            now += 35
            sink.advance_center()
        self.assertTrue(sink.ready)
        before = dict(sink.positions)
        sink.set_ranges(dict(self.ranges, L0=(300, 6000)))
        self.assertEqual(sink.step["L0"], 21)
        self.assertEqual(sink.positions, before)
        self.assertEqual(sink.device_ranges, self.ranges)
        sink.set_ranges(self.ranges)
        self.assertEqual(sink.step["L0"], 30)
        for end in (9999, 0):
            previous = sink.positions["L0"]
            for _ in range(300):
                now += 0.05
                pose, interval = sink.send(dict(sink.positions, L0=end), l0_only=True)
                self.assertLessEqual(abs(pose["L0"] - previous), 30)
                previous = pose["L0"]
                if interval is None:
                    break
            expected = self.ranges["L0"][1 if end else 0]
            self.assertEqual(previous, expected)

    def test_full_profile_can_reduce_every_step(self):
        sink = self.transfer(dict(self.profile, max_step=9))
        self.assertEqual(sink.step, dict.fromkeys(AXES, 9))
        sink.restore_ranges(dict(self.ranges, L0=(2400, 4000)))
        self.assertEqual(sink.step["L0"], 6)
        self.center(sink)
        sink.set_ranges(self.ranges)
        self.assertEqual(sink.step, dict.fromkeys(AXES, 9))

    def test_restore_validates_all_axes_atomically_before_centering(self):
        sink = self.transfer(self.profile)
        original = dict(sink.positions)
        missing = dict(self.ranges)
        del missing["R2"]
        for bad in (missing, dict(self.ranges, L3=(300, 900)),
                    dict(self.ranges, L0=(99, 7600)), dict(self.ranges, R2=(800, 8601)),
                    dict(self.ranges, L0=(1100, 1101)), dict(self.ranges, L1=(800, 800))):
            with self.subTest(limits=bad), self.assertRaises(ValueError):
                sink.restore_ranges(bad)
            self.assertEqual(sink.positions, original)
            self.assertEqual(sink.ranges, self.ranges)
            self.assertEqual(sink.step["L0"], 30)
        self.assertEqual(self.link.writes, [b"D2\n", b"D0\n"])
        sink.begin_center()
        with self.assertRaisesRegex(ValueError, "before"):
            sink.restore_ranges(self.ranges)
        sink.cancel_center()
        with self.assertRaisesRegex(ValueError, "before"):
            sink.restore_ranges(self.ranges)

    def test_firmware_timing_normalizes_coupling_to_measured_working_ranges(self):
        sink = self.firmware_sink()
        saved = dict(L0=(2200, 5800), L1=(950, 3550), L2=(1100, 4300),
                     R0=(1200, 6300), R1=(700, 4700), R2=(1800, 3800))
        midpoint = dict(L0=4000, L1=2250, L2=2700, R0=3750, R1=2700, R2=2800)
        sink.restore_ranges(saved)
        self.assertEqual(sink.positions, midpoint)
        self.assertFalse(sink.ready)
        self.assertIsNone(sink.mm_total)
        self.assertEqual(self.link.writes, [b"D2\n", b"D0\n"])
        self.center(sink)
        self.assertEqual(sink.positions, midpoint)
        self.assertIn(b"L04000I", self.link.writes[-1])
        for axis in AXES[1:]:
            self.assertIn(f"{axis}{midpoint[axis]}I".encode(), self.link.writes[-2])
        with self.assertRaisesRegex(ValueError, "before"):
            sink.restore_ranges(self.ranges)

        # D2 is 100..8100. Only the measured 2200..5800 span determines
        # the bottom, thirds and top of the coupled working envelope.
        for l0, l1, l2, r1, r2 in (
                (2200, 2484, 2988, 3420, 3160),
                (3400, 2718, 3276, 3420, 3160),
                (4600, 2718, 3276, 3420, 3160),
                (5200, 2718, 3276, 3240, 3070),
                (5800, 2484, 2988, 3060, 2980)):
            high = sink.constrain_target(dict(dict.fromkeys(AXES, 9999), L0=l0))
            self.assertEqual(high, dict(L0=l0, L1=l1, L2=l2, R0=6300, R1=r1, R2=r2))
        changed = dict(saved, L0=(2800, 4600))
        sink.set_ranges(changed)
        self.assertEqual(sink.positions, midpoint)
        self.assertEqual(sink.step, dict.fromkeys(AXES, 80))
        self.assertEqual(sink.device_ranges, self.ranges)
        self.assertEqual(sink.constrain_target(dict.fromkeys(AXES, 9999)),
                         dict(L0=4600, L1=2367, L2=2844, R0=6300, R1=2880, R2=2890))
        with self.assertRaisesRegex(ValueError, "D2"):
            sink.set_ranges(dict(changed, L0=(0, 9000)))
        with self.assertRaisesRegex(ValueError, "excludes"):
            sink.set_ranges(dict(changed, L0=(4100, 4500)))
        self.assertEqual(sink.ranges, changed)
        self.assertEqual(len(self.link.writes), 4)

    def test_shifted_stroke_windows_preserve_auxiliary_midpoints_and_widths(self):
        m = Measurement()
        m.limits.update(L1=(1300, 5300), L2=(3100, 9100), R1=(100, 8100),
                        R2=(4100, 6100), R0=(1200, 7200))
        for bottom, top in ((0, 9999), (500, 3500), (6500, 9500), (4500, 6000),
                            (1000, 1000), (0, 9999)):
            m.set_limits("L0", bottom, top)
            for axis in AXES[1:]:
                low, high = m.limits[axis]
                center = (low + high) / 2
                ratio = 1 if axis == "R0" else (top - bottom) / 9999
                for code in (0, 2500, 5000, 7499, 9999):
                    value = m.mapped(axis, code)
                    expected = center + (high - low) * ratio * (code / 9999 - .5)
                    self.assertAlmostEqual(value, expected, delta=.5)
                    self.assertEqual(m.mapped(axis, 9999 - code) + value, 2 * center)
                    self.assertAlmostEqual(m.normalized(axis, value),
                                           code / 9999 if ratio else .5, delta=.002)

    def test_tiny_window_preserves_a_representable_neutral_pose(self):
        sink = self.firmware_sink()
        sink.restore_ranges(dict(self.ranges, L0=(3000, 3001), L2=(4200, 4203)))
        for value in (0, 9999):
            self.assertEqual(sink.constrain_target(dict.fromkeys(AXES, value))["L2"], 4202)

    def test_firmware_timing_requires_explicit_full_range(self):
        for extra in (dict(firmware_timed=True), dict(firmware_timed=False)):
            with self.assertRaises(ValueError):
                self.owner.transfer_profile(dict(self.profile, **extra))
        self.assertEqual(self.link.writes, [b"D2\n"])

    def test_controller_timing_tracks_the_preview_without_an_extra_clock(self):
        sink = self.firmware_sink()
        clock = 0.0
        sink.clock = lambda: clock
        live, preview = Playback("live-test"), Playback("preview-test")
        live.prepare_hardware(sink, Measurement(), "test")
        preview.measurement.limits = self.ranges.copy()
        tracks = demo_tracks()
        tracks["l0"][0]["settings"].update(low=0, high=1, up_hz=3, down_hz=3)
        for player in (live, preview):
            player.command("play", dict(ticket=player.ticket(), **tracks))
        for clock in (0, 5.1, 10.2):
            live.tick(clock)
        self.assertIsNone(live.state()["travel_ceiling_mm"])
        self.assertTrue(live.state()["firmware_timed"])
        largest_step = 0
        for i in range(480):
            clock = 10.25 + i * .025
            before = live.positions["L0"]
            live.tick(clock)
            preview.tick(clock)
            largest_step = max(largest_step, abs(live.positions["L0"] - before))
            self.assertEqual(live.last_step_ms, preview.last_step_ms)
            for axis in AXES:
                self.assertLessEqual(abs(live.positions[axis] - preview.positions[axis]), 1)
        self.assertGreater(largest_step, 80)
        self.assertEqual(live.frames, preview.frames + 2)
        live.command("stop", {})
        live.tick(clock + .1)
        self.assertEqual(live.frames, 482)

    def test_offset_profile_remains_fixed_and_uses_original_scale(self):
        profile = dict(self.profile, max_offset=70, max_step=10)
        del profile["use_device_ranges"]
        sink = self.transfer(profile)
        self.assertFalse(sink.profile_full_range)
        self.assertEqual(sink.profile_max_offset, 70)
        self.assertEqual(sink.calibrated_span, 8000)
        self.assertEqual(sink.device_ranges, self.ranges)
        self.assertEqual(sink.ranges, {a: (p - 70, p + 70)
                                      for a, p in sink.positions.items()})
        with self.assertRaisesRegex(ValueError, "fixed"):
            sink.set_ranges(self.ranges)
        with self.assertRaisesRegex(ValueError, "fixed"):
            sink.restore_ranges(self.ranges)

    def test_invalid_direct_transfer_never_queries_or_takes_ownership(self):
        for updates in (dict(use_device_ranges=1), dict(max_offset=20), dict(max_step=81)):
            with self.subTest(updates=updates), self.assertRaises(ValueError):
                self.owner.transfer_profile(dict(self.profile, **updates))
            self.assertTrue(self.owner.online())
            self.assertEqual(self.link.writes, [b"D2\n"])
