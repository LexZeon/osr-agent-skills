"""Check session ownership and recovery without touching an installed preview."""

from contextlib import redirect_stdout
import hashlib
from io import StringIO
import json
import os
from pathlib import Path
import socket
import sys
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch
from urllib.error import URLError

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "src"))
import lab  # noqa: E402


class SessionLivenessTests(unittest.TestCase):
    def setUp(self):
        root = self.enterContext(TemporaryDirectory())
        self.enterContext(patch.dict(os.environ, {"LOCALAPPDATA": root}))
        self.session = "isolated-probe"
        self.path = lab.session_dir(self.session)
        self.descriptor = self.path / "preview.json"
        self.meta = dict(session=self.session, url="http://127.0.0.1:12345", key="test")
        self.descriptor.write_text(json.dumps(self.meta), encoding="utf-8")
        self.launch = self.enterContext(patch(
            "lab.subprocess.Popen", side_effect=AssertionError("Duplicate launch")))

    def test_transient_timeout_reuses_the_original_panel(self):
        responses = [TimeoutError(), {"session": self.session},
                     {"target": "hardware", "device_connected": True}]
        with patch("lab.request", side_effect=responses) as requests:
            result = lab.start(self.session, self.path)
        self.assertEqual(result, dict(self.meta, reused=True))
        self.assertEqual([call.args[1:] for call in requests.call_args_list],
                         [("ping",), ("ping",), ()])
        self.launch.assert_not_called()

    def test_idle_upgrade_reuses_the_browser_tab(self):
        def old_panel(meta, action="state", data=None):
            if action == "close":
                self.descriptor.unlink()
                return {}
            return dict(target="simulator", phase="stopped",
                        host_version=lab.HOST_VERSION - 1)

        self.launch.side_effect = None
        updated = dict(self.meta, key="new")
        with (patch("lab.request", side_effect=old_panel),
              patch("lab.running", side_effect=[self.meta.copy(), updated])):
            result = lab.start(self.session, self.path)
        self.launch.assert_called_once()
        self.assertTrue(result["reused"])
        self.assertEqual(result["url"], self.meta["url"])
        self.assertEqual(result["key"], "new")

    def test_uncertain_liveness_preserves_descriptor_and_log(self):
        log = self.path / "preview.log"
        log.write_text("still active", encoding="utf-8")
        for error in (URLError(TimeoutError()), TimeoutError(), ConnectionResetError()):
            with self.subTest(error=error), patch("lab.request", side_effect=error) as ping:
                with self.assertRaisesRegex(ValueError, "Could not verify"):
                    lab.start(self.session, self.path)
                self.assertEqual(ping.call_count, 2)
                self.assertEqual(lab.read_descriptor(self.descriptor), self.meta)
                self.assertEqual(log.read_text(encoding="utf-8"), "still active")
                self.launch.assert_not_called()

    def test_transient_read_denial_preserves_the_panel(self):
        with (patch.object(Path, "read_text", side_effect=[
                  PermissionError(), PermissionError(), json.dumps(self.meta)]),
              patch("lab.request", return_value={"session": self.session})):
            self.assertEqual(lab.running(self.descriptor, self.session), self.meta)
        self.launch.assert_not_called()

    def test_unreadable_descriptor_does_not_look_like_a_missing_panel(self):
        with patch.object(Path, "read_text", side_effect=PermissionError()):
            with self.assertRaises(PermissionError):
                lab.start(self.session, self.path)
        self.launch.assert_not_called()

    def test_preview_start_does_not_depend_on_dns(self):
        with patch("socket.getfqdn", side_effect=AssertionError("Unexpected DNS lookup")):
            with lab.PreviewServer(("127.0.0.1", 0), lab.PreviewHandler) as server:
                self.assertEqual(server.server_name, "127.0.0.1")
                self.assertGreater(server.server_port, 0)

    def test_closed_port_and_reassigned_port_are_stale(self):
        with patch("lab.request", side_effect=URLError(ConnectionRefusedError())):
            self.assertIsNone(lab.running(self.descriptor, self.session))
        with patch("lab.request", return_value={"session": "other"}):
            self.assertIsNone(lab.running(self.descriptor, self.session))

    def test_loopback_connection_refusal_or_timeout(self):
        # Keep the loopback port reserved but not listening. On Windows a
        # refused connection can take slightly longer than two seconds.
        with socket.socket() as reserved:
            reserved.bind(("127.0.0.1", 0))
            self.meta["url"] = f"http://127.0.0.1:{reserved.getsockname()[1]}"
            self.descriptor.write_text(json.dumps(self.meta), encoding="utf-8")
            if sys.platform == "darwin":
                # macOS can silently drop connects to a bound, unlistened
                # socket. Preserve a potentially live panel on that timeout.
                try:
                    state = lab.running(self.descriptor, self.session)
                except ValueError as error:
                    cause = error.__cause__
                    self.assertIsInstance(getattr(cause, "reason", cause), TimeoutError)
                    self.assertEqual(lab.read_descriptor(self.descriptor), self.meta)
                    self.launch.assert_not_called()
                    return
                self.assertIsNone(state)
            else:
                self.assertIsNone(lab.running(self.descriptor, self.session))

    def test_missing_and_corrupt_descriptors_allow_recovery(self):
        with patch("lab.request", side_effect=AssertionError("No valid URL")):
            for text in ("{", "null", json.dumps(dict(self.meta, url="http://127.0.0.1:bad"))):
                self.descriptor.write_text(text, encoding="utf-8")
                self.assertIsNone(lab.running(self.descriptor, self.session))
            self.descriptor.unlink()
            self.assertIsNone(lab.running(self.descriptor, self.session))


