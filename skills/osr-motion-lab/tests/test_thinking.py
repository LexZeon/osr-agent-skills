"""Verify that the preview and the OpenCode toggle share one preference."""

import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
from tempfile import TemporaryDirectory
from threading import Event, Thread
import unittest
from unittest.mock import patch
from urllib.error import HTTPError
from urllib.request import Request, urlopen

SRC = Path(__file__).resolve().parents[1] / "src"
sys.path.insert(0, str(SRC))
from lab import HOST_VERSION, Playback, PreviewHandler, ThreadingHTTPServer


class ThinkingTest(unittest.TestCase):
    def setUp(self):
        root = self.enterContext(TemporaryDirectory())
        self.enterContext(patch.dict(os.environ, {"LOCALAPPDATA": root}))
        self.session = "test thinking chat 中文"
        self.player = Playback(self.session)

    def test_playback_and_measurement_unchanged(self):
        self.player.command("demo", {})
        self.player.tick(1)
        for measuring in (False, True):
            if measuring:
                self.player.command("measure", {"action": "enter"})
            before = self.player.state()
            after = self.player.command("thinking", {"enabled": not before["thinking"]})
            self.assertNotEqual(before.pop("thinking"), after.pop("thinking"))
            self.assertEqual(before, after)
            self.assertEqual(Playback(self.session).state()["thinking"],
                             self.player.state()["thinking"])
        self.assertFalse(Playback("another chat").state()["thinking"])

    def test_only_boolean_preference_is_accepted(self):
        before = self.player.state()
        for payload in (True, {}, {"enabled": None}, {"enabled": 1},
                        {"enabled": "true"}, {"enabled": True, "generation": 1},
                        {"enabled": True, "expected_controls": 0}):
            with self.subTest(payload=payload), self.assertRaises(ValueError):
                self.player.command("thinking", payload)
            self.assertEqual(before, self.player.state())

    @unittest.skipUnless(shutil.which("node"), "Node is needed for cross-runtime check")
    def test_javascript_and_python_read_each_others_writes(self):
        module = (SRC / "thinking.mjs").as_uri()
        script = (
            f"import {{readThinking, writeThinking}} from {json.dumps(module)};"
            "const session = process.argv[1], operation = process.argv[2];"
            "if (operation !== 'read') await writeThinking(session, operation === 'on');"
            "console.log(JSON.stringify(await readThinking(session)));"
        )

        def node(operation):
            result = subprocess.run(
                ["node", "--input-type=module", "-e", script, self.session, operation],
                capture_output=True, text=True, check=True, timeout=10,
            )
            return json.loads(result.stdout)

        self.assertFalse(node("read"))
        self.player.command("thinking", {"enabled": True})
        self.assertTrue(node("read"))
        self.assertFalse(node("off"))
        self.assertFalse(self.player.state()["thinking"])
        self.assertTrue(node("on"))
        self.assertTrue(self.player.state()["thinking"])
        self.assertFalse(Playback("another chat").state()["thinking"])

    @unittest.skipUnless(shutil.which("node"), "Node is needed for cross-runtime check")
    def test_polling_and_atomic_writes_can_overlap(self):
        self.player.command("thinking", {"enabled": False})
        module = (SRC / "thinking.mjs").as_uri()
        script = (
            f"import {{writeThinking}} from {json.dumps(module)};"
            "const session = process.argv[1];"
            "for (let i = 0; i < 40; i++) await writeThinking(session, i % 2 === 0);"
        )
        done = Event()
        errors = []

        def poll():
            while not done.is_set():
                try:
                    self.player.state()
                except Exception as exc:
                    errors.append(exc)
                    return

        worker = Thread(target=poll, daemon=True)
        worker.start()
        try:
            subprocess.run(["node", "--input-type=module", "-e", script, self.session],
                           capture_output=True, text=True, check=True, timeout=15)
        finally:
            done.set()
            worker.join()
        self.assertFalse(errors)
        self.assertFalse(self.player.state()["thinking"])

    def test_http_state_and_origin_guard(self):
        with ThreadingHTTPServer(("127.0.0.1", 0), PreviewHandler) as server:
            server.authority = f"127.0.0.1:{server.server_port}"
            server.origin = f"http://{server.authority}"
            server.key = "trusted-key-for-test"
            server.playback = self.player
            worker = Thread(target=server.serve_forever, daemon=True)
            worker.start()
            try:
                def state(path="state"):
                    with urlopen(f"{server.origin}/api/{path}", timeout=2) as response:
                        return json.load(response)

                def change(payload, origin):
                    request = Request(
                        f"{server.origin}/api/thinking",
                        data=json.dumps(payload).encode("utf-8"),
                        headers={"Content-Type": "application/json", "Origin": origin},
                    )
                    with urlopen(request, timeout=2) as response:
                        return json.load(response)

                self.assertEqual(state("ping")["version"], HOST_VERSION)
                self.assertFalse(state()["thinking"])
                with self.assertRaises(HTTPError) as denied:
                    change({"enabled": True}, "https://example.invalid")
                self.assertEqual(denied.exception.code, 403)
                self.assertFalse(state()["thinking"])
                with self.assertRaises(HTTPError) as invalid:
                    change({"enabled": "on"}, server.origin)
                self.assertEqual(invalid.exception.code, 400)
                self.assertTrue(change({"enabled": True}, server.origin)["thinking"])
                self.assertTrue(state()["thinking"])
                self.assertFalse(change({"enabled": False}, server.origin)["thinking"])
            finally:
                server.shutdown()
                worker.join()


if __name__ == "__main__":
    unittest.main()
