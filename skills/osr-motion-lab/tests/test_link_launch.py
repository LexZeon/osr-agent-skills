"""Repository launches against isolated hosts and simulated serial devices."""

from concurrent.futures import ThreadPoolExecutor
from contextlib import redirect_stdout
from io import StringIO
import json
import os
from pathlib import Path
import sys
from tempfile import TemporaryDirectory
from threading import Thread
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
