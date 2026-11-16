"""Pipecat's loguru output, set up so it never carries call content.

No caller or reply text is ever stored, logs included. The bot's own lines go
through the standard logging module and record lengths only; Pipecat logs
through loguru, which starts at DEBUG, and Pipecat's DEBUG lines print the
caller's transcript, each reply chunk, the whole prompt context and the
interrupted text (a release check found them in `docker logs voice-bot` on
mai, 2026-11-13). So Pipecat's sinks start at INFO, and no setting takes them
lower: VOICE_BOT_LOG_LEVEL=debug lowers the bot's own lines only.

A few of Pipecat 1.16's INFO-and-above lines print a frame, a message or the
words themselves as well: "Error writing {frame} to transport", "timeout
waiting for {frame} ...", "Ignoring not RTVI message: {message}", "Received
non-JSON message: {message}", the realtime adapter's "Unhandled ... message:
{message}", "Failed to parse function call arguments: {arguments}", the TTS
service's "... produced no audio, not adding [{text}] to the context" and
"... no longer usable, not speaking [{text}]", and the text sequencer's
"Dropping word '{word}' ..." and "Dropping buffered word '{word}' ...". A frame
prints its words after a `text: ` label and a transport message after
`message: `, so every record is cut at the first such label or phrase, keeping
the part that says what went wrong. Tracebacks are written without variable
values (`diagnose=False`), since those hold the frames being processed.
"""

from __future__ import annotations

import logging
import re
import time
from typing import Any

from loguru import logger

_LOG_FORMAT = "{time:YYYY-MM-DD HH:mm:ss,SSS} {level} pipecat.{name} {message}"

# Where a frame's, a transport message's or a reply's words begin in a log line.
_CONTENT_LABEL = re.compile(r"\b(?:text|message|arguments): |\bnot (?:adding|speaking) \[|\bword '")
WITHHELD = "[withheld]"

# Repeated identical warnings (e.g. "No audio frame received") are logged the
# first time, then once every 30 seconds instead of every 2.
_THROTTLE_INTERVAL = 30.0
_throttled_messages: dict[str, float] = {}


def pipecat_log_level(configured: str) -> int:
    """INFO, or the configured level when it is higher: never below INFO."""
    level = logging.getLevelName(configured.upper())
    return max(level, logging.INFO) if isinstance(level, int) else logging.INFO


def withhold_content(message: str) -> str:
    """The message up to the first content label, with what follows withheld."""
    match = _CONTENT_LABEL.search(message)
    return message if match is None else message[: match.end()] + WITHHELD


def _withhold(record: dict[str, Any]) -> None:
    record["message"] = withhold_content(record["message"])


def _throttle(record: dict[str, Any]) -> bool:
    if record["level"].name != "WARNING":
        return True
    msg = record["message"]
    now = time.monotonic()
    last = _throttled_messages.get(msg)
    if last is not None and now - last < _THROTTLE_INTERVAL:
        return False
    _throttled_messages[msg] = now
    return True


def configure_pipecat_logging(configured_level: str, sinks: list[Any]) -> None:
    """Send Pipecat's loguru output to `sinks`, at INFO or above and without content."""
    logger.remove()  # loguru's default stderr sink, at DEBUG
    logger.configure(patcher=_withhold)
    level = pipecat_log_level(configured_level)
    for sink in sinks:
        logger.add(
            sink,
            format=_LOG_FORMAT,
            level=level,
            filter=_throttle,
            backtrace=False,
            diagnose=False,
        )
