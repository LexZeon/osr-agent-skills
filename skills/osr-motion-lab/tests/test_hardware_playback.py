"""Exercise the same preview host through its serial sink using only SIM."""

from concurrent.futures import ThreadPoolExecutor
from contextlib import closing, redirect_stdout
from http.client import HTTPConnection
from io import StringIO
import json
import os
from pathlib import Path
import subprocess
import sys
from tempfile import TemporaryDirectory
from threading import Event, Thread
import time
from types import SimpleNamespace
import unittest
from unittest.mock import patch
from urllib.error import HTTPError
from urllib.parse import urlsplit
from urllib.request import Request, urlopen

SRC = Path(__file__).resolve().parents[1] / "src"
sys.path.insert(0, str(SRC))
from hardware import HardwareSink
from lab import Playback, main, panel_summary, read_descriptor, request, serve, session_dir


class HardwarePlaybackTest(unittest.TestCase):
    def setUp(self):
        self.root = Path(self.enterContext(TemporaryDirectory()))
        self.enterContext(patch.dict(os.environ, {"LOCALAPPDATA": str(self.root)}))
        self.driver = self.enterContext(patch("hardware.serial"))
        self.catalog = self.enterContext(patch("hardware.list_ports")).comports
        self.catalog.return_value = []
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

    def test_centering_is_distinct_from_completed_calibration(self):
        player = self.player(ready=True)
        self.assertFalse(panel_summary(player.state())["calibration_complete"])
        player.command("measure", {"action": "exit"})
        self.assertTrue(panel_summary(player.state())["calibration_complete"])

    def test_idle_disconnect_and_last_center_tick_invalidate_readiness(self):
        for stage in ("idle", "centering", "holding"):
            with self.subTest(stage=stage):
                player = self.player(ready=stage != "centering")
                link = self.sink.link
                self.sink.port = "COM_FAKE"
                link.in_waiting = 0
                if stage == "centering":
                    player.command("measure", {"action": "center_all"})
                    self.advance(player, .1)
                    self.advance(player, 5.5)
                    self.assertEqual(self.sink.centering_phase, "stroke")
                    self.advance(player, 4.8)
                if stage == "holding":
                    player.command("measure", {"action": "exit"})
                count = len(link.frames)
                link.close()
                self.advance(player, .4 if stage == "centering" else 1.2)
                state = player.state()
                self.assertFalse(state["device_connected"])
                self.assertFalse(state["device_ready"])
                self.assertFalse(state["device_centering"])
                self.assertFalse(state["measurement"]["active"])
                self.assertEqual(state["phase"], "stopped")
                self.assertTrue(state["device_error"])
                self.assertEqual(len(link.frames), count)
                with self.assertRaises(ValueError):
                    player.command("demo", {})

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
        self.assertFalse((self.root / "hardware-measurement.json").exists())
        persisted = json.loads((self.root / "sim-serial-measurement.json").read_text())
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

    def test_agent_cycle_keeps_sending_all_six_axes_after_vertical_edit(self):
        player = self.player()
        ready = player.command("measure", {"action": "exit"})
        program = dict(
            ticket=ready["ticket"],
            l0=dict(low=.42, high=.58, up_hz=.5, down_hz=.4, accel=.3, decel=.3),
            move=dict(x=.13, y=.12, hz=.27, dir=1),
            tilt=dict(x=.13, y=.12, hz=.27, dir=-1, link="independent"),
            twist=dict(amp=.17, hz=.31, dir=1, link="independent"),
        )
        initial = player.command("play", program)
        axes = ("L0", "L1", "L2", "R0", "R1", "R2")
        for window in range(3):
            if window == 1:
                player.command("edit", dict(ticket=player.state()["ticket"],
                                            edits={"l0": {"low": .4, "high": .6}}))
            values = {axis: set() for axis in axes}
            self.sink.link.frames.clear()
            for _ in range(400):
                self.advance(player, .1)
            for packet in self.sink.link.frames:
                fields = packet.decode("ascii").split()
                self.assertEqual(tuple(field[:2] for field in fields), axes)
                for field in fields:
                    values[field[:2]].add(int(field[2:6]))
            for axis in axes:
                self.assertGreater(len(values[axis]), 1, axis)
            state = player.state()
            self.assertTrue(state["cycling"])
            self.assertFalse(state["l0_only"])
            self.assertEqual(state["stream_id"], initial["stream_id"])
        player.command("stop", {})
        last = player.state()["frames"]
        self.advance(player, 5)
        self.assertEqual(player.state()["frames"], last)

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

    def start_browser_preview(self, session):
        descriptor = self.root / "preview.json"
        host = Thread(target=serve, args=(session, descriptor), daemon=True)
        host.start()

        def close():
            meta = read_descriptor(descriptor)
            if host.is_alive() and meta:
                request(meta, "close", {})
            host.join(timeout=5)
            self.assertFalse(host.is_alive())

        self.addCleanup(close)
        for _ in range(100):
            meta = read_descriptor(descriptor)
            if meta is not None:
                break
            time.sleep(.025)
        self.assertIsNotNone(meta)
        return meta, descriptor

    def test_browser_polls_share_a_socket_and_requests_with_bodies_close(self):
        meta, _ = self.start_browser_preview("browser-poll-test")
        address = urlsplit(meta["url"])
        with closing(HTTPConnection(address.hostname, address.port, timeout=5)) as client:
            client.connect()
            poll_socket = client.sock
            for _ in range(10):
                client.request("GET", "/api/state")
                reply = client.getresponse()
                self.assertEqual((reply.version, reply.status), (11, 200))
                self.assertEqual(json.load(reply)["target"], "simulator")
                self.assertIs(client.sock, poll_socket)

            client.request("HEAD", "/index.html")
            reply = client.getresponse()
            self.assertEqual(reply.status, 200)
            self.assertEqual(reply.read(), b"")
            self.assertIs(client.sock, poll_socket)

            for method in ("GET", "HEAD"):
                with self.subTest(method=method):
                    client.request(method, "/api/state", body=b"unexpected")
                    reply = client.getresponse()
                    self.assertEqual(reply.status, 400)
                    self.assertEqual(reply.getheader("Connection"), "close")
                    reply.read()
                    self.assertIsNone(client.sock)

            headers = {"Origin": meta["url"], "Content-Type": "application/json"}
            client.request("POST", "/api/config", headers={**headers, "Content-Length": "invalid"})
            reply = client.getresponse()
            self.assertEqual(reply.status, 400)
            self.assertEqual(reply.getheader("Connection"), "close")
            reply.read()
            self.assertIsNone(client.sock)

            client.request("POST", "/api/config", headers=headers, body=b'{"mode":"free"}')
            reply = client.getresponse()
            self.assertEqual(reply.status, 200)
            self.assertEqual(reply.getheader("Connection"), "close")
            self.assertEqual(json.load(reply)["mode"], "free")
            self.assertIsNone(client.sock)

    def test_browser_switches_device_in_the_same_preview(self):
        meta, descriptor = self.start_browser_preview("browser-test")
        origin = meta["url"]

        def browser(action, payload=None, source=origin):
            message = Request(origin + "/api/" + action,
                              headers={"Content-Type": "application/json", "Origin": source},
                              data=None if payload is None else json.dumps(payload).encode())
            with urlopen(message, timeout=5) as reply:
                return json.load(reply)

        self.catalog.return_value = [
            SimpleNamespace(device="COM42", description="USB Serial"),
            SimpleNamespace(device="COM43", description="Bluetooth"),
        ]
        inventory = browser("ports")
        self.assertEqual(inventory, {"serial_available": True, "auto_port": "COM42", "ports": [
            {"device": "COM42", "description": "USB Serial", "likely": True},
            {"device": "COM43", "description": "Bluetooth", "likely": False},
        ]})

        browser("config", {"mode": "free", "l0_only": True})
        browser("thinking", {"enabled": True})
        browser("measure", {"action": "enter"})
        browser("measure", {"action": "limits", "axis": "L0", "low": 1000, "high": 9000})
        browser("measure", {"action": "exit"})
        software = browser("demo", {})

        options = {"action": "connect", "port": "SIM", "mm_total": 50}
        with self.assertRaises(HTTPError) as rejected:
            browser("connection", options, "http://localhost:8765")
        self.assertEqual(rejected.exception.code, 403)
        rejected.exception.close()
        self.assertEqual(browser("state")["target"], "simulator")

        link = self.driver.Serial.return_value
        link.open.side_effect = OSError("could not open port 'COM42': PermissionError(13)")
        with self.assertRaises(HTTPError) as busy:
            browser("connection", dict(options, port="auto"))
        with closing(busy.exception) as error:
            self.assertEqual(error.code, 400)
            self.assertEqual(json.load(error)["error"],
                             "Serial port COM42 is busy or access was denied.")
        link.close.assert_called_once_with()
        link.write.assert_not_called()
        retry = browser("state")
        self.assertFalse(retry["device_connecting"])
        self.assertEqual(retry["target"], "simulator")
        self.assertEqual(retry["control_revision"], software["control_revision"])

        connected = browser("connection", options)
        self.assertEqual(connected["target"], "hardware")
        self.assertEqual(connected["port"], "SIM")
        self.assertEqual(connected["mm_total"], 50)
        self.assertTrue(connected["device_connected"])
        self.assertFalse(connected["device_ready"])
        self.assertFalse(connected["device_centering"])
        self.assertTrue(connected["measurement"]["active"])
        self.assertEqual(connected["measurement"]["limits"]["L0"], [0, 9999])
        self.assertEqual(connected["tcode"], "")
        self.assertGreater(connected["control_revision"], software["control_revision"])
        with self.assertRaises(HTTPError) as blocked:
            browser("demo", {})
        self.assertEqual(blocked.exception.code, 400)
        blocked.exception.close()

        result = browser("connection", {"action": "disconnect"})
        self.assertEqual(read_descriptor(descriptor), meta)
        self.assertEqual(result["target"], "simulator")
        self.assertFalse(result["device_connected"])
        self.assertFalse(result["measurement"]["active"])
        self.assertFalse(result["cycling"])
        self.assertEqual(result["phase"], "stopped")
        self.assertEqual(result["measurement"]["limits"]["L0"], [1000, 9000])
        self.assertEqual(result["mode"], "free")
        self.assertTrue(result["l0_only"])
        self.assertTrue(result["thinking"])
        with self.assertRaises(HTTPError) as stale:
            browser("demo", {"expected_controls": software["control_revision"]})
        self.assertEqual(stale.exception.code, 400)
        stale.exception.close()

    def test_stop_cancels_pending_handshake_and_releases_late_sink(self):
        player = Playback("connection-race", self.root / "measurement.json",
                          hardware_settings=self.root / "hardware-measurement.json")
        sink = HardwareSink.open("SIM", 50)
        self.addCleanup(sink.close)
        opening, release = Event(), Event()

        def slow_open(*args, **kwargs):
            opening.set()
            self.assertTrue(release.wait(timeout=5), "The test never released the serial handshake")
            return sink

        options = {"action": "connect", "port": "SIM", "mm_total": 50}
        with patch.object(HardwareSink, "open", side_effect=slow_open):
            with ThreadPoolExecutor(max_workers=2) as pool:
                connecting = pool.submit(player.command, "connection", options)
                try:
                    self.assertTrue(opening.wait(timeout=2))
                    self.assertTrue(pool.submit(player.state).result(timeout=2)["device_connecting"])
                    stopped = pool.submit(player.command, "stop", {}).result(timeout=2)
                    self.assertEqual(stopped["phase"], "stopped")
                finally:
                    release.set()
                try:
                    connecting.result(timeout=3)
                except ValueError:
                    pass
        self.assertFalse(sink.active)
        self.assertFalse(sink.link.frames)
        state = player.state()
        self.assertFalse(state["device_connecting"])
        self.assertEqual(state["target"], "simulator")
        self.assertFalse(state["device_connected"])
        self.assertEqual(state["phase"], "stopped")

    def test_cli_lists_ports_without_starting_preview(self):
        session = "isolated-inventory-test"
        self.catalog.return_value = [SimpleNamespace(device="COM42", description="USB Serial")]
        inventory = {"serial_available": True, "auto_port": "COM42", "ports": [
            {"device": "COM42", "description": "USB Serial", "likely": True},
        ]}
        output = StringIO()
        with patch.object(sys, "argv", ["lab.py", "--session", session, "ports"]), \
                redirect_stdout(output):
            main()
        self.catalog.assert_called_once_with()
        self.driver.Serial.assert_not_called()
        self.assertEqual(json.loads(output.getvalue()), inventory)
        self.assertFalse((session_dir(session) / "preview.json").exists())

    def test_cli_start_opens_panel_by_default_and_preserves_url_on_failure(self):
        address = "http://127.0.0.1:12345"
        args = ["lab.py", "--session", "isolated-open-test", "start", "--hardware", "--port", "SIM"]
        for flags, expected in (([], True), (["--open"], False), (["--no-open"], None)):
            with self.subTest(flags=flags):
                output = StringIO()
                with (patch.object(sys, "argv", args + flags),
                      patch("lab.start", return_value={"url": address}),
                      patch("lab.request", return_value={"url": address + "/"}),
                      patch("lab.verify_panel") as verify,
                      patch("lab.webbrowser.open", return_value=True) as launch,
                      redirect_stdout(output)):
                    if expected is False:
                        launch.side_effect = OSError("No browser")
                    main()
                snapshot = json.loads(output.getvalue())
                verify.assert_called_once_with(address + "/")
                self.assertTrue(snapshot["panel_ready"])
                self.assertEqual(snapshot["url"], address + "/")
                if expected is None:
                    launch.assert_not_called()
                    self.assertNotIn("browser_opened", snapshot)
                else:
                    launch.assert_called_once_with(address + "/")
                    self.assertIs(snapshot["browser_opened"], expected)

    def test_cli_reuses_target_and_keeps_calibrations_separate(self):
        session = "isolated-cli-test"

        def command(*args, okay=True):
            if args[0] == "start":
                args = (*args, "--no-open")
            # Exercise the standalone CLI without site packages or PYTHONPATH.
            result = subprocess.run(
                [sys.executable, "-B", "-E", "-S", str(SRC / "lab.py"), "--session", session, *args],
                capture_output=True, text=True, timeout=20,
            )
            if not okay:
                self.assertNotEqual(result.returncode, 0)
                return result.stderr
            self.assertEqual(result.returncode, 0, result.stderr)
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
        self.assertEqual(command("ports"), {"serial_available": False,
                                            "ports": [], "auto_port": None})
        self.assertIn("requires pyserial", command("probe", okay=False))
        check = command("probe", "--port", "SIM")
        self.assertEqual(check["source"], "probe")
        self.assertEqual(check["port"], "SIM")
        self.assertFalse(check["device_connected"])
        self.assertEqual(len(check["device_ranges"]), 6)
        self.assertFalse(command("status")["active"])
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
        self.assertIn("--centered",
                      command("start", "--hardware", "--port", "SIM", "--centered", okay=False))
        self.assertEqual(command("status")["target"], "simulator")
        attached = command("start", "--hardware", "--port", "SIM")
        self.assertEqual(attached["url"], simulation["url"])
        self.assertEqual(attached["target"], "hardware")
        self.assertTrue(attached["device_connected"])
        self.assertFalse(attached["device_ready"])
        self.assertTrue(attached["measurement"]["active"])
        self.assertEqual(attached["measurement"]["limits"]["L1"], [2000, 8000])
        self.assertEqual(attached["frames"], 0)
        self.assertIn("different device", command("probe", okay=False))
        self.assertIn("changing ports", command("start", "--hardware", okay=False))
        cached = command("probe", "--port", "SIM")
        self.assertEqual(cached["source"], "session")
        self.assertTrue(cached["device_connected"])
        for key in ("url", "port", "firmware", "device_ranges"):
            self.assertEqual(cached[key], attached[key])
        self.assertIn("different device", command("probe", "--port", "OTHER", okay=False))
        released = command("disconnect")
        self.assertEqual(released["url"], simulation["url"])
        self.assertEqual(released["target"], "simulator")
        self.assertFalse(released["device_connected"])
        self.assertEqual(released["measurement"]["limits"]["L1"], [0, 9999])
        self.assertIn("Measure full L0 travel", command("connect", okay=False))
        reconnected = command("connect", "--port", "SIM", "--mm-total", "65")
        self.assertEqual(reconnected["url"], simulation["url"])
        self.assertEqual(reconnected["mm_total"], 65)
        self.assertTrue(reconnected["device_connected"])
        self.assertFalse(reconnected["device_ready"])
        self.assertEqual(reconnected["frames"], 0)
        self.assertEqual(command("disconnect")["target"], "simulator")
        self.assertEqual(command("status")["url"], simulation["url"])


if __name__ == "__main__":
    unittest.main()
