from __future__ import annotations

import logging
import time
from collections import deque
from typing import AsyncGenerator

from pipecat.frames.frames import Frame
from pipecat.services.elevenlabs.stt import (
    CommitStrategy,
    ElevenLabsRealtimeSTTService,
    ElevenLabsRealtimeSTTSettings,
)
from pipecat.services.elevenlabs.tts import ElevenLabsTTSService, ElevenLabsTTSSettings
from pipecat.services.openai.stt import OpenAIRealtimeSTTService
from pipecat.services.openai.tts import OpenAITTSService
from pipecat.transcriptions.language import Language

from voice_bot.config import AppConfig
from voice_bot.models import SessionDescriptor

logger = logging.getLogger(__name__)


# ---------------------------------------------------------------------------
# ElevenLabs TTS with context-count guard
# ---------------------------------------------------------------------------
# ElevenLabs allows at most 5 simultaneous contexts per WebSocket connection.
# Rapid user interruptions can open/close contexts faster than ElevenLabs
# frees them server-side, hitting the limit.  This subclass tracks recent
# context closes and forces a WebSocket reconnect (which drops all server-
# side state) when we risk exceeding the limit.

_CONTEXT_WINDOW_SECS = 12.0  # time window for tracking recent closes
_CONTEXT_CLOSE_THRESHOLD = 4  # reconnect after this many closes in the window


class GuardedElevenLabsTTSService(ElevenLabsTTSService):
    """ElevenLabsTTSService with a context-count guard.

    Forces a WebSocket reconnect when too many contexts have been closed in
    a short window, preventing the "Maximum simultaneous contexts exceeded"
    error from ElevenLabs.
    """

    def __init__(self, **kwargs):
        super().__init__(**kwargs)
        self._recent_closes: deque[float] = deque()

    def _prune_closes(self):
        cutoff = time.monotonic() - _CONTEXT_WINDOW_SECS
        while self._recent_closes and self._recent_closes[0] < cutoff:
            self._recent_closes.popleft()

    async def _close_context(self, context_id: str):
        await super()._close_context(context_id)
        self._recent_closes.append(time.monotonic())

    async def run_tts(self, text: str, context_id: str) -> AsyncGenerator[Frame, None]:
        self._prune_closes()
        if len(self._recent_closes) >= _CONTEXT_CLOSE_THRESHOLD:
            logger.info(
                "context guard: %d closes in last %.0fs, reconnecting WebSocket",
                len(self._recent_closes),
                _CONTEXT_WINDOW_SECS,
            )
            self._recent_closes.clear()
            await self._disconnect_websocket()
            await self._connect_websocket()

        async for frame in super().run_tts(text, context_id):
            yield frame


def _resolve_language(code: str) -> Language:
    normalised = (code or "en").strip().upper().replace("-", "_")
    return getattr(Language, normalised, Language.EN)


def _resolve_stt_api_key(session: SessionDescriptor, config: AppConfig) -> str:
    if session.stt_api_key:
        return session.stt_api_key
    if config.providers.stt_api_key:
        return config.providers.stt_api_key
    raise ValueError("Missing STT API key: session payload had no key and VOICE_STT_API_KEY is not set")


def _resolve_tts_api_key(session: SessionDescriptor, config: AppConfig) -> str:
    if session.tts_api_key:
        return session.tts_api_key
    if config.providers.tts_api_key:
        return config.providers.tts_api_key
    raise ValueError("Missing TTS API key: session payload had no key and VOICE_TTS_API_KEY is not set")


def build_stt_service(session: SessionDescriptor, config: AppConfig):
    provider = session.stt_provider
    language = _resolve_language(session.stt_language)

    if provider == "elevenlabs":
        stt_settings = ElevenLabsRealtimeSTTSettings(
            model=session.stt_model,
            language=language,
            vad_silence_threshold_secs=1.5,
            vad_threshold=0.55,
            min_speech_duration_ms=300,
            min_silence_duration_ms=700,
        )
        logger.info(
            "ElevenLabs STT config: model=%s commit=VAD "
            "vad_silence=%.1fs vad_threshold=%.2f min_speech=%dms min_silence=%dms",
            stt_settings.model,
            stt_settings.vad_silence_threshold_secs,
            stt_settings.vad_threshold,
            stt_settings.min_speech_duration_ms,
            stt_settings.min_silence_duration_ms,
        )
        return ElevenLabsRealtimeSTTService(
            api_key=_resolve_stt_api_key(session, config),
            base_url=(session.stt_base_url or config.providers.stt_base_url or "api.elevenlabs.io"),
            commit_strategy=CommitStrategy.VAD,
            tag_audio_events=False,
            settings=stt_settings,
        )

    if provider == "openai":
        return OpenAIRealtimeSTTService(
            api_key=_resolve_stt_api_key(session, config),
            base_url=(session.stt_base_url or config.providers.stt_base_url or "wss://api.openai.com/v1/realtime"),
            model=session.stt_model,
            language=language,
            turn_detection=None,
        )

    raise ValueError(f"Unsupported STT provider '{provider}'")


def build_tts_service(session: SessionDescriptor, config: AppConfig):
    provider = session.tts_provider

    if provider == "elevenlabs":
        if not session.tts_voice_id:
            raise ValueError("ElevenLabs TTS requires a voice_id but none was provided")
        return GuardedElevenLabsTTSService(
            api_key=_resolve_tts_api_key(session, config),
            url=(session.tts_base_url or config.providers.tts_base_url or "wss://api.elevenlabs.io"),
            auto_mode=True,
            settings=ElevenLabsTTSSettings(
                model=session.tts_model,
                voice=session.tts_voice_id,
                **({"speed": session.tts_speed} if session.tts_speed is not None else {}),
            ),
        )

    if provider == "openai":
        return OpenAITTSService(
            api_key=_resolve_tts_api_key(session, config),
            base_url=session.tts_base_url or config.providers.tts_base_url,
            voice=session.tts_voice_id or "alloy",
            model=session.tts_model,
            instructions=session.tts_instructions,
        )

    raise ValueError(f"Unsupported TTS provider '{provider}'")
