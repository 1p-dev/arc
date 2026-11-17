"""The transcript of a fast-voice call, handed to the gateway line by line.

On a fast-voice call OpenAI Realtime hears and answers, so the agent never
runs and nothing writes the chat by itself. Two taps sit either side of the
Realtime service: the caller's finished transcription travels upstream from
it, the spoken reply's text downstream between the response's start and end.
Each line goes to the gateway through the tunnel (`control.transcript`), which
appends it to the call's chat.

THE ORDER IS THE CONVERSATION'S, NOT THE ORDER THE TEXT FINISHED IN. OpenAI
transcribes the caller's audio alongside the response, so the transcription of
a question can land after the answer's text (OpenAI's own reference says the
completed event "may come before or after the Response events"). Sent as they
finished, the answer was saved before its question, and the question then sat
against the caller's next line: two user rows in a row, which the model's turn
validation merges into one ("What do you know about me?Okay, um..."). So the
recorder keeps a slot for each conversation item the Realtime service creates,
in the server's order (`on_conversation_item_created`), fills each slot when its
text is finished, and sends from the front only what is filled. A caller item
whose transcription never comes (OpenAI's `transcription.failed`, which Pipecat
does not surface) is given up after a short hold so the lines behind it go on.

Each line carries the time it began, in milliseconds since the epoch: when the
caller started speaking, or when the voice model started its reply.
"""

from __future__ import annotations

import asyncio
import logging
import time
from dataclasses import dataclass
from typing import Any, Awaitable, Callable, Optional

from pipecat.frames.frames import (
    Frame,
    InterruptionFrame,
    LLMFullResponseEndFrame,
    LLMFullResponseStartFrame,
    TranscriptionFrame,
    TTSTextFrame,
    UserStartedSpeakingFrame,
)
from pipecat.processors.frame_processor import FrameDirection, FrameProcessor

logger = logging.getLogger(__name__)

# role, text, seq, at (ms since the epoch, when the line began)
SendLine = Callable[[str, str, int, int], Awaitable[None]]

# How long a caller's item may wait for its transcription before the lines
# behind it are sent without it. Transcription usually lands within a second
# or two of the caller stopping.
CALLER_HOLD_SECONDS = 10.0
# A reply's slot is filled when the response ends or is interrupted, which
# always happens; this only guards against a response the taps never saw end.
REPLY_HOLD_SECONDS = 180.0
# How long a caller's line waits after its latest transcription before it is
# sent. xAI's realtime API finishes an item's transcription more than once,
# each time with more of the line ("Can you speak with", then the whole
# question): sent at the first, the chat kept a fragment (Pip's call on mai,
# 2026-11-17). Each later one replaces the text until the line has settled.
CALLER_SETTLE_SECONDS = 2.5


# How many sent items the recorder remembers, to tell a repeated transcription from a new line.
_SENT_ITEMS_KEPT = 64


def _now_ms() -> int:
    return int(time.time() * 1000)


@dataclass
class _Line:
    role: str
    at: int
    opened: float
    item_id: Optional[str] = None
    text: Optional[str] = None
    # When the text was last set, on the recorder's clock.
    updated: float = 0.0

    @property
    def filled(self) -> bool:
        return self.text is not None


