"""Per-chat thinking preference shared with thinking.mjs."""

import hashlib
import json
import os
from functools import lru_cache
from pathlib import Path
from tempfile import NamedTemporaryFile
import time


def preference_path(session):
    base = Path(os.environ.get("LOCALAPPDATA") or Path.home() / ".cache")
    name = hashlib.sha256(session.encode("utf-8")).hexdigest() + ".json"
    return base / "osr-agent-skills" / "thinking" / name


def retry_sharing(operation):
    """An atomic replacement can briefly conflict with a Windows reader."""
    for attempt in range(6):
        try:
            return operation()
        except PermissionError:
            if os.name != "nt" or attempt == 5:
                raise
            time.sleep(0.01 * (attempt + 1))


def read_thinking(session):
    path = preference_path(session)
    try:
        modified = retry_sharing(path.stat)
        return read_cached(path, modified.st_ino, modified.st_mtime_ns, modified.st_size)
    except FileNotFoundError:
        return False


@lru_cache(maxsize=256)
def read_cached(path, inode, timestamp, size):
    # State polling uses metadata to notice changes without holding a read
    # handle open for the same preference on every animation frame.
    data = json.loads(retry_sharing(lambda: path.read_text(encoding="utf-8")))
    if not isinstance(data, dict):
        raise ValueError("Invalid thinking preference")
    return data.get("enabled") is True


def write_thinking(session, enabled):
    if type(enabled) is not bool:
        raise ValueError("Thinking must be on or off")
    path = preference_path(session)
    path.parent.mkdir(parents=True, mode=0o700, exist_ok=True)
    temp = None
    try:
        with NamedTemporaryFile(mode="w", encoding="utf-8", dir=path.parent,
                                suffix=".tmp", delete=False) as handle:
            temp = Path(handle.name)
            json.dump({"enabled": enabled}, handle)
        retry_sharing(lambda: os.replace(temp, path))
    finally:
        if temp is not None:
            temp.unlink(missing_ok=True)
