"""Profiles and D0 checks use only temporary data and a fake serial handle."""

import json
import os
from pathlib import Path
import sys
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "src"))
from paired import load_profile, verify_identity


def example():
    return dict(usb="ABcd:0123", identity="Test controller", firmware="TCode v0.3",
                travel_ceiling_mm=1000, max_offset=1000, max_step=20)


class ProfileTests(unittest.TestCase):
    def setUp(self):
        self.base = Path(self.enterContext(TemporaryDirectory()))
        self.enterContext(patch.dict(os.environ, {"LOCALAPPDATA": str(self.base)}))
        self.path = self.base / "osr-motion-lab" / "profiles" / "Test_2-a.json"

    def save(self, profile):
        self.path.parent.mkdir(parents=True, exist_ok=True)
        self.path.write_text(json.dumps(profile), encoding="utf-8-sig")

    def test_explicit_profile_and_boundaries(self):
        for item in (example(), dict(example(), max_offset=1, max_step=1,
                                     firmware="TCode v0.4", travel_ceiling_mm=250.5)):
            self.save(item)
            self.assertEqual(load_profile("Test_2-a"), item)

    def test_full_range_must_be_explicit_and_exclusive(self):
        full = dict(example(), use_device_ranges=True)
        del full["max_offset"]
        for step in (1, 21, 80):
            data = dict(full, max_step=step)
            self.save(data)
            self.assertEqual(load_profile("Test_2-a"), data)
        for key in full:
            self.save({k: v for k, v in full.items() if k != key})
            with self.subTest(missing=key), self.assertRaises(ValueError):
                load_profile("Test_2-a")
        for key, values in {
            "use_device_ranges": [None, False, 0, 1, "true", [], {}],
            "max_offset": [None, 1, 1000],
            "max_step": [True, False, 0, -1, 81, 1.0, "40"],
            "travel_ceiling_mm": [0, None, float("inf")],
            "unexpected": [True],
        }.items():
            for value in values:
                self.save(dict(full, **{key: value}))
                with self.subTest(key=key, value=value), self.assertRaises(ValueError):
                    load_profile("Test_2-a")

    def test_missing_is_not_created_and_fallback_matches_session_root(self):
        with self.assertRaisesRegex(ValueError, "not found"):
            load_profile("Test_2-a")
        self.assertFalse(self.path.parent.exists())
        self.path = self.base / ".cache" / self.path.relative_to(self.base)
        self.save(example())
        with patch.dict(os.environ, {"LOCALAPPDATA": ""}), patch.object(
                Path, "home", return_value=self.base):
            self.assertEqual(load_profile("Test_2-a"), example())

    def test_reject_path_names_and_windows_device_aliases(self):
        for name in ("", None, 3, ".", "..", "../a", "a/b", "a\\b", "/a", "a:b",
                     "x.json", "a b", "a\n", "名字", "COM1", "nul", "CON", "Lpt9"):
            with self.subTest(name=name), self.assertRaisesRegex(ValueError, "name"):
                load_profile(name)
        with patch.dict(os.environ, {"LOCALAPPDATA": "relative"}), self.assertRaises(
                ValueError):
            load_profile("Test_2-a")

    def test_reject_linked_file(self):
        self.path.parent.mkdir(parents=True)
        other = self.base / "other.json"
        other.write_text(json.dumps(example()), encoding="utf-8")
        try:
            self.path.symlink_to(other)
        except OSError:
            # Some Windows accounts cannot create symlinks. Model the same
            # redirected resolution without requiring elevated permissions.
            with patch.object(Path, "resolve", side_effect=[self.base, other]):
                with self.assertRaisesRegex(ValueError, "without links"):
                    load_profile("Test_2-a")
            return
        with self.assertRaisesRegex(ValueError, "without links"):
            load_profile("Test_2-a")

    def test_reject_missing_duplicate_unknown_fields_and_incorrect_types(self):
        for key in example():
            data = example()
            data.pop(key)
            self.save(data)
            with self.subTest(missing=key), self.assertRaises(ValueError):
                load_profile("Test_2-a")
        for data in (None, [], dict(example(), other=True)):
            self.save(data)
            with self.assertRaises(ValueError):
                load_profile("Test_2-a")
        for raw in ("{", '{"max_step": 1, "max_step": 2}'):
            self.path.write_text(raw, encoding="utf-8")
            with self.assertRaises(ValueError):
                load_profile("Test_2-a")
        for key, values in {
            "usb": ["auto", "0000:*", "123:1234", "0000:ZZZZ", 1234],
            "identity": ["", " ", "line\rbreak", "line\nbreak", "x\x00", "a" * 257, []],
            "firmware": ["TCode v0.2", "TCode v0.3.1", "TCode v0.4 ", None],
            "travel_ceiling_mm": [False, True, "50", 0, -2, float("inf"), float("nan"),
                                  10 ** 400],
            "max_offset": [False, True, "20", 1.0, 0, 1001],
            "max_step": [True, 2.0, -1, 0, 21],
        }.items():
            for value in values:
                self.save(dict(example(), **{key: value}))
                with self.subTest(key=key, value=value), self.assertRaises(ValueError):
                    load_profile("Test_2-a")


