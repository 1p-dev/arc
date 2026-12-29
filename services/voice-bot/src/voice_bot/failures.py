from __future__ import annotations

import json
from dataclasses import dataclass
from typing import Any


VOICE_TERMINAL_CLOSE_CODE = 4003

# The providers build_stt_service and build_tts_service build (providers.py);
# the runtime's VOICE_CALL_PROVIDERS, pinned by voice-speech-models.test.ts.
_SUPPORTED_PROVIDERS = frozenset({"elevenlabs", "openai", "xai"})
# The providers a realtime call can run on (providers.build_realtime_service).
_REALTIME_PROVIDERS = frozenset({"openai", "xai"})
_ELEVENLABS_MODEL_PREFIXES = ("eleven_", "scribe_")
_OPENAI_MODEL_PREFIXES = ("gpt-", "whisper-")
_XAI_MODEL_PREFIXES = ("grok-",)
_OPENAI_REALTIME_VOICES = frozenset(
    {
        "alloy",
        "ash",
        "ballad",
        "coral",
        "echo",
        "sage",
        "shimmer",
        "verse",
        "marin",
        "cedar",
    }
)

# A provider's refusal of the model or voice asked for. OpenAI's code for a
# model it no longer serves is `model_not_found`, whose message has no
# "model not found" in it.
_SELECTION_REFUSED_MARKERS = (
    "voice not found",
    "model not found",
    "model_not_found",
    "unknown model",
    "invalid model",
    "invalid voice",
    "unsupported model",
)


@dataclass(frozen=True)
class VoiceFailure:
    code: str
    message: str
    guidance: str
    provider: str | None = None
    terminal: bool = True

    def client_data(self) -> dict[str, Any]:
        data: dict[str, Any] = {
            "code": self.code,
            "message": self.message,
            "guidance": self.guidance,
            "terminal": self.terminal,
        }
        if self.provider:
            data["provider"] = self.provider
        return data

    def http_detail(self) -> str:
        return f"{self.message} {self.guidance}"


class VoiceConfigurationError(ValueError):
    def __init__(self, failure: VoiceFailure):
        super().__init__(failure.message)
        self.failure = failure


def build_rtvi_error_message(failure: VoiceFailure) -> str:
    return json.dumps(
        {
            "label": "rtvi-ai",
            "type": "error",
            "data": failure.client_data(),
        },
        separators=(",", ":"),
    )


def is_expected_local_websocket_close(error: BaseException | str) -> bool:
    """Return whether a provider error is our own clean WebSocket shutdown."""
    error_text = str(error).lower()
    return "sent 1000 (ok)" in error_text


def _provider_label(provider: str | None) -> str:
    if provider == "elevenlabs":
        return "ElevenLabs"
    if provider == "openai":
        return "OpenAI"
    if provider == "xai":
        return "xAI"
    return "The voice provider"


def _settings_guidance(provider: str | None, action: str) -> str:
    label = _provider_label(provider)
    if action == "connect":
        if provider is None:
            return (
                "Connect a speech provider with an API key on the Accounts page (Settings, Accounts), "
                "then start the call again."
            )
        return (
            f"Connect {label} with an API key on the Accounts page (Settings, Accounts), "
            "then start the call again."
        )
    if action == "billing":
        if provider is None:
            return "Check the speech provider's credits and billing, then start the call again."
        return (
            f"Check the {label} account's credits and billing, then start the call again."
        )
    if action == "permissions" and provider == "xai":
        # xAI answers a socket's handshake with a bare 403 both when the key may not use voice and when its team is
        # out of credit or at its spending limit, and the handshake carries no body to tell them apart.
        return (
            "Check the xAI account's credits and spending limit, and that the key may use xAI's "
            "speech-to-text and text-to-speech, then start the call again."
        )
    if action == "permissions":
        if provider is None:
            return (
                "Replace the speech-provider API key with one that can use voice services, "
                "then start the call again."
            )
        return (
            f"Replace the {label} API key with one that can use voice services, "
            "then start the call again."
        )
    if action == "selection":
        return (
            "Open this agent's Voice settings, choose compatible speech providers and models, "
            "then start the call again."
        )
    if action == "wait":
        return "Wait a moment, then start the call again."
    return "Check this agent's Voice settings, then start the call again."


def _provider_from_error(error_text: str, session: Any | None) -> str | None:
    if "elevenlabs" in error_text or "11labs" in error_text:
        return "elevenlabs"
    if "openai" in error_text:
        return "openai"
    if "xai" in error_text or "x.ai" in error_text:
        return "xai"
    if session is None:
        return None
    if "stt" in error_text or "speech recognition" in error_text or "transcri" in error_text:
        return getattr(session, "stt_provider", None)
    if "tts" in error_text or "speech synthesis" in error_text or "voice_id" in error_text:
        return getattr(session, "tts_provider", None)
    stt_provider = getattr(session, "stt_provider", None)
    tts_provider = getattr(session, "tts_provider", None)
    return stt_provider if stt_provider and stt_provider == tts_provider else None


