---
date: 2026-11-14
kind: decision
tags: [routing, kind-resolver, image-generation, image-description, video-description, transcription, routable-lists, seed, failover]
topic: Routable model lists, phase 5: images and media on the kind resolver
---

# Routable lists, phase 5: images and media (2026-11-14)

Plan: an internal plan, phase 5. Image generation, image description, video description and transcription choose from two lists each, through phase 4's resolver (`agents/routing/kind-resolver.ts`). `LISTED_KINDS` now holds six kinds.

## What it does, per kind

- **Image generation** (`image-generation/image-kind.ts`): one order for the `image_generate` tool and `generateImage`, whatever the chat model is. Rows are each provider's leading catalogue image row, the sign-in adapter (`openai-codex`) in tier 0 so it comes before the OpenAI key, other image rows offered in the lower list. `image-generation/access.ts` holds the provider-access check; the sign-in adapter is now asked for the provider's switch, and `auth: "none"` adapters are always connected. An API key is kept out only while a sign-in adapter can serve images, by the key's stored place (decided against chat); a row the operator placed is exempt. A caller's own model is still the only candidate, a placed row that cannot honour the geometry still fails with the reason (never extends to a default row), and a refusal retry on the provider's next catalogue row is unchanged. The tool asks at call time, not at build time.
- **Image and video description, transcription** (`media-understanding/media-kind.ts`): each provider's catalogue default for the kind is its leading row, other rows offered. Image description is chat's dispatch (sign-in serves it, `hasStaticProviderAuth` plus the switch, the stored place as for chat); video and transcription ask the provider access seam; transcription's platform provider (Player One Provider) is tier 0 and never "not connected". `runner.ts` `resolveAutoEntries` walks the list (audio: a local transcriber alone first, as before), the chat model's provider joins behind once, Gemini CLI is the last resort. `recording-transcriber.ts` `resolveRecordingTranscribers` is the one chain for recordings, voice notes and attachments, built from the same list; a row nobody placed leaves the model to the adapter. `autoMediaProviders`, `resolveKeyEntry` and the two orders in the image tool and the sticker cache are gone; `resolveAutoImageModel` asks the list.
- **Entries with settings stay.** `resolve.ts` `isPickEntry` / `resolveConfiguredEntries`: a command-line entry, or a provider entry carrying settings of its own (profile, language, prompt, headers, limits), still runs first on the runner and is not tried twice. Its provider and model are a row all the same, for the recording chain.

## The seed

`gateway/kind-lists-seed.ts` carries `agents.defaults.imageGenerationModel` (primary then fallbacks), `agents.defaults.imageModel` and the provider entries of `tools.media.image.models` (the entries first), `tools.media.video.models` and `tools.media.audio.models` into the first rows, once per value per setting (marker per setting), ahead of what was placed, a superseded id as its successor, an entry with no model as the provider's catalogue default. Each setting carried is returned as a `RetiredSetting` and named by the re-add check. The settings stay in the config until phase 8; nothing reads them. `kindPicksFromConfig` is the pure half, which tests use (`test-utils/kind-lists.ts`).

## Pages, tools, the notice

`models.purposes` answers `image-generation` and `video-description` and carries `lists` for the four kinds; the Image Models Generation and Vision tabs (Images and Video) and the Voice Models Transcription section draw `KindLists`. `models list kind=image-generation` is a purpose now (the `models.list`-based answer and `models-kinds.runtime.ts` are gone); `models set` accepts the four kinds and puts the row first. The re-add check reads image generation and video description as purposes, so `image-generation/default-access.ts` is gone.

## Decisions I took

- **No chat-led default for image description.** The default order is the operator's provider order then the catalogue's, not the chat model's provider first; the chat provider joins behind. Easy to restore as a tier if Frank wants it.
- **The image tool pairs no more with the chat model's provider** (one order); a custom provider's declared vision model is the last resort.
- **Test seam:** `test-utils/kind-lists.ts` puts rows in a routing store file every module instance shares (`PLAYER_ONE_TEST_ROUTING_DB`), because vitest mock graphs load the store module more than once.

## Left

- The config keys, the CLI's `--set-image` and the `/models` display that still read `agents.defaults.imageModel` (display only) go with the sweep, phase 8.
- Speech (phase 6), embeddings and live voice (phase 7).
