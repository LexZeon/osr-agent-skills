"""Exercise the same preview host through its serial sink using only SIM."""

import json
import os
from pathlib import Path
import subprocess
import sys
from tempfile import TemporaryDirectory
import time
import unittest
from unittest.mock import patch

SRC = Path(__file__).resolve().parents[1] / "src"
sys.path.insert(0, str(SRC))
from hardware import HardwareSink
from lab import Playback, session_dir


class HardwarePlaybackTest(unittest.TestCase):
    def setUp(self):
        self.root = Path(self.enterContext(TemporaryDirectory()))
        self.enterContext(patch.dict(os.environ, {"LOCALAPPDATA": str(self.root)}))
        self.now = 1.0

    def player(self, ready=True):
        self.sink = HardwareSink.open("SIM", 50, confirmed_center=ready)
        self.sink.clock = lambda: self.now
        self.player_state = Playback("hardware-test", self.root / "hardware-measurement.json",
                                     self.sink)
        self.addCleanup(self.player_state.close_hardware)
        return self.player_state

    def advance(self, player, seconds=0.1):
        self.now += seconds
        player.tick(self.now)

    def test_explicit_center_and_gate(self):
        player = self.player(ready=False)
        initial = player.state()
        self.assertFalse(initial["device_ready"])
        self.assertTrue(initial["measurement"]["active"])
        self.assertEqual(initial["phase"], "measuring")
        self.assertEqual(initial["tcode"], "")
        self.assertFalse(self.sink.link.frames)
        for operation in ("exit", "position", "axis", "limits"):
            with self.assertRaises(ValueError):
                player.command("measure", {"action": operation})
        with self.assertRaises(ValueError):
            player.command("demo", {})
        player.command("thinking", {"enabled": True})
        player.command("measure", {"action": "center_all"})
        self.assertTrue(player.state()["device_centering"])
        self.assertFalse(self.sink.link.frames)
        self.advance(player)
        self.assertGreater(len(self.sink.link.frames), 0)
        player.command("stop", {})
        self.assertFalse(player.state()["device_centering"])
        self.assertFalse(player.state()["device_ready"])
        count = len(self.sink.link.frames)
        self.advance(player, 60)
        self.assertEqual(len(self.sink.link.frames), count)
        player.command("measure", {"action": "center_all"})
        for _ in range(6):
            self.advance(player, 60)
        self.assertTrue(player.state()["device_ready"])
        self.assertFalse(player.state()["device_centering"])
        self.assertTrue(player.state()["measurement"]["active"])
        self.assertEqual(player.command("measure", {"action": "exit"})["phase"], "holding")

    def test_manual_calibration_cycle_and_stop(self):
        player = self.player()
        player.command("measure", {"action": "axis", "axis": "L1"})
        original = dict(player.positions)
        player.command("measure", {"action": "position", "axis": "L1", "value": 6300})
        self.assertEqual(player.positions, original)
        self.advance(player)
        self.assertGreater(player.positions["L1"], original["L1"])
        self.assertLessEqual(player.positions["L1"] - original["L1"], 80)
        for _ in range(30):
            self.advance(player)
        for axis, position in original.items():
            if axis != "L1":
                self.assertEqual(player.positions[axis], position)
        self.assertEqual(player.positions["L1"], 6300)
        target = dict(action="limits", axis="L1", low=3000, high=8000)
        player.command("measure", target)
        self.assertEqual(player.measurement.limits["L1"], (3000, 8000))
        self.assertEqual(self.sink.ranges["L1"], (3000, 8000))
        self.assertEqual(self.sink.device_ranges["L1"], (0, 9999))
        with self.assertRaises(ValueError):
            player.command("measure", dict(target, high=6000))
        self.assertEqual(self.sink.ranges["L1"], (3000, 8000))
        persisted = json.loads((self.root / "hardware-measurement.json").read_text())
        self.assertEqual(persisted["limits"]["L1"], [3000, 8000])
        player.command("measure", {"action": "exit"})
        player.command("demo", {})
        before = player.state()["frames"]
        for _ in range(50):
            self.advance(player)
        state = player.state()
        self.assertGreater(state["frames"], before)
        self.assertEqual(state["positions"], self.sink.positions)
        self.assertEqual(state["tcode"], self.sink.last_tcode)
        player.command("stop", {})
        stopped = len(self.sink.link.frames)
        for _ in range(3):
            self.advance(player)
        self.assertEqual(len(self.sink.link.frames), stopped)
        player.close_hardware()
        self.assertFalse(self.sink.active)

    def test_serial_failure_latches_closed(self):
        player = self.player()
        player.command("measure", {"action": "position", "axis": "L0", "value": 6000})
        with patch.object(self.sink.link, "write", return_value=0):
            self.advance(player)
        state = player.state()
        self.assertFalse(state["device_connected"])
        self.assertFalse(state["device_ready"])
        self.assertEqual(state["phase"], "stopped")
        self.assertTrue(state["device_error"])
        self.assertFalse(state["measurement"]["active"])
        with self.assertRaises(ValueError):
            player.command("demo", {})

    def test_cli_reuses_target_and_keeps_calibrations_separate(self):
        session = "isolated-cli-test"

        def command(*args, okay=True):
            result = subprocess.run(
                [sys.executable, "-B", str(SRC / "lab.py"), "--session", session, *args],
                capture_output=True, text=True, timeout=20,
            )
            if not okay:
                self.assertNotEqual(result.returncode, 0)
                return result.stderr
            return json.loads(result.stdout)

        def close():
            command("close")
            descriptor = session_dir(session) / "preview.json"
            log = descriptor.with_name("preview.log")
            for _ in range(50):
                if not descriptor.exists():
                    # On Windows the host may still be releasing its final
                    # redirected stdout handle after removing its descriptor.
                    try:
                        if log.exists():
                            log.replace(log.with_name("closed-preview.log"))
                        return
                    except PermissionError:
                        pass
                time.sleep(.05)
            self.fail("The isolated preview did not release its descriptor.")

        self.addCleanup(close)
        live = command("start", "--hardware", "--port", "SIM", "--centered")
        self.assertEqual(live["target"], "hardware")
        self.assertTrue(live["device_ready"])
        self.assertTrue(live["measurement"]["active"])
        self.assertEqual(live["frames"], 0)
        self.assertEqual(command("start")["url"], live["url"])
        self.assertIn("changing ports", command("start", "--hardware", "--port", "OTHER", okay=False))
        command("measure", json.dumps({"action": "limits", "axis": "L1",
                                       "low": 2000, "high": 8000}))
        close()
        restored = command("start", "--hardware", "--port", "SIM", "--centered")
        self.assertEqual(restored["measurement"]["limits"]["L1"], [2000, 8000])
        self.assertEqual(restored["frames"], 0)
        close()
        simulation = command("start")
        self.assertEqual(simulation["target"], "simulator")
        self.assertEqual(simulation["measurement"]["limits"]["L1"], [0, 9999])
        self.assertIn("Close the current simulator",
                      command("start", "--hardware", "--port", "SIM", okay=False))
        self.assertEqual(command("status")["url"], simulation["url"])


if __name__ == "__main__":
    unittest.main()
