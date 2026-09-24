"""Every speech model id the voice-bot uses when a session names none.

The runtime owns these facts in ``runtime/src/canon/voice-speech-models.ts``.
Python cannot import it, so ``runtime/src/canon/voice-speech-models.test.ts``
pins each value below to the canon, and no other module in the voice-bot may
spell a model id. When the model catalogue carries the speech rows, the
functions at the bottom are the one place to read it instead.
"""

# ElevenLabs, the default provider for both directions of a chained call.
ELEVENLABS_STT = "scribe_v2_realtime"
ELEVENLABS_REPLY_TTS = "eleven_flash_v2_5"

# OpenAI Realtime transcription for a chained call. The session uses server
# VAD, which gpt-live-transcribe does not support, so only these are taken;
# anything else falls back to OPENAI_STT.
OPENAI_STT = "gpt-4o-mini-transcribe"
OPENAI_STT_SERVER_VAD = frozenset({"gpt-4o-transcribe", "gpt-4o-mini-transcribe", "whisper-1"})

# OpenAI's unified speech-to-speech path: the conversation model, and the
# model that transcribes the caller's side of it.
OPENAI_REALTIME = "gpt-realtime"
OPENAI_REALTIME_INPUT_TRANSCRIPTION = "gpt-4o-mini-transcribe"


def openai_stt_model(requested: str | None) -> str:
    """The transcription model for a chained OpenAI call: the session's, when a server-VAD session takes it."""
    return requested if requested in OPENAI_STT_SERVER_VAD else OPENAI_STT


def openai_realtime_model(requested: str | None) -> str:
    """The conversation model for the unified OpenAI Realtime path."""
    return requested or OPENAI_REALTIME
