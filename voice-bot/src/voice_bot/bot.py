from __future__ import annotations

import logging
import random
import time
from typing import Any, Callable

from pipecat.frames.frames import (
    BotStartedSpeakingFrame,
    ErrorFrame,
    InterruptionFrame,
    LLMFullResponseEndFrame,
    LLMFullResponseStartFrame,
    TTSAudioRawFrame,
    TTSSpeakFrame,
    TTSStartedFrame,
    TTSStoppedFrame,
    TranscriptionFrame,
)
from pipecat.pipeline.pipeline import Pipeline
from pipecat.pipeline.runner import PipelineRunner
from pipecat.pipeline.task import PipelineTask
from pipecat.audio.vad.silero import SileroVADAnalyzer
from pipecat.processors.aggregators.llm_context import LLMContext
from pipecat.processors.aggregators.llm_response_universal import (
    LLMContextAggregatorPair,
    LLMUserAggregatorParams,
)
from pipecat.processors.frame_processor import FrameDirection, FrameProcessor
from pipecat.transports.base_transport import TransportParams
from pipecat.transports.smallwebrtc.connection import SmallWebRTCConnection
from pipecat.transports.smallwebrtc.transport import SmallWebRTCTransport

from voice_bot.chat.openclaw import build_llm_service
from voice_bot.config import AppConfig
from voice_bot.control.openclaw import OpenClawControlError, end_voice_session
from voice_bot.models import SessionDescriptor
from voice_bot.providers import build_stt_service, build_tts_service


logger = logging.getLogger(__name__)
PhaseReporter = Callable[[str], None]

GREETING_TEXT = "Connected."

# Phrases spoken to the user when pipeline errors occur.
ERROR_PHRASES_TRANSIENT = [
    "Hold on, there's been a hiccup. Let me try again.",
    "Something went wrong on my end. Give me a moment.",
    "I'm having a bit of trouble. Trying again now.",
    "Sorry about that, let me reconnect.",
    "One moment, I ran into an issue. Retrying.",
]

ERROR_PHRASES_TIMEOUT = [
    "The backend is taking longer than expected. Hang tight.",
    "Still waiting on a response. Bear with me.",
    "There's a delay on the server side. I'll keep trying.",
    "The connection is slow right now. One moment please.",
]

ERROR_PHRASES_FATAL = [
    "I'm sorry, something has gone wrong and I can't recover. Please try reconnecting.",
    "There's been a serious error. You may need to start a new call.",
]


def _build_voice_system_message(session: SessionDescriptor) -> str:
    """Build a system message describing the live voice connection."""
    parts = [f"[Voice call active | Agent: {session.agent_id}]"]

    stt = f"{session.stt_provider}/{session.stt_model}"
    if session.stt_language:
        stt += f" ({session.stt_language})"
    parts.append(f"[STT: {stt}]")

    tts = f"{session.tts_provider}/{session.tts_model}"
    if session.tts_voice_id:
        tts += f" voice {session.tts_voice_id}"
    parts.append(f"[TTS: {tts}]")

    parts.append("[Transport: pipecat → smallwebrtc → browser]")

    return "\n".join(parts)


def _build_context_aggregator(session: SessionDescriptor):
    context = LLMContext()
    context.set_messages([{"role": "system", "content": _build_voice_system_message(session)}])
    return LLMContextAggregatorPair(
        context,
        user_params=LLMUserAggregatorParams(
            vad_analyzer=SileroVADAnalyzer(),
            user_turn_stop_timeout=0.5,
        ),
    )


