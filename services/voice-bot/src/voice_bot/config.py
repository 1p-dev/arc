from __future__ import annotations

import os
from dataclasses import asdict, dataclass
from pathlib import Path

from voice_bot.auth import DEFAULT_AUTH_MODE, parse_auth_mode
from voice_bot.speech_models import ELEVENLABS_REPLY_TTS, ELEVENLABS_STT
from voice_bot.wire import PLAYER_ONE_CHAT_TARGET, gateway_token, normalise_chat_target


def _load_local_env() -> None:
    env_path = Path(__file__).resolve().parents[2] / ".env"
    if not env_path.exists():
        return

    for raw_line in env_path.read_text(encoding="utf-8").splitlines():
        line = raw_line.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue

        key, value = line.split("=", 1)
        key = key.strip()
        if not key or key in os.environ:
            continue

        value = value.strip()
        if len(value) >= 2 and value[0] == value[-1] and value[0] in {'"', "'"}:
            value = value[1:-1]
        os.environ[key] = value


_load_local_env()


def _parse_bool(value: str | None, default: bool) -> bool:
    if value is None:
        return default
    return value.strip().lower() in {"1", "true", "yes", "on"}


def _parse_csv(value: str | None) -> tuple[str, ...]:
    if not value:
        return ()
    return tuple(item.strip() for item in value.split(",") if item.strip())


@dataclass(frozen=True)
class RuntimeConfig:
    host: str
    port: int
    log_level: str
    log_path: str | None
    boot_mode: str
    auth_secret: str | None
    # off | warn | enforce: what a failed caller check does (voice_bot/auth.py).
    auth_mode: str = DEFAULT_AUTH_MODE


@dataclass(frozen=True)
class ChatConfig:
    target: str
    api_base_url: str
    api_key: str | None
    # Only used when `target` is a plain OpenAI-compatible endpoint. Against a
    # runtime the Model Router picks the model per turn, so a value here would
    # override the operator's voice route instead of complementing it.
    default_model: str | None


@dataclass(frozen=True)
class VoiceDefaults:
    agent_id: str
    llm_provider: str
    llm_model: str | None
    stt_provider: str
    stt_model: str
    stt_language: str
    tts_provider: str
    tts_model: str
    tts_voice_id: str | None
    tts_instructions: str | None


@dataclass(frozen=True)
class ProviderConfig:
    stt_api_key: str | None
    stt_base_url: str | None
    tts_api_key: str | None
    tts_base_url: str | None


@dataclass(frozen=True)
class AppConfig:
    runtime: RuntimeConfig
    chat: ChatConfig
    defaults: VoiceDefaults
    providers: ProviderConfig


def load_config() -> AppConfig:
    # Both spellings, Player One first, from the one env helper in `wire.py`: this
    # voice-bot is shared, so its environment can have been written by a
    # deployment of any age.
    player_one_gateway_token = gateway_token()

    runtime = RuntimeConfig(
        host=os.getenv("VOICE_BOT_HOST", "0.0.0.0"),
        port=int(os.getenv("VOICE_BOT_PORT", "7860")),
        log_level=os.getenv("VOICE_BOT_LOG_LEVEL", "info"),
        log_path=(os.getenv("VOICE_BOT_LOG_PATH") or "").strip() or None,
        boot_mode=os.getenv("VOICE_BOOT_MODE", "live").strip().lower(),
        auth_secret=(os.getenv("VOICE_AUTH_SECRET") or "").strip() or None,
        auth_mode=parse_auth_mode(os.getenv("VOICE_AUTH_MODE")),
    )

    chat = ChatConfig(
        target=normalise_chat_target(os.getenv("VOICE_CHAT_TARGET", PLAYER_ONE_CHAT_TARGET)),
        api_base_url=os.getenv("VOICE_CHAT_API_BASE_URL", "http://gateway:18789/v1").rstrip("/"),
        api_key=(os.getenv("VOICE_CHAT_API_KEY") or player_one_gateway_token or "").strip() or None,
        default_model=(os.getenv("VOICE_CHAT_DEFAULT_MODEL") or "").strip() or None,
    )

    defaults = VoiceDefaults(
        agent_id=os.getenv("VOICE_DEFAULT_AGENT_ID", "main"),
        llm_provider=os.getenv("VOICE_DEFAULT_LLM_PROVIDER", "openai-compatible").strip().lower(),
        llm_model=(os.getenv("VOICE_DEFAULT_LLM_MODEL") or "").strip() or None,
        stt_provider=os.getenv("VOICE_DEFAULT_STT_PROVIDER", "elevenlabs").strip().lower(),
        stt_model=os.getenv("VOICE_DEFAULT_STT_MODEL", ELEVENLABS_STT),
        stt_language=os.getenv("VOICE_DEFAULT_STT_LANGUAGE", "en").strip().lower(),
        tts_provider=os.getenv("VOICE_DEFAULT_TTS_PROVIDER", "elevenlabs").strip().lower(),
        tts_model=os.getenv("VOICE_DEFAULT_TTS_MODEL", ELEVENLABS_REPLY_TTS),
        tts_voice_id=(os.getenv("VOICE_DEFAULT_TTS_VOICE_ID") or "").strip() or None,
        tts_instructions=(os.getenv("VOICE_DEFAULT_TTS_INSTRUCTIONS") or "").strip() or None,
    )

    providers = ProviderConfig(
        stt_api_key=(os.getenv("VOICE_STT_API_KEY") or "").strip() or None,
        stt_base_url=(os.getenv("VOICE_STT_BASE_URL") or "").strip() or None,
        tts_api_key=(os.getenv("VOICE_TTS_API_KEY") or "").strip() or None,
        tts_base_url=(os.getenv("VOICE_TTS_BASE_URL") or "").strip() or None,
    )

    return AppConfig(
        runtime=runtime,
        chat=chat,
        defaults=defaults,
        providers=providers,
    )


def build_config_summary(config: AppConfig) -> dict[str, object]:
    return {
        "runtime": {
            "host": config.runtime.host,
            "port": config.runtime.port,
            "log_level": config.runtime.log_level,
            "boot_mode": config.runtime.boot_mode,
            "has_auth_secret": bool(config.runtime.auth_secret),
            "auth_mode": config.runtime.auth_mode,
        },
        "chat": {
            "target": config.chat.target,
            "api_base_url": config.chat.api_base_url,
            "has_api_key": bool(config.chat.api_key),
            "default_model": config.chat.default_model,
        },
        "defaults": asdict(config.defaults),
        "providers": {
            "has_stt_api_key": bool(config.providers.stt_api_key),
            "has_tts_api_key": bool(config.providers.tts_api_key),
            "stt_base_url": config.providers.stt_base_url,
            "tts_base_url": config.providers.tts_base_url,
        },
    }
