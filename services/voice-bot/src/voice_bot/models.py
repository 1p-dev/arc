from __future__ import annotations

import re
from typing import Any
from uuid import uuid4

from pydantic import BaseModel

from voice_bot.config import AppConfig


def _pick(payload: dict[str, Any], *keys: str) -> Any:
    for key in keys:
        if key in payload and payload[key] not in (None, ""):
            return payload[key]
    return None


# A function name every speech-to-speech provider takes.
_TOOL_NAME = re.compile(r"^[A-Za-z0-9_-]{1,64}$")


class VoiceTool(BaseModel):
    """One tool a Fast voice call's model may call, as the runtime declares it.

    In no provider's format: a name, what it is for, and its arguments as a
    JSON Schema object (runtime/src/voice/fast-voice-tool-specs.ts).
    """

    name: str
    description: str
    parameters: dict[str, Any]


def _voice_tool(raw: Any) -> VoiceTool | None:
    """A declared tool, or None when it is not well formed."""
    if not isinstance(raw, dict):
        return None
    name, description, parameters = raw.get("name"), raw.get("description"), raw.get("parameters")
    if not isinstance(name, str) or not _TOOL_NAME.match(name):
        return None
    if not isinstance(description, str) or not description.strip():
        return None
    if not isinstance(parameters, dict) or parameters.get("type") != "object":
        return None
    properties = parameters.get("properties", {})
    required = parameters.get("required", [])
    if not isinstance(properties, dict) or not all(
        isinstance(key, str) and isinstance(value, dict) for key, value in properties.items()
    ):
        return None
    if not isinstance(required, list) or not all(isinstance(key, str) and key in properties for key in required):
        return None
    return VoiceTool(
        name=name,
        description=description.strip(),
        parameters={"type": "object", "properties": properties, "required": required},
    )


def voice_tools_from_payload(raw: Any) -> list[VoiceTool]:
    """The well-formed tools of a session payload, each name once; anything else is left out."""
    tools: list[VoiceTool] = []
    for entry in raw if isinstance(raw, list) else []:
        tool = entry if isinstance(entry, VoiceTool) else _voice_tool(entry)
        if tool is not None and all(kept.name != tool.name for kept in tools):
            tools.append(tool)
    return tools


