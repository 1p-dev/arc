"""The wire vocabulary the voice-bot shares with a Player One runtime.

The runtime's own half of this vocabulary is ``runtime/src/canon/wire-headers.ts``;
keep the two tables in step.
"""

from __future__ import annotations

import os
from typing import TYPE_CHECKING, Any

if TYPE_CHECKING:  # pragma: no cover - typing only, and it would be a cycle
    from voice_bot.models import SessionDescriptor

PLAYER_ONE_HEADER_PREFIX = "x-player-one-"

SESSION_KEY_HEADER = f"{PLAYER_ONE_HEADER_PREFIX}session-key"
AGENT_ID_HEADER = f"{PLAYER_ONE_HEADER_PREFIX}agent-id"
TRANSPORT_HEADER = f"{PLAYER_ONE_HEADER_PREFIX}transport"
VOICE_MODEL_HEADER = f"{PLAYER_ONE_HEADER_PREFIX}voice-model"
VOICE_MODEL_PROVIDER_HEADER = f"{PLAYER_ONE_HEADER_PREFIX}voice-model-provider"

# The Model Router surface header. The runtime reads this header and nothing
# else to mark a request as a live call -- without it every spoken turn resolves
# as `surface=api` and a `surface=voice` routing rule only ever reaches the
# runtime-side prime turn.
ROUTING_SURFACE_HEADER = f"{PLAYER_ONE_HEADER_PREFIX}routing-surface"

# The OpenAI SDK requires an api_key, and the tunnel does not use it: the
# gateway rebuilds `Authorization` from its own token before proxying to
# `/v1/chat/completions` and copies only the `x-player-one-*` headers, so this
# string is never matched by anything at either end.
TUNNEL_API_KEY = "player-one-tunnel"

# The chat target that means a Player One runtime.
PLAYER_ONE_CHAT_TARGET = "player-one"

# The speech socket a session's ``tts_socket`` names when its ElevenLabs
# replies stream over Text to Dialogue (the runtime's SPEECH_SOCKETS, in
# runtime/src/catalog/catalogue-format.ts). Any other value, or none, is the
# Text to Speech socket.
TEXT_TO_DIALOGUE_SOCKET = "text-to-dialogue"

# The tunnel capabilities this voice-bot announces in its auth_ok. The runtime
# reads preparation-ack-v1 in runtime/src/voice/tunnel.ts, and the other two in
# runtime/src/canon/voice-speech-models.ts, whose test pins these copies. With
# the Text to Dialogue one, the runtime sends a call a model served only on
# Text to Dialogue (Eleven v4, v4 Turbo) instead of replacing it; with the
# Fast voice tools one, it gives a Fast voice call its tools, which this
# voice-bot runs over the tunnel (voice_bot/fast_voice_tools.py); with the
# Fast voice context one, it sends the call's opening, which this voice-bot
# speaks (bot.py startup_cues), and the chat's recent part, which it replays
# (providers.py FastVoiceRealtimeLLMService).
CAPABILITY_PREPARATION_ACK = "preparation-ack-v1"
CAPABILITY_TEXT_TO_DIALOGUE = "elevenlabs-text-to-dialogue-v1"
CAPABILITY_FAST_VOICE_TOOLS = "fast-voice-tools-v1"
CAPABILITY_FAST_VOICE_CONTEXT = "fast-voice-context-v1"
# With this one, the runtime offers a Fast voice call end_call, which this
# voice-bot runs itself (voice_bot/fast_voice_tools.py END_CALL).
CAPABILITY_FAST_VOICE_END_CALL = "fast-voice-end-call-v1"
# With this one, a call that reconnects while the agent was speaking asks the
# runtime for the rest of the reply itself and speaks it (bot.py
# NonSpeechFilter, chat/player_one.py), instead of the runtime starting a turn
# whose reply is only written in the chat (runtime voice/voice-resume.ts). The
# runtime marks such a call (`voiceResume` on the session) and accepts the
# request by these two headers.
CAPABILITY_VOICE_RESUME = "voice-resume-v1"
VOICE_RESUME_HEADER = "x-player-one-voice-resume"
VOICE_RESUME_HEARD_HEADER = "x-player-one-voice-resume-heard"
# On a request that carries a still from the caller's camera (camera.py): the
# runtime sends it to the model with that turn only and never writes it to the
# chat, so later turns do not carry it again (runtime
# sessions/transient-images.ts).
VOICE_CAMERA_HEADER = "x-player-one-voice-camera"
# With this one, the runtime offers xAI's realtime voice model on the Realtime
# list, and this voice-bot runs a realtime call on it
# (providers.FastVoiceGrokRealtimeLLMService), with the same tools, opening,
# chat context and end_call as on OpenAI.
CAPABILITY_REALTIME_XAI = "realtime-xai-v1"
# With this one, the runtime sends a realtime call the agent's mid-call updates
# (POST /calls/{call_id}/update: a teammate's result, or an ask_agent answer
# that came after the wait), and the voice model tells the caller each once
# (providers._FastChatRealtimeMixin.tell_update). The runtime tells the model
# to expect them only on a call this voice-bot runs.
CAPABILITY_FAST_VOICE_UPDATE = "fast-voice-update-v1"
# With this one, the runtime offers a realtime call set_language, which this
# voice-bot runs itself (voice_bot/fast_voice_tools.py SET_LANGUAGE): the call's
# instructions and the caller's transcription switch to the language the agent
# agreed to, and the voice stays as it is.
CAPABILITY_FAST_VOICE_LANGUAGE = "fast-voice-language-v1"
TUNNEL_CAPABILITIES = (
    CAPABILITY_PREPARATION_ACK,
    CAPABILITY_TEXT_TO_DIALOGUE,
    CAPABILITY_FAST_VOICE_TOOLS,
    CAPABILITY_FAST_VOICE_CONTEXT,
    CAPABILITY_FAST_VOICE_END_CALL,
    CAPABILITY_VOICE_RESUME,
    CAPABILITY_REALTIME_XAI,
    CAPABILITY_FAST_VOICE_UPDATE,
    CAPABILITY_FAST_VOICE_LANGUAGE,
)


def gateway_headers(
    session: SessionDescriptor,
    *,
    include_voice_model: bool = False,
) -> dict[str, str]:
    """The headers for a call to a Player One runtime through the tunnel.

    ``include_voice_model`` is off by default because the two callers differ:
    a spoken turn carries the per-call voice model pin, the transcript flush
    that only persists history does not.
    """
    headers: dict[str, str] = {
        SESSION_KEY_HEADER: session.session_key,
        AGENT_ID_HEADER: session.agent_id,
        TRANSPORT_HEADER: "voice",
        ROUTING_SURFACE_HEADER: "voice",
    }

    if include_voice_model and session.voice_model:
        headers[VOICE_MODEL_HEADER] = session.voice_model
        if session.voice_model_provider:
            headers[VOICE_MODEL_PROVIDER_HEADER] = session.voice_model_provider

    return headers


def gateway_token() -> str | None:
    """The runtime's gateway token."""
    return os.getenv("PLAYER_ONE_GATEWAY_TOKEN")


def normalise_chat_target(raw: Any) -> str:
    """Canonicalise VOICE_CHAT_TARGET: trimmed and lower-case."""
    return str(raw or "").strip().lower()


def is_player_one_target(target: Any) -> bool:
    """Is this the Player One runtime target?

    Used at the comparison sites rather than normalising once, because a
    ``ChatConfig`` can be built directly (tests, and any caller that does not
    go through ``load_config``).
    """
    return normalise_chat_target(target) == PLAYER_ONE_CHAT_TARGET
