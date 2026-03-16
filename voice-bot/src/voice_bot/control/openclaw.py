from __future__ import annotations

import asyncio
import json
from dataclasses import dataclass
from time import sleep
from typing import Any
from urllib.error import HTTPError, URLError
from urllib.parse import urlsplit, urlunsplit
from urllib.request import Request, urlopen

from voice_bot.config import AppConfig
from voice_bot.models import SessionDescriptor


@dataclass(frozen=True)
class OpenClawControlError(Exception):
    message: str
    status_code: int | None = None

    def __str__(self) -> str:
        return self.message


def _control_base_url(config: AppConfig) -> str:
    base = config.chat.api_base_url.rstrip("/")
    if base.endswith("/v1"):
        base = base[:-3]
    parts = urlsplit(base)
    return urlunsplit((parts.scheme, parts.netloc, parts.path.rstrip("/"), "", ""))


def _control_url(config: AppConfig, action: str) -> str:
    return f"{_control_base_url(config)}/__jobs__/voice-session/{action}"


def _auth_token(config: AppConfig) -> str:
    token = (config.chat.api_key or "").strip()
    if not token:
        raise OpenClawControlError(
            "VOICE_CHAT_API_KEY or OPENCLAW_GATEWAY_TOKEN is required for OpenClaw voice session control."
        )
    return token


def _post_json_sync(config: AppConfig, action: str, payload: dict[str, Any]) -> dict[str, Any]:
    body = json.dumps(payload).encode("utf-8")
    headers = {
        "Authorization": f"Bearer {_auth_token(config)}",
        "Content-Type": "application/json",
    }
    url = _control_url(config, action)
    last_error: OpenClawControlError | None = None

    for attempt in range(3):
        request = Request(
            url,
            data=body,
            headers=headers,
            method="POST",
        )

        try:
            with urlopen(request, timeout=15) as response:
                raw = response.read().decode("utf-8")
                return json.loads(raw) if raw else {}
        except HTTPError as exc:
            try:
                payload = json.loads(exc.read().decode("utf-8"))
                message = str(payload.get("message") or payload.get("error") or exc.reason)
            except Exception:
                message = str(exc.reason)
            last_error = OpenClawControlError(message, exc.code)
            if exc.code not in {502, 503, 504} or attempt == 2:
                raise last_error from exc
        except URLError as exc:
            last_error = OpenClawControlError(f"Failed to reach OpenClaw control endpoint: {exc.reason}")
            if attempt == 2:
                raise last_error from exc

        sleep(1 + attempt)

    raise last_error or OpenClawControlError("Failed to reach OpenClaw control endpoint.")


async def _post_json(config: AppConfig, action: str, payload: dict[str, Any]) -> dict[str, Any]:
    return await asyncio.to_thread(_post_json_sync, config, action, payload)


def _session_payload(session: SessionDescriptor) -> dict[str, Any]:
    payload: dict[str, Any] = {
        "agentId": session.agent_id,
        "sessionKey": session.session_key,
        "transport": "pipecat",
        "sttProvider": session.stt_provider,
        "sttModel": session.stt_model,
        "sttLanguage": session.stt_language,
        "ttsProvider": session.tts_provider,
        "ttsModel": session.tts_model,
    }
    if session.call_id:
        payload["callId"] = session.call_id
    if session.voice_model_provider and session.voice_model:
        payload["voiceModelProvider"] = session.voice_model_provider
    if session.voice_model:
        payload["voiceModel"] = session.voice_model
    if session.stt_credential_id:
        payload["sttCredentialId"] = session.stt_credential_id
    if session.tts_credential_id:
        payload["ttsCredentialId"] = session.tts_credential_id
    if session.tts_voice_id:
        payload["ttsVoiceId"] = session.tts_voice_id
    if session.tts_instructions:
        payload["ttsInstructions"] = session.tts_instructions
    return payload


async def start_voice_session(session: SessionDescriptor, config: AppConfig) -> SessionDescriptor:
    result = await _post_json(config, "start", _session_payload(session))
    session_payload = result.get("session") if isinstance(result, dict) else None
    if not isinstance(session_payload, dict):
        raise OpenClawControlError("OpenClaw voice session start returned no session payload.")
    runtime_payload = result.get("runtime") if isinstance(result, dict) else None
    if isinstance(runtime_payload, dict):
        session_payload = {
            **session_payload,
            **runtime_payload,
        }
    return SessionDescriptor.from_payload(session_payload, config)


async def end_voice_session(session: SessionDescriptor, config: AppConfig) -> dict[str, Any]:
    payload: dict[str, Any] = {"sessionKey": session.session_key}
    if session.call_id:
        payload["callId"] = session.call_id
    return await _post_json(config, "end", payload)


async def update_voice_config(
    agent_id: str, config: AppConfig, patch: dict[str, Any],
) -> None:
    """Persist a voice config change (e.g. speed) for the given agent."""
    await _post_json(config, "update-config", {"agentId": agent_id, **patch})
