---
date: 2026-11-12
kind: decision
tags: [providers, provider-access, image-generation, media-understanding, transcription, video, deepgram, groq, fal, config, legacy-migration, re-add]
topic: One provider connection, phase 5 - image generation, transcription and video description on the provider's connection, the retired media and image endpoint settings, and Deepgram and Groq connect cards
---

# One provider connection, phase 5: images and media understanding on the connection (2026-11-12)

Plan: an internal plan, phase 5. Operator rulings carried: "providers are providers"; no migration, operators re-add; a key in the environment is never used to call a provider (the Providers page's one-click import stays); Fold is out of scope.

## Image generation

- An image adapter says what its calls are authorised with: `ImageGenerationProvider.auth` (`runtime/src/image-generation/types.ts`), `connection` by default, `sign-in` for ChatGPT's Codex images (the ChatGPT plan's OAuth, which the seam never hands out), `none` for the test harness and stand-ins.
- For a `connection` adapter the runtime resolves the connection through the seam before it calls the adapter (`resolveAdapterConnection` in `runtime/src/image-generation/runtime.ts`) and passes `request.connection = { apiKey, baseUrl }`. A candidate whose connection cannot serve fails as an attempt with the plain sentence (`describeConnectionUnavailable`), and the adapter is never called. Adapters build their URL with `imageConnection(req, <default>)` (`runtime/src/image-generation/connection.ts`, exported through `plugin-sdk/image-generation-core`): the connection's endpoint, else the adapter's default. fal, Google, OpenAI, OpenRouter and xAI read no key and no `models.providers.<id>.baseUrl` any more; Google's `allowPrivate` is now "the endpoint is not Google's own public one". `plugin-sdk/image-generation-core` no longer re-exports `resolveApiKeyForProvider`.
- "Connected" for the plan, the `image_generate` list and the auto-picked model is `isImageGenerationProviderConnected` (seam status; `hasStaticProviderAuth` only for `sign-in` and `none`). Before, `hasStaticProviderAuth` counted an environment key or an inline config key as connected.
- A caller-held credential store (`GenerateImageParams.authStore`, the live tests) is read through `providerAccessDepsForStore(store)` (new in `provider-access.ts`).
- `isKnownNonImageProvider` (`openai-compatible-provider.ts`): a built-in provider whose catalogue file has no chat or image rows (Voyage, Deepgram, Brave, Exa, Tavily, Firecrawl) is never a custom image connection, so `image_generate action=list` no longer sends their keys to `{baseUrl}/models`.
- The custom OpenAI-compatible connection's derived `<ID>_API_KEY` environment fallback is gone; its key and endpoint are the custom connection's (store row). `models.providers.<id>.imageBaseUrl` is retired (below), so a custom connection is an image provider only with an OpenAI-compatible `api` and generates at its own endpoint.
- Messages: no environment variable names any more ("set FAL_KEY" and the `authEnvVars` detail went); the tool lists providers as `connected` / `not connected` and points at the Providers page. The `image_generate` description changed accordingly. The auto-pick order is the chat default's provider, then `curatedImageGenerationChain()` (the hardcoded `"openai", "google"` preference went).
- Untouched on purpose: MODEL CATALOGUE's Google refusal and next-row retry (`0275158c3a`); the Codex adapter's sign-in.

## Media understanding

