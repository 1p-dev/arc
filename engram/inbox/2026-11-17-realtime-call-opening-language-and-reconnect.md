---
date: 2026-11-17
kind: decision
tags: [voice, realtime, fast-voice, opening, startup_cues, realtimeCues, realtimeOpening, reconnect, preexistingCall, language, voice-bot, compatibility]
topic: A realtime call says its opening and "I'm listening" in the call's language, and a reconnect of the live call says neither; the runtime owns the words and the decision, sent as realtimeCues
---

# A realtime call's opening: in its language, and not again on a reconnect (2026-11-17)

ARC's decisions, for Frank: a dropped realtime call the browser reconnected said both fixed English lines again ("Hi, I'm Fast Chat. I can check things with <agent>." then "I'm listening."), and a call in French opened in English.

1. On a reconnect, skip the opening altogether: neither line. The chat-context replay stays as it is.
2. On a new call, say the opening in the call's language: words of its own for the common languages, English for any other. The English text stays exactly as it was.

## What it is

- **The words.** `runtime/src/voice/fast-voice-opening.ts` (pure, no imports) owns both lines and `FAST_VOICE_ASSISTANT_NAME`, both moved out of `realtime-mode.ts`. `fastVoiceOpening(agentName, withTools, language?)` and `fastVoiceCues(agentName, withTools, language?)` (the opening, then the listening line). Languages with their own words (`FAST_VOICE_OPENING_LANGUAGES`): en, fr, de, es, it, pt, nl. The tag's primary subtag decides ("fr-CA" is French, "pt-BR" is Portuguese), looked up in a `Map` so "constructor" or "__proto__" is not a language. Anything else is English.
- **The texts** (with tools / without tools / listening):
  - en: "Hi, I'm Fast Chat. I can check things with {agent}." / "Hi, I'm Fast Chat. I can take notes for {agent}." / "I'm listening."
  - fr: "Bonjour, je suis Fast Chat. Je peux vérifier des choses avec {agent}." / "Bonjour, je suis Fast Chat. Je peux prendre des notes pour {agent}." / "Je vous écoute."
  - de: "Hallo, ich bin Fast Chat. Ich kann Dinge mit {agent} abklären." / "Hallo, ich bin Fast Chat. Ich kann Notizen für {agent} machen." / "Ich höre zu."
  - es: "Hola, soy Fast Chat. Puedo consultar cosas con {agent}." / "Hola, soy Fast Chat. Puedo tomar notas para {agent}." / "Te escucho."
  - it: "Ciao, sono Fast Chat. Posso verificare delle cose con {agent}." / "Ciao, sono Fast Chat. Posso prendere appunti per {agent}." / "Ti ascolto."
  - pt: "Olá, sou o Fast Chat. Posso verificar coisas com {agent}." / "Olá, sou o Fast Chat. Posso tomar notas para {agent}." / "Pode falar." (said the same in Portugal and Brazil, since the call's language is "pt" for both)
  - nl: "Hoi, ik ben Fast Chat. Ik kan dingen navragen bij {agent}." / "Hoi, ik ben Fast Chat. Ik kan notities maken voor {agent}." / "Ik luister."
- **The call's language** is its `sttLanguage`: the browser's tag, else the agent's voice config's (`voiceLanguageTag`), computed once in `voice.session.start` before the realtime session is resolved and passed as `callLanguage` to `resolveRealtimeVoiceSession`. With none it is English, as the voice-bot's default `VOICE_DEFAULT_STT_LANGUAGE` is.
- **What is sent.** `RealtimeVoiceSession.cues` becomes `realtimeCues` on the call's record (`sessions.ts`), only for a voice-bot that announces `fast-voice-context-v1`, as the opening always was. The instructions' `openingSection` quotes the opening in the call's language, so the model knows what the caller heard.
- **The reconnect rule** lives in `voice.session.start` (`runtime/src/gateway/server-methods/voice.ts`), beside the other `preexistingCall` rules (no project filing, no prime): `realtimeCues = preexistingCall ? (preexistingCall.realtimeCues ? [] : undefined) : realtime?.cues`. It is set outside the realtime fields, so it holds even when the reconnect resolves no realtime session (the record keeps `realtimeMode` from the start). `realtimeFields` takes a start's list, an empty one included, over the record's, and keeps the record's when a start names none. `control.start` (the voice-bot's own start, which runs on every voice-bot `/start` because the record carries credential ids) strips the peer's `realtimeCues`, so the empty list survives it. The record goes when the call ends, so the next call opens again.
- **The voice-bot** says what it is given and translates nothing. `SessionDescriptor.realtime_cues` (`models.py`, `realtime_cues_from_payload`): a list of strings, each clipped to `OPENING_MAX_CHARS` (200), at most `CUES_MAX` (4); not a list is None. `startup_cues` in `bot.py`: a realtime call with `realtime_cues` not None says exactly those (none for `[]`); with None it says `realtime_opening` (or `FAST_VOICE_DEFAULT_OPENING`) then `FAST_VOICE_LISTENING_CUE`, as before. `_queue_startup_greeting` logs `queuing N startup cues`.

