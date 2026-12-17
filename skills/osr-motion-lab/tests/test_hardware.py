import errno
from pathlib import Path
import sys
from types import SimpleNamespace
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "src"))

from hardware import (
    HardwareSink, SimulatedPort, INTERVAL_MS, MAX_STEP, _axis_ranges,
    probe_device, serial_ports,
)
from motion import AXES, LIMIT, _coupling_gains


class Clock:
    def __init__(self):
        self.now = 0.0

    def __call__(self):
        return self.now


class FakeSerial(SimulatedPort):
    port = "COM_FAKE"

    def __init__(self, records):
        super().__init__()
        self.records = iter(records)

    def open(self):
        self.is_open = True

    def reset_input_buffer(self):
        pass

    def readline(self, size):
        return next(self.records, b"")


class HardwareTests(unittest.TestCase):
    def setUp(self):
        self.driver = self.enterContext(patch("hardware.serial"))
        self.catalog = self.enterContext(patch("hardware.list_ports")).comports
        self.catalog.return_value = [SimpleNamespace(device="COM42", description="CH340")]

    def sink(self, mm_total=65, ranges=None, link=None):
        self.clock = Clock()
        return HardwareSink(link or SimulatedPort(), "SIM",
                            ranges or dict.fromkeys(AXES, (0, LIMIT)),
                            mm_total, clock=self.clock)

    def ready(self, sink):
        self.clock.now = sink.next_frame + 0.001

    def assert_envelope(self, sink, positions):
        normalized = {
            axis: (value - sink.ranges[axis][0]) /
            (sink.ranges[axis][1] - sink.ranges[axis][0])
            for axis, value in positions.items()
        }
        translation, tilt = _coupling_gains(normalized["L0"])
        for axis, gain in (("L1", translation), ("L2", translation),
                           ("R1", tilt), ("R2", tilt)):
            self.assertLessEqual(abs(normalized[axis] - 0.5),
                                 min(1, gain) / 2 + 1e-8, axis)
        self.assertTrue(all(0 <= value <= 1 for value in normalized.values()))

    def test_SIM_opens_without_motor_commands_or_serial_dependency(self):
        with patch("hardware.serial", None):
            sink = HardwareSink.open("SIM", 65)
            self.assertEqual(probe_device("sim")["port"], "SIM")
            self.assertEqual(serial_ports(), {"serial_available": False,
                                              "auto_port": None, "ports": []})
            for port in ("auto", "COM42"):
                with self.assertRaisesRegex(ValueError, "requires pyserial"):
                    probe_device(port)
                with self.assertRaisesRegex(ValueError, "requires pyserial"):
                    HardwareSink.open(port, 65)
        self.catalog.assert_not_called()
        self.assertEqual(sink.last_tcode, "")
        self.assertFalse(sink.link.frames)
        self.assertEqual(sink.positions, dict.fromkeys(AXES, 5000))
        self.assertFalse(sink.ready)
        with self.assertRaisesRegex(ValueError, "centering"):
            sink.send(sink.positions)
        self.assertFalse(sink.link.frames)
        sink.close()

    def test_real_requires_explicit_valid_travel_before_open(self):
        for travel, centered in ((65, "yes"), (None, True), (0, True)):
            with self.subTest(travel=travel, centered=centered):
                with self.assertRaises(ValueError):
                    HardwareSink.open("COM7", travel, confirmed_center=centered)
        self.catalog.assert_not_called()

    def test_inventory_auto_port_requires_one_best_candidate_and_never_opens(self):
        bluetooth = SimpleNamespace(device="COM1", description="Bluetooth USB", vid=1)
        usb = SimpleNamespace(device="COM2", description="CH340")
        named = SimpleNamespace(device="COM3", description=None, product="SR6MB")
        for devices, expected in (
                ([], None),
                ([bluetooth], None),
                ([usb, bluetooth], "COM2"),
                ([usb, SimpleNamespace(device="COM4", description=None, vid=42)], None),
                ([usb, named, bluetooth], "COM3"),
                ([named, usb, SimpleNamespace(device="COM4", description="OSR2")], None),
                ([SimpleNamespace(device="/dev/ttyACM0", description="")], "/dev/ttyACM0")):
            with self.subTest(devices=devices):
                self.catalog.return_value = devices
                inventory = serial_ports()
                self.assertTrue(inventory["serial_available"])
                self.assertEqual(inventory["auto_port"], expected)
                self.assertEqual(inventory["ports"], [
                    dict(device=p.device, description=p.description or "", likely=p != bluetooth)
                    for p in sorted(devices, key=lambda p: p.device)
                ])
        self.driver.Serial.assert_not_called()

    def test_auto_rejects_ambiguity_and_missing_devices_before_open(self):
        self.catalog.return_value = [SimpleNamespace(device="COM1", description="蓝牙")]
        with self.assertRaisesRegex(ValueError, "未发现 USB 串口"):
            probe_device("auto")
        self.catalog.return_value.extend([
            SimpleNamespace(device="COM3", description="USB"),
            SimpleNamespace(device="COM2", description="CP2102"),
        ])
        with self.assertRaisesRegex(ValueError, "发现多个候选串口（COM2, COM3）"):
            HardwareSink.open("auto", 50)
        with self.assertRaisesRegex(ValueError, "未找到串口 COM7。"):
            probe_device("COM7")
        self.driver.Serial.assert_not_called()
        link = FakeSerial([b"T-Code v0.3.1\r\n"] + [
            f"{axis} 0 9999\n".encode() for axis in AXES
        ])
        self.driver.Serial.return_value = link
        sink = HardwareSink.open("COM2", 50)
        self.addCleanup(sink.close)
        self.assertEqual(sink.port, "COM2")
        self.assertEqual(sink.firmware, "T-Code v0.3.1")
        self.assertFalse(sink.ready)
        self.assertEqual(list(link.frames), [b"D1\n", b"D2\n"])

    def test_probe_only_queries_firmware_and_ranges_then_releases_port(self):
        self.catalog.return_value.append(SimpleNamespace(device="COM7", description="TCodeESP32"))
        records = [f"{axis} 100 9000\n".encode() for axis in AXES]
        for valid in (True, False):
            with self.subTest(valid=valid):
                ranges = records if valid else [records[0], b"L0 200 8000\n"]
                link = FakeSerial([b"booting\n", b"TCode v0.4\n", *ranges])
                self.driver.Serial.return_value = link
                if valid:
                    self.assertEqual(probe_device("auto"), {
                        "port": "COM7", "firmware": "TCode v0.4",
                        "device_ranges": dict.fromkeys(AXES, (100, 9000)),
                        "device_connected": False, "source": "probe",
                    })
                else:
                    with self.assertRaisesRegex(ValueError, "Conflicting D2"):
                        probe_device("auto")
                self.assertEqual(link.port, "COM7")
                self.assertFalse(link.dtr)
                self.assertFalse(link.rts)
                self.assertFalse(link.is_open)
                self.assertEqual(list(link.frames), [b"D1\n", b"D2\n"])

    def test_D1_retries_then_aborts_before_D2_for_unsupported_firmware(self):
        link = FakeSerial([b"TCode v0.5\n", b"garbage TCode v0.4\n", b"TCode v0.40\n"])
        self.driver.Serial.return_value = link
        with patch("hardware.time.monotonic", side_effect=[0, 0.25, 0.8, 1.6, 4.0]):
            with self.assertRaisesRegex(ValueError, "COM42 未返回 T-Code v0.3/v0.4"):
                probe_device("auto")
        self.assertEqual(list(link.frames), [b"D1\n"] * 3)
        self.assertFalse(link.is_open)

    def test_incomplete_D1_closes_port_before_reading_or_moving(self):
        link = self.driver.Serial.return_value
        link.write.return_value = 2
        with self.assertRaisesRegex(OSError, "Incomplete firmware query"):
            HardwareSink.open("COM42", 65)
        link.write.assert_called_once_with(b"D1\n")
        link.readline.assert_not_called()
        link.close.assert_called_once_with()

    def test_busy_serial_port_is_reported_and_closed_before_any_query(self):
        for error in (PermissionError(errno.EACCES, "denied"),
                      OSError(errno.EBUSY, "busy"),
                      OSError("could not open port 'COM42': PermissionError(13, '拒绝访问')"),
                      OSError("[WinError 32] In use")):
            with self.subTest(error=error):
                link = self.driver.Serial.return_value
                link.reset_mock()
                link.open.side_effect = error
                with self.assertRaisesRegex(ValueError, "COM42 is busy") as raised:
                    probe_device("auto")
                self.assertIs(raised.exception.__cause__, error)
                link.close.assert_called_once_with()
                link.write.assert_not_called()

    def test_D2_requires_six_axes_and_intersects_calibrated_ranges(self):
        records = [f"{axis} 100 9000 Axis {axis}\n".encode() for axis in AXES]
        link = FakeSerial(records)
        limits = dict.fromkeys(AXES, (500, 9500))
        with patch("hardware._open_serial", return_value=(link, "TCode v0.4")):
            sink = HardwareSink.open("COM_FAKE", 65, confirmed_center=True,
                                     limits=limits)
        self.assertEqual(sink.ranges, dict.fromkeys(AXES, (500, 9000)))
        self.assertEqual(sink.positions, dict.fromkeys(AXES, 4750))
        self.assertEqual(list(link.frames), [b"D2\n"])
        sink.close()
        missing = FakeSerial(records[:-1])
        time_values = iter(x / 10 for x in range(100))
        with patch("hardware.time.monotonic", side_effect=lambda: next(time_values)):
            with self.assertRaisesRegex(ValueError, "did not advertise"):
                _axis_ranges(missing)

    def test_governed_steps_preserve_envelope_and_never_catch_up(self):
        ranges = {"L0": (1000, 9000), "L1": (1100, 8500),
                  "L2": (300, 7600), "R0": (100, 9999),
                  "R1": (1000, 8800), "R2": (2600, 9990)}
        sink = self.sink(ranges=ranges)
        # Force different L0 envelope nodes and reversal points. Every
        # dispatched pose and every interpolated point must stay feasible,
        # including common-ramp intermediate positions.
        for stroke in (1000, 6000, 8900, 1000):
            requested = {a: 9999 if i % 2 else 0 for i, a in enumerate(AXES)}
            requested["L0"] = stroke
            target = sink.constrain_target(requested)
            for count in range(300):
                before = dict(sink.positions)
                after, interval = sink.send(requested)
                if interval is None:
                    self.assertEqual(before, target)
                    break
                self.assertEqual(interval, INTERVAL_MS)
                self.assertTrue(all(abs(after[a] - before[a]) <= MAX_STEP for a in AXES))
                for fraction in (0, 0.25, 0.5, 0.75, 1):
                    pose = {a: before[a] + fraction * (after[a] - before[a]) for a in AXES}
                    self.assert_envelope(sink, pose)
                line_count = len(sink.link.frames)
                # A second tick at the same time cannot send another frame.
                self.assertIsNone(sink.send(requested)[1])
                self.assertEqual(len(sink.link.frames), line_count)
                self.assertTrue(all(f"{a}{after[a]:04d}I{interval}" in sink.last_tcode
                                    for a in AXES))
                if after == target:
                    break
                self.ready(sink)
            else:
                self.fail("governor did not reach a feasible target")
            self.assertEqual(sink.positions, target)
            self.clock.now += 2

    def test_L0_only_holds_aux_and_limits_stroke(self):
        sink = self.sink()
        extended = dict.fromkeys(AXES, 5000)
        extended["L1"] = 9999
        for _ in range(100):
            sink.send(extended)
            if sink.positions == sink.constrain_target(extended):
                break
            self.ready(sink)
        before = dict(sink.positions)
        target = dict.fromkeys(AXES, 0)
        feasible = sink.constrain_target(target, l0_only=True)
        self.assertGreater(feasible["L0"], 0)
        self.assertEqual(feasible["L1"], before["L1"])
        self.ready(sink)
        positions, interval = sink.send(target, l0_only=True)
        self.assertIsNotNone(interval)
        self.assertLess(positions["L0"], before["L0"])
        self.assertEqual({a: positions[a] for a in AXES[1:]},
                         {a: before[a] for a in AXES[1:]})
        self.assertEqual(sink.last_tcode, f"L0{positions['L0']:04d}I{interval}\n")
        self.assert_envelope(sink, positions)

    def test_physical_stroke_speed_limit_and_partial_write_fail_closed(self):
        sink = self.sink(mm_total=10000)
        target = dict(sink.positions, L0=9999)
        old = sink.positions["L0"]
        positions, interval = sink.send(target)
        speed = (positions["L0"] - old) * 10000 / LIMIT / (interval / 1000)
        self.assertLessEqual(speed, 150)
        sink.close()
        link = SimulatedPort()
        sink = self.sink(link=link)
        before = dict(sink.positions)
        with patch.object(link, "write", return_value=1):
            with self.assertRaisesRegex(OSError, "Incomplete"):
                sink.send(dict(before, L0=6000))
        self.assertFalse(sink.active)
        self.assertFalse(link.is_open)
        self.assertEqual(sink.positions, before)
        self.assertEqual(sink.last_tcode, "")

    def test_calibration_preserves_pose_and_device_bounds_atomically(self):
        self.clock = Clock()
        device = dict.fromkeys(AXES, (100, 9900))
        working = dict.fromkeys(AXES, (1000, 9000))
        sink = HardwareSink(SimulatedPort(), "SIM", working, 65,
                            device_ranges=device, clock=self.clock)
        before = dict(sink.positions)
        narrowed = dict(working, R1=(3000, 7200))
        sink.set_ranges(narrowed)
        self.assertEqual(dict(sink.ranges), narrowed)
        self.assertEqual(dict(sink.device_ranges), device)
        self.assertEqual(sink.positions, before)
        self.assertFalse(sink.link.frames)
        for invalid, message in (
                ((0, 9900), "D2 bounds"), ((5500, 7000), "excludes")):
            with self.subTest(invalid=invalid):
                with self.assertRaisesRegex(ValueError, message):
                    sink.set_ranges(dict(narrowed, R1=invalid))
                self.assertEqual(dict(sink.ranges), narrowed)
                self.assertEqual(sink.positions, before)

        # At a deep L0, a highly asymmetric range would leave the current
        # auxiliary pose outside the tightened coupling envelope.
        target = dict(sink.positions, L0=1000)
        for _ in range(100):
            sink.send(target)
            if sink.positions == sink.constrain_target(target):
                break
            self.ready(sink)
        pose = dict(sink.positions)
        count = len(sink.link.frames)
        with self.assertRaisesRegex(ValueError, "coupling envelope"):
            sink.set_ranges(dict(narrowed, L1=(100, 5200)))
        self.assertEqual(dict(sink.ranges), narrowed)
        self.assertEqual(sink.positions, pose)
        self.assertEqual(len(sink.link.frames), count)

    def test_centering_queues_aux_then_stroke_and_requires_complete_dwell(self):
        sink = HardwareSink.open("SIM", 65)
        self.clock = Clock()
        sink.clock = self.clock
        self.assertFalse(sink.ready)
        sink.begin_center()
        self.assertTrue(sink.centering)
        self.assertEqual(sink.centering_phase, "auxiliary")
        self.assertFalse(sink.link.frames)
        positions, interval = sink.advance_center()
        self.assertGreaterEqual(interval, 5000)
        self.assertTrue(all(f"{a}{positions[a]:04d}I{interval}" in sink.last_tcode
                            for a in AXES[1:]))
        self.assertNotIn("L0", sink.last_tcode)
        self.assertIsNone(sink.advance_center()[1])
        self.assertFalse(sink.ready)
        self.ready(sink)
        positions, interval = sink.advance_center()
        self.assertEqual(sink.centering_phase, "stroke")
        self.assertGreaterEqual(interval, 5000)
        self.assertEqual(sink.last_tcode, f"L0{positions['L0']:04d}I{interval}\n")
        self.assertIsNone(sink.advance_center()[1])
        self.assertFalse(sink.ready)
        self.ready(sink)
        self.assertIsNone(sink.advance_center()[1])
        self.assertFalse(sink.centering)
        self.assertTrue(sink.ready)
        self.assertIsNotNone(sink.send(dict(sink.positions, L0=6000))[1])

    def test_cancel_center_stops_timed_frame_and_disallows_ordinary_motion(self):
        sink = self.sink()
        sink.begin_center()
        sink.advance_center()
        sink.cancel_center()
        self.assertEqual(sink.link.frames[-1], b"DSTOP\n")
        self.assertFalse(sink.ready)
        self.assertFalse(sink.centering)
        self.ready(sink)
        with self.assertRaisesRegex(ValueError, "centering"):
            sink.send(dict(sink.positions, L0=6000))
        sink.begin_center()
        sink.advance_center()
        sink.close()
        self.assertEqual(sink.link.frames[-1], b"DSTOP\n")
        self.assertFalse(sink.active)


if __name__ == "__main__":
    unittest.main()
