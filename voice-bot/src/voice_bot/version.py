"""Build version, stamped at Docker build time via build-info.json."""
from __future__ import annotations

import json
from pathlib import Path

_version: str | None = None


def get_version() -> str:
    global _version
    if _version is not None:
        return _version
    try:
        info = json.loads(Path("/app/build-info.json").read_text())
        _version = info.get("version", "0.0.0")
    except Exception:
        _version = "0.0.0"
    return _version
