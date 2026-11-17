"""A realtime call's language: the codes its transcription takes, and the name its instructions speak of.

A realtime call (OpenAI's or xAI's realtime model) is set in one language at
its start, from the session's ``stt_language``, and can switch to another
mid-call (``set_language``, fast_voice_tools.py). Both read this table, so a
call is only ever set in a language its transcription takes and its
instructions can name.
"""

from __future__ import annotations

import logging

logger = logging.getLogger(__name__)

# The languages OpenAI Realtime's input transcription takes: its refusal of any
# other lists exactly these (2026-11-15). `iw` is its older code for Hebrew.
# xAI's realtime call takes the same codes as a hint. The UI's list of call
# languages is pinned to this one (ui/src/test/call-language.test.ts).
OPENAI_REALTIME_TRANSCRIPTION_LANGUAGES = frozenset(
    "af ar az be bg bs ca cs cy da de el en es et fa fi fr gl he hi hr hu hy id is it iw ja "
    "kk kn ko lt lv mi mk mr ms ne nl no pl pt ro ru sk sl sr sv sw ta th tl tr uk ur vi zh".split()
)

# The name the call's instructions give each of them ("Always respond in French.").
REALTIME_LANGUAGE_LABELS = {
    "af": "Afrikaans",
    "ar": "Arabic",
    "az": "Azerbaijani",
    "be": "Belarusian",
    "bg": "Bulgarian",
    "bs": "Bosnian",
    "ca": "Catalan",
    "cs": "Czech",
    "cy": "Welsh",
    "da": "Danish",
    "de": "German",
    "el": "Greek",
    "en": "English",
    "es": "Spanish",
    "et": "Estonian",
    "fa": "Persian",
    "fi": "Finnish",
    "fr": "French",
    "gl": "Galician",
    "he": "Hebrew",
    "hi": "Hindi",
    "hr": "Croatian",
    "hu": "Hungarian",
    "hy": "Armenian",
    "id": "Indonesian",
    "is": "Icelandic",
    "it": "Italian",
    "iw": "Hebrew",
    "ja": "Japanese",
    "kk": "Kazakh",
    "kn": "Kannada",
    "ko": "Korean",
    "lt": "Lithuanian",
    "lv": "Latvian",
    "mi": "Maori",
    "mk": "Macedonian",
    "mr": "Marathi",
    "ms": "Malay",
    "ne": "Nepali",
    "nl": "Dutch",
    "no": "Norwegian",
    "pl": "Polish",
    "pt": "Portuguese",
    "ro": "Romanian",
    "ru": "Russian",
    "sk": "Slovak",
    "sl": "Slovenian",
    "sr": "Serbian",
    "sv": "Swedish",
    "sw": "Swahili",
    "ta": "Tamil",
    "th": "Thai",
    "tl": "Tagalog",
    "tr": "Turkish",
    "uk": "Ukrainian",
    "ur": "Urdu",
    "vi": "Vietnamese",
    "zh": "Chinese",
}


def call_language(code: str | None) -> str | None:
    """The language a realtime call can be set in, as its transcription takes it, or None.

    A regional tag keeps its language ("en-GB" is "en", "pt_BR" is "pt").
    Anything else is None: OpenAI refuses the whole session update over a
    language it does not list, and the call's connection ends on that error.
    """
    primary = (code or "").strip().lower().replace("_", "-").split("-", 1)[0]
    return primary if primary in OPENAI_REALTIME_TRANSCRIPTION_LANGUAGES else None


def realtime_transcription_language(code: str | None) -> str:
    """The call's starting language as OpenAI Realtime's input transcription takes it.

    The setting is free text (the browser's Voice page, an agent's voice
    config), and OpenAI refuses the whole session update over a language it
    does not list, so the call would run without its instructions, voice and
    tools. A regional tag keeps its language ("en-GB" is "en"); anything else
    is English, as the chained path's ``_resolve_language`` makes it.
    """
    language = call_language(code)
    if language is not None:
        return language
    given = (code or "").strip()
    if given:
        # Its length only: the setting is the caller's.
        logger.warning(
            "fast voice: the call's language (%d chars) is not one OpenAI transcription takes; using en",
            len(given),
        )
    return "en"