class SessionPhaseProcessor(FrameProcessor):
    """Reports key pipeline phases with timing to the caller."""

    def __init__(self, reporter: Callable[..., None], **kwargs):
        super().__init__(**kwargs)
        self._reporter = reporter
        self._stt_commit_time: float | None = None

    async def process_frame(self, frame, direction: FrameDirection):
        await super().process_frame(frame, direction)

        if isinstance(frame, TranscriptionFrame) and frame.finalized:
            self._stt_commit_time = time.monotonic()
            self._reporter(
                "stt_committed",
                message=f"STT committed: {frame.text}",
                data={"text": frame.text},
                status="listening",
            )

        elif isinstance(frame, LLMFullResponseStartFrame) and self._stt_commit_time:
            delay = (time.monotonic() - self._stt_commit_time) * 1000
            logger.info("latency: STT commit → LLM start = %.0fms", delay)
            self._reporter(
                "llm_started",
                message=f"LLM started ({delay:.0f}ms after STT commit)",
                data={"latency_ms": round(delay)},
                status="thinking",
            )

        elif isinstance(frame, BotStartedSpeakingFrame) and self._stt_commit_time:
            delay = (time.monotonic() - self._stt_commit_time) * 1000
            logger.info("latency: STT commit → TTS speaking = %.0fms", delay)
            self._reporter(
                "tts_speaking",
                message=f"TTS started speaking ({delay:.0f}ms after STT commit)",
                data={"latency_ms": round(delay)},
                status="speaking",
            )
            self._stt_commit_time = None

        await self.push_frame(frame, direction)


class ContextResetProcessor(FrameProcessor):
    """Resets LLMContext to the system message after each assistant turn.

    OpenClaw manages conversation history server-side via the session key.
    Pipecat must send only the system context + current user message each
    turn, not the accumulated history.  This processor resets the shared
    LLMContext once the assistant aggregator has finished processing the
    turn (or on interruption).
    """

    def __init__(self, context: LLMContext, **kwargs):
        super().__init__(**kwargs)
        self._context = context
        # Snapshot the initial system messages so we can restore them.
        self._initial_messages = list(context.get_messages())

    async def process_frame(self, frame, direction: FrameDirection):
        await super().process_frame(frame, direction)
        if isinstance(frame, (LLMFullResponseEndFrame, InterruptionFrame)):
            msg_count = len(self._context.get_messages())
            base_count = len(self._initial_messages)
            if msg_count > base_count:
                self._context.set_messages(list(self._initial_messages))
                reason = "interruption" if isinstance(frame, InterruptionFrame) else "turn end"
                logger.debug("context reset (%s): cleared %d turn messages", reason, msg_count - base_count)
        await self.push_frame(frame, direction)


class ErrorSpeakProcessor(FrameProcessor):
    """Catches ErrorFrames and speaks a status message to the user.

    Also logs key pipeline frames passing between LLM and TTS for diagnostics.
    """

    def __init__(self, reporter: Callable[..., None], **kwargs):
        super().__init__(**kwargs)
        self._reporter = reporter
        self._last_error_time: float = 0
        self._cooldown_secs: float = 5.0

    def _pick_phrase(self, error: ErrorFrame) -> str:
        error_text = (error.error or "").lower()

        if error.fatal:
            return random.choice(ERROR_PHRASES_FATAL)

        if "timeout" in error_text or "timed out" in error_text:
            return random.choice(ERROR_PHRASES_TIMEOUT)

        return random.choice(ERROR_PHRASES_TRANSIENT)

    async def process_frame(self, frame, direction: FrameDirection):
        await super().process_frame(frame, direction)

        # Log key frames passing between LLM and TTS.
        if isinstance(frame, LLMFullResponseStartFrame):
            logger.info("LLM→TTS: response started")
        elif isinstance(frame, LLMFullResponseEndFrame):
            logger.info("LLM→TTS: response ended")
        elif isinstance(frame, TTSStartedFrame):
            logger.info("LLM→TTS: TTS started producing audio")
        elif isinstance(frame, TTSStoppedFrame):
            logger.info("LLM→TTS: TTS stopped producing audio")
        elif isinstance(frame, TTSAudioRawFrame):
            logger.debug("LLM→TTS: TTS audio chunk (%d bytes)", len(frame.audio) if frame.audio else 0)

        if isinstance(frame, ErrorFrame):
            logger.warning("pipeline ErrorFrame: %s (fatal=%s)", frame.error, frame.fatal)
            if not frame.fatal:
                now = time.monotonic()
                if now - self._last_error_time >= self._cooldown_secs:
                    self._last_error_time = now
                    phrase = self._pick_phrase(frame)
                    logger.warning("speaking error to user: %s", phrase)
                    self._reporter(
                        "pipeline_error",
                        message=f"Error spoken to user: {phrase}",
                        data={"cause": frame.error},
                        status="error",
                    )
                    await self.push_frame(TTSSpeakFrame(text=phrase), FrameDirection.DOWNSTREAM)

        await self.push_frame(frame, direction)


