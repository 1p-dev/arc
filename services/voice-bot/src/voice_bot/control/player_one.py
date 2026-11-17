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
    # True when the request never left the voice-bot, so the runtime did
    # nothing with it. A timeout or a dropped tunnel comes after the send.
    not_sent: bool = False

    def __str__(self) -> str:
        return self.message


# How long the runtime may take over a Fast voice tool call. ask_agent runs a
# whole agent turn, which the runtime gives up waiting on after four minutes,
# so it answers every tool well inside this.
TOOL_TIMEOUT_SECONDS = 300.0


async def _tunnel_request(
    session: SessionDescriptor,
    action: str,
    payload: dict[str, Any],
    *,
    timeout: float = 15.0,
) -> dict[str, Any]:
    """Send a control request through the tunnel to the gateway."""
    from voice_bot.tunnel.registry import get_registry

    if not session.gateway_id:
        raise PlayerOneControlError("gateway_id is required for Player One control operations", not_sent=True)

    tunnel = get_registry().get(session.gateway_id)
    if tunnel is None:
        raise PlayerOneControlError(
            f"No tunnel connection for gateway {session.gateway_id}. "
            "The gateway may have disconnected.",
            not_sent=True,
        )

    try:
        result = await tunnel.request(
            f"control.{action}",
            body=payload,
            timeout=timeout,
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
    if session.tts_socket:
        payload["ttsSocket"] = session.tts_socket
    return payload


async def start_voice_session(session: SessionDescriptor, config: AppConfig) -> SessionDescriptor:
    result = await _tunnel_request(session, "start", _session_payload(session))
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


async def run_voice_tool(
    session: SessionDescriptor, *, tool_call_id: str, name: str, arguments: dict[str, Any],
) -> str:
    """Run one of a Fast voice call's tools on the runtime (`control.tool`): what the model is told.

    Raises PlayerOneControlError: status 409 when the call is no longer live,
    400 when the runtime refused the call before running anything, `not_sent`
    when the request never left, and otherwise (a timeout, a dropped tunnel,
    another status, an answer with no output) one whose outcome is unknown.
    The runtime refuses a tool call that does not name both the call and its
    attempt, so none is sent.
    """
    if not session.call_id or not session.instance_id:
        raise PlayerOneControlError("a tool call names its call and attempt", 400, not_sent=True)
    payload: dict[str, Any] = {
        "sessionKey": session.session_key,
        "callId": session.call_id,
        "instanceId": session.instance_id,
        "toolCallId": tool_call_id,
        "name": name,
        "arguments": arguments,
    }
    body = await _tunnel_request(session, "tool", payload, timeout=TOOL_TIMEOUT_SECONDS)
    output = body.get("output")
    if body.get("ok") is not True or not isinstance(output, str):
        raise PlayerOneControlError("the runtime answered a tool call with no output")
    return output


async def report_voice_language(session: SessionDescriptor, language: str) -> None:
    """Tell the runtime the call is in another language now (`control.language`), after set_language switched it.

    The runtime keeps it on the live call's record, so a reconnect of the call
    opens in it, for the rest of the call; never in the agent's voice config.
    Sent only on a call the runtime marked for it (`language_report`). Raises
    PlayerOneControlError as any control request does, and `not_sent` when the
    session does not name its call and attempt, which the runtime requires.
    """
    if not session.call_id or not session.instance_id:
        raise PlayerOneControlError("a language report names its call and attempt", 400, not_sent=True)
    await _tunnel_request(
        session,
        "language",
        {
            "sessionKey": session.session_key,
            "callId": session.call_id,
            "instanceId": session.instance_id,
            "language": language,
        },
    )


async def update_voice_config(
    session: SessionDescriptor, patch: dict[str, Any],
) -> None:
    """Persist a voice config change (e.g. speed) for the given agent."""
    await _tunnel_request(session, "update-config", {"agentId": session.agent_id, **patch})
