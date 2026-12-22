---
date: 2026-11-14
kind: decision
tags: [routing, routable, account-place, kind-resolver, provider-access, pdf-reading, keyKeptOutOfKind, image-generation, media-understanding, spoken-replies, web-search, provider-readd, routing-experience, 4.0.29]
topic: Routing experience lane 3: every kind's chooser reads the stored place, every account pick names its kind, and reading PDFs is a kind
---

# The routing experience, lane 3: the kinds' choosers on the resolver (2026-11-14)

Plan: an internal plan, lane 3, and an internal task. Builds on lane 1 (an internal note).

## What it does

- **One helper for the account level of every kind's rows:** `agents/routing/kind-sources.ts` `kindAccountReason({ kind, authStore?, agentDir? })`, over `providerRoutability(kind)`. Image generation, image and video description, transcription, spoken replies and reading PDFs hand it to the kind resolver as `accountReason`. No kind file derives a verdict on the call any more. `keyKeptOutOfKind` (canon) and `providerHoldsOnlyApiKeys` / `providerHasPlanAccount` (auth-profiles/routability.ts) are gone; the 4.0.29 upgrade keeps its own frozen copies, and the migration test keeps its own.
- **`providerRoutability` counts only the accounts that serve the kind** (`servedKindsOfStoredProfile`). A sign-in never answers for a kind only a key serves: xAI's SuperGrok beside a key kept out of transcription keeps xAI out of transcription.
- **The provider access seam takes the kind** (`agents/providers/provider-access.ts`, `ProviderAccessUse`: `kind`, `onPurpose`, `automatic`). The place is judged among the API keys the seam can hand out (sign-ins are excluded first, then the kept-out keys). An account kept out of the kind is passed over while another may serve. An `automatic` call with every key kept out is refused with the new reason `kept-out`. A call `onPurpose` (named, an agent's own voice, an operator-allowed model, an entry's pinned `profile`) still takes a kept-out key. With no `kind` every account is read as before. A page's reason is never `kept-out`: `connectionReasonOf` narrows it, so `PurposeUnusableReason` is unchanged.
- **Every account pick in lane 3's files names its kind:** the image walk (`automatic` for the list's own rows, `onPurpose` for the override and allowed rows), the ChatGPT image adapter (`routableFor: "image-generation"`), media's connection (`transcription`, `video-description`), image description (`image.ts`, `routableFor: "image-description"`), spoken replies (`tts.ts`), `audio_say` (`resolveVoiceConnection` passes the use through), the speech summary (`routableFor: "chat"` when the chat names no account), and the tools' key helper (`resolveModelRuntimeApiKey({ kind })`, the PDF tool's `pdf-reading`).
- **Reading PDFs is a listed kind** (`pdf-reading` in `LISTED_KINDS`; rows in `agents/tools/pdf-kind.ts`). The default order is the chain the tool used (`curatedMediaFallbackChain("document")`): native readers first, then the rest, each provider's other readers offered; a vision model the chat model's custom provider declares leads. The seed carries `agents.defaults.imageModel` and then `agents.defaults.pdfModel` into its order, so the PDF setting ends up first. `models.purposes` answers `pdfReading: { lists }` beside the purposes, as `liveVoice`, for the Vision tab's PDFs list (lane 7).
- **The image and pdf tools ask their list at call time;** a model the call names is the only one tried (the tool passes an empty model config, so `runWithImageModelFallback` adds no fallbacks).
- **The retry after a refused image prompt stays above the line:** only a row the list would pick by itself (an upper-list candidate) is moved up to be tried next.
- **One builder for transcription's rows:** the page (`models.purposes`) calls `transcriptionKindOrder` with the call's deps (`productionRecordingTranscriberDeps`), and the deps take the seam's reason (`blockOf`) rather than a connected list.
- **The media runner chooses by the list alone:** the chat model's own provider no longer joins behind the description list, and the command-line Gemini last resort is gone. A provider with no row in the Video list (Moonshot) no longer describes video through the chat model.
- **`audio_say`** refuses a named provider it cannot render on (it used to fall through silently to the list's choice). **`/tts provider` and `tts.setProvider`** refuse a row in the Not routable list, and no longer lift a block.
- **Additions:** a custom endpoint's key serves chat and making images (`kindsServedByAccount`); fal was already served through its catalogue row. Web search's answer names the rows ahead of it the list passed over (switched off, kept out), with speech's rule that a provider never connected and never placed is not named. A keyless endpoint is never kept out at the add (`placementForNewAccount` reads `keyless`, as its doc always said). The re-add notice no longer reports carried picks: the seed stops handing them to `captureRetiredProviderSettings`, and `runProviderReaddCheck` drops an older record's carried picks (`KIND_PICK_SETTINGS`), which takes roll 46's notice out of the bell.

## Learned

- **Each kind's first row is pinned for every mix of accounts** by `agents/routing/kind-first-rows.upgrade.test.ts`: 144 mixes of a ChatGPT sign-in, a Claude subscription and keys for OpenAI, Google, xAI, Groq and fal, with chat places as phase 1 stored them, converted by the upgrade's `placesAtUpgrade`. Its table was printed from the build before (`988f6ab1ed`) and ran green there (`8ea80c2044`); it holds providers, not model ids, so a catalogue bump does not break it.
- **The `image` and `pdf` tools are `oc_image` and `oc_pdf`** (`player-one-tools.ts` prefixes core tools). Roll 46's "not offered" was a probe asking `/tools/invoke` for `image` and `pdf`: on dev-host both answer by the prefixed names (empty args fail with "image required" / "pdf required"). Not routing, not a regression.
- `selectAuthProfile`'s `routableFor` partitions before its `exclude`, so a caller that excludes sign-ins after asking for a kind can lose a key the call may use. The seam now excludes first and judges the place itself with the canon rule.
- Tests that call a kind order with no `authStore` read the test environment's own store through `kindAccountReason`; pass an empty store when the case is about rows, not accounts.

## Left

- Lane 2: `runWithImageModelFallback` (`model-fallback.ts`) should take the kind (`image-description` or `pdf-reading`) for its own account order, so its cooldown check and failure bookkeeping use the account the key helper picked.
- 4.0.30 (guard allow-list): the Telegram sticker cache still tries the chat model before the Images list (row 71); judgement, web search, embeddings and live voice do not read the stored place yet; a `pdfModel` pick on a provider that is not connected is not named by the re-add check (no `pdf-reading` purpose).
