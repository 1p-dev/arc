from __future__ import annotations

import re
from typing import Any
from uuid import uuid4

from pydantic import BaseModel

from voice_bot.config import AppConfig
from voice_bot.turn_end import DEFAULT_TURN_END_SILENCE_MS, turn_end_silence_ms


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


class RealtimeContextMessage(BaseModel):
    """One message of the chat a Fast voice call was started in: the operator's or the agent's."""

    role: str
    text: str


class RealtimeContext(BaseModel):
    """The recent part of the call's chat, as the gateway gives it (runtime/src/voice/realtime-context.ts)."""

    messages: list[RealtimeContextMessage] = []
    summary: str | None = None


# Ceilings the voice bot holds a call's chat context to whatever it is sent,
# above the gateway's own (about 2,000 tokens), so the cost stays bounded.
CONTEXT_MAX_MESSAGES = 20
CONTEXT_MESSAGE_MAX_CHARS = 4_000
CONTEXT_MAX_CHARS = 12_000
CONTEXT_SUMMARY_MAX_CHARS = 3_000
OPENING_MAX_CHARS = 200
# A call's connection cues are two lines (a Fast voice call's opening and "I'm
# listening", a chained call's "connecting" and "go ahead"); the ceiling leaves
# room and no more.
CUES_MAX = 4


def connection_cues_from_payload(data: dict[str, Any], realtime_mode: bool) -> list[str] | None:
    """The connection cues the runtime gave the call, each clipped as the opening is.

    An empty list is the runtime's own answer, for a reconnect of the call: it says nothing. None (a runtime that
    predates the cues sends none) leaves the call to the voice bot's own English cues, as before. A runtime built
    from main between the realtime cues and the cues for every call (2026-11-17) names them realtimeCues, and only
    on a Fast voice call, so that name is read on such a call alone; no release carries one.
    """
    raw = _pick(data, "connection_cues", "connectionCues")
    if raw is None and realtime_mode:
        raw = _pick(data, "realtime_cues", "realtimeCues")
    if not isinstance(raw, list):
        return None
    cues = [cue.strip()[:OPENING_MAX_CHARS] for cue in raw if isinstance(cue, str) and cue.strip()]
    return cues[:CUES_MAX]


def realtime_context_from_payload(raw: Any) -> RealtimeContext | None:
    """The well-formed chat context of a session payload, within the ceilings, newest kept; None when there is none."""
    if isinstance(raw, RealtimeContext):
        raw = raw.model_dump()
    if not isinstance(raw, dict):
        return None
    entries = raw.get("messages")
    messages: list[RealtimeContextMessage] = []
    for entry in entries if isinstance(entries, list) else []:
        if not isinstance(entry, dict):
            continue
        role, text = entry.get("role"), entry.get("text")
        if role in ("user", "assistant") and isinstance(text, str) and text.strip():
            messages.append(RealtimeContextMessage(role=role, text=text.strip()[:CONTEXT_MESSAGE_MAX_CHARS]))
    kept: list[RealtimeContextMessage] = []
    total = 0
    for message in reversed(messages[-CONTEXT_MAX_MESSAGES:]):
        if kept and total + len(message.text) > CONTEXT_MAX_CHARS:
            break
        kept.insert(0, message)
        total += len(message.text)
    summary = raw.get("summary")
    summary = summary.strip()[:CONTEXT_SUMMARY_MAX_CHARS] if isinstance(summary, str) and summary.strip() else None
    if not kept and summary is None:
        return None
    return RealtimeContext(messages=kept, summary=summary)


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
    # What the call says while it connects ("Hi, I'm Fast Chat. I can check
    # things with Mai."), from the gateway; None from a gateway that predates it.
    # A call given connection_cues says those instead.
    realtime_opening: str | None = None
    # The recent part of the call's chat, replayed as the conversation's
    # earlier turns (FastVoiceRealtimeLLMService). None for a new chat.
    realtime_context: RealtimeContext | None = None
    # After a reconnect mid-reply this call asks for the rest itself and speaks
    # it (wire.CAPABILITY_VOICE_RESUME). Only the runtime sets it, for a call
    # whose voice-bot announced the capability; a runtime that predates it
    # never does, so its calls keep the runtime's written continuation.
    voice_resume: bool = False
    # All the call says while it connects, in order and in the call's language,
    # from the runtime, on a chained call as on a Fast voice call: a new call's
    # two lines, nothing on a reconnect of the call. None from a runtime that
    # predates them, which leaves the call to this service's own English cues.
    connection_cues: list[str] | None = None
    # After a set_language switch this call tells the runtime (control.language,
    # fast_voice_tools.py), which keeps the language for a reconnect of the call.
    # Only the runtime sets it, on a call it offered set_language; a runtime that
    # predates the report never does, so it is never sent one it would refuse.
    language_report: bool = False
    # How long the caller may fall silent before the call takes their words as
    # finished (voice_bot/turn_end.py), from the runtime; the default when a
    # runtime that predates it sends none.
    turn_end_silence_ms: int = DEFAULT_TURN_END_SILENCE_MS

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
            realtime_opening=(
                str(_pick(data, "realtime_opening", "realtimeOpening")).strip()[:OPENING_MAX_CHARS] or None
                if _pick(data, "realtime_opening", "realtimeOpening")
                else None
            ),
            connection_cues=connection_cues_from_payload(
                data, bool(_pick(data, "realtime_mode", "realtimeMode"))
            ),
            realtime_context=realtime_context_from_payload(_pick(data, "realtime_context", "realtimeContext")),
            voice_resume=_pick(data, "voice_resume", "voiceResume") is True,
            language_report=_pick(data, "language_report", "languageReport") is True,
            turn_end_silence_ms=turn_end_silence_ms(_pick(data, "turn_end_silence_ms", "turnEndSilenceMs")),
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
                # The chat's text; the gateway keeps it off the browser too.
                "realtime_context",
            },
        )
