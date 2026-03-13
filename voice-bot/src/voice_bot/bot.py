from __future__ import annotations

import logging
import warnings

from pipecat.pipeline.pipeline import Pipeline
from pipecat.pipeline.runner import PipelineRunner
from pipecat.pipeline.task import PipelineTask
from pipecat.processors.aggregators.openai_llm_context import OpenAILLMContext
from pipecat.transports.base_transport import TransportParams
from pipecat.transports.smallwebrtc.connection import SmallWebRTCConnection
from pipecat.transports.smallwebrtc.transport import SmallWebRTCTransport

from voice_bot.chat.openclaw import build_llm_service
from voice_bot.config import AppConfig
from voice_bot.control.openclaw import OpenClawControlError, end_voice_session
from voice_bot.models import SessionDescriptor
from voice_bot.providers import build_stt_service, build_tts_service


logger = logging.getLogger(__name__)


def _build_context_aggregator(llm):
    # Pipecat 0.0.105 still emits migration warnings for its context aggregator
    # path even though the universal pair is not exposed in the installed package.
    with warnings.catch_warnings():
        warnings.simplefilter("ignore", DeprecationWarning)
        context = OpenAILLMContext(messages=[])
        return llm.create_context_aggregator(context)


async def run_voice_session(
    connection: SmallWebRTCConnection,
    session: SessionDescriptor,
    config: AppConfig,
) -> None:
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

    stt = build_stt_service(session, config)
    llm = build_llm_service(session, config)
    tts = build_tts_service(session, config)

    context_aggregator = _build_context_aggregator(llm)

    pipeline = Pipeline(
        [
            transport.input(),
            stt,
            context_aggregator.user(),
            llm,
            tts,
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