class OpenBotSessionTests(unittest.TestCase):
    def setUp(self):
        root = Path(self.enterContext(TemporaryDirectory())).resolve()
        self.enterContext(patch.dict(os.environ, {"LOCALAPPDATA": str(root / "profile")}))
        self.workspace = root / "assistant one"
        self.primary, self.mirror = self.copies(self.workspace)

    @staticmethod
    def copies(workspace):
        roots = [workspace / name / "skills" / "osr-motion-lab"
                 for name in (".agents", ".claude")]
        for package in roots:
            (package / "src").mkdir(parents=True)
            (package / "src" / "lab.py").touch()
            (package / "SKILL.md").touch()
        (workspace / ".openbot").mkdir()
        return roots

    @staticmethod
    def original_id(package):
        name = os.path.normcase(str(package.resolve()))
        return "panel-" + hashlib.sha256(name.encode()).hexdigest()[:24]

    @staticmethod
    def session_for(package):
        with patch.object(lab, "__file__", str(package / "src" / "lab.py")):
            return lab.installed_session()

    def test_complete_mirrors_use_existing_agents_id_within_one_workspace(self):
        original = self.original_id(self.primary)
        self.assertEqual(self.session_for(self.primary), original)
        self.assertEqual(self.session_for(self.mirror), original)
        other, copy = self.copies(self.workspace.parent / "assistant two")
        self.assertNotEqual(self.session_for(copy), original)
        self.assertEqual(self.session_for(copy), self.original_id(other))
        self.assertFalse(lab.session_dir(self.original_id(self.mirror), create=False).exists())

    def test_other_projects_and_incomplete_installs_keep_separate_ids(self):
        source = self.workspace / "checkout" / "skills" / "osr-motion-lab"
        self.assertEqual(self.session_for(source), self.original_id(source))
        marker = self.workspace / ".openbot"
        marker.rmdir()
        self.assertEqual(self.session_for(self.mirror), self.original_id(self.mirror))
        marker.mkdir()
        (self.primary / "src" / "lab.py").unlink()
        self.assertEqual(self.session_for(self.mirror), self.original_id(self.mirror))

    def test_live_legacy_panel_requires_explicit_choice_and_never_takes_over(self):
        legacy = self.original_id(self.mirror)
        descriptor = lab.session_dir(legacy) / "preview.json"
        meta = dict(session=legacy, url="http://127.0.0.1:12345", key="test")
        descriptor.write_text(json.dumps(meta), encoding="utf-8")
        with patch("lab.request", return_value={"session": legacy}) as ping:
            for root in (self.primary, self.mirror):
                with self.assertRaisesRegex(ValueError, legacy) as conflict:
                    self.session_for(root)
                self.assertIn(self.original_id(self.primary), str(conflict.exception))
            self.assertEqual([call.args[1:] for call in ping.call_args_list],
                             [("ping",), ("ping",)])
        self.assertEqual(lab.read_descriptor(descriptor), meta)
        with patch("lab.request", side_effect=URLError(ConnectionRefusedError())):
            self.assertEqual(self.session_for(self.mirror), self.original_id(self.primary))

    def test_explicit_session_bypasses_mirror_discovery(self):
        output = StringIO()
        with (patch.object(sys, "argv", ["lab.py", "--session", "manual", "status"]),
              patch("lab.installed_session", side_effect=AssertionError("Default lookup")),
              redirect_stdout(output)):
            lab.main()
        self.assertEqual(json.loads(output.getvalue()), {"active": False})