def classify_voice_failure(
    error: BaseException | str,
    session: Any | None = None,
    *,
    terminal: bool = True,
) -> VoiceFailure:
    if isinstance(error, VoiceConfigurationError):
        failure = error.failure
        if failure.terminal == terminal:
            return failure
        return VoiceFailure(
            code=failure.code,
            message=failure.message,
            guidance=failure.guidance,
            provider=failure.provider,
            terminal=terminal,
        )

    raw = str(error)
    error_text = raw.lower()
    provider = _provider_from_error(error_text, session)
    label = _provider_label(provider)

    if any(
        marker in error_text
        for marker in (
            "missing stt api key",
            "missing tts api key",
            "api key is missing",
            "requires an openai api key",
            "no api key",
        )
    ):
        return VoiceFailure(
            code="voice_provider_missing_credential",
            message=f"{label} is not connected for this voice call.",
            guidance=_settings_guidance(provider, "connect"),
            provider=provider,
            terminal=terminal,
        )

    if any(
        marker in error_text
        for marker in (
            "invalid_api_key",
            "invalid api key",
            "incorrect api key",
            "unauthorised",
            "unauthorized",
            "authentication failed",
            "status code 401",
            "status_code=401",
            "http 401",
        )
    ):
        return VoiceFailure(
            code="voice_provider_authentication_failed",
            message=f"{label} rejected the voice API key.",
            guidance=_settings_guidance(provider, "connect"),
            provider=provider,
            terminal=terminal,
        )

    if any(
        marker in error_text
        for marker in (
            "insufficient_quota",
            "insufficient quota",
            "quota exceeded",
            "out of credits",
            "insufficient credits",
            "payment required",
            "billing",
        )
    ):
        return VoiceFailure(
            code="voice_provider_quota_exhausted",
            message=f"{label} cannot process this call because its voice allowance is unavailable.",
            guidance=_settings_guidance(provider, "billing"),
            provider=provider,
            terminal=terminal,
        )

    if any(
        marker in error_text
        for marker in (
            "permission denied",
            "forbidden",
            "status code 403",
            "status_code=403",
            "http 403",
        )
    ):
        return VoiceFailure(
            code="voice_provider_permission_denied",
            message=(
                "xAI refused the call: its key may be out of credit or not allowed to use voice."
                if provider == "xai"
                else f"{label} does not allow this API key to use the selected voice service."
            ),
            guidance=_settings_guidance(provider, "permissions"),
            provider=provider,
            terminal=terminal,
        )

    if any(marker in error_text for marker in _SELECTION_REFUSED_MARKERS):
        return VoiceFailure(
            code="voice_provider_selection_invalid",
            message=f"{label} does not support the selected voice model or voice.",
            guidance=_settings_guidance(provider, "selection"),
            provider=provider,
            terminal=terminal,
        )

    if "rate limit" in error_text or "status code 429" in error_text or "http 429" in error_text:
        return VoiceFailure(
            code="voice_provider_rate_limited",
            message=f"{label} is temporarily rate-limited.",
            guidance=_settings_guidance(provider, "wait"),
            provider=provider,
            terminal=terminal,
        )

    if any(
        marker in error_text
        for marker in (
            "connection closed",
            "connection refused",
            "connection reset",
            "timed out",
            "timeout",
            "service unavailable",
        )
    ):
        return VoiceFailure(
            code="voice_provider_unavailable",
            message=f"{label} became unavailable, so the voice call has ended.",
            guidance=_settings_guidance(provider, "wait"),
            provider=provider,
            terminal=terminal,
        )

    if terminal:
        return VoiceFailure(
            code="voice_pipeline_failed",
            message="The voice call ended because its speech service failed.",
            guidance=_settings_guidance(provider, "check"),
            provider=provider,
            terminal=True,
        )
    return VoiceFailure(
        code="voice_pipeline_transient_error",
        message="The speech service had a temporary problem and is retrying.",
        guidance="The call will continue automatically.",
        provider=provider,
        terminal=False,
    )


def is_terminal_provider_error(error: BaseException | str) -> bool:
    error_text = str(error).lower()
    return any(
        marker in error_text
        for marker in (
            "missing stt api key",
            "missing tts api key",
            "api key is missing",
            "requires an openai api key",
            "no api key",
            "invalid_api_key",
            "invalid api key",
            "incorrect api key",
            "unauthorised",
            "unauthorized",
            "authentication failed",
            "status code 401",
            "status_code=401",
            "http 401",
            "insufficient_quota",
            "insufficient quota",
            "quota exceeded",
            "out of credits",
            "insufficient credits",
            "payment required",
            "permission denied",
            "forbidden",
            "status code 403",
            "status_code=403",
            "http 403",
            *_SELECTION_REFUSED_MARKERS,
        )
    )


