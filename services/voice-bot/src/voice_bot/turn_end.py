"""How long the caller may fall silent before the call takes their words as finished.

One value for every call, chained or realtime, on every provider. The runtime
sends the installation's choice with the call (``turnEndSilenceMs``: 500,
1000 or 2000 ms, runtime/src/voice/turn-end.ts), and a call from a runtime
that predates it takes the same default, which the runtime's
``turn-end.test.ts`` pins against this file. Each call path gives it
to whatever hears the caller stop (providers.py):

- a realtime call on xAI: its server VAD's ``silence_duration_ms``, which was
  left to xAI's undocumented default until 2026-11-17 and then posted the
  operator's words in pieces at short pauses mid-sentence;
- a realtime call on OpenAI: semantic VAD takes no silence, so the value picks
  its eagerness (``openai_semantic_eagerness``);
- a chained call: its transcription's end of speech, which is when a final
  transcript arrives (ElevenLabs ``vad_silence_threshold_secs``, OpenAI's
  server VAD ``silence_duration_ms``, xAI's ``endpointing``). The turn then
  ends after bot.py's own wait for more words (TranscriptionTimeoutTurnStopStrategy).
"""

from __future__ import annotations

import math
from typing import Any

DEFAULT_TURN_END_SILENCE_MS = 1000
# ElevenLabs takes 0.3 to 3.0 s for its end of speech, the narrowest range of
# the servers above, so every value is kept inside it.
TURN_END_SILENCE_MS_MIN = 300
TURN_END_SILENCE_MS_MAX = 3000
# OpenAI's semantic VAD waits up to 8 s for the caller at "low" and up to 4 s at
# "auto" (its "medium", the eagerness calls had before 2026-11-17). A pause of
# this length or more is "low".
OPENAI_LOW_EAGERNESS_FROM_MS = 800


def turn_end_silence_ms(raw: Any) -> int:
    """The call's pause in milliseconds: the session's when it is a number, kept in range, else the default."""
    if isinstance(raw, bool) or not isinstance(raw, (int, float)) or not math.isfinite(raw) or raw <= 0:
        return DEFAULT_TURN_END_SILENCE_MS
    return max(TURN_END_SILENCE_MS_MIN, min(TURN_END_SILENCE_MS_MAX, round(raw)))


def openai_semantic_eagerness(silence_ms: int) -> str:
    """OpenAI semantic VAD's eagerness for a pause: "low" waits longer for the caller to go on."""
    return "low" if silence_ms >= OPENAI_LOW_EAGERNESS_FROM_MS else "auto"
