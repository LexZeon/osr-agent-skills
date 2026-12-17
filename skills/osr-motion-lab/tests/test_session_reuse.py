"""Exercise fresh agent processes against one persistent local panel."""

from concurrent.futures import ThreadPoolExecutor
import json
import os
from pathlib import Path
import subprocess
import sys
from tempfile import TemporaryDirectory
import time
import unittest


SRC = Path(__file__).resolve().parents[1] / "src"
sys.path.insert(0, str(SRC))
from lab import demo_segments, installed_session  # noqa: E402


class SessionReuseTests(unittest.TestCase):
    def setUp(self):
        directory = TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.data = Path(directory.name)
        self.env = dict(os.environ, LOCALAPPDATA=directory.name,
                        PYTHONIOENCODING="utf-8")
        self.addCleanup(self.close)

    def run_cli(self, *args, stdin=None, rejected=False):
        result = subprocess.run(
            [sys.executable, "-B", str(SRC / "lab.py"), *args],
            capture_output=True, text=True, timeout=25, env=self.env,
            encoding="utf-8", input=stdin,
        )
        if rejected:
            self.assertNotEqual(result.returncode, 0)
            return result.stderr
        self.assertEqual(result.returncode, 0, result.stderr)
        return json.loads(result.stdout)

    def close(self):
        self.run_cli("close")
        for _ in range(80):
            if not list(self.data.rglob("preview.json")):
                try:
                    for log in self.data.rglob("preview.log"):
                        log.rename(log.with_suffix(".closed"))
                    return
                except PermissionError:
                    pass
            time.sleep(.05)
        self.fail("Panel did not shut down")

    def test_parallel_starts_then_new_processes_keep_one_running_cycle(self):
        with ThreadPoolExecutor(max_workers=3) as workers:
            calls = [workers.submit(self.run_cli, "start", "--no-open")
                     for _ in range(3)]
            results = [call.result() for call in calls]
        self.assertEqual(len({item["url"] for item in results}), 1)
        self.assertEqual(sum(item["reused"] for item in results), 2)
        self.assertEqual(results[0]["session"], installed_session())
        self.assertFalse(self.run_cli("--session", "unrelated", "status")["active"])
        sample = demo_segments()[0]
        tracks = {key: [dict(duration_s=.2, settings=sample[key])]
                  for key in ("l0", "move", "tilt", "twist")}
        plan = dict(generation=1, stream_id="test", tracks=tracks)
        self.run_cli("cycle", json.dumps(plan))
        time.sleep(.5)
        before = self.run_cli("status")
        after = self.run_cli("start", "--no-open")
        self.assertTrue(after["reused"])
        self.assertEqual(before["url"], after["url"])
        self.assertEqual(before["first_frame_at"], after["first_frame_at"])
        self.assertEqual(after["stream_id"], "test")
        self.assertTrue(after["cycling"])
        self.assertGreater(after["frames"], before["frames"])
        self.assertEqual(len(after["tcode"].split()), 6)
        brief = self.run_cli("start", "--brief")
        self.assertTrue(brief["panel_ready"] and brief["reused"])
        self.assertTrue(brief["simulator_ready"])
        self.assertNotIn("device_ready", brief)
        self.assertEqual(brief["url"], after["url"])
        self.assertTrue(brief["cycling"])
        self.assertEqual(brief["phase"], "playing")
        self.assertFalse(brief["physical_device_connected"])
        self.assertNotIn("browser_opened", brief)
        self.assertNotIn("ticket", brief)
        self.assertNotIn("tracks", brief)
        self.run_cli("stop")
        stopped = self.run_cli("start", "--brief")
        self.assertEqual(stopped["phase"], "stopped")
        self.assertTrue(stopped["simulator_ready"])

    def test_repeat_connection_preserves_measurement_and_sends_no_commands(self):
        first = self.run_cli("start", "--hardware", "--port", "SIM", "--no-open")
        repeat = self.run_cli("connect", "--port", "SIM")
        self.assertTrue(repeat["reused"])
        self.assertEqual(first["url"], repeat["url"])
        self.assertEqual(first["control_revision"], repeat["control_revision"])
        self.assertTrue(repeat["measurement"]["active"])
        self.assertEqual(repeat["tcode"], "")
        self.assertEqual(repeat["frames"], 0)
        brief = self.run_cli("start", "--brief")
        self.assertEqual(brief["target"], "serial_simulator")
        self.assertFalse(brief["physical_device_connected"])
        self.assertEqual(brief["port"], "SIM")
        self.assertFalse(brief["calibration_complete"])
        self.assertEqual(brief["phase"], "measuring")

    def test_agent_plays_edits_then_stops_without_constructing_a_stream(self):
        initial = self.run_cli("--no-open")
        self.assertTrue(initial["panel_ready"])
        self.assertEqual(initial["target"], "simulator")
        sample = demo_segments()[0]
        payload = {key: sample[key] for key in ("l0", "move", "tilt", "twist")}
        payload["ticket"] = initial["ticket"]
        payload["move"] = [dict(duration_s=.2, settings=sample["move"])] * 2
        running = self.run_cli("play", "-", stdin=json.dumps(payload))
        self.assertTrue(running["cycling"] and running["sealed"])
        self.assertEqual(running["track_lengths"]["move"], 2)
        self.assertNotEqual(running["ticket"], initial["ticket"])
        self.assertIn("Stale", self.run_cli("play", json.dumps(payload), rejected=True))
        edit = dict(ticket=running["ticket"], edits={"move": {"x": .2}})
        edited = self.run_cli("edit", "-", stdin=json.dumps(edit))
        self.assertEqual(running["stream_id"], edited["stream_id"])
        self.assertTrue(all(p["settings"]["x"] == .2 for p in edited["tracks"]["move"]))
        self.assertGreater(edited["frames"], running["frames"])
        payload["ticket"] = edited["ticket"]
        self.run_cli("stop")
        self.assertIn("Stale", self.run_cli("play", json.dumps(payload), rejected=True))
        self.assertFalse(self.run_cli("status")["cycling"])

    def test_unsubmitted_decisions_cannot_cross_modes_or_targets(self):
        state = self.run_cli("start", "--no-open")
        data = demo_segments()[0].copy()
        del data["duration_s"]
        data["ticket"] = state["ticket"]
        self.run_cli("config", json.dumps({"mode": "free"}))
        self.assertIn("Stale", self.run_cli("play", json.dumps(data), rejected=True))
        latest = self.run_cli("status")
        data["ticket"] = latest["ticket"]
        self.run_cli("connect", "--port", "SIM")
        self.run_cli("play", json.dumps(data), rejected=True)
        self.assertEqual(self.run_cli("status")["tcode"], "")
        self.run_cli("disconnect")
        self.assertIn("Stale", self.run_cli("play", json.dumps(data), rejected=True))
