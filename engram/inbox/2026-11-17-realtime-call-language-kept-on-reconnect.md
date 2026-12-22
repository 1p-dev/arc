---
date: 2026-11-17
kind: decision
tags: [voice, realtime, fast-voice, set_language, language, reconnect, voice-bot, tunnel, control.language, languageReport, switchedLanguage]
topic: A realtime call that set_language switched keeps the language when the browser reconnects it, for the rest of the call; the voice-bot reports the switch over control.language and the runtime keeps it on the live call's record
---

# A realtime call keeps its switched language across a reconnect (2026-11-17)

Follow-up to `2026-11-17-realtime-call-set-language.md`, whose "Not done" named this gap: only the voice-bot's realtime session knew of a `set_language` switch, so a call the browser reconnected was prepared again from the browser's saved language, then the agent's voice config, and came back in English.

## What it is

- **The report.** After a successful `set_language`, the voice-bot sends `control.language` over the tunnel with `sessionKey`, `callId`, `instanceId` and `language` (the code `call_language` took, e.g. "fr"). `report_voice_language` in `services/voice-bot/src/voice_bot/control/player_one.py`; sent from `FastVoiceTools._set_language` (`fast_voice_tools.py`) after the tool's `result_callback`, so a slow tunnel never holds the voice's reply. A report that fails (400 from an older runtime, a timeout, a dropped tunnel) is logged at warning (`the runtime was not told the call is in fr`) and the call goes on in the new language; only a reconnect would lose it.
- **The gate.** The voice-bot reports only on a call the runtime marks `languageReport: true` (`SessionDescriptor.language_report`). The runtime derives the mark in `realtimeFields` (`runtime/src/voice/sessions.ts`) from the call's tools: a call offered `set_language`. A runtime from before this change never marks a call, so it is never sent a message it would answer "unknown control action: language". The mark reaches the voice-bot through `browserVoiceSession` (voice.bot.start) and the control.start response, as `voiceResume` does. No new tunnel capability: the existing `fast-voice-language-v1` still gates the tool.
- **The record.** `keepVoiceCallLanguage` (`runtime/src/voice/call-language.ts`), called by the tunnel's `control.language` (`tunnel.ts`), keeps the language on the live call's record (`switchedLanguage`, and `sttLanguage` too) through `switchVoiceSessionLanguage` in `sessions.ts`. Authorised as `control.tool` is: all three locators, the live record must match the call id and the instance id, it must be a remote live voice (Fast voice) call (`remoteLiveVoiceOf`), and the call must have been offered `set_language`. The language must pass `voiceLanguageTag`. Refusals: 409 `not_realtime_call` for a call that is not live (another call, another attempt, an ended call, a chained call); 400 `invalid_report` for a missing locator, a call not offered set_language or a bad code. Logged as `evt=fast-voice-language-kept` (info) and `evt=fast-voice-language-refused` (warn) on the `voice` subsystem.
- **The reconnect.** `buildRecord` in `sessions.ts` takes `existing?.switchedLanguage` over the start's `sttLanguage`, for every later start of the same call: the browser's reconnect (`voice.session.start` with `preexistingCall`, whose `sttLanguage` is the browser's saved setting, else the agent's voice config) and the voice-bot's own `control.start`, which echoes the call's first language from its descriptor. `voice.bot.start` then sends the switched language, and the voice-bot builds the realtime instructions ("Always respond in French") and the transcription language from `stt_language`.

## The rule for "same call"

The call id cannot tell the calls apart: it is derived from the chat and is identical across restarts of the same chat (the `instanceId` comment in `VoiceSessionRecord`). The attempt is what differs. The switched language lives on the live record, which:

- survives every start on the chat while the call is live (the attempt is kept: `instanceId: existing?.instanceId`), and `startVoiceSession` refuses a start naming another call id or attempt ("Voice session was replaced by a newer call.");
- is removed by `endVoiceSession` (hang-up, the voice-bot's control.end, the preparation lease), so the next start on the chat is a new call with a new attempt and the language the browser or the agent's config gives.

So "same call" is: a start on a session key whose call is live in the registry. A report names the live attempt's `instanceId` and is refused for any other.

## Gotchas

- **Never persisted.** Nothing writes the switch to the agent's voice config (`control.update-config` / `setAgentVoiceConfig` is not used) or the operator's card. The agent's skill (`channel-remote-live-voice`) now says the switch lasts for the call, a reconnect included, and changes no voice setting, so the agent does not reach for the voice tool's `sttLanguage` to "make it stick".
- **A gateway restart forgets it**, with the rest of the live call registry (in memory). A browser reconnect after that is a new call.
- **The connection cues stay English.** A realtime call speaks `realtime_opening` ("Hi, I'm Fast Chat. I can check things with <agent>.") and "I'm listening." through a TTS service on every connection (`startup_cues` in `bot.py`), whatever the call's language, so a reconnect of a French call still opens with them in English before the voice goes on in French. Not changed here; fixed the same day: a new call says them in its language and a reconnect says neither (`2026-11-17-realtime-call-opening-language-and-reconnect.md`).
- **The surface line shows it.** `storeVoiceSession` re-syncs the voice surface, so the agent's `[Speech stack: STT ... (fr)]` line reads the switched language from the next turn.

## Tests

- `runtime/src/voice/call-language.test.ts` (real registry): kept for the live call only, safe on retry; refused for another call, another attempt, an ended call, a chained call, a call not offered set_language, a bad code and a missing locator; later starts of the same call (browser and control.start) keep it; a new call after the end does not; only a call offered set_language is marked, and no peer start sets the mark or the language.
- `runtime/src/gateway/server-methods/voice.switched-language.test.ts` (real registry and handlers): voice.session.start then voice.bot.start, a report, then a browser reconnect with its saved "en" sends the voice-bot "fr" on the same attempt; after voice.session.end the next call is "en", and the agent's config "de" when the browser names none; `setAgentVoiceConfig` never called.
- `runtime/src/voice/tunnel.test.ts`: control.language dispatch, 200 / 409 / 400, never the voice config.
- `services/voice-bot/tests/test_realtime_language.py` `LanguageReportTests`: reported once, after the tool's answer; nothing on an unmarked call or a code the call does not take; a failed report leaves the answer and the switch; the payload; `languageReport` parsing.

## Not done

- Live check on dev-host still owed: a realtime call on OpenAI and one on xAI, switched to French, then a browser reconnect (a dropped socket, or a page reload while the call is live) opening in French. Needs the voice-bot deployed and the gateway rolled; either order is safe (a new voice-bot with an old gateway gets no mark and sends nothing; a new gateway with an old voice-bot marks calls that never report).

## Curation follow-up

- Quick correction made: the "Not done" bullet of `engram/inbox/2026-11-17-realtime-call-set-language.md` now points here.
- Obvious related files: an internal note, an internal note, `engram/inbox/2026-11-16-voice-resume-spoken.md` (the same per-call mark pattern), `docs/technical/subsystems/voice.md`.

This was a focused capture during active work, not a complete memory reconciliation. The listed files are only the obvious affected nodes; a later Sleep or inbox-processing run may find other affected concepts, decisions, problems, events or links.
