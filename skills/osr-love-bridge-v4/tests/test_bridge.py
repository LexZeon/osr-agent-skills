"""Check physical-output contracts using software ports only."""

from pathlib import Path
import sys
from types import SimpleNamespace
import unittest
from unittest.mock import Mock, patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "src"))
import osr_bridge_v4 as bridge


class BridgeTests(unittest.TestCase):
    def test_detects_named_device_and_rejects_ambiguous_usb(self):
        named = SimpleNamespace(device="COM12", description="SR6 T-Code")
        usb = SimpleNamespace(device="COM8", description="USB serial")
        extra = SimpleNamespace(device="COM9", description="CH340")
        with patch.object(bridge, "serial", Mock()), patch.object(bridge, "ports") as ports:
            ports.return_value = [usb, named, extra]
            self.assertEqual(bridge.resolve_port("auto"), "COM12")
            ports.return_value = [extra, usb]
            with self.assertRaises(bridge.SerialException):
                bridge.resolve_port("auto")
            self.assertEqual(bridge.resolve_port("COM9"), "COM9")

    def test_version_probe_sends_only_firmware_query(self):
        link = Mock(port="MOCK")
        link.write.side_effect = len
        link.readline.side_effect = [b"booting\n", b"TCode v0.3\n"]
        self.assertEqual(bridge.verify_version(link), "TCode v0.3")
        link.write.assert_called_once_with(b"D1\n")
        link.write.side_effect = None
        link.write.return_value = 0
        with self.assertRaises(bridge.SerialException):
            bridge.verify_version(link)

    def test_physical_frame_limits_hold_at_high_intensity(self):
        governor = bridge.MotionGovernor(1200, 9100, 100.0, 73, 95.0)
        previous = governor.position
        age = 0.0
        visited = []
        for i in range(1200):
            state = bridge.MotionState(1.0, .5, (i // 300) % 4, 1.0)
            position, ms = governor.frame(state, age)
            delta = abs(previous - position)
            self.assertLessEqual(delta, 73)
            self.assertLessEqual(delta * 100.0 / 9999, 95.0 * ms / 1000)
            self.assertTrue(1200 <= position <= 9100)
            visited.append(position)
            previous = position
            age += ms / 1000
        self.assertGreater(max(visited) - min(visited), 1000)

    def test_sink_works_with_no_serial_dependency(self):
        with patch.object(bridge, "serial", None):
            self.assertEqual(bridge.ports(), [])
            link = bridge.open_device("SIM")
            self.assertEqual(link.write(b"L05000I30\n"), 10)
            link.close()
            with self.assertRaises(ValueError):
                bridge.resolve_port("auto")


if __name__ == "__main__":
    unittest.main()