- Transcription and video description take the key and endpoint from the seam: `resolveMediaConnection` (`runtime/src/media-understanding/provider-connection.ts`). One key per call: the environment key lists and rotation (`runtime/src/agents/api-key-rotation.ts`) are deleted; `live-auth-keys.ts` became `runtime/src/agents/live-test-keys.ts`, imported only by the live tests.
- A provider whose connection cannot serve is a skip, `MediaUnderstandingSkipError("no-connection", <sentence>, <seam reason>)`, so the next entry runs and the decision's attempt reads `no-connection: OpenAI is not connected. Connect OpenAI on the Providers page ...`.
- An entry's `profile` still pins that account: the seam is asked to prefer it (`resolveProviderAccess({ preferredProfile })`, new), and when it chooses another (the pinned one switched off, cooling down or a sign-in) the entry is skipped with "The account <id> this entry names cannot serve now", never served by a sibling account billed in its place (the review's catch). `preferredProfile` is a soft preference.
- A call may reach a private network only on an endpoint of the connection's own: `allowsPrivateNetwork(baseUrl, default)` (`media-understanding/shared.ts`, exported through `plugin-sdk/media-understanding`), used by the OpenAI-shaped transcriber, Deepgram, Google and xAI. Before, "an endpoint was given" meant the operator chose one; now the seam always gives one (its store row or `KNOWN_PROVIDERS`). ElevenLabs keeps the old rule until phase 6.
- A voice-key transcriber's "not connected" sentence adds "Or add its voice key in voice setup."
- ElevenLabs' voice key stays as the fallback when ElevenLabs is `not-connected` (phase 6 removes the store); never for `switched-off` or with an entry naming a profile.
- Image description is NOT on the seam: it runs on a chat model through chat's dispatch (`media-understanding/image.ts`, `getApiKeyForModel`), so a Claude or ChatGPT sign-in still describes images. Phase 7's chat work removes the environment and inline steps there.
- "Auto" walks the catalogue, not lists of ids: `catalogueMediaProviders(capability)` (`defaults.ts`: providers whose file names a transcription or audio-description model, an image-description model (marked, else a recommended row that takes images), or a video-description model), filtered to the adapter table by `autoMediaProviders` (`runner.ts`, exported through `plugin-sdk/media-runtime`; Telegram's sticker description uses it). `defaults.test.ts` holds every catalogue provider for a job to an adapter. Audio and video "can serve now" is the seam's status; image stays on chat's `hasAvailableAuthForProvider`.
- Behaviour change: Moonshot is no longer auto-picked for video unless it is the chat model's provider, because its catalogue file marks no `video-description` row. The Moonshot video adapter now prefers a marked row (`curatedDefaultFor("moonshot", "video-description")`), so MODEL CATALOGUE marking one restores auto with no code change. The auto order is now catalogue order.
- The web-chat recording chain's "connected" is the seam's (`recording-transcriber.ts` production `connectedProviders` filters `resolveProviderConnectivity` ids by `providerAccessStatus`).

## Retired settings

Owner: `runtime/src/config/retired-media-keys.ts`. `tools.media.<image|audio|video>.baseUrl` and `.headers`, the same on each entry of `tools.media.models` and `tools.media.<capability>.models`, and `models.providers.<id>.imageBaseUrl`. Image description never read the media ones.

- `1p.json`: two match rules (`tools.media`, `models.providers`; the values sit in lists and under ids, so one rule per path was impossible) and the migration `remove-media-own-provider-settings` in `legacy.migrations.part-3.ts`, which logs each path (`tools.media.audio.models[0].headers`) and never a value. Both blocks are strict zod schemas, so the sanitizer meets an unrecognised key before a legacy issue and drops only that key, never the block.
- Backup restore drops them from a carried `tools` and `models` block (`restore-config-merge.ts`). Agent files carry neither block. Media headers were plain strings; there were no secrets registry entries or Vault bindings for any of them.
- Phase 2's re-add capture names them under features (`provider-readd-record.ts`): `transcription` (audio and the shared list), `image-description`, and two features `models.purposes` does not answer, `video-description` and `image-generation` (`READD_EXTRA_FEATURES` in `provider-readd-check.ts`; the record parser accepts them). `READD_PURPOSES` gained `transcription` and `audio-description`, so a saved transcription choice whose provider is not connected is a finding. The `providers-readd` skill has a paragraph for them.
- Pinned by `config/retired-media-keys.boot.test.ts` (the boot's read, migrate, write and re-read on a real file).

## Providers and environment

- Deepgram (`curated: true`, transcription only) and Groq (`curated: false`, so its chat models still come from its live `/models`, as when it was a custom endpoint) are `KNOWN_PROVIDERS` entries with generic connect cards (logos `deepgram.svg`, `groq.svg`), `agentConnectableAuth: "api_key"` and no `envVars`. Key links are the catalogue files' `links.keys`; card descriptions name billing units only, no prices.
- `GROQ_API_KEY` stays Player One Provider's platform key and is still refused as a provider key. `deepgram` and `groq` left `CORE_PROVIDER_AUTH_ENV_VAR_CANDIDATES`, so no provider lookup returns `DEEPGRAM_API_KEY` or `GROQ_API_KEY`; both stay on the child-process scrub lists by name (`TRANSCRIPTION_PROVIDER_SCRUB_ENV_VARS` in `provider-env-vars.ts`), as phase 4 did for the search keys. Their rotation names (`GROQ_API_KEYS`, `GROQ_API_KEY_<n>`, `PLAYER_ONE_LIVE_GROQ_KEY`), and the four search providers' that phase 4 dropped, are scrubbed again (`CONNECTION_ONLY_SCRUB_PROVIDERS`): a scrub list only grows.
- The main agent's seeded `AUDIO.md` (`runtime/assets/workspace-templates/main/AUDIO.md`) told the agent to put `GROQ_API_KEY` in the gateway's environment; it now walks the operator to Player One Provider or a provider's card.
- `models.purposes`: transcription and audio-description usability is the seam's (`connectionAccess`); the voice-key transcriber is usable only when the seam says `not-connected` and a voice key exists.
- The UI labels Deepgram (Providers page, model families).
- Shared: `describeConnectionUnavailable` and `connectionProviderName` moved from `web-search/connection.ts` to `runtime/src/agents/providers/provider-access-message.ts`.
- `src/media-understanding/provider-keys.guard.test.ts` reads both subsystems and each extension's `media-understanding-provider.ts`, `image-generation-provider.ts` and `audio.ts` for a key reader of their own (the shared resolver, an environment key, the old lists, a provider's inline key or endpoint), with the Codex sign-in adapter as the one named exception.
- Test helper: `runtime/src/test-utils/provider-access-fake.ts` (`fakeProviderAccessModule`) stands in for the seam in a module mock.

## Left for later phases

- fal's manifest still declares `providerAuthEnvVars: { fal: ["FAL_KEY"] }` and `KNOWN_PROVIDERS.fal.envVars`; nothing calls fal with it now, but `hasStaticProviderAuth("fal")` (the Image Models page's `connected` flag through `models.list`) still counts it until phase 7 removes chat's environment step. The same page flag can show an image provider "connected" on an environment or inline key alone.
- Image description's chat path still reads environment and inline keys before Vault cutover (phase 7, chat).
- ElevenLabs' transcription voice-key fallback (phase 6).
- MODEL CATALOGUE: a `video-description` default on a Moonshot row would put Moonshot back in video auto.
- Deepgram's card has one endpoint; an EU-residency operator who reached Deepgram's EU host through the retired `tools.media.audio.baseUrl` has no way there now. A regional `endpoints` choice on the card would restore it (the EU host is not verified here).
- The auto audio order is now catalogue order (Player One Provider, OpenAI, xAI, Google, Mistral, ElevenLabs, Deepgram, Groq): an instance with only xAI connected now transcribes on it.
- `recording-transcriber.ts`'s production "connected" asks the seam without an `agentDir`, while the call uses the agent's; they differ only if per-agent stores diverge.
- No test runs `sanitizeConfigForBoot` on a config with the retired keys; the strictness of the four schemas is what keeps a legacy match rule from dropping a block.
- A custom OpenAI-compatible connection still cannot transcribe (no adapter for an unknown id); a local Whisper server needs a local transcriber or the OpenAI connection with its own endpoint.
