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

# OpenAI's unified speech-to-speech path (Fast voice): the conversation model,
# and the model that transcribes the caller's side of it. That transcription
# runs on each committed turn through OpenAI's file transcription endpoint
# (Realtime reference, ``audio.input.transcription``).
#
# It is gpt-4o-mini-transcribe, not the catalogue's live transcription model
# gpt-transcribe, because of a Pipecat limitation: OpenAI's session reply for
# gpt-transcribe carries ``languages``, which Pipecat 0.0.105's
# InputAudioTranscription (model, language, prompt) cannot parse, so the
# realtime receiver crashes and every Fast voice call goes silent about 2 s in
# (mai, v0.3.278). No Pipecat release reads ``languages`` yet (1.12.0 is the
# newest); the draft pipecat-ai/pipecat#5547 adds it. OpenAI removes
# gpt-4o-mini-transcribe on 26 Feb 2027, so move back to the session's model
# before then. A chained call is not affected and keeps gpt-transcribe.
OPENAI_REALTIME = "gpt-realtime-2.1"
OPENAI_REALTIME_INPUT_TRANSCRIPTION = "gpt-4o-mini-transcribe"


def openai_stt_model(requested: str | None) -> str:
    """The transcription model for a chained OpenAI call: the session's, when a server-VAD session takes it."""
    return requested if requested in OPENAI_STT_SERVER_VAD else OPENAI_STT


def openai_realtime_input_transcription_model(requested: str | None) -> str:
    """The model that transcribes the caller on the unified path: OPENAI_REALTIME_INPUT_TRANSCRIPTION, for now.

    The runtime sends its live transcription model for OpenAI as the session's
    ``stt_model`` on a Fast voice call. It is set aside until Pipecat parses
    the session reply for it (see OPENAI_REALTIME_INPUT_TRANSCRIPTION); then
    this returns ``requested`` when it is in OPENAI_STT_SERVER_VAD again.
    """
    return OPENAI_REALTIME_INPUT_TRANSCRIPTION


def openai_realtime_model(requested: str | None) -> str:
    """The conversation model for the unified OpenAI Realtime path."""
    return requested or OPENAI_REALTIME
