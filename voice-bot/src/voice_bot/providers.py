from __future__ import annotations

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


def _resolve_language(code: str) -> Language:
    normalised = (code or "en").strip().upper().replace("-", "_")
    return getattr(Language, normalised, Language.EN)


def _resolve_stt_api_key(provider: str, session: SessionDescriptor, config: AppConfig) -> str:
    if session.stt_api_key:
        return session.stt_api_key
    if config.providers.stt_api_key:
        return config.providers.stt_api_key
    if provider == "elevenlabs" and config.providers.elevenlabs_api_key:
        return config.providers.elevenlabs_api_key
    if provider == "openai" and config.providers.openai_api_key:
        return config.providers.openai_api_key
    raise ValueError(f"Missing API key for STT provider '{provider}'")


def _resolve_tts_api_key(provider: str, session: SessionDescriptor, config: AppConfig) -> str:
    if session.tts_api_key:
        return session.tts_api_key
    if config.providers.tts_api_key:
        return config.providers.tts_api_key
    if provider == "elevenlabs" and config.providers.elevenlabs_api_key:
        return config.providers.elevenlabs_api_key
    if provider == "openai" and config.providers.openai_api_key:
        return config.providers.openai_api_key
    raise ValueError(f"Missing API key for TTS provider '{provider}'")


def build_stt_service(session: SessionDescriptor, config: AppConfig):
    provider = session.stt_provider
    language = _resolve_language(session.stt_language)

    if provider == "elevenlabs":
        return ElevenLabsRealtimeSTTService(
            api_key=_resolve_stt_api_key(provider, session, config),
            base_url=(session.stt_base_url or config.providers.stt_base_url or "api.elevenlabs.io"),
            commit_strategy=CommitStrategy.VAD,
            settings=ElevenLabsRealtimeSTTSettings(
                model=session.stt_model,
                language=language,
                vad_silence_threshold_secs=2.4,
                vad_threshold=0.55,
                min_speech_duration_ms=300,
                min_silence_duration_ms=700,
            ),
        )

    if provider == "openai":
        return OpenAIRealtimeSTTService(
            api_key=_resolve_stt_api_key(provider, session, config),
            base_url=(session.stt_base_url or config.providers.stt_base_url or "wss://api.openai.com/v1/realtime"),
            model=session.stt_model,
            language=language,
            turn_detection=None,
        )

    raise ValueError(f"Unsupported STT provider '{provider}'")


def build_tts_service(session: SessionDescriptor, config: AppConfig):
    provider = session.tts_provider

    if provider == "elevenlabs":
        return ElevenLabsTTSService(
            api_key=_resolve_tts_api_key(provider, session, config),
            url=(session.tts_base_url or config.providers.tts_base_url or "wss://api.elevenlabs.io"),
            auto_mode=True,
            settings=ElevenLabsTTSSettings(
                model=session.tts_model,
                voice=session.tts_voice_id,
            ),
        )

    if provider == "openai":
        return OpenAITTSService(
            api_key=_resolve_tts_api_key(provider, session, config),
            base_url=session.tts_base_url or config.providers.tts_base_url,
            voice=session.tts_voice_id or "alloy",
            model=session.tts_model,
            instructions=session.tts_instructions,
        )

    raise ValueError(f"Unsupported TTS provider '{provider}'")