class FakeSerial:
    def __init__(self, *chunks):
        self.chunks = iter(chunks)
        self.events = []
        self.timeout = None

    def reset_input_buffer(self):
        self.events.append("reset")

    def write(self, data):
        self.events.append(data)
        return len(data)

    def readline(self, size):
        return next(self.chunks, b"")[:size]


class IdentityTests(unittest.TestCase):
    def test_exact_d0_only_and_restore_timeout(self):
        for chunks in ((b"Test controller\n",), (b"\r\n", b"Test ", b"controller\r\n")):
            link = FakeSerial(*chunks)
            self.assertIsNone(verify_identity(link, "TCode v0.3", example()))
            self.assertEqual(link.events, ["reset", b"D0\n"])
            self.assertIsNone(link.timeout)

    def test_wrong_firmware_sends_nothing(self):
        link = FakeSerial()
        with self.assertRaisesRegex(ValueError, "firmware"):
            verify_identity(link, "TCode v0.4", example())
        self.assertEqual(link.events, [])

    def test_wrong_response_never_matches_a_substring_or_a_later_line(self):
        for reply in (b"test controller\n", b"Test controller \n", b"Test\n",
                      b"Test controller\r\r\n", b"\xff\n", b"a" * 300):
            link = FakeSerial(reply, b"Test controller\n")
            with self.assertRaisesRegex(ValueError, "D0") as raised:
                verify_identity(link, "TCode v0.3", example())
            self.assertNotIn(example()["identity"], str(raised.exception))
            self.assertIsNone(link.timeout)
            self.assertEqual(link.events, ["reset", b"D0\n"])

    def test_timeout_rejects_partial_and_late_responses(self):
        for reply, ticks in ((b"Test controller", [0, 0, 0.1, 1.5]),
                             (b"Test controller\n", [0, 0, 1.6])):
            link = FakeSerial(reply)
            with patch("paired.time.monotonic", side_effect=ticks), self.assertRaisesRegex(
                    ValueError, "timed out"):
                verify_identity(link, "TCode v0.3", example())
            self.assertIsNone(link.timeout)

    def test_serial_error_and_short_write_are_explicit(self):
        link = FakeSerial()
        with patch.object(link, "write", return_value=2), self.assertRaisesRegex(
                ValueError, "Incomplete D0"):
            verify_identity(link, "TCode v0.3", example())
        with patch.object(link, "readline", side_effect=OSError()), self.assertRaisesRegex(
                ValueError, "communication failed"):
            verify_identity(link, "TCode v0.3", example())
        self.assertIsNone(link.timeout)


if __name__ == "__main__":
    unittest.main()
