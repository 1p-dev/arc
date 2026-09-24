"""The transcript of a fast-voice call, handed to the gateway line by line.

On a fast-voice call OpenAI Realtime hears and answers, so the agent never
runs and nothing writes the chat by itself. Two taps sit either side of the
Realtime service: the caller's finished transcription travels upstream from
it, the spoken reply's text downstream between the response's start and end.
Each finished line goes to the gateway in order, one at a time, through the
tunnel (`control.transcript`), which appends it to the call's chat.
"""

from __future__ import annotations

import asyncio
import logging
from typing import Awaitable, Callable

from pipecat.frames.frames import (
    Frame,
    InterruptionFrame,
    LLMFullResponseEndFrame,
    LLMFullResponseStartFrame,
    TranscriptionFrame,
    TTSTextFrame,
)
from pipecat.processors.frame_processor import FrameDirection, FrameProcessor

logger = logging.getLogger(__name__)

SendLine = Callable[[str, str, int], Awaitable[None]]


class RealtimeTranscriptRecorder:
    """Numbers each finished line and sends it, in order, without holding up the call."""

    def __init__(self, send: SendLine) -> None:
        self._send = send
        self._seq = 0
        self._queue: asyncio.Queue[tuple[str, str, int] | None] = asyncio.Queue()
        self._worker: asyncio.Task | None = None
        self._stopped = False

    def record(self, role: str, text: str) -> None:
        line = (text or "").strip()
        if not line or self._stopped:
            return
        seq = self._seq
        self._seq += 1
        self._queue.put_nowait((role, line, seq))
        if self._worker is None:
            self._worker = asyncio.create_task(self._drain())

    async def _drain(self) -> None:
        while True:
            item = await self._queue.get()
            if item is None:
                return
            role, text, seq = item
            try:
                await self._send(role, text, seq)
            except Exception as exc:  # the call goes on; the line is lost, and the log says so
                status = getattr(exc, "status_code", None)
                if status == 400:
                    # A runtime without `control.transcript`: stop asking.
                    logger.warning("fast voice transcript: the runtime cannot record lines (%s); stopping", exc)
                    self._stopped = True
                    return
                logger.warning("fast voice transcript: line %d (%s) not recorded: %s", seq, role, exc)

    async def close(self, timeout: float = 10.0) -> None:
        """Send what is queued, then stop."""
        if self._worker is None:
            return
        self._queue.put_nowait(None)
        try:
            await asyncio.wait_for(self._worker, timeout)
        except asyncio.TimeoutError:
            logger.warning("fast voice transcript: gave up sending the last lines after %.0fs", timeout)
            self._worker.cancel()


class RealtimeCallerTranscriptTap(FrameProcessor):
    """Sits before the Realtime service: records the caller's finished transcription."""

    def __init__(self, recorder: RealtimeTranscriptRecorder) -> None:
        super().__init__()
        self._recorder = recorder

    async def process_frame(self, frame: Frame, direction: FrameDirection) -> None:
        await super().process_frame(frame, direction)
        if direction == FrameDirection.UPSTREAM and isinstance(frame, TranscriptionFrame):
            self._recorder.record("user", frame.text)
        await self.push_frame(frame, direction)


class RealtimeReplyTranscriptTap(FrameProcessor):
    """Sits after the Realtime service: records each spoken reply, or what was said before an interruption.

    Only text between a response's start and end is a reply; the call's own
    cues ("connecting", "go ahead") pass outside any response and are skipped.
    """

    def __init__(self, recorder: RealtimeTranscriptRecorder) -> None:
        super().__init__()
        self._recorder = recorder
        self._in_response = False
        self._parts: list[str] = []

    def _finish(self) -> None:
        if self._in_response:
            self._recorder.record("assistant", "".join(self._parts))
        self._in_response = False
        self._parts = []

    async def process_frame(self, frame: Frame, direction: FrameDirection) -> None:
        await super().process_frame(frame, direction)
        if direction == FrameDirection.DOWNSTREAM:
            if isinstance(frame, LLMFullResponseStartFrame):
                self._finish()
                self._in_response = True
            elif isinstance(frame, TTSTextFrame) and self._in_response:
                self._parts.append(frame.text)
            elif isinstance(frame, (LLMFullResponseEndFrame, InterruptionFrame)):
                self._finish()
        await self.push_frame(frame, direction)
