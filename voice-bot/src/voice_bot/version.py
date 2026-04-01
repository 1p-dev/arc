"""Build version, stamped at Docker build time via build-info.json."""
from __future__ import annotations

import json
from datetime import datetime, timezone
from pathlib import Path

_version: str | None = None


def _dev_version() -> str:
    """Generate a MM.DD.HHMM timestamp version for dev builds."""
    now = datetime.now(timezone.utc)
    return f"{now.month:02d}.{now.day:02d}.{now.hour:02d}{now.minute:02d}"


def get_version() -> str:
    global _version
    if _version is not None:
        return _version
    try:
        info = json.loads(Path("/app/build-info.json").read_text())
        v = info.get("version", "")
        _version = v if v and v != "0.0.0" else _dev_version()
    except Exception:
        _version = _dev_version()
    return _version
