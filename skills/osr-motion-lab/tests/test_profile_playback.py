"""Paired playback through a real UsbStandby and a memory-only serial link."""

from contextlib import redirect_stdout
from io import StringIO
import json
import os
from pathlib import Path
import sys
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "src"))
from hardware import AXES, UsbStandby
from lab import Playback, demo_tracks, main


class FakeSerial:
    port = "FAKE_CONTROLLER"
    timeout = 0.1
    in_waiting = 0

    def __init__(self):
        self.is_open = True
        self.writes = []
        self.tail = [b"A1 0 9999 accessory\r\n", b"A2 0 9999 accessory\r\n"]
        self.identity = b"Test controller\r\n"

    def reset_input_buffer(self):
        pass

    def write(self, data):
        if not self.is_open:
            raise OSError("Serial port closed")
        self.writes.append(data)
        return len(data)

    def read(self, size):
        return self.tail.pop(0)[:size] if self.tail else b""

    def readline(self, size):
        if self.tail:
            return self.read(size)
        return self.identity[:size]

    def close(self):
        self.is_open = False


class ProfilePlaybackTest(unittest.TestCase):
    def setUp(self):
        root = self.enterContext(TemporaryDirectory())
        self.enterContext(patch.dict(os.environ, {"LOCALAPPDATA": root}))
        self.enterContext(patch("hardware.serial", None))
        self.enterContext(patch("hardware.list_ports", None))
        self.profile = dict(usb="0001:0002", firmware="TCode v0.3",
                            identity="Test controller", travel_ceiling_mm=1000,
                            max_offset=80, max_step=7)
        self.link = FakeSerial()
        # Different advertised midpoints catch assumptions of a fixed 5000.
        self.center = {axis: 4700 + i * 100 for i, axis in enumerate(AXES)}
        self.ranges = {a: (p - 4000, p + 4000) for a, p in self.center.items()}
        self.bounds = {a: (p - 80, p + 80) for a, p in self.center.items()}
        owner = UsbStandby(self.profile["usb"], self.link,
                           self.profile["firmware"], self.ranges)
        self.load = self.enterContext(patch("lab.load_profile", return_value=self.profile))
        self.check = self.enterContext(patch(
            "lab.check_usb_device", return_value=({"status": "verified"}, owner)))
        self.player = Playback("profile-test")
        self.addCleanup(self.player.shutdown_hardware)
        self.now = 0.0

    def pair(self):
        state = self.player.pair("bench")
        self.player.hardware.clock = lambda: self.now
        return state

    def advance(self, seconds=0.05):
        self.now += seconds
        self.player.tick(self.now)
        return self.player.state()

    def play(self):
        settings = {k: v[0]["settings"] for k, v in demo_tracks().items()}
        return self.player.command("play", dict(ticket=self.player.ticket(), **settings))

    def measure(self, action, **data):
        return self.player.command("measure", dict(action=action, **data))

    def finish_center(self):
        self.assertTrue(self.player.state()["device_centering"])
        for axes in (AXES[1:], ("L0",)):
            state = self.advance(35)
            self.assertFalse(state["device_ready"])
            words = self.link.writes[-1].decode("ascii").split()
            self.assertEqual([s.split("I")[0] for s in words],
                             [f"{a}{self.center[a]:04d}" for a in axes])
        state = self.advance(35)
        self.assertTrue(state["device_ready"])
        self.assertFalse(state["device_centering"])
        self.assertEqual(len(self.link.writes), 3)  # D0 and the two center frames

    def test_pair_and_repeat_reuse_standby_without_motion(self):
        self.player.check_usb(self.profile["usb"], retain=True)
        state = self.pair()
        self.assertTrue(state["device_connected"])
        self.assertTrue(state["device_armed"])
        self.assertFalse(state["device_ready"])
        self.assertFalse(state["measurement"]["active"])
        self.assertEqual(state["measurement"]["limits"], self.bounds)
        self.assertEqual(state["device_ranges"], self.ranges)
        self.assertEqual(state["positions"], self.center)
        self.assertEqual(self.advance(60)["frames"], 0)
        self.assertEqual(self.player.pair("bench")["ticket"], state["ticket"])
        self.check.assert_called_once_with(self.profile["usb"], retain=True)
        self.load.assert_called_once_with("bench")
        self.assertEqual(self.link.writes, [b"D0\n"])
        self.assertTrue(self.link.is_open)

    def test_play_centers_once_then_loops_all_six_axes_inside_profile(self):
        self.pair()
        started = self.play()
        self.assertEqual(self.link.writes, [b"D0\n"])
        self.finish_center()
        for _ in range(2):
            count = len(self.link.writes)
            for _ in range(120):
                state = self.advance()
                self.assertTrue(state["cycling"])
                self.assertEqual(state["positions"], self.player.hardware.positions)
            self.assertGreater(len(self.link.writes), count)
            repeated = self.player.pair("bench")
            self.assertEqual(repeated["stream_id"], started["stream_id"])
            self.assertTrue(repeated["device_ready"])
        before = self.center
        changed = set()
        for line in self.link.writes[3:]:
            coords = {word[:2]: int(word[2:6]) for word in line.decode("ascii").split()}
            self.assertEqual(set(coords), set(AXES))
            for axis, pos in coords.items():
                self.assertLessEqual(abs(pos - self.center[axis]), self.profile["max_offset"])
                self.assertLessEqual(abs(pos - before[axis]), self.profile["max_step"])
                if pos != self.center[axis]:
                    changed.add(axis)
            before = coords
        self.assertEqual(changed, set(AXES))
        self.assertFalse(self.play()["device_centering"])
        self.player.command("stop", {})
        count = len(self.link.writes)
        self.assertEqual(self.advance(30)["phase"], "stopped")
        self.assertEqual(len(self.link.writes), count)

    def test_invalid_program_does_not_initiate_centering(self):
        state = self.pair()
        with self.assertRaises(ValueError):
            self.player.command("play", {"ticket": state["ticket"]})
        with self.assertRaises(ValueError):
            self.player.command("cycle", dict(stream_id="test", tracks={},
                                             generation=state["generation"] + 1))
        self.assertTrue(self.advance(60)["device_armed"])
        self.assertEqual(self.link.writes, [b"D0\n"])

    def test_first_cycle_cannot_bypass_center_and_stop_cancels_it(self):
        state = self.pair()
        data = dict(stream_id="test", generation=state["generation"] + 1,
                    tracks=demo_tracks())
        self.assertTrue(self.player.command("cycle", data)["device_centering"])
        self.advance()
        self.assertEqual(len(self.link.writes), 2)
        stopped = self.player.command("stop", {})
        self.assertFalse(stopped["device_ready"])
        self.assertFalse(stopped["device_centering"])
        self.assertFalse(stopped["cycling"])
        self.assertEqual(self.link.writes[-1], b"DSTOP\n")
        self.advance(60)
        self.assertEqual(len(self.link.writes), 3)
        with self.assertRaises(ValueError):
            self.player.command("cycle", data)
        self.assertTrue(self.play()["device_centering"])

    def test_measurement_live_off_cancels_pending_then_explicit_send_works(self):
        self.pair()
        self.measure("enter")
        with self.assertRaises(ValueError):
            self.measure("position", value=9999)
        self.finish_center()
        self.measure("axis", axis="R0")
        self.measure("position", value=9999)
        first = self.advance()
        self.assertEqual(first["measurement"]["value"], self.bounds["R0"][1])
        self.assertEqual(first["positions"]["R0"], self.center["R0"] + 7)
        self.assertIn(f"R0{self.center['R0'] + 7}I".encode(), self.link.writes[-1])
        self.measure("live", value=False)
        count = len(self.link.writes)
        self.advance()
        self.measure("position", value=0)
        self.advance()
        self.assertEqual(len(self.link.writes), count)
        self.measure("send")
        for _ in range(15):
            state = self.advance()
        self.assertEqual(state["positions"]["R0"], self.bounds["R0"][0])
        self.measure("live", value=True)
        self.measure("axis", axis="L0")
        self.measure("position", value=9999)
        self.advance()
        self.assertRegex(self.link.writes[-1], rb"^L0\d{4}I\d+\n$")
        self.player.command("stop", {})
        count = len(self.link.writes)
        self.advance()
        self.assertEqual(len(self.link.writes), count)

    def test_measurement_cannot_change_profile_window(self):
        self.pair()
        self.measure("enter")
        self.finish_center()
        with self.assertRaises(ValueError):
            self.measure("limits", axis="L0", low=100, high=9500)
        with self.assertRaises(ValueError):
            self.measure("lower", value=self.center["L0"] - 20)
        self.assertEqual(self.player.state()["measurement"]["limits"], self.bounds)
        self.assertEqual(dict(self.player.hardware.ranges), self.bounds)
        self.assertEqual(len(self.link.writes), 3)

    def test_stop_during_measurement_centering_permits_new_request(self):
        self.pair()
        self.measure("enter")
        self.assertTrue(self.advance()["device_centering"])
        stopped = self.player.command("stop", {})
        self.assertFalse(stopped["measurement"]["active"])
        self.assertTrue(stopped["device_armed"])
        self.assertEqual(self.link.writes[-1], b"DSTOP\n")
        self.advance(60)
        self.assertEqual(len(self.link.writes), 3)
        self.assertTrue(self.measure("enter")["device_centering"])
        self.assertTrue(self.advance()["measurement"]["active"])
        self.assertEqual(len(self.link.writes), 4)

    def test_repair_catches_unplug_before_next_poll_and_clears_program(self):
        self.pair()
        self.play()
        self.finish_center()
        self.advance()
        self.link.close()
        count = len(self.link.writes)
        with self.assertRaises(ValueError):
            self.player.pair("bench")
        state = self.player.state()
        self.assertFalse(state["device_connected"])
        self.assertFalse(state["cycling"])
        self.assertEqual(state["phase"], "stopped")
        self.assertTrue(state["device_error"])
        self.assertEqual(len(self.link.writes), count)
        self.check.assert_called_once()

    def test_unplug_stops_output_without_switching_to_simulation(self):
        self.pair()
        self.play()
        self.finish_center()
        self.advance()
        self.link.close()
        count = len(self.link.writes)
        failed = self.advance(2)
        self.assertEqual(failed["phase"], "stopped")
        self.assertFalse(failed["device_connected"])
        self.assertTrue(failed["device_error"])
        with self.assertRaises(ValueError):
            self.play()
        self.assertEqual(len(self.link.writes), count)
        state = self.player.command("connection", {"action": "disconnect"})
        self.assertIsNone(state["device_profile"])
        self.assertEqual(state["target"], "simulator")

    def test_wrong_identity_releases_handle_and_blocks_playback(self):
        self.link.identity = b"Other controller\r\n"
        with self.assertRaisesRegex(ValueError, "D0"):
            self.pair()
        self.assertFalse(self.link.is_open)
        state = self.player.state()
        self.assertFalse(state["device_connected"])
        self.assertTrue(state["profile_error"])
        with self.assertRaises(ValueError):
            self.play()
        self.assertEqual(self.link.writes, [b"D0\n"])

    def cli(self, *words):
        """Exercise argument parsing and real command handling, without HTTP."""
        def route(meta, action, payload=None):
            if action == "state?tracks=1":
                return self.player.state()
            return self.player.command(action, payload)

        out = StringIO()
        args = ["lab.py", "--session", self.player.session, *words, "--control"]
        with (patch.object(sys, "argv", args), redirect_stdout(out),
              patch("lab.running", return_value={"session": self.player.session}),
              patch("lab.request", side_effect=route)):
            main()
        return json.loads(out.getvalue())

    def test_control_cue_maps_directions_and_edits_without_restarting(self):
        self.pair()
        idle = self.cli("status")
        self.assertTrue(idle["device_armed"])
        self.assertEqual(idle["device_profile"], "bench")
        self.assertNotIn("tcode", idle)
        self.assertNotIn("tracks", idle)
        first = self.cli("cue", idle["ticket"],
                         "--l0", "0.30", "0.70", "0.5", "0.4", "0.25", "0.32",
                         "--move", "0", "0.2", "-0.3",
                         "--tilt", "0.4", "0", "0",
                         "--twist", "0.25", "-0.4")
        self.assertTrue(first["device_centering"])
        self.assertTrue(first["cycling"])
        current = first["current_segment"]
        self.assertEqual(current["l0"]["down_hz"], 0.4)
        self.assertEqual(current["move"]["dir"], -1)
        self.assertEqual(current["move"]["hz"], 0.3)
        self.assertEqual(current["tilt"]["hz"], 0)
        self.assertEqual(current["tilt"]["link"], "independent")
        self.assertEqual(current["twist"]["dir"], -1)
        self.finish_center()
        self.advance()
        patch_args = ("--move", "0.35", "0.2", "0.6")
        with self.assertRaisesRegex(ValueError, "ticket"):
            self.cli("cue", idle["ticket"], *patch_args)
        edited = self.cli("cue", first["ticket"], *patch_args)
        self.assertEqual(edited["stream_id"], first["stream_id"])
        self.assertFalse(edited["device_centering"])
        self.assertNotEqual(edited["ticket"], first["ticket"])
        self.assertEqual(edited["current_segment"]["move"]["dir"], 1)
        self.assertEqual(edited["current_segment"]["move"]["hz"], 0.6)
        for module in ("l0", "tilt", "twist"):
            self.assertEqual(edited["current_segment"][module], current[module])
        self.assertEqual(self.cli("stop")["phase"], "stopped")

    def test_partial_or_empty_first_cue_never_moves_device(self):
        self.pair()
        idle = self.cli("status")
        with self.assertRaises(ValueError):
            self.cli("cue", idle["ticket"])
        with self.assertRaises(ValueError):
            self.cli("cue", idle["ticket"], "--twist", "0.2", "-0.1")
        self.assertTrue(self.advance(60)["device_armed"])
        self.assertEqual(self.link.writes, [b"D0\n"])