class RealtimeTranscriptRecorder:
    """Keeps the call's lines in conversation order and sends them, without holding up the call."""

    def __init__(
        self,
        send: SendLine,
        *,
        caller_hold: float = CALLER_HOLD_SECONDS,
        reply_hold: float = REPLY_HOLD_SECONDS,
        caller_settle: float = CALLER_SETTLE_SECONDS,
        clock: Callable[[], float] = time.monotonic,
        now_ms: Callable[[], int] = _now_ms,
    ) -> None:
        self._send = send
        self._caller_hold = caller_hold
        self._reply_hold = reply_hold
        self._caller_settle = caller_settle
        self._clock = clock
        self._now_ms = now_ms
        self._seq = 0
        self._lines: list[_Line] = []
        self._changed = asyncio.Event()
        self._worker: asyncio.Task | None = None
        self._stopped = False
        self._closing = False
        self._caller_started_at: Optional[int] = None
        # The items whose line has been sent, newest last: a repeat of one's
        # transcription is not a new line.
        self._sent_items: dict[str, None] = {}

    # -- what the taps and the service report ---------------------------------

    def caller_started(self) -> None:
        """The caller began speaking: the time their next line is dated with."""
        self._caller_started_at = self._now_ms()

    def conversation_item(self, item_id: str, item: Any) -> None:
        """A conversation item the Realtime service created, in the server's order.

        Only the caller's spoken items and the voice model's replies hold a
        place; text items the pipeline adds itself are not part of the call.
        The same event and item shape come from every Pipecat service on the
        OpenAI Realtime protocol (OpenAI's, Grok's), so this is not OpenAI's alone.
        """
        if not item_id or getattr(item, "type", None) != "message":
            return
        role = getattr(item, "role", None)
        if role == "user":
            content = getattr(item, "content", None) or []
            if content and all(getattr(part, "type", None) in ("input_text", "text") for part in content):
                return
            at = self._caller_started_at or self._now_ms()
            self._caller_started_at = None
        elif role == "assistant":
            at = self._now_ms()
        else:
            return
        if any(line.item_id == item_id for line in self._lines):
            return
        self._lines.append(_Line(role=role, at=at, opened=self._clock(), item_id=item_id))
        self._kick()

    def caller_line(self, text: str, item_id: Optional[str] = None) -> None:
        """The caller's finished transcription, for the item it belongs to.

        An item's transcription can finish more than once (xAI's realtime
        API, each time with more of the line, the last sometimes repeated).
        Before, each repeat found no open slot and went on the end as a new
        line, dated when it came: Wanda's call on mai (2026-11-16) kept a
        fragment, the whole line and a copy of it. A repeat for a line still
        waiting replaces its text, and the line waits until its text has
        settled (`CALLER_SETTLE_SECONDS`); one for a line already sent is
        dropped.
        """
        words = (text or "").strip()
        if item_id and item_id in self._sent_items:
            logger.debug("fast voice transcript: repeat transcription for item %s, already recorded", item_id)
            return
        waiting = next(
            (line for line in self._lines if line.role == "user" and line.filled and line.item_id == item_id),
            None,
        ) if item_id else None
        if waiting is not None:
            # A blank repeat never erases the words a line already has.
            if words:
                waiting.text = words
                waiting.updated = self._clock()
                self._kick()
            return
        slot = next(
            (line for line in self._lines if line.role == "user" and not line.filled and line.item_id == item_id),
            None,
        ) if item_id else None
        if slot is None:
            # No item seen for it: the line goes on the end, as it finished.
            at = self._caller_started_at or self._now_ms()
            self._caller_started_at = None
            slot = _Line(role="user", at=at, opened=self._clock(), item_id=item_id)
            self._lines.append(slot)
        slot.text = (text or "").strip()
        slot.updated = self._clock()
        self._kick()

    async def flush_callers(self, timeout: float = 2.0) -> None:
        """Send the caller's lines now, settled or not, and wait until they are sent (or `timeout`).

        Called before a request goes to the agent (`ask_agent`), which reads the
        caller's lines just before it: held for their transcription to settle,
        they were not in the chat yet when the agent ran, and Pip answered "I
        don't think you asked for French" (Pip's call on mai, 2026-11-17).
        """
        marked = [line for line in self._lines if line.role == "user" and line.filled]
        if not marked:
            return
        for line in marked:
            line.updated = float("-inf")
        self._kick()
        deadline = time.monotonic() + timeout
        while not self._stopped and time.monotonic() < deadline and any(
            queued is line for queued in self._lines for line in marked
        ):
            await asyncio.sleep(0.05)

    def reply_line(self, text: str) -> None:
        """The voice model's finished (or interrupted) reply, for its oldest open item.

        A reply that said nothing fills its own item's place, so the lines behind
        it go on; with no place of its own, as a response that only called a
        tool has none, it records nothing.
        """
        text = (text or "").strip()
        slot = next((line for line in self._lines if line.role == "assistant" and not line.filled), None)
        if slot is None:
            if not text:
                return
            slot = _Line(role="assistant", at=self._now_ms(), opened=self._clock())
            self._lines.append(slot)
        slot.text = text
        self._kick()

    # -- sending ---------------------------------------------------------------

    def _kick(self) -> None:
        if self._stopped:
            self._lines.clear()
            return
        self._changed.set()
        if self._worker is None:
            self._worker = asyncio.create_task(self._drain())

    def _deadline(self, line: _Line) -> float:
        return line.opened + (self._caller_hold if line.role == "user" else self._reply_hold)

    def _settled_at(self, line: _Line) -> float:
        """When a filled line may be sent: a caller's once its text has settled, a reply's at once."""
        return line.updated + self._caller_settle if line.role == "user" else line.updated

    async def _send_ready(self) -> None:
        """Send the filled lines at the front; give up a front slot held too long."""
        while self._lines and not self._stopped:
            head = self._lines[0]
            if head.filled and not self._closing and self._clock() < self._settled_at(head):
                return
            if not head.filled:
                if not self._closing and self._clock() < self._deadline(head):
                    return
                logger.warning(
                    "fast voice transcript: gave up waiting for the %s's words (item %s)",
                    "caller" if head.role == "user" else "voice model",
                    head.item_id or "?",
                )
                self._lines.pop(0)
                continue
            self._lines.pop(0)
            if head.item_id and head.text:
                self._sent_items[head.item_id] = None
                while len(self._sent_items) > _SENT_ITEMS_KEPT:
                    self._sent_items.pop(next(iter(self._sent_items)))
            if not head.text:
                continue
            seq = self._seq
            self._seq += 1
            try:
                await self._send(head.role, head.text, seq, head.at)
            except Exception as exc:  # the call goes on; the line is lost, and the log says so
                status = getattr(exc, "status_code", None)
                if status == 400:
                    # A runtime without `control.transcript`: stop asking.
                    logger.warning("fast voice transcript: the runtime cannot record lines (%s); stopping", exc)
                    self._stopped = True
                    self._lines.clear()
                    return
                logger.warning("fast voice transcript: line %d (%s) not recorded: %s", seq, head.role, exc)

    async def _drain(self) -> None:
        while True:
            self._changed.clear()
            await self._send_ready()
            if self._stopped or (self._closing and not self._lines):
                return
            timeout = None
            if self._lines:
                head = self._lines[0]
                wake = self._settled_at(head) if head.filled else self._deadline(head)
                timeout = max(0.0, wake - self._clock())
            try:
                await asyncio.wait_for(self._changed.wait(), timeout)
            except asyncio.TimeoutError:
                pass

    async def close(self, timeout: float = 10.0) -> None:
        """Send what is filled, in order, then stop; a slot still open now is not coming."""
        self._closing = True
        if self._worker is None:
            if not self._lines:
                return
            self._worker = asyncio.create_task(self._drain())
        self._changed.set()
        try:
            await asyncio.wait_for(self._worker, timeout)
        except asyncio.TimeoutError:
            logger.warning("fast voice transcript: gave up sending the last lines after %.0fs", timeout)
            self._worker.cancel()


