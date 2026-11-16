from __future__ import annotations

import asyncio
import logging
import re
import time
from dataclasses import dataclass
from typing import Callable, Literal

from pipecat.frames.frames import (
    BotStartedSpeakingFrame,
    BotStoppedSpeakingFrame,
    CancelFrame,
    EndFrame,
    ErrorFrame,
    InterimTranscriptionFrame,
    TTSAudioRawFrame,
    TranscriptionFrame,
    UserStartedSpeakingFrame,
    UserStoppedSpeakingFrame,
)
from pipecat.processors.frame_processor import FrameDirection, FrameProcessor


logger = logging.getLogger(__name__)

_WORD_RE = re.compile(r"[^\W_]+(?:['’-][^\W_]+)*", re.UNICODE)
_NO_SPACE_SCRIPT_RE = re.compile(
    r"[\u0e00-\u0e7f\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af]"
)
_URGENT_SINGLE_WORDS = frozenset(
    {
        "cancel",
        "enough",
        "no",
        "pause",
        "quiet",
        "stop",
        "wait",
    }
)


@dataclass
class AssistantTurnActivity:
    """Shared user/assistant turn state derived from Pipecat speaking frames."""

    assistant_active: bool = False
    user_turn_active: bool = False
    bot_speaking: bool = False
    response_speech_started: bool = False
    generation: int = 0

    def user_started(self) -> None:
        self.user_turn_active = True
        self.assistant_active = False
        self.bot_speaking = False
        self.response_speech_started = False

    def user_stopped(self) -> None:
        self.user_turn_active = False
        self.assistant_active = True
        self.bot_speaking = False
        self.response_speech_started = False
        self.generation += 1

    def bot_started(self) -> None:
        if self.user_turn_active:
            return
        self.assistant_active = True
        self.bot_speaking = True

    def spoken_response_started(self) -> None:
        if self.user_turn_active:
            return
        self.assistant_active = True
        self.response_speech_started = True

    def bot_stopped(self) -> bool:
        was_bot_speaking = self.bot_speaking
        self.bot_speaking = False
        response_completed = (
            was_bot_speaking
            and self.response_speech_started
            and not self.user_turn_active
        )
        if response_completed:
            self.assistant_active = False
            self.response_speech_started = False
        return response_completed

    def response_without_speech(self) -> None:
        if not self.user_turn_active:
            self.assistant_active = False
            self.response_speech_started = False

    def reset(self) -> None:
        self.assistant_active = False
        self.user_turn_active = False
        self.bot_speaking = False
        self.response_speech_started = False


@dataclass(frozen=True)
class AdmissionDecision:
    action: Literal["accept", "hold", "drop", "promote"]
    reason: str
    text: str
    final: bool
    assistant_generation: int


DecisionCallback = Callable[[AdmissionDecision], None]


class AssistantAudioActivityProcessor(FrameProcessor):
    """Marks real TTS audio without mistaking beeps or hold music for a reply."""

    def __init__(self, activity: AssistantTurnActivity, **kwargs):
        super().__init__(**kwargs)
        self._activity = activity

    async def process_frame(self, frame, direction: FrameDirection):
        await super().process_frame(frame, direction)
        if direction == FrameDirection.DOWNSTREAM and isinstance(frame, TTSAudioRawFrame):
            self._activity.spoken_response_started()
        await self.push_frame(frame, direction)


