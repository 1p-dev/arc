"""What a call says after the browser reconnects it, in the call's language.

The browser decides which notice a reconnect needs: the caller was speaking
("user-speaking"), or the voice was ("bot-speaking", before the rest of the
reply). It sends that ``kind`` with the English text (ui VoiceOrb.tsx,
``sendReconnectNotice``). The voice-bot knows the call's language, including
one ``set_language`` switched to and the runtime kept across the reconnect,
so it says the notice in that language. Any other language, an unknown kind,
or a browser that sends no kind says the browser's text, as before.

The seven languages are those of the call's opening and connection cues
(runtime fast-voice-opening.ts, connection-cues.ts). Spanish and Italian use
the familiar form, as those cues do, and the Portuguese reads right in both
Portugal and Brazil.
"""

from __future__ import annotations

from voice_bot.realtime_language import call_language

RECONNECT_NOTICES: dict[str, dict[str, str]] = {
    "user-speaking": {
        "en": "Sorry, you were briefly disconnected. Please continue.",
        "fr": "Désolé, la connexion a été brièvement coupée. Vous pouvez continuer.",
        "de": "Entschuldigung, die Verbindung war kurz unterbrochen. Bitte sprechen Sie weiter.",
        "es": "Perdona, la conexión se cortó un momento. Continúa, por favor.",
        "it": "Scusa, la connessione si è interrotta per un attimo. Continua pure.",
        "pt": "Desculpe, a conexão caiu por um instante. Pode continuar.",
        "nl": "Sorry, de verbinding was even weg. Ga gerust verder.",
    },
    "bot-speaking": {
        "en": "One moment, we have just reconnected.",
        "fr": "Un instant, la connexion vient d'être rétablie.",
        "de": "Einen Moment, die Verbindung steht wieder.",
        "es": "Un momento, acabamos de volver a conectar.",
        "it": "Un attimo, ci siamo appena ricollegati.",
        "pt": "Um momento, a conexão acabou de voltar.",
        "nl": "Een moment, de verbinding is net hersteld.",
    },
}


def reconnect_notice(kind: object, language: str | None, given: str) -> str:
    """The notice to say: the call's language's for a known kind, else the text the browser gave."""
    notices = RECONNECT_NOTICES.get(kind) if isinstance(kind, str) else None
    code = call_language(language)
    if notices is None or code is None:
        return given
    return notices.get(code, given)