def _configuration_failure(
    *,
    code: str,
    message: str,
    provider: str | None,
    action: str,
) -> VoiceConfigurationError:
    return VoiceConfigurationError(
        VoiceFailure(
            code=code,
            message=message,
            guidance=_settings_guidance(provider, action),
            provider=provider,
        )
    )


def _configured_key(
    session: Any,
    config: Any,
    kind: str,
    provider: str,
) -> str | None:
    # The key comes only with the call, from the provider's connection: there
    # is no process-wide key to fall back to (one provider connection, phase 6).
    return getattr(session, f"{kind}_api_key", None) or None


def _validate_model_provider(kind: str, provider: str, model: str) -> None:
    normalised_model = (model or "").strip().lower()
    if not normalised_model:
        raise _configuration_failure(
            code="voice_provider_model_missing",
            message=f"No {kind.upper()} model is selected for {_provider_label(provider)}.",
            provider=provider,
            action="selection",
        )

    other_families = {
        "elevenlabs": _OPENAI_MODEL_PREFIXES + _XAI_MODEL_PREFIXES,
        "openai": _ELEVENLABS_MODEL_PREFIXES + _XAI_MODEL_PREFIXES,
        "xai": _ELEVENLABS_MODEL_PREFIXES + _OPENAI_MODEL_PREFIXES,
    }
    wrong_family = normalised_model.startswith(other_families.get(provider, ()))
    if wrong_family:
        raise _configuration_failure(
            code="voice_provider_model_mismatch",
            message=(
                f"The selected {kind.upper()} model does not belong to "
                f"{_provider_label(provider)}."
            ),
            provider=provider,
            action="selection",
        )


def validate_voice_session_configuration(session: Any, config: Any) -> None:
    stt_provider = (getattr(session, "stt_provider", "") or "").strip().lower()
    tts_provider = (getattr(session, "tts_provider", "") or "").strip().lower()

    for kind, provider in (("stt", stt_provider), ("tts", tts_provider)):
        if provider not in _SUPPORTED_PROVIDERS:
            raise _configuration_failure(
                code="voice_provider_unsupported",
                message=f"The selected {kind.upper()} provider is not supported.",
                provider=provider or None,
                action="selection",
            )

    _validate_model_provider("stt", stt_provider, getattr(session, "stt_model", ""))
    realtime_mode = getattr(session, "realtime_mode", False)
    # OpenAI speaks with a model of the voice-bot's own (speech_models), and a
    # realtime call's voice is its realtime model's: neither reads tts_model.
    if tts_provider != "openai" and not realtime_mode:
        _validate_model_provider("tts", tts_provider, getattr(session, "tts_model", ""))

    if realtime_mode:
        # A realtime call runs on one provider both ways: OpenAI's Realtime, or
        # xAI's (wire.CAPABILITY_REALTIME_XAI).
        realtime_provider = stt_provider if stt_provider in _REALTIME_PROVIDERS else "openai"
        if stt_provider != tts_provider or stt_provider not in _REALTIME_PROVIDERS:
            raise _configuration_failure(
                code="voice_realtime_provider_mismatch",
                message="A realtime voice call needs both speech directions on one realtime provider (OpenAI or xAI).",
                provider=realtime_provider,
                action="selection",
            )
        label = _provider_label(realtime_provider)
        if not (
            _configured_key(session, config, "stt", realtime_provider)
            or _configured_key(session, config, "tts", realtime_provider)
        ):
            raise _configuration_failure(
                code="voice_provider_missing_credential",
                message=f"{label} is not connected for this realtime voice call.",
                provider=realtime_provider,
                action="connect",
            )
        if realtime_provider == "xai":
            # xAI takes its built-in voices and an account's custom voice ids alike.
            return
        realtime_voice = (
            getattr(session, "realtime_voice", None)
            or getattr(session, "tts_voice_id", None)
            or "alloy"
        ).strip().lower()
        if realtime_voice not in _OPENAI_REALTIME_VOICES:
            raise _configuration_failure(
                code="voice_realtime_voice_invalid",
                message="The selected voice is not available for OpenAI Realtime calls.",
                provider="openai",
                action="selection",
            )
        return

    for kind, provider in (("stt", stt_provider), ("tts", tts_provider)):
        if not _configured_key(session, config, kind, provider):
            purpose = "speech recognition" if kind == "stt" else "speech synthesis"
            raise _configuration_failure(
                code="voice_provider_missing_credential",
                message=f"{_provider_label(provider)} is not connected for {purpose}.",
                provider=provider,
                action="connect",
            )

    if tts_provider == "elevenlabs" and not getattr(session, "tts_voice_id", None):
        raise _configuration_failure(
            code="voice_provider_voice_missing",
            message="No ElevenLabs voice is selected for speech synthesis.",
            provider="elevenlabs",
            action="selection",
        )
