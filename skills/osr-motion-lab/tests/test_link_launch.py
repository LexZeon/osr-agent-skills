"""Repository launches against isolated hosts and simulated serial devices."""

from concurrent.futures import ThreadPoolExecutor
from contextlib import redirect_stderr, redirect_stdout
from io import StringIO
import json
import os
from pathlib import Path
import sys
from tempfile import TemporaryDirectory
from threading import Event, Thread
import time
from types import SimpleNamespace
import unittest
from unittest.mock import patch
from urllib.error import HTTPError
from urllib.request import Request

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "src"))
import hardware
import lab
from test_hardware import FakeSerial


class LinkLaunchTest(unittest.TestCase):
    def setUp(self):
        tmp = self.enterContext(TemporaryDirectory())
        self.enterContext(patch.dict(os.environ, {"LOCALAPPDATA": tmp}))
        self.driver = self.enterContext(patch("hardware.serial"))
        self.port = SimpleNamespace(vid=0x1234, pid=0xabcd, device="COM31")
        self.inventory = self.enterContext(patch("hardware.list_ports")).comports
        self.inventory.return_value = [self.port]
        self.link = FakeSerial([b"TCode v0.3\n"] + [
            f"{axis} 0 9999\n".encode() for axis in lab.AXES])
        self.link.in_waiting = 0
        self.driver.Serial.return_value = self.link
        self.open = self.enterContext(patch("lab.open_panel", return_value=False))
        session = lab.installed_session()
        descriptor = lab.session_dir(session) / "preview.json"
        worker = Thread(target=lab.serve, args=(session, descriptor), daemon=True)
        worker.start()
        for _ in range(100):
            self.meta = lab.read_descriptor(descriptor)
            if self.meta:
                break
            time.sleep(.025)
        self.assertIsNotNone(self.meta)
        self.addCleanup(worker.join, 5)
        self.addCleanup(lab.request, self.meta, "close", {})

    def launch(self, *args):
        output = StringIO()
        with (patch.object(sys, "argv", ["lab.py", "launch", "--brief", *args]),
              redirect_stdout(output)):
            lab.main()
        return json.loads(output.getvalue())

    def reply(self, language, *options):
        output = StringIO()
        args = ["lab.py", "launch", "--no-open", "--reply", language, *options]
        with patch.object(sys, "argv", args), redirect_stdout(output):
            lab.main()
        lines = output.getvalue().splitlines()
        self.assertEqual(len(lines), 1)
        self.assertIn("](" + self.meta["url"] + "/)", lines[0])
        return lines[0]

    def test_reply_reports_the_current_check_and_never_replays_a_previous_probe(self):
        lab.request(self.meta, "demo", {})
        zh = self.reply("zh-CN", "--check-usb", "1234:abcd")
        for item in ("模拟器", "六轴", "循环播放中", "真机未连接", "COM31",
                     "TCode v0.3", "六轴检查通过", "串口已释放"):
            self.assertIn(item, zh)
        self.assertNotIn("真机已连接", zh)
        self.assertFalse(self.link.is_open)
        lab.request(self.meta, "config", {"l0_only": True})
        en = self.reply("en")
        self.assertIn("Simulator · L0 only · Looping", en)
        self.assertIn("No active hardware connection", en)
        for stale in ("COM31", "TCode", "passed", "released"):
            self.assertNotIn(stale, en)
        self.driver.Serial.assert_called_once()
        self.open.assert_not_called()

    def test_shared_owner_reuses_live_panel_across_installations(self):
        owner = Path(os.environ["LOCALAPPDATA"]) / "osr-motion-lab" / "owner.json"
        owner.write_text(json.dumps(dict(session=self.meta["session"], profile="bench")))
        with (patch("lab.installed_session", side_effect=AssertionError("isolated panel")),
              patch("lab.launch_panel", side_effect=lambda meta, state, *a, **kw: state) as launch):
            live = self.launch("--no-open")
            self.assertEqual(live["url"], self.meta["url"] + "/")
            self.assertEqual(launch.call_args.kwargs["profile"], "bench")
            out = StringIO()
            with patch.object(sys, "argv", ["lab.py", "status"]), redirect_stdout(out):
                lab.main()
            self.assertEqual(json.loads(out.getvalue())["session"], self.meta["session"])
        self.driver.Serial.assert_not_called()

    def test_invalid_shared_owner_cannot_redirect_or_replace_explicit_session(self):
        owner = Path(os.environ["LOCALAPPDATA"]) / "osr-motion-lab" / "owner.json"
        for invalid in ('{}', '{"session":"../folder","profile":"bench"}',
                        '{"session":"panel-0123456789abcdef01234567","profile":"COM1"}'):
            owner.write_text(invalid)
            with self.assertRaises(ValueError):
                self.launch()
        out = StringIO()
        args = ["lab.py", "--session", self.meta["session"], "status"]
        with patch.object(sys, "argv", args), redirect_stdout(out):
            lab.main()
        self.assertEqual(json.loads(out.getvalue())["session"], self.meta["session"])
        self.driver.Serial.assert_not_called()

    def test_reply_marks_each_live_sample_and_stop(self):
        lab.request(self.meta, "demo", {})
        playing = self.reply("en")
        self.assertRegex(playing, r"Sampled at \d\d:\d\d:\d\d · \d+ frames")
        self.assertIn("Looping", playing)
        stopped = lab.request(self.meta, "stop", {})
        updated = self.reply("zh-CN")
        self.assertIn(f"采样 · {stopped['frames']} 帧", updated)
        self.assertIn("已停止", updated)
        self.assertNotIn("循环播放中", updated)

    def test_english_verified_reply_and_failed_check(self):
        result = self.reply("en", "--check-usb", "1234:abcd")
        self.assertIn("Six axes · Waiting for input", result)
        self.assertIn("Six-axis check passed, port released", result)
        self.assertNotIn("Hardware connected", result)
        self.inventory.return_value = []
        failed = self.reply("en", "--check-usb", "1234:abcd")
        self.assertIn("No matching USB device", failed)
        self.assertNotIn("COM31", failed)
        self.assertNotIn("passed", failed)
        with patch("lab.verify_panel", side_effect=ValueError("Missing asset")):
            failed = self.reply("zh-CN", "--check-usb", "1234:abcd")
        self.assertIn("面板检查失败", failed)
        self.assertNotIn("检查通过", failed)
        self.driver.Serial.assert_called_once()

    def test_reply_distinguishes_serial_simulation_and_active_hardware(self):
        lab.connect_preview(self.meta, "SIM", None)
        output = self.reply("zh-CN")
        self.assertIn("模拟串口 SIM", output)
        self.assertIn("真机未连接", output)
        self.assertIn("测量模式", output)
        summary = dict(self.launch("--no-open"), target="hardware", port="COM31",
                       physical_device_connected=True)
        self.assertIn("Hardware connected `COM31`", lab.panel_reply(summary, "en"))
        self.assertIn("真机已连接 `COM31`", lab.panel_reply(summary, "zh-CN"))
        self.driver.Serial.assert_not_called()

    def test_reply_labels_a_read_only_connection_without_changing_simulator_target(self):
        self.link.in_waiting = 0
        zh = self.reply("zh-CN", "--attach-usb", "1234:abcd")
        en = self.reply("en")
        for result, label, playback in (
                (zh, "真机已连接（只读，运动输出已锁定）", "模拟器 · 六轴 · 等待指令"),
                (en, "Hardware connected (read-only, motion output locked)",
                 "Simulator · Six axes · Waiting for input")):
            for item in (label, playback, "COM31", "TCode v0.3", " ".join(lab.AXES)):
                self.assertIn(item, result)
            self.assertNotIn("released", result)
            self.assertNotIn("已释放", result)
        self.assertEqual(list(self.link.frames), [b"D1\n", b"D2\n"])
        self.assertTrue(self.link.is_open)
        lab.request(self.meta, "connection", {"action": "disconnect"})
        self.assertNotIn("COM31", self.reply("en"))
        self.driver.Serial.assert_called_once()

    def test_reply_options_are_exclusive_to_launch(self):
        for args in (["launch", "--brief", "--reply", "en"], ["status", "--reply", "en"],
                     ["launch", "--reply", "fr"]):
            with (self.subTest(args=args), patch.object(sys, "argv", ["lab.py", *args]),
                  redirect_stderr(StringIO()), self.assertRaises(SystemExit) as error):
                lab.main()
            self.assertEqual(error.exception.code, 2)
        self.open.assert_not_called()

    def tab(self, name, close=False):
        url = self.meta["url"]
        if close:
            req = Request(url + "/api/panel-closed", json.dumps({"panel_id": name}).encode(),
                          {"Content-Type": "application/json", "Origin": url})
        else:
            req = Request(url + "/api/state", headers={"X-OSR-Panel": name})
        with lab.LOOPBACK.open(req, timeout=3) as reply:
            return json.load(reply)

    def test_close_and_reopen_only_after_last_tab_exits(self):
        self.assertTrue(self.tab("a")["panel_open"])
        self.tab("b")
        self.tab("a", close=True)
        self.assertTrue(self.launch()["panel_open"])
        self.open.assert_not_called()
        self.tab("b", close=True)
        self.open.side_effect = lambda _: self.tab("c")["panel_open"]
        reopened = self.launch()
        self.assertTrue(reopened["reused"] and reopened["browser_opened"])
        self.assertEqual(reopened["url"], self.meta["url"] + "/")
        self.assertTrue(self.launch()["panel_open"])
        self.open.assert_called_once()
        self.driver.Serial.assert_not_called()
        self.inventory.assert_not_called()

    def test_can_retry_immediately_if_browser_launch_fails(self):
        self.assertFalse(self.launch()["browser_opened"])
        self.open.side_effect = lambda _: self.tab("next")["panel_open"]
        self.assertTrue(self.launch()["panel_open"])
        self.assertEqual(self.open.call_count, 2)

    def test_simultaneous_messages_claim_only_one_browser_launch(self):
        presence = lab.PanelPresence()
        with ThreadPoolExecutor(max_workers=6) as pool:
            results = list(pool.map(lambda _: presence.update(claim=True), range(12)))
        self.assertEqual(sum(item["launch_browser"] for item in results), 1)
        presence.update("visible")
        with patch("lab.time.monotonic", return_value=time.monotonic() + 91):
            self.assertTrue(presence.update(claim=True)["launch_browser"])

    def test_read_only_port_survives_repeated_links_and_simulated_playback(self):
        start = lab.request(self.meta, "demo", {})
        for _ in range(3):
            report = self.launch("--no-open", "--attach-usb", "1234:abcd")
            self.assertEqual(report["target"], "simulator")
            self.assertEqual(report["usb_standby"]["port"], "COM31")
            self.assertTrue(report["physical_device_connected"])
            self.assertEqual(report["usb_check"]["status"], "standby")
            self.assertTrue(report["cycling"])
        self.assertTrue(self.launch("--no-open")["physical_device_connected"])
        self.assertIn("运动输出已锁定", self.reply("zh-CN", "--attach-usb", "1234:abcd"))
        self.assertEqual(lab.probe_session(self.meta, "auto")["source"], "standby")
        self.assertTrue(self.link.is_open)
        self.assertEqual(list(self.link.frames), [b"D1\n", b"D2\n"])
        self.driver.Serial.assert_called_once()
        self.inventory.assert_called_once()
        end = lab.request(self.meta, "connection", {"action": "disconnect"})
        self.assertFalse(self.link.is_open)
        self.assertNotIn("usb_standby", end)
        self.assertEqual(end["stream_id"], start["stream_id"])
        self.assertTrue(end["cycling"])

    def test_transfer_preserves_port_and_requires_travel_then_centering(self):
        self.launch("--no-open", "--attach-usb", "1234:abcd")
        with self.assertRaises(ValueError):
            lab.connect_preview(self.meta, "auto", None)
        with self.assertRaises(ValueError):
            lab.connect_preview(self.meta, "SIM", 50)
        with self.assertRaises(ValueError):
            lab.connect_preview(self.meta, "COM32", 50)
        live = lab.connect_preview(self.meta, "auto", 60)
        self.assertTrue(live["device_connected"] and live["measurement"]["active"])
        self.assertEqual(live["target"], "hardware")
        self.assertFalse(live["device_ready"])
        self.assertNotIn("usb_standby", live)
        with self.assertRaises(ValueError):
            lab.request(self.meta, "demo", {})
        self.assertEqual(self.launch("--no-open", "--attach-usb", "1234:abcd")
                         ["usb_check"]["status"], "connected")
        self.assertEqual(list(self.link.frames), [b"D1\n", b"D2\n"])
        self.driver.Serial.assert_called_once()
        lab.request(self.meta, "connection", {"action": "disconnect"})
        self.assertFalse(self.link.is_open)

    def test_standby_removal_does_not_reconnect_or_send_commands(self):
        self.launch("--no-open", "--attach-usb", "1234:abcd")
        self.link.close()
        for _ in range(35):
            state = lab.request(self.meta)
            if not state.get("usb_standby"):
                break
            time.sleep(.05)
        self.assertNotIn("usb_standby", state)
        self.assertEqual(state["usb_check"]["reason"], "disconnected")
        self.assertFalse(self.launch("--no-open")["physical_device_connected"])
        self.driver.Serial.assert_called_once()
        self.assertEqual(list(self.link.frames), [b"D1\n", b"D2\n"])

    def test_cancel_while_attaching_releases_handle(self):
        ready, resume = Event(), Event()
        original = hardware._axis_ranges

        def wait_for_disconnect(link):
            ready.set()
            resume.wait(3)
            return original(link)

        with patch.object(hardware, "_axis_ranges", wait_for_disconnect), ThreadPoolExecutor() as pool:
            attach = pool.submit(lab.request, self.meta, "attach-usb", {"selector": "1234:abcd"})
            self.assertTrue(ready.wait(2))
            lab.request(self.meta, "connection", {"action": "disconnect"})
            resume.set()
            self.assertEqual(attach.result(3)["reason"], "cancelled")
        self.assertFalse(self.link.is_open)
        self.assertNotIn("usb_standby", lab.request(self.meta))

    def test_only_explicit_usb_check_queries_firmware_and_releases_port(self):
        start = lab.request(self.meta, "demo", {})
        report = self.launch("--no-open", "--check-usb", "1234:aBcD")
        self.open.assert_not_called()
        self.assertTrue(report["cycling"])
        self.assertFalse(report["physical_device_connected"])
        self.assertEqual(report["usb_check"]["status"], "verified")
        self.assertEqual(report["usb_check"]["port"], "COM31")
        self.inventory.assert_called_once()
        self.assertEqual(report["usb_check"]["axes"], list(lab.AXES))
        self.assertEqual(list(self.link.frames), [b"D1\n", b"D2\n"])
        self.assertFalse(self.link.is_open)
        state = lab.request(self.meta, "state?tracks=1")
        self.assertEqual(state["usb_check"], report["usb_check"])
        self.assertEqual(state["stream_id"], start["stream_id"])
        self.assertEqual(state["ticket"], start["ticket"])
        self.assertNotIn("usb_check", self.launch("--no-open"))
        self.driver.Serial.assert_called_once()

    def test_no_generic_fallback_or_browser_initiated_probe(self):
        for selector in ("auto", "1234", "0000:*", "COM3"):
            with self.assertRaises(ValueError):
                self.launch("--check-usb", selector)
        for peers, status in (([], "unavailable"), ([self.port, self.port], "ambiguous")):
            self.inventory.return_value = peers + [
                SimpleNamespace(vid=0x9999, pid=0x8888, device="COM9")]
            report = self.launch("--no-open", "--check-usb", "1234:abcd")
            self.assertTrue(report["panel_ready"])
            self.assertEqual(report["usb_check"]["status"], status)
        url = self.meta["url"]
        req = Request(url + "/api/check-usb", b'{"selector":"1234:abcd"}',
                      {"Content-Type": "application/json", "Origin": url})
        with self.assertRaises(HTTPError) as denied:
            lab.LOOPBACK.open(req, timeout=3)
        self.assertEqual(denied.exception.code, 403)
        req = Request(url + "/api/attach-usb", b'{"selector":"1234:abcd"}',
                      {"Content-Type": "application/json", "Origin": url})
        with self.assertRaises(HTTPError) as denied:
            lab.LOOPBACK.open(req, timeout=3)
        self.assertEqual(denied.exception.code, 403)
        self.driver.Serial.assert_not_called()

    def test_serial_simulation_never_claims_a_physical_connection(self):
        lab.connect_preview(self.meta, "SIM", None)
        report = self.launch("--no-open", "--check-usb", "1234:abcd")
        self.assertEqual(report["target"], "serial_simulator")
        self.assertEqual(report["usb_check"]["status"], "skipped")
        self.assertFalse(report["physical_device_connected"])
        self.inventory.assert_not_called()

    def test_missing_pyserial_and_busy_port_keep_panel_usable(self):
        with patch.object(hardware, "serial", None):
            report = self.launch("--no-open", "--check-usb", "1234:abcd")
            self.assertEqual(report["usb_check"]["reason"], "pyserial_missing")
        with patch.object(self.link, "open", side_effect=PermissionError(13, "busy")):
            report = self.launch("--no-open", "--check-usb", "1234:abcd")
            self.assertTrue(report["panel_ready"])
            self.assertEqual(report["usb_check"]["status"], "busy")
            self.assertFalse(self.link.frames)
