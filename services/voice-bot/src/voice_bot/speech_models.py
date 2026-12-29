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

# OpenAI's unified speech-to-speech path (Fast voice): the conversation model.
# The caller's side of it is transcribed on each committed turn through
# OpenAI's file transcription endpoint (Realtime reference,
# ``audio.input.transcription``), with the model a chained call listens with:
# the session's when OPENAI_STT_SERVER_VAD holds it, else OPENAI_STT. OpenAI's
# session reply for gpt-transcribe carries ``languages``, which Pipecat reads
# since 1.16.0 (#12).
OPENAI_REALTIME = "gpt-realtime-2.1"

# What speaks a call's OpenAI replies and connection cues, whatever speech
# model the session names: OpenAI shuts its speech endpoint's models
# (gpt-4o-mini-tts, tts-1, tts-1-hd) down on 6 January 2027, and names this one,
# on the Realtime API, as the replacement for all three.
OPENAI_REPLY_TTS = "gpt-realtime-2.1-mini"

# The speech endpoint's voices the Realtime API does not have, each with the
# one that speaks in its place. OpenAI names no replacements, so these are our
# choice; it recommends marin and cedar for quality.
OPENAI_REPLACED_VOICES = {"fable": "ballad", "nova": "marin", "onyx": "cedar"}


def openai_stt_model(requested: str | None) -> str:
    """The transcription model for a chained OpenAI call: the session's, when a server-VAD session takes it."""
    return requested if requested in OPENAI_STT_SERVER_VAD else OPENAI_STT


def openai_realtime_input_transcription_model(requested: str | None) -> str:
    """The model that transcribes the caller on the unified path: the session's, when OPENAI_STT_SERVER_VAD holds it.

    The runtime sends its live transcription model for OpenAI as the session's
    ``stt_model`` on a Fast voice call. Anything else, such as a stored id
    OpenAI has withdrawn, falls back to OPENAI_STT, the catalogue's live
    transcription default.
    """
    return requested if requested in OPENAI_STT_SERVER_VAD else OPENAI_STT


def openai_reply_voice(requested: str | None) -> str:
    """The voice that speaks an OpenAI reply: the session's, or the one in place of a voice OpenAI ended."""
    voice = (requested or "alloy").strip().lower()
    return OPENAI_REPLACED_VOICES.get(voice, voice)


def openai_realtime_model(requested: str | None) -> str:
    """The conversation model for the unified OpenAI Realtime path."""
    return requested or OPENAI_REALTIME
