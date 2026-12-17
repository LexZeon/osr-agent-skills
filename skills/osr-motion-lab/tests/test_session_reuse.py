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

    def run_cli(self, *args):
        result = subprocess.run(
            [sys.executable, "-B", str(SRC / "lab.py"), *args],
            capture_output=True, text=True, timeout=25, env=self.env,
            encoding="utf-8",
        )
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

    def test_repeat_connection_preserves_measurement_and_sends_no_commands(self):
        first = self.run_cli("start", "--hardware", "--port", "SIM", "--no-open")
        repeat = self.run_cli("connect", "--port", "SIM")
        self.assertTrue(repeat["reused"])
        self.assertEqual(first["url"], repeat["url"])
        self.assertEqual(first["control_revision"], repeat["control_revision"])
        self.assertTrue(repeat["measurement"]["active"])
        self.assertEqual(repeat["tcode"], "")
        self.assertEqual(repeat["frames"], 0)
