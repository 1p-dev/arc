---
date: 2026-11-14
kind: decision
tags: [routing, kind-resolver, speech, tts, audio-say, spoken-replies, routable-lists, seed, voice]
topic: Routable model lists, phase 6: speech on the kind resolver
---

# Routable lists, phase 6: speech (2026-11-14)

Plan: an internal plan, phase 6. Spoken replies, narration and `audio_say` choose their provider by one list, the kind `spoken-replies` (`LISTED_KINDS` has seven kinds). Live voice and the call path (phase 7) are untouched.

## What it does

- **One list** (`tts/speech-kind.ts`, `speechKindOrder`): a row is a speech provider by id (`openai`, `elevenlabs`, `microsoft`, plugins), the model each speaks with stays on the provider (`agents.defaults.voiceModels`). Providers with a connection are tier 0 in the operator's provider order, the free Microsoft voice (no connection) tier 1, so last. Blocks: the provider access seam, or `edge.enabled` false for the free voice; an ignored speech model switches the row off.
- **`tts.ts`**: `planSpeech` replaces `resolveTtsRequestSetup`. A provider the call names (`overrides.provider`, which Talk and the `[[tts:provider=]]` directive set) is the only candidate. The agent's own voice (`voice-config.json` `ttsProvider`, read through `agentId`, which `maybeApplyTtsToPayload` takes from `session.agentId` and the `tts` tool from its session agent) is the only candidate too. Anything else takes the list's candidates. `getTtsProvider(cfg)` is the first candidate (else the first row), `readSpeechOrder`, `placeSpeechProviderFirst` (`/tts provider`, `tts.setProvider`) replace the prefs-file writer. `TTS_PROVIDERS`, `resolveTtsProviderOrder` and `isTtsProviderChosen` are gone.
- **Saying so**: `synthesizeSpeech` returns `notice` when a later row spoke (every routable row ahead of it, with why: the seam's reason, or what the provider said when it was tried). The reply carries it under its text; the `tts` tool and `audio_say` carry it in their result. A provider that is not connected and was never placed is not counted as passed over, or a one-provider instance would say so under every reply (judgement call, easy to flip in `speechFallbackNotice`). An agent's own voice that cannot serve leaves the reply unspoken with `notSpokenNotice`; `audio_say` answers `agent_voice_unavailable` with the reason (it used to swap to the first connected provider silently).
- **`audio_say`**: `renderOn(provider)` is the old body per provider; the list's candidates are walked, a failure moves to the next row (a named provider and an own voice have one candidate). It renders on OpenAI or ElevenLabs only, so a first row of another voice is skipped and the notice says so. Its candidate check uses `voiceConnectionStatus`, the answer the rest of the tool reads. An unsupported `provider` argument is still ignored, as the existing test holds.
- **Telephony** (`textToSpeechTelephony`) shares `planSpeech` with no agent, so it takes the list too; no voice-bot or call-path file changed.
- **Page and tools**: `models.purposes` `speech.lists` (provider rows, labels from `speechProviderName`, the free voice with no account kind); the Voice Models Spoken replies section draws `KindLists kind="spoken-replies"` above the per-provider model picks. `model-purpose-lists.ts` treats `spoken-replies` like web search (key = provider id).

## The seed

`kind-lists-seed.ts`: `messages.tts.provider` first, then the provider in the speech preferences file (which won over it before), so the file's value ends up first; once per value per setting (markers `spoken-replies:messages.tts.provider` and `spoken-replies:tts-preferences`), `edge` read as `microsoft`; each is returned as a `RetiredSetting` under the feature `speech`, named to the re-add check. The settings stay until phase 8.

## Decisions I took

- The kind is named `spoken-replies`, not `speech`: `speech` is the voice model each provider speaks with (the `models` tool's setting, `isListedKind` there routes to the lists), and the two would collide.
- Spoken replies now follow the agent's own voice provider (section 03 asks for it); only the provider is applied, not the agent's voice id or model, as before.
- A directive-named provider has no fallback now (before, a throw fell through to the others).
- `audio_say`'s default among connected providers is now the list's order (OpenAI first by default), where it was the credential order.

## Left

- Phase 7 (embeddings, live voice), phase 8 (the config keys, the `/tts` prefs `provider`, the guard).