class SessionDescriptor(BaseModel):
    agent_id: str
    call_id: str | None = None
    instance_id: str | None = None
    session_key: str
    llm_provider: str
    llm_model: str | None = None
    voice_model_provider: str | None = None
    voice_model: str | None = None
    stt_provider: str
    stt_model: str
    stt_language: str
    stt_credential_id: str | None = None
    stt_api_key: str | None = None
    stt_base_url: str | None = None
    tts_provider: str
    tts_model: str
    tts_voice_id: str | None = None
    tts_instructions: str | None = None
    tts_speed: float | None = None
    # The socket the runtime chose for the replies (the catalogue's name for
    # it, wire.TEXT_TO_DIALOGUE_SOCKET or "text-to-speech"); none is Text to Speech.
    tts_socket: str | None = None
    tts_credential_id: str | None = None
    tts_api_key: str | None = None
    tts_base_url: str | None = None
    gateway_id: str | None = None
    # True when the call joins a chat that already has conversation history.
    # Local TTS connection cues do not create agent turns or appear in the
    # transcript; this flag remains available for resumed-call behaviour.
    resumed: bool = False
    # Fast voice: when True, skip the STT→LLM→TTS pipeline and run the call
    # on OpenAI's Realtime API. The gateway decides it from the agent's own
    # setting and sends it with the session it prepared, with the model, the
    # voice and the session's instructions (#821).
    realtime_mode: bool = False
    realtime_model: str | None = None
    realtime_voice: str | None = None
    realtime_instructions: str | None = None
    # The tools the call's model may call, run on the runtime over the tunnel
    # (voice_bot/fast_voice_tools.py). None given means a call with no tools, as before.
    realtime_tools: list[VoiceTool] = []

    @classmethod
    def from_payload(cls, payload: dict[str, Any] | None, config: AppConfig) -> "SessionDescriptor":
        data = payload or {}

        agent_id = str(
            _pick(data, "agent_id", "agentId") or config.defaults.agent_id
        ).strip()
        session_key = str(
            _pick(data, "session_key", "sessionKey")
            or f"agent:{agent_id}:voice:{uuid4()}"
        ).strip()
        call_id = _pick(data, "call_id", "callId")
        instance_id = _pick(data, "instance_id", "instanceId")

        llm_model = _pick(data, "llm_model", "llmModel", "voice_model", "voiceModel")
        voice_model = _pick(data, "voice_model", "voiceModel", "llm_model", "llmModel")
        voice_model_provider = _pick(
            data,
            "voice_model_provider",
            "voiceModelProvider",
            "llm_provider",
            "llmProvider",
        )
        tts_voice_id = _pick(data, "tts_voice_id", "ttsVoiceId", "voice_id", "voiceId")
        tts_instructions = _pick(data, "tts_instructions", "ttsInstructions")
        raw_speed = _pick(data, "tts_speed", "ttsSpeed")
        tts_speed = float(raw_speed) if raw_speed is not None else None

        gateway_id_raw = _pick(data, "gateway_id", "gatewayId")

        return cls(
            agent_id=agent_id,
            call_id=(str(call_id).strip() if call_id else None),
            instance_id=(str(instance_id).strip() if instance_id else None),
            session_key=session_key,
            llm_provider=str(
                _pick(data, "llm_provider", "llmProvider") or config.defaults.llm_provider
            ).strip().lower(),
            llm_model=(str(llm_model).strip() if llm_model else config.defaults.llm_model),
            voice_model_provider=(
                str(voice_model_provider).strip().lower()
                if voice_model_provider
                else (config.defaults.llm_provider if config.defaults.llm_model else None)
            ),
            voice_model=(str(voice_model).strip() if voice_model else config.defaults.llm_model),
            stt_provider=str(
                _pick(data, "stt_provider", "sttProvider") or config.defaults.stt_provider
            ).strip().lower(),
            stt_model=str(
                _pick(data, "stt_model", "sttModel") or config.defaults.stt_model
            ).strip(),
            stt_language=str(
                _pick(data, "stt_language", "sttLanguage") or config.defaults.stt_language
            ).strip().lower(),
            stt_credential_id=(
                str(_pick(data, "stt_credential_id", "sttCredentialId")).strip()
                if _pick(data, "stt_credential_id", "sttCredentialId")
                else None
            ),
            stt_api_key=(
                str(_pick(data, "stt_api_key", "sttApiKey")).strip()
                if _pick(data, "stt_api_key", "sttApiKey")
                else None
            ),
            stt_base_url=(
                str(_pick(data, "stt_base_url", "sttBaseUrl")).strip()
                if _pick(data, "stt_base_url", "sttBaseUrl")
                else None
            ),
            tts_provider=str(
                _pick(data, "tts_provider", "ttsProvider") or config.defaults.tts_provider
            ).strip().lower(),
            tts_model=str(
                _pick(data, "tts_model", "ttsModel") or config.defaults.tts_model
            ).strip(),
            tts_voice_id=(str(tts_voice_id).strip() if tts_voice_id else config.defaults.tts_voice_id),
            tts_instructions=(
                str(tts_instructions).strip()
                if tts_instructions
                else config.defaults.tts_instructions
            ),
            tts_speed=tts_speed,
            tts_socket=(
                str(_pick(data, "tts_socket", "ttsSocket")).strip().lower()
                if _pick(data, "tts_socket", "ttsSocket")
                else None
            ),
            tts_credential_id=(
                str(_pick(data, "tts_credential_id", "ttsCredentialId")).strip()
                if _pick(data, "tts_credential_id", "ttsCredentialId")
                else None
            ),
            tts_api_key=(
                str(_pick(data, "tts_api_key", "ttsApiKey")).strip()
                if _pick(data, "tts_api_key", "ttsApiKey")
                else None
            ),
            tts_base_url=(
                str(_pick(data, "tts_base_url", "ttsBaseUrl")).strip()
                if _pick(data, "tts_base_url", "ttsBaseUrl")
                else None
            ),
            gateway_id=(
                str(gateway_id_raw).strip()
                if gateway_id_raw
                else None
            ),
            resumed=bool(_pick(data, "resumed")),
            realtime_mode=bool(_pick(data, "realtime_mode", "realtimeMode")),
            realtime_model=(
                str(_pick(data, "realtime_model", "realtimeModel")).strip()
                if _pick(data, "realtime_model", "realtimeModel")
                else None
            ),
            realtime_voice=(
                str(_pick(data, "realtime_voice", "realtimeVoice")).strip()
                if _pick(data, "realtime_voice", "realtimeVoice")
                else None
            ),
            realtime_instructions=(
                str(_pick(data, "realtime_instructions", "realtimeInstructions")).strip()
                if _pick(data, "realtime_instructions", "realtimeInstructions")
                else None
            ),
            realtime_tools=voice_tools_from_payload(_pick(data, "realtime_tools", "realtimeTools")),
        )

    def public_dict(self) -> dict[str, Any]:
        return self.model_dump(
            exclude_none=True,
            exclude={
                "stt_api_key",
                "tts_api_key",
                # Carries the operator's notes; the gateway keeps it off the browser too.
                "realtime_instructions",
                # Only the voice-bot uses them; the gateway keeps them off the browser too.
                "realtime_tools",
            },
        )