async def run_voice_session(
    connection: SmallWebRTCConnection,
    session: SessionDescriptor,
    config: AppConfig,
    reporter: Callable[..., None] | None = None,
) -> None:
    def report(
        phase: str,
        *,
        message: str | None = None,
        data: dict[str, Any] | None = None,
        status: str | None = None,
    ) -> None:
        if reporter:
            reporter(phase, message=message, data=data, status=status)

    logger.info(
        "starting voice session agent=%s session_key=%s stt=%s/%s tts=%s/%s",
        session.agent_id,
        session.session_key,
        session.stt_provider,
        session.stt_model,
        session.tts_provider,
        session.tts_model,
    )

    transport = SmallWebRTCTransport(
        connection,
        TransportParams(
            audio_in_enabled=True,
            audio_out_enabled=True,
        ),
    )

    phase_processor = SessionPhaseProcessor(report)
    error_speaker = ErrorSpeakProcessor(report)

    report(
        "session_started",
        message=f"Voice pipeline started for agent {session.agent_id}",
        data={"agentId": session.agent_id},
        status="starting",
    )

    stt = build_stt_service(session, config)
    llm = build_llm_service(session, config)
    tts = build_tts_service(session, config)

    context_aggregator = _build_context_aggregator(session)
    # OpenClaw owns conversation history via the session key.  Reset the
    # local LLMContext after each turn so only the current user message is
    # sent to /v1/chat/completions on the next request.
    context_reset = ContextResetProcessor(context_aggregator.user().context)

    pipeline = Pipeline(
        [
            transport.input(),
            stt,
            phase_processor,
            context_aggregator.user(),
            llm,
            error_speaker,
            tts,
            transport.output(),
            context_aggregator.assistant(),
            context_reset,
        ]
    )

    task = PipelineTask(
        pipeline,
        enable_tracing=False,
        idle_timeout_secs=300,
    )

    # Event handlers registered after task creation so greeting can be queued.
    @transport.event_handler("on_client_connected")
    async def _on_client_connected(_transport, _client_connection):
        report(
            "peer_connected",
            message="Browser WebRTC peer connected",
            status="connected",
        )
        # NOTE: Do NOT call connection.ask_to_renegotiate() here.
        # replaceTrack() (done internally by Pipecat when the pipeline starts)
        # is seamless and doesn't need renegotiation. Triggering a renegotiation
        # causes the browser's remote track to stop and be replaced, which hits
        # the SmallWebRTC SDK race condition (onTrackStarted only fires on
        # "unmute" event, missing tracks that are already unmuted).
        # Queue a short greeting through TTS to test the audio path immediately.
        logger.info("queuing audio-path test greeting: %r", GREETING_TEXT)
        await task.queue_frame(TTSSpeakFrame(text=GREETING_TEXT))

    @transport.event_handler("on_client_disconnected")
    async def _on_client_disconnected(_transport, _client_connection):
        report(
            "peer_disconnected",
            message="Browser WebRTC peer disconnected",
            status="disconnected",
        )

    runner = PipelineRunner(
        name=f"voice-session:{session.agent_id}",
        handle_sigint=False,
        handle_sigterm=False,
    )

    try:
        await runner.run(task)
        report(
            "session_finished",
            message="Voice pipeline finished cleanly",
            status="finished",
        )
    finally:
        if config.chat.target == "openclaw":
            try:
                await end_voice_session(session, config)
            except OpenClawControlError as exc:
                if exc.status_code == 404:
                    logger.debug(
                        "OpenClaw voice session already absent agent=%s session_key=%s",
                        session.agent_id,
                        session.session_key,
                    )
                else:
                    logger.exception(
                        "failed to end OpenClaw voice session agent=%s session_key=%s",
                        session.agent_id,
                        session.session_key,
                    )
            except Exception:
                logger.exception(
                    "failed to end OpenClaw voice session agent=%s session_key=%s",
                    session.agent_id,
                    session.session_key,
                )
        report(
            "session_closed",
            message="Voice pipeline closed",
            status="closed",
        )
