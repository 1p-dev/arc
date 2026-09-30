"""Every speech model id the voice-bot uses when a session names none.

The model catalogue owns these facts: each provider's speech,
realtime-transcription and realtime-voice defaults, and the openai
transcription rows with ``realtime: true``. Python cannot read it, so
``runtime/src/canon/voice-speech-models.test.ts`` pins each value below to the
catalogue by purpose, and no other module in the voice-bot may spell a model
id. The functions at the bottom are the one place to read the catalogue
instead, once the runtime sends it.
"""

# ElevenLabs, the default provider for both directions of a chained call.
ELEVENLABS_STT = "scribe_v2_realtime"
ELEVENLABS_REPLY_TTS = "eleven_flash_v2_5"

# OpenAI Realtime transcription for a chained call: the catalogue's openai
# transcription rows with ``realtime: true``. The session uses server VAD,
# which gpt-live-transcribe does not support, so a realtime row without server
# VAD stays out of this set; anything else falls back to OPENAI_STT.
OPENAI_STT = "gpt-transcribe"
OPENAI_STT_SERVER_VAD = frozenset({"gpt-transcribe"})

# OpenAI's unified speech-to-speech path: the conversation model, and the
# model that transcribes the caller's side of it. That transcription runs on
# each committed turn through OpenAI's file transcription endpoint (Realtime
# reference, ``audio.input.transcription``), so it takes a model that serves
# committed turns: the same set as a chained call's. gpt-live-transcribe
# takes no server-side turn detection and is not served on the file
# endpoint, so it stays out.
OPENAI_REALTIME = "gpt-realtime-2.1"
OPENAI_REALTIME_INPUT_TRANSCRIPTION = "gpt-transcribe"


def openai_stt_model(requested: str | None) -> str:
    """The transcription model for a chained OpenAI call: the session's, when a server-VAD session takes it."""
    return requested if requested in OPENAI_STT_SERVER_VAD else OPENAI_STT


def openai_realtime_input_transcription_model(requested: str | None) -> str:
    """The model that transcribes the caller on the unified path: the session's, when it serves committed turns.

    The runtime sends its live transcription model for OpenAI as the session's
    ``stt_model`` on a fast-voice call, so the operator's choice and the
    catalogue's supersessions reach this path too.
    """
    return requested if requested in OPENAI_STT_SERVER_VAD else OPENAI_REALTIME_INPUT_TRANSCRIPTION


def openai_realtime_model(requested: str | None) -> str:
    """The conversation model for the unified OpenAI Realtime path."""
    return requested or OPENAI_REALTIME
