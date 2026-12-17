"""Read explicit, local device profiles and check a controller without motion."""

import json
import math
import os
from pathlib import Path
import re
import time


_FIELDS = {"usb", "identity", "firmware", "travel_ceiling_mm", "max_step"}
_FIRMWARE_TIMED = {"usb", "identity", "firmware", "use_device_ranges", "firmware_timed"}
_FIRMWARE = ("TCode v0.3", "TCode v0.4")
_MAX_ID_BYTES = 256


def _unique_object(pairs):
    result = dict(pairs)
    if len(pairs) != len(result):
        raise ValueError("Duplicate field in device profile.")
    return result


def _identity_bytes(value):
    if (not isinstance(value, str) or not value.strip() or not value.isprintable()
            or len(value.encode("utf-8")) > _MAX_ID_BYTES):
        raise ValueError("Device identity must be a complete printable D0 line.")
    return value.encode("utf-8")


def _check_name(name):
    if (not isinstance(name, str) or not re.fullmatch(r"[a-zA-Z0-9_][a-zA-Z0-9_-]{0,249}", name)
            or re.fullmatch(r"CON|PRN|AUX|NUL|COM[0-9]|LPT[0-9]", name, re.I)):
        raise ValueError("Use a local profile name containing ASCII letters, digits, _ or -.")


def shared_owner():
    """Return the single-owner assignment only when explicitly configured locally."""
    base = Path(os.environ.get("LOCALAPPDATA") or Path.home() / ".cache")
    if not base.is_absolute():
        raise ValueError("Device profile root must be an absolute path.")
    path = base.resolve() / "osr-motion-lab" / "owner.json"
    try:
        path.lstat()
    except FileNotFoundError:
        return None
    try:
        if path.resolve(strict=True) != path or not path.is_file():
            raise ValueError("The shared panel assignment must be a local file.")
        data = json.loads(path.read_text(encoding="utf-8-sig"), object_pairs_hook=_unique_object)
    except (OSError, RuntimeError, ValueError) as exc:
        raise ValueError("Cannot read the shared Motion Lab owner.json.") from exc
    if (not isinstance(data, dict) or data.keys() != {"session", "profile"}
            or not isinstance(data["session"], str)
            or not re.fullmatch("panel-[0-9a-f]{24}", data["session"])):
        raise ValueError("Expected a profile and panel session in owner.json.")
    _check_name(data["profile"])
    return data


def load_profile(name):
    """Load one named JSON profile. Never create a default or infer limits."""
    _check_name(name)
    base = Path(os.environ.get("LOCALAPPDATA") or Path.home() / ".cache")
    if not base.is_absolute():
        raise ValueError("Device profile root must be an absolute path.")
    try:
        path = base.resolve() / "osr-motion-lab" / "profiles" / (name + ".json")
        if path.resolve(strict=True) != path or not path.is_file():
            raise ValueError("Device profile must be a regular local file without links.")
        raw = path.read_text(encoding="utf-8-sig")
    except FileNotFoundError as exc:
        raise ValueError("Device profile not found. Configure the local profile first.") from exc
    except (OSError, RuntimeError, UnicodeError) as exc:
        raise ValueError("Could not read the local device profile.") from exc
    try:
        data = json.loads(raw, object_pairs_hook=_unique_object)
    except (json.JSONDecodeError, RecursionError) as exc:
        raise ValueError("Invalid device profile JSON.") from exc
    validate_profile(data)
    return data


def validate_profile(data):
    """Require an explicit choice between a midpoint window and verified D2 ranges."""
    if not isinstance(data, dict) or data.keys() not in (
            _FIELDS | {"max_offset"}, _FIELDS | {"use_device_ranges"}, _FIRMWARE_TIMED):
        raise ValueError("Device profile requires " + ", ".join(sorted(_FIELDS))
                         + " and exactly one of max_offset or use_device_ranges.")
    if not isinstance(data["usb"], str) or not re.fullmatch(
            r"[0-9a-fA-F]{4}:[0-9a-fA-F]{4}", data["usb"]):
        raise ValueError("Device profile usb must use hexadecimal VID:PID.")
    _identity_bytes(data["identity"])
    if data["firmware"] not in _FIRMWARE:
        raise ValueError("Device profile firmware must be TCode v0.3 or TCode v0.4.")
    if "firmware_timed" in data:
        if data["firmware_timed"] is not True or data["use_device_ranges"] is not True:
            raise ValueError("Firmware timing requires explicit full device ranges.")
        return
    travel = data["travel_ceiling_mm"]
    try:
        valid = type(travel) in (int, float) and math.isfinite(travel) and travel > 0
    except OverflowError:
        valid = False
    if not valid:
        raise ValueError("travel_ceiling_mm must be a positive finite number.")
    if "use_device_ranges" in data:
        if data["use_device_ranges"] is not True:
            raise ValueError("use_device_ranges must be true when specified.")
        step_limit = 80
    else:
        if type(data["max_offset"]) is not int or not 1 <= data["max_offset"] <= 1000:
            raise ValueError("max_offset must be an integer from 1 to 1000.")
        step_limit = 20
    if type(data["max_step"]) is not int or not 1 <= data["max_step"] <= step_limit:
        raise ValueError(f"max_step must be an integer from 1 to {step_limit}.")


def verify_identity(link, firmware, profile):
    """Require a fresh, exact D0 line from the already-selected USB device."""
    if firmware not in _FIRMWARE or firmware != profile.get("firmware"):
        raise ValueError("Controller firmware does not match the paired profile.")
    expected = _identity_bytes(profile.get("identity"))
    deadline = time.monotonic() + 1.5
    original_timeout = getattr(link, "timeout", 0)
    adjusted = False
    try:
        link.reset_input_buffer()
        if link.write(b"D0\n") != 3:
            raise ValueError("Incomplete D0 query.")
        line = bytearray()
        try:
            while (remaining := deadline - time.monotonic()) > 0:
                if original_timeout is None or original_timeout > remaining:
                    link.timeout = remaining
                    adjusted = True
                chunk = link.readline(_MAX_ID_BYTES + 2 - len(line))
                if time.monotonic() >= deadline:
                    break
                if not chunk:
                    time.sleep(0.01)
                    continue
                line.extend(chunk)
                if line.endswith(b"\n"):
                    response = line[:-1].removesuffix(b"\r")
                    if not response:
                        line.clear()
                        continue
                    if response != expected:
                        raise ValueError("D0 identity does not match the paired profile.")
                    return
                if len(line) >= _MAX_ID_BYTES + 2:
                    raise ValueError("D0 identity line exceeds the permitted length.")
        finally:
            if adjusted:
                link.timeout = original_timeout
    except OSError as exc:
        raise ValueError("Serial communication failed during the D0 identity check.") from exc
    raise ValueError("D0 identity query timed out without a complete response.")
