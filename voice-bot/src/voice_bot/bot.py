from __future__ import annotations

import logging
import warnings
from typing import Any, Callable

from pipecat.frames.frames import (
    LLMFullResponseStartFrame,
    LLMTextFrame,
    TTSAudioRawFrame,
    TTSStartedFrame,
    TTSStoppedFrame,
    TranscriptionFrame,
)
from pipecat.pipeline.pipeline import Pipeline
from pipecat.pipeline.runner import PipelineRunner
from pipecat.pipeline.task import PipelineTask
from pipecat.processors.aggregators.openai_llm_context import OpenAILLMContext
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


def _build_context_aggregator(llm):
    # Pipecat 0.0.105 still emits migration warnings for its context aggregator
    # path even though the universal pair is not exposed in the installed package.
    with warnings.catch_warnings():
        warnings.simplefilter("ignore", DeprecationWarning)
        context = OpenAILLMContext(messages=[])
        return llm.create_context_aggregator(context)


class SessionPhaseProcessor(FrameProcessor):
    def __init__(self, reporter: Callable[..., None], **kwargs):
        super().__init__(**kwargs)
        self._reporter = reporter
        self._seen_first_llm_text = False
        self._seen_first_tts_audio = False
        self._seen_transcript = False
        self._tts_audio_frames = 0
        self._tts_audio_bytes = 0

    async def process_frame(self, frame, direction: FrameDirection):
        await super().process_frame(frame, direction)

        if isinstance(frame, TranscriptionFrame) and frame.finalized and not self._seen_transcript:
            self._seen_transcript = True
            self._reporter(
                "stt_committed",
                message=f"Committed transcript: {frame.text}",
                data={"text": frame.text},
                status="listening",
            )
        elif isinstance(frame, LLMFullResponseStartFrame):
            self._seen_first_llm_text = False
            self._reporter(
                "llm_started",
                message="LLM response generation started",
                status="thinking",
            )
        elif isinstance(frame, LLMTextFrame) and frame.text.strip() and not self._seen_first_llm_text:
            self._seen_first_llm_text = True
            self._reporter(
                "llm_first_text",
                message=f"First bot text chunk: {frame.text.strip()}",
                data={"text": frame.text.strip()},
                status="thinking",
            )
        elif isinstance(frame, TTSStartedFrame):
            self._seen_first_tts_audio = False
            self._tts_audio_frames = 0
            self._tts_audio_bytes = 0
            self._reporter(
                "tts_started",
                message="TTS synthesis started",
                status="speaking",
            )
        elif isinstance(frame, TTSAudioRawFrame) and not self._seen_first_tts_audio:
            self._seen_first_tts_audio = True
            self._tts_audio_frames = 1
            self._tts_audio_bytes = len(frame.audio)
            self._reporter(
                "tts_first_audio_frame",
                message="First TTS audio frame emitted",
                data={"bytes": len(frame.audio)},
                status="speaking",
            )
            logger.debug("first tts audio frame bytes=%s", len(frame.audio))
        elif isinstance(frame, TTSAudioRawFrame):
            self._tts_audio_frames += 1
            self._tts_audio_bytes += len(frame.audio)
        elif isinstance(frame, TTSStoppedFrame):
            self._reporter(
                "tts_stopped",
                message="TTS synthesis stopped",
                data={
                    "audioFrames": self._tts_audio_frames,
                    "audioBytes": self._tts_audio_bytes,
                },
                status="speaking",
            )
            logger.debug(
                "tts stopped audio_frames=%s audio_bytes=%s",
                self._tts_audio_frames,
                self._tts_audio_bytes,
            )

        await self.push_frame(frame, direction)


def _ensure_audio_renegotiation(
    transport: SmallWebRTCTransport,
    connection: SmallWebRTCConnection,
    reporter: Callable[..., None],
) -> None:
    @transport.event_handler("on_client_connected")
    async def _on_client_connected(_transport, _client_connection):
        reporter(
            "peer_connected",
            message="Browser WebRTC peer connected",
            status="connected",
        )
        logger.debug("requesting SmallWebRTC renegotiation after audio track attach")
        connection.ask_to_renegotiate()

    @transport.event_handler("on_client_disconnected")
    async def _on_client_disconnected(_transport, _client_connection):
        reporter(
            "peer_disconnected",
            message="Browser WebRTC peer disconnected",
            status="disconnected",
        )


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
    _ensure_audio_renegotiation(transport, connection, report)
    transcript_phase_processor = SessionPhaseProcessor(report)
    llm_phase_processor = SessionPhaseProcessor(report)
    tts_phase_processor = SessionPhaseProcessor(report)

    report(
        "session_started",
        message=f"Voice pipeline started for agent {session.agent_id}",
        data={"agentId": session.agent_id},
        status="starting",
    )

    stt = build_stt_service(session, config)
    llm = build_llm_service(session, config)
    tts = build_tts_service(session, config)

    context_aggregator = _build_context_aggregator(llm)

    pipeline = Pipeline(
        [
            transport.input(),
            stt,
            transcript_phase_processor,
            context_aggregator.user(),
            llm,
            llm_phase_processor,
            tts,
            tts_phase_processor,
            transport.output(),
            context_aggregator.assistant(),
        ]
    )

    task = PipelineTask(
        pipeline,
        enable_tracing=False,
        idle_timeout_secs=300,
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
