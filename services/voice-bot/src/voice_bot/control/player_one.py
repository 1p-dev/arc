from __future__ import annotations

import json
from dataclasses import dataclass
from typing import Any

from voice_bot.config import AppConfig
from voice_bot.models import SessionDescriptor


@dataclass(frozen=True)
class PlayerOneControlError(Exception):
    message: str
    status_code: int | None = None

    def __str__(self) -> str:
        return self.message


async def _tunnel_request(
    session: SessionDescriptor,
    action: str,
    payload: dict[str, Any],
    *,
    in_progress: bool = True,
) -> dict[str, Any]:
    """Send a control request through the tunnel to the gateway.

    A request for a call in progress follows the runtime to its tunnel under
    its other id after a restart (TunnelRegistry.get_for_call); starting a
    call (`in_progress=False`) uses the tunnel under the id itself only.
    """
    from voice_bot.tunnel.registry import get_registry

    if not session.gateway_id:
        raise PlayerOneControlError("gateway_id is required for Player One control operations")

    registry = get_registry()
    tunnel = (
        registry.get_for_call(session.gateway_id) if in_progress else registry.get(session.gateway_id)
    )
    if tunnel is None:
        raise PlayerOneControlError(
            f"No tunnel connection for gateway {session.gateway_id}. "
            "The gateway may have disconnected."
        )

    try:
        result = await tunnel.request(
            f"control.{action}",
            body=payload,
            timeout=15.0,
        )
    except TimeoutError as exc:
        raise PlayerOneControlError(f"Control request {action} timed out") from exc
    except ConnectionError as exc:
        raise PlayerOneControlError(str(exc)) from exc

    status = result.get("status", 200)
    body = result.get("body", "{}")
    if isinstance(body, str):
        try:
            body = json.loads(body)
        except json.JSONDecodeError:
            pass

    if isinstance(status, int) and status >= 400:
        message = body.get("message", body.get("error", str(body))) if isinstance(body, dict) else str(body)
        raise PlayerOneControlError(str(message), status)

    return body if isinstance(body, dict) else {}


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
    if session.instance_id:
        payload["instanceId"] = session.instance_id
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
    result = await _tunnel_request(session, "start", _session_payload(session), in_progress=False)
    session_payload = result.get("session") if isinstance(result, dict) else None
    if not isinstance(session_payload, dict):
        raise PlayerOneControlError("Player One voice session start returned no session payload.")
    runtime_payload = result.get("runtime") if isinstance(result, dict) else None
    if isinstance(runtime_payload, dict):
        session_payload = {
            **session_payload,
            **runtime_payload,
        }
    # Carry gateway_id from the original session.
    session_payload.setdefault("gatewayId", session.gateway_id)
    return SessionDescriptor.from_payload(session_payload, config)


async def end_voice_session(session: SessionDescriptor) -> dict[str, Any]:
    payload: dict[str, Any] = {"sessionKey": session.session_key}
    if session.call_id:
        payload["callId"] = session.call_id
    if session.instance_id:
        payload["instanceId"] = session.instance_id
    return await _tunnel_request(session, "end", payload)


async def acknowledge_voice_session(session: SessionDescriptor) -> dict[str, Any]:
    payload: dict[str, Any] = {"sessionKey": session.session_key}
    if session.call_id:
        payload["callId"] = session.call_id
    if session.instance_id:
        payload["instanceId"] = session.instance_id
    return await _tunnel_request(session, "ack", payload)


async def record_voice_transcript(
    session: SessionDescriptor, *, role: str, text: str, seq: int, at: int | None = None,
) -> dict[str, Any]:
    """Write one line of a fast-voice call into its chat (user or assistant).

    `at` is when the line began, in milliseconds since the epoch.
    """
    payload: dict[str, Any] = {"sessionKey": session.session_key, "role": role, "text": text, "seq": seq}
    if at is not None:
        payload["at"] = at
    if session.call_id:
        payload["callId"] = session.call_id
    if session.instance_id:
        payload["instanceId"] = session.instance_id
    return await _tunnel_request(session, "transcript", payload)


async def update_voice_config(
    session: SessionDescriptor, patch: dict[str, Any],
) -> None:
    """Persist a voice config change (e.g. speed) for the given agent."""
    await _tunnel_request(session, "update-config", {"agentId": session.agent_id, **patch})
