---
date: 2026-11-16
kind: decision
tags: [voice, voice-routing, phase-3, call-mode, realtime, fast-voice, kind-lists, agents.defaults.callMode]
topic: The call mode replaces the Fast voice switch, and a realtime call runs on the Realtime list
---

# The call mode and the Realtime list (voice routing phase 3, 2026-11-16)

Phase 3's first runtime piece after the canon (`88dc09ceb9`). No call's answer changes: a realtime call runs on the same model it ran on (the Realtime list leads with the Fast voice pick), and an agent whose file says `realtimeMode: true` still calls realtime.

## The call mode

- **The agent's own:** `callMode` in its voice file (`realtime` or `chained`), read by `agentCallMode` (resolver/realtime.ts). A file written before it keeps `realtimeMode`, read for good: true is realtime, false or absent names none.
- **The installation's:** `agents.defaults.callMode` (config schema, help and labels; "Call Mode"), chained unless set. `callModeOf(cfg, agentVoice)` answers the mode and who chose it.
- **Writers:** the Fast voice switch (agent page, Chat settings) writes `callMode` (on realtime, off chained); `voice.config.set` and `voice_setup set_voice` drop an older `realtimeMode` when they write one. The `voice` tool's `set_voice` takes `callMode`, and `clear_voice` with `setting: "call-mode"` leaves it to the installation's. Voice Models › Live calls sets the installation's (`patchConfig`, chained clears it); `models.purposes` answers it as `callMode`.

## The Realtime list

`voice/realtime-kind.ts`: kind `realtime`, rows `provider/model` from the catalogue's realtime models of the providers the voice service runs realtime on (`REALTIME_CALL_PROVIDERS`, OpenAI). The provider's Fast voice pick (`agents.defaults.voiceModels.realtimeVoice`, else the catalogue's) is tier 0 and used by itself; its other models are offered below the line. Its accounts answer for the Live calls use (canon `accountUseOf`).

`realtimeCallChoice` reads it: with the mode realtime, the first candidate is the call's model (`decidedBy` `fast-voice` for the agent's own mode, `config` for the installation's); with none that can serve, the call runs chained. `resolveCallRoute`'s conversing step carries that level.

The pages draw it under Live calls' list, with the call mode above it, in place of the Fast voice pick (`RealtimeCalls` in VoiceModelsSection.tsx; the list is `purposes["realtime-voice"].lists`). The `models` tool lists, reorders, allows and blocks `kind=realtime`; the `voice` tool lists and orders `list=realtime`.

## Not in this piece

Listening on calls (`call-listening`): its row builder waits for the piece where chained calls read it (with Speech for speaking) in place of the Live calls list, with the upgrade that keeps every agent's answer, so no page shows a list nothing reads.