def follow_realtime_conversation(realtime_service: Any, recorder: RealtimeTranscriptRecorder) -> None:
    """Give the recorder the Realtime service's conversation order.

    The handler is plain (not a coroutine) so it runs the moment Pipecat's
    event task starts, before the frames that follow the item reach a tap.
    """

    @realtime_service.event_handler("on_conversation_item_created")
    def _on_conversation_item_created(_service: Any, item_id: str, item: Any) -> None:
        # The chat's own earlier messages, replayed at the start of the call, are already in the chat.
        if item_id in getattr(realtime_service, "context_item_ids", ()):
            return
        recorder.conversation_item(item_id, item)


class RealtimeCallerTranscriptTap(FrameProcessor):
    """Sits before the Realtime service: records when the caller starts and what they said."""

    def __init__(self, recorder: RealtimeTranscriptRecorder) -> None:
        super().__init__()
        self._recorder = recorder

    async def process_frame(self, frame: Frame, direction: FrameDirection) -> None:
        await super().process_frame(frame, direction)
        if direction == FrameDirection.UPSTREAM:
            if isinstance(frame, UserStartedSpeakingFrame):
                self._recorder.caller_started()
            elif isinstance(frame, TranscriptionFrame):
                self._recorder.caller_line(frame.text, getattr(frame.result, "item_id", None))
        await self.push_frame(frame, direction)


class RealtimeReplyTranscriptTap(FrameProcessor):
    """Sits after the Realtime service: records each spoken reply, or what was said before an interruption.

    Only text between a response's start and end is a reply; the call's own
    cues ("connecting", "go ahead") pass outside any response and are skipped.
    A response Pipecat asks for itself, as after a tool's result, starts twice:
    when it is asked for and when its reply item arrives; the second start
    continues the same reply.
    """

    def __init__(self, recorder: RealtimeTranscriptRecorder) -> None:
        super().__init__()
        self._recorder = recorder
        self._in_response = False
        self._parts: list[str] = []

    def _finish(self) -> None:
        if self._in_response:
            self._recorder.reply_line("".join(self._parts))
        self._in_response = False
        self._parts = []

    async def process_frame(self, frame: Frame, direction: FrameDirection) -> None:
        await super().process_frame(frame, direction)
        if direction == FrameDirection.DOWNSTREAM:
            if isinstance(frame, LLMFullResponseStartFrame):
                if self._parts:
                    self._finish()
                self._in_response = True
            elif isinstance(frame, TTSTextFrame) and self._in_response:
                self._parts.append(frame.text)
            elif isinstance(frame, (LLMFullResponseEndFrame, InterruptionFrame)):
                self._finish()
        await self.push_frame(frame, direction)
