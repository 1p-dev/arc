"""What the caller's camera shows during a call.

A phone on a call can turn its camera on and point it at something: a broken
machine, a page, a screen. While the camera is on it sends the latest still,
about one every few seconds, as an RTVI ``client-message`` (``t`` is
``camera-frame``, ``d`` holds ``mime`` and base64 ``data``); ``camera-off``
ends it. The still rides with the caller's next spoken turn as an OpenAI
``image_url`` part, which the runtime's chat-completions entry reads as the
turn's image (runtime/src/gateway/openai-http.ts resolveImagesForRequest), so
the agent sees what the caller is looking at when they ask about it. The
call's rules (runtime/assets/skills/channel-voice/SKILL.md, "The Caller's
Camera") tell the agent what such a picture is, so the turn carries no words
of ours that could land in the transcript as the caller's.

Only the turn being asked carries a still: the context the bot keeps holds the
words alone, and the request says the still is the camera's
(``VOICE_CAMERA_HEADER``), so the runtime sends it to the model with that turn
and never writes it to the chat (runtime/src/sessions/transient-images.ts). A
long call does not send every picture again with every turn, and none is kept.
A resume after a reconnect (chat/player_one.py) carries none.
"""

from __future__ import annotations

import base64
import logging
import time
from typing import Any, Callable

# A still older than this is not what the caller is looking at any more.
CAMERA_FRAME_MAX_AGE_S = 15.0
# The largest still taken, decoded. A phone sends a JPEG of about 100 KB.
CAMERA_FRAME_MAX_BYTES = 1_500_000
CAMERA_FRAME_TYPES = frozenset({"image/jpeg", "image/png", "image/webp"})


def _is_picture(mime: str, raw: bytes) -> bool:
    """Whether the bytes start as the type says: a cut or corrupt still would fail every turn until it expired."""
    if mime == "image/jpeg":
        return raw.startswith(b"\xff\xd8\xff")
    if mime == "image/png":
        return raw.startswith(b"\x89PNG\r\n\x1a\n")
    return len(raw) >= 12 and raw[:4] == b"RIFF" and raw[8:12] == b"WEBP"

logger = logging.getLogger(__name__)


class CameraFrameTracker:
    """The latest still from the caller's camera, while the camera is on."""

    def __init__(self, clock: Callable[[], float] = time.monotonic):
        self._clock = clock
        self._frame: tuple[str, str, float] | None = None

    def set(self, mime: Any, data: Any) -> bool:
        """Keeps a still the phone sent; False (and nothing kept) for one that is not a picture this takes."""
        if not isinstance(mime, str) or mime not in CAMERA_FRAME_TYPES or not isinstance(data, str) or not data:
            return False
        if len(data) > CAMERA_FRAME_MAX_BYTES * 4 // 3 + 4:
            return False
        try:
            raw = base64.b64decode(data, validate=True)
        except (ValueError, TypeError):
            return False
        if not _is_picture(mime, raw):
            return False
        if self._frame is None:
            logger.info("camera: on, first still %d KB", len(data) * 3 // 4 // 1024)
        self._frame = (mime, data, self._clock())
        return True

    def clear(self) -> None:
        if self._frame is not None:
            logger.info("camera: off")
        self._frame = None

    def fresh(self) -> tuple[str, str] | None:
        """The still to send with a turn now, if the camera is on and the still is recent."""
        if self._frame is None:
            return None
        mime, data, at = self._frame
        if self._clock() - at > CAMERA_FRAME_MAX_AGE_S:
            return None
        return mime, data


def with_camera_frame(messages: list[dict[str, Any]] | None, frame: tuple[str, str] | None) -> list[dict[str, Any]] | None:
    """The request's messages with the still added to the last user message.

    A new list and a new last message: the context the bot keeps is not changed.
    """
    if not messages or frame is None:
        return messages
    for index in range(len(messages) - 1, -1, -1):
        message = messages[index]
        if message.get("role") != "user":
            continue
        content = message.get("content")
        if isinstance(content, str):
            parts: list[dict[str, Any]] = [{"type": "text", "text": content}]
        elif isinstance(content, list):
            if any(isinstance(part, dict) and part.get("type") == "image_url" for part in content):
                return messages
            parts = list(content)
        else:
            return messages
        mime, data = frame
        parts.append({"type": "image_url", "image_url": {"url": f"data:{mime};base64,{data}"}})
        updated = list(messages)
        updated[index] = {**message, "content": parts}
        logger.info("camera: a still went with the caller's turn (%d KB)", len(data) * 3 // 4 // 1024)
        return updated
    return messages
