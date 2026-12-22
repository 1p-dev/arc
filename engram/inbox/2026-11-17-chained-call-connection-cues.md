---
date: 2026-11-17
kind: decision
tags: [voice, chained, connection-cues, connectionCues, realtimeCues, startup_cues, STARTUP_CUES, reconnect, preexistingCall, language, voice-bot, voice-resume, compatibility]
topic: A chained call says its connection cues in the call's language, and a reconnect of the live call says none, as a realtime call does; one field, connectionCues, for every call
---

# A chained call's connection cues: in its language, and not again on a reconnect (2026-11-17)

ARC wants both call kinds to behave the same. After `d0755cc3e4` a realtime call opened in its language and said nothing on a reconnect, while a chained call (the voice-bot's STT, the agent's own model over the tunnel, then TTS) still said the voice-bot's English "Just a moment, connecting." and "Listening, go ahead!" on every connection, a reconnect included.

Landed as `b5acc007fb`, with `a10137f7b9` renaming one test to what it pins.

## What it is

- **One mechanism for both call kinds.** The runtime decides the cues and sends them on the call's record; the voice-bot speaks what it is given and translates nothing.
- **The decision**: `connectionCuesForStart({ reconnecting, realtime, language })` in `runtime/src/voice/connection-cues.ts`, called from `voice.session.start` with `preexistingCall`, the resolved realtime session and the call's `sttLanguage`. A reconnect of a call that was given cues gets `[]`. A reconnect of a call given none gets nothing, which leaves the voice-bot its own cues (a Fast voice call on a voice-bot without `fast-voice-context-v1`, as before). A new Fast voice call gets `realtime.cues` (`fastVoiceCues`, unchanged). A new chained call gets `chainedCallCues(sttLanguage)`.
- **The words** (connecting / listening), by the tag's primary language (`primaryLanguage` in `language-tag.ts`, now shared with `fast-voice-opening.ts`; a `Map`, so "constructor" is not a language), the same seven languages as the realtime opening, English otherwise:
  - en: "Just a moment, connecting." / "Listening, go ahead!" (unchanged)
  - fr: "Un instant, connexion en cours." / "Je vous écoute, allez-y !"
  - de: "Einen Moment, die Verbindung wird hergestellt." / "Ich höre zu, los geht's!"
  - es: "Un momento, conectando." / "Te escucho, ¡adelante!"
  - it: "Un attimo, mi sto collegando." / "Ti ascolto, dimmi pure!"
  - pt: "Um momento, conexão em curso." / "Pronto, pode falar!" (worded to sound right in Portugal and Brazil, since the call's language is "pt" for both: no "a ligar" against "conectando")
  - nl: "Een moment, ik maak verbinding." / "Ik luister, ga je gang!"
- **The field**: `connectionCues` on `VoiceSessionRecord` and `VoiceSessionStartInput` (`sessions.ts`), for every call, in place of `realtimeCues`. `buildRecord` takes a start's list, an empty one included, over the record's, and keeps the record's when a start names none. `control.start` in `tunnel.ts` strips a peer's `connectionCues` and `realtimeCues`, so the voice-bot's own start (on every `/start` and every connect) keeps a reconnect's `[]`.
- **The reconnect** is any start on the chat while its call is live (`preexistingCall`). After a voice-bot restart the browser reconnects the same way, and the runtime keeps the live call when the tunnel drops (`ws.on("close")` clears capabilities only), so that reconnect gets `[]` too, even while the restarted voice-bot's capabilities are not yet announced. The record goes when the call ends, so the next call says its cues again.

## Compatibility, both directions

- **New runtime, older voice-bot.** A voice-bot that predates the cues reads neither name on a chained call and says `STARTUP_CUES` on every connection, as before; on a Fast voice call it reads `realtimeOpening`, unchanged.
- **The unreleased window.** `d0755cc3e4` is in no release tag, and dev-host's last recorded deploy (`e3a8d4f88f`) predates it, but a voice-bot or gateway built from main between `d0755cc3e4` and `b5acc007fb` speaks `realtimeCues`. So the record also carries `realtimeCues`, derived from `connectionCues`, on a Fast voice call only (`buildRecord`), and the voice-bot reads `realtimeCues` when `connectionCues` is absent, on a Fast voice call only (`connection_cues_from_payload` in `models.py`). Both go with `realtimeOpening`.
- **Older runtime, new voice-bot.** No cues: the voice-bot says its own English, as before. Either order of roll is safe.
- The canon test (`voice-speech-models.test.ts`) pins `session.connection_cues` in `bot.py`, both `_pick` names in `models.py`, and that the voice-bot's `STARTUP_CUES` are `chainedCallCues("en")`.

## The resume after a drop

Untouched (`voice-resume.ts`, `voice-resume-v1`). On a chained reconnect mid-reply the record keeps `voiceResume: true` (`buildRecord` keeps the existing mark even when the restarted voice-bot has not announced the capability yet). The voice-bot queues no cues on connect; the browser's `reconnect-notice` ("One moment, we have just reconnected.") is spoken by `NonSpeechFilter`, and `resume-reply` runs the turn on `RESUME_PLACEHOLDER` whose reply is spoken. Before: cues, then notice, then continuation. Now: notice, then continuation.

## Gotchas

- **The browser's reconnect notices are English.** "One moment, we have just reconnected." and "Sorry, you were briefly disconnected. Please continue." are literals in `ui/src/components/voice/VoiceOrb.tsx` (`sendModeSpecificReconnectActions`). Out of scope here; a French call's reconnect mid-reply still hears that one English line.
- **A reconnect between turns is now silent** apart from the browser's reconnect sound, on a chained call as on a realtime one: nothing tells the caller "go ahead" again. ARC's call.
- **A direct voice-bot `/start`** (not through `voice.session.start`, e.g. the Voice Harness page) gets a record from `control.start` with no cues, so the voice-bot says its own English. The cues are the gateway's to give in `voice.session.start` only.
- **pydantic ignores unknown kwargs**: a test building `SessionDescriptor(realtime_cues=...)` after the rename passes silently while testing nothing. The voice-bot tests now pass `connection_cues`.

## Tests

- `runtime/src/voice/connection-cues.test.ts`: English unchanged; French with a regional tag and odd casing; the same seven languages as the Fast voice opening; unknown and prototype names fall back to English; the decision table (new chained, new Fast voice, reconnect with and without cues).
- `runtime/src/gateway/server-methods/voice.opening.test.ts` (real registry and handlers): Fast voice cases on `connectionCues` plus the `realtimeCues` alias; a new chained call in French, in the agent's Dutch, in English and in Japanese; a chained reconnect sends `[]` every time; with `voice-resume-v1` the reconnect keeps `voiceResume` and sends `[]`; a reconnect after the voice-bot restarted (capabilities gone) still sends `[]`; the next call after the end says its cues again; a chained payload carries no `realtimeMode`, `realtimeCues` or `realtimeOpening`.
- `runtime/src/voice/sessions.test.ts`, `tunnel.test.ts`, `canon/voice-speech-models.test.ts`: as above.
- Voice-bot: `test_bot_voice_failures.py` (`StartupGreetingTests`: French chained cues spoken as TTS-only frames; `[]` says nothing on a resumed call; an older runtime leaves the English), `test_voice_providers.py` (parsing, `[]` from `/start` to the socket, the old name on a Fast voice call only, the new name wins), `test_voice_resume.py` (`ResumeWithoutConnectionCuesTests`: no cues, then the notice and the resume turn).
- Results at `b5acc007fb`, all on runners: 18 runtime files (the changed tests, every `voice.*.test.ts` handler test, the session, tunnel and call-language tests, and the plugin-graph budget) 305 passed on runner-2; the voice-bot suite 294 passed on runner-2; `pnpm tsgo` 0 errors on runner-a; `check-landing.sh` on the changed paths, every step passed on the build-host (lint, boundaries, runtime and platform whole-tree).
- **oxfmt runs from `runtime/`.** Run from the repository root it finds no config, formats with its defaults and splits long objects, and running it again from `runtime/` does not join them back (an object split after its brace stays split). Restore the file and re-apply the edit instead.

## Not done

- Live check on dev-host: a new chained call in French connecting in French, and a dropped socket mid-reply reconnecting with the notice and the continuation but no cues. Needs the voice-bot deployed and the gateway rolled; either order is safe.

## Curation follow-up

- Quick corrections made: the "Chained calls are unchanged" gotcha in `2026-11-17-realtime-call-opening-language-and-reconnect.md`, and the chained cue lines in an internal note, now point here.
- Obvious related files: `engram/inbox/2026-11-16-voice-resume-spoken.md`, an internal note, `docs/technical/subsystems/voice.md` ("What a call says while it connects").

This was a focused capture during active work, not a complete memory reconciliation. The listed files are only the obvious affected nodes; a later Sleep or inbox-processing run may find other affected concepts, decisions, problems, events or links.