## Compatibility, both directions

- **New runtime, older voice-bot.** `realtimeOpening` stays the English opening on every start, new call and reconnect alike, exactly as before. An older voice-bot ignores `realtimeCues` and says it, then its own "I'm listening.", on every connection. The only difference it can see: the instructions quote the opening in the call's language, so on a French call the model is told it said the French opening while the caller heard English. Harmless (it still does not introduce itself again) and transient.
- **Older runtime, new voice-bot.** No `realtimeCues`, so the voice-bot speaks `realtimeOpening` and "I'm listening.", as before.
- No new tunnel capability: the field's presence is the signal, as `languageReport` and `voiceResume` are per-call marks. The canon test pins `session.realtime_cues` in `bot.py`, the parse in `models.py`, and that `FAST_VOICE_LISTENING_CUE` equals the runtime's English listening line.
- `realtimeOpening` (runtime record, `RealtimeVoiceSession.opening`) is a compatibility field: it goes once the shared voice-bot reads `realtimeCues`. Its comments say so.

## Gotchas

- **The empty list must survive the voice-bot's own round trip.** `/start` stores `session.model_dump(exclude_none=True)` and the socket reads it back with `from_payload`. `[]` is not None, and `_pick` treats only None and "" as missing, so `[]` survives. Tested.
- **French elision.** "auprès de Ada" is wrong French (it is "d'Ada"), so the French opening says "avec {agent}", which needs no elision.
- **Not taken: the model saying the opening.** For a language with no words of its own, the model could say it in its first reply (the existing `spokenByVoiceBot: false` path), but the connect would then be silent until the caller speaks; making it speak first needs a `response.create` at connect, a model turn and an untested live path. Such a call opens in English.
- **Chained calls were unchanged here**: "Just a moment, connecting." / "Listening, go ahead!" on every connection, a reconnect included, in English. Fixed the same day: a chained call says them in its language and a reconnect says none, and `realtimeCues` became `connectionCues` for every call (`2026-11-17-chained-call-connection-cues.md`).

## Tests

- `runtime/src/voice/fast-voice-opening.test.ts`: English unchanged; French with a regional tag and odd casing; each listed language has its own words with both names; unknown languages and prototype names fall back to English.
- `runtime/src/voice/realtime-mode.test.ts`: a French call's cues and the quoted French opening, with `opening` still English; Japanese opens in English; no cues for a voice-bot without the context capability.
- `runtime/src/gateway/server-methods/voice.opening.test.ts` (real registry and handlers): a new call in French, in the agent's German, in English; a reconnect is sent `[]` every time with the same attempt and the English `realtimeOpening`; `[]` even when the reconnect resolves no realtime session; the next call after the end opens again; a chained call carries no cues.
- `runtime/src/voice/sessions.test.ts`: cues kept through control.start, `[]` replaces them and survives the next control.start. `runtime/src/voice/tunnel.test.ts`: control.start drops a peer's cues.
- `services/voice-bot/tests/test_bot_voice_failures.py` `StartupGreetingTests`: the runtime's French cues win over the English opening; `[]` says nothing; a chained call ignores them; the older-runtime path unchanged. `tests/test_voice_providers.py`: parsing, `[]` kept from `/start` to the socket, non-lists, non-strings, clipping, the ceiling.

## Not done

- Live check on dev-host still owed: a new realtime call in French opening in French (OpenAI and xAI), and a dropped socket or page reload while the call is live reconnecting with no opening. Needs the voice-bot deployed and the gateway rolled; either order is safe.

## Curation follow-up

- Quick correction made: the "connection cues stay English" gotcha in `engram/inbox/2026-11-17-realtime-call-language-kept-on-reconnect.md` now points here.
- Obvious related files: an internal note (where the opening came from), an internal note, `docs/technical/subsystems/voice.md`.

This was a focused capture during active work, not a complete memory reconciliation. The listed files are only the obvious affected nodes; a later Sleep or inbox-processing run may find other affected concepts, decisions, problems, events or links.
