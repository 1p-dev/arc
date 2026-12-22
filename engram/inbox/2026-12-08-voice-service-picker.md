---
date: 2026-12-08
kind: note
tags: [voice, transcription, dictation, call-listening, routing, admin-voice, picker]
topic: One service for voice notes and dictation is two list order writes, never a setting or a switch
---

# Service for voice notes and dictation (T-1207)

Admin > Voice > Transcription has a "Service for voice notes and dictation" control (`ui/src/components/settings/VoiceServicePicker.tsx`, rules in `voice-service.ts`). It owns no setting. Voice notes read the `transcription` list and live dictation and calls read `call-listening` (D-1206, `voice/dictation/routing.ts`), so the control puts the picked provider's rows first on both through `routing.kind.order.set`, the same write the lists' own drag makes.

- A provider is offered when it has a usable row in the used-automatically part of both lists, read from the runtime's rows in `models.purposes` (`purposes.transcription.lists`, `purposes["realtime-transcription"].lists`). There is no provider table: Player One Voice (file transcription only) is named as "no model for live dictation and calls" from its rows alone.
- It never writes a switch. A row that is off, or used only when picked, is named with why. Turning one on can add spend, which is the operator's call (Arc lead, 8 Dec).
- The order written is the whole routable list with the provider's usable rows first, so rows without an account stay where the runtime keeps them. A pick that changes nothing writes nothing.
- "Mixed" is a real state, and the common one on a new install: with ElevenLabs and OpenAI keys added, voice notes lead with OpenAI (the transcription default) and dictation with ElevenLabs (the call-listening default). The line under the control says which service each uses. That was Frank's 7 Dec complaint.
- The `models` tool's `reorder` on `call-listening` says dictation and calls follow it and voice notes follow `transcription`. It cannot reorder `transcription` itself (REORDERABLE_KINDS); an agent cannot yet do what the page's one click does. Raised with the Arc lead.
- Playwright: `ui/e2e/voice-service-picker.spec.ts` (opt-in, `PLAYWRIGHT_VOICE_SERVICE=1`) boots the account-pools harness, adds both providers' accounts by the operator's clicks (Add an account, card `elevenlabs` / `openai-api`, a made-up key, tick the terms, Save provider, Use automatically) and reads both lists back. No provider is dialled to connect an API key.
