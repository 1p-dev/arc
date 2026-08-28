"""Voice-bot version.

The version is stamped at BUILD time into /app/build-info.json (see
voice-bot/Dockerfile):

  - CI release builds -- the images rolled to k8s -- write the git release
    tag, e.g. "0.3.23".
  - Every other build writes the bare "0.0.0" sentinel (no fabricated stamp).

At runtime get_version() reports the stamped tag for releases, and for the
0.0.0 sentinel (or a missing file, e.g. a pure local run) falls back to a
date-stamp dev version in M.D.HHMM form, e.g. "6.8.2306". This mirrors the
search-indexer (services/search-indexer/src/server.ts) so both non-release components
read the same way: a real tag on k8s, a date build otherwise.

The gateway pulls this over the tunnel `auth_ok` handshake and shows it on the
Settings -> Site panel and the Voice Health section, so "v6.8.2306" there means
a dev/untagged build and "v0.3.23" means a release.
"""
from __future__ import annotations

import json
from datetime import datetime, timezone
from pathlib import Path

_version: str | None = None


def _dev_version() -> str:
    """Date-stamp dev version (M.D.HHMM), matching the search-indexer."""
    now = datetime.now(timezone.utc)
    return f"{now.month}.{now.day}.{now.hour:02d}{now.minute:02d}"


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