class TranscriptAdmissionProcessor(FrameProcessor):
    """Stops weak one-word fragments from cancelling an active assistant turn.

    A final one-word candidate is retained briefly. A continued or multiword
    utterance promotes it into a real interruption; otherwise it expires without
    reaching the turn controller, transcript UI or LLM context. Interim-only
    candidates follow the same timer but never enter context.
    """

    def __init__(
        self,
        activity: AssistantTurnActivity,
        *,
        hold_seconds: float = 0.9,
        on_decision: DecisionCallback | None = None,
        **kwargs,
    ):
        super().__init__(**kwargs)
        self._activity = activity
        self._hold_seconds = hold_seconds
        self._on_decision = on_decision
        self._pending_text = ""
        self._pending_key = ""
        self._pending_frame: TranscriptionFrame | None = None
        self._pending_final = False
        self._pending_started_at = 0.0
        self._pending_generation = 0
        self._expiry_task: asyncio.Task | None = None

    async def cleanup(self):
        self._clear_pending()
        await super().cleanup()

    async def process_frame(self, frame, direction: FrameDirection):
        await super().process_frame(frame, direction)

        if isinstance(frame, (EndFrame, CancelFrame, ErrorFrame)):
            self._drop_pending("pipeline_ended")
            self._activity.reset()
            await self.push_frame(frame, direction)
            return

        if direction == FrameDirection.UPSTREAM:
            self._update_activity(frame)
            await self.push_frame(frame, direction)
            return

        if not isinstance(frame, (TranscriptionFrame, InterimTranscriptionFrame)):
            await self.push_frame(frame, direction)
            return

        await self._handle_transcription(frame, direction)

    def _update_activity(self, frame) -> None:
        if isinstance(frame, UserStartedSpeakingFrame):
            self._drop_pending("accepted_turn_started")
            self._activity.user_started()
        elif isinstance(frame, UserStoppedSpeakingFrame):
            self._drop_pending("user_turn_stopped")
            self._activity.user_stopped()
        elif isinstance(frame, BotStartedSpeakingFrame):
            self._activity.bot_started()
        elif isinstance(frame, BotStoppedSpeakingFrame):
            if self._activity.bot_stopped():
                self._drop_pending("assistant_completed")

    async def _handle_transcription(self, frame, direction: FrameDirection) -> None:
        text = frame.text.strip()
        final = isinstance(frame, TranscriptionFrame)
        words = _words(text)

        if not words:
            self._emit("drop", "no_lexical_content", text, final)
            return

        if not self._activity.assistant_active or self._activity.user_turn_active:
            self._drop_pending("assistant_idle")
            self._emit("accept", "assistant_idle", text, final)
            await self.push_frame(frame, direction)
            return

        if not _is_single_word_candidate(text, words):
            await self._promote_pending(frame, direction, "multiword_speech")
            return

        word = words[0]
        if word in _URGENT_SINGLE_WORDS:
            self._drop_pending("urgent_command")
            self._emit("accept", "urgent_command", text, final)
            await self.push_frame(frame, direction)
            return

        key = _normalise(text)
        if self._pending_text and key != self._pending_key:
            if self._pending_final:
                await self._promote_pending(frame, direction, "follow_on_speech")
                return

            # Interim STT hypotheses commonly evolve from fragments such as
            # "ye" to "yes". Treat that as a revision, not as a second word.
            self._pending_text = text
            self._pending_key = key

        self._hold(frame, text, key, final)

    def _hold(self, frame, text: str, key: str, final: bool) -> None:
        if not self._pending_text:
            self._pending_text = text
            self._pending_key = key
            self._pending_started_at = time.monotonic()
            self._pending_generation = self._activity.generation
            self._expiry_task = asyncio.create_task(self._expire_pending())

        if final:
            self._pending_frame = frame
            self._pending_final = True

        self._emit("hold", "single_word_candidate", text, final)

    async def _promote_pending(self, frame, direction: FrameDirection, reason: str) -> None:
        had_pending = bool(self._pending_text)
        pending_frame = self._pending_frame
        pending_text = self._pending_text
        current_text = frame.text.strip()
        final = isinstance(frame, TranscriptionFrame)

        self._clear_pending()
        if pending_frame is not None and not _contains_candidate(current_text, pending_text):
            await self.push_frame(pending_frame, direction)

        self._emit("promote" if had_pending else "accept", reason, current_text, final)
        await self.push_frame(frame, direction)

    async def _expire_pending(self) -> None:
        try:
            await asyncio.sleep(self._hold_seconds)
            self._drop_pending("single_word_timeout")
        except asyncio.CancelledError:
            return

    def _drop_pending(self, reason: str) -> None:
        if not self._pending_text:
            return

        text = self._pending_text
        final = self._pending_final
        generation = self._pending_generation
        age_ms = (time.monotonic() - self._pending_started_at) * 1000
        self._clear_pending()
        # Content-free on purpose: the length only, never the caller's words.
        logger.info(
            "voice transcript candidate dropped: chars=%d final=%s reason=%s age_ms=%.0f generation=%d",
            len(text),
            final,
            reason,
            age_ms,
            generation,
        )
        self._emit("drop", reason, text, final, generation=generation)

    def _clear_pending(self) -> None:
        task = self._expiry_task
        if task and not task.done() and task is not asyncio.current_task():
            task.cancel()
        self._expiry_task = None
        self._pending_text = ""
        self._pending_key = ""
        self._pending_frame = None
        self._pending_final = False
        self._pending_started_at = 0.0
        self._pending_generation = 0

    def _emit(
        self,
        action: Literal["accept", "hold", "drop", "promote"],
        reason: str,
        text: str,
        final: bool,
        *,
        generation: int | None = None,
    ) -> None:
        if not self._on_decision:
            return
        self._on_decision(
            AdmissionDecision(
                action=action,
                reason=reason,
                text=text,
                final=final,
                assistant_generation=(
                    self._activity.generation if generation is None else generation
                ),
            )
        )


def _words(text: str) -> list[str]:
    return [match.group(0).casefold() for match in _WORD_RE.finditer(text)]


def _is_single_word_candidate(text: str, words: list[str]) -> bool:
    if len(words) != 1:
        return False

    # Scripts that commonly omit spaces need a conservative approximation.
    # Short acknowledgements such as "好的" still qualify, while a phrase such
    # as "请稍等" must not be quarantined as one long regex token.
    script_characters = _NO_SPACE_SCRIPT_RE.findall(text)
    return len(script_characters) <= 2


def _normalise(text: str) -> str:
    return " ".join(_words(text))


def _contains_candidate(text: str, candidate: str) -> bool:
    current = _normalise(text)
    previous = _normalise(candidate)
    return bool(previous and (current == previous or current.startswith(f"{previous} ")))
