---
date: 2026-11-13
kind: plan
tags: [models, providers, routing, routable, not-routable, failover, api-key, subscription, embeddings, voice, web-search, image-generation, transcription, decision-models, provider-order]
topic: Routable model lists - the plan for two lists (routable, not routable) on every model page and the Providers page, and what the code read for it found about how each kind chooses its model
---

# Routable model lists: the plan, and how each kind chooses its model today (2026-11-13)

Plan: an internal plan, with the code facts by file and line in its `details/evidence-2026-11-13.md` and what each phase touches in `details/phase-notes.md`. Nothing is built. Eight phases are tasks in an internal plan, and four questions waited on the operator.

Operator rulings carried: every model list's order is its automatic routing order, with a not-routable list below it, and the Providers page has the same (2026-11-12); chat fails over to a per-token API key only when that account is in the routable list (2026-11-13), which narrows ruling 27's "every account before the next model" to the routable accounts.

## What the read of the code found (main after the 4.0.25 tag)

- **Only chat has an ordered list.** Every other model page draws `ModelChoiceList` (one card picked, an Automatic card, no order) and saves one config key.
- **"Automatic" is a different order for every kind:** memory's table in `runtime/src/memory/embedding-catalogue.ts`; `judgementChain` (catalogue index order plus a rank field); each search plugin's `autoDetectOrder`; two orders for image generation (the tool puts the chat model's provider first, the runtime uses the catalogue index, where the OpenAI key comes before the ChatGPT sign-in); `["openai", "elevenlabs"]` in `tts.ts` against ElevenLabs first in `audio_say`; and a live call that refuses when two voice providers are connected and nothing is stored.
- **The Providers page's provider order (`providerOrder` in routing.db) is read by chat and by the recording transcriber only.** A second order, `position` in providers.db, is written by `providers.setOrder`, which no page and no tool calls; the judge's decisions endpoints are read in it.
- **Nothing reads the account's kind when failing over.** `resolveAuthProfileOrder` gives the stored account order, so an API key beside a subscription on one provider is the next account tried, and an API-key provider's flagship is in the implicit default like any other. The "subscription before key" rule (`canon/provider-preference.ts`) only orders two providers that serve the same model.
- **The model ignore is read by chat alone.** No other kind reads `readOperatorIgnoredModelKeys`. The provider switch reaches the other kinds through the seam, so the two paths that skip the seam miss it: the ChatGPT sign-in's image adapter and image description on chat's dispatch.
- **Embeddings can change model by themselves.** With `memorySearch.fallback` set, an indexing error whose text matches `/embedding|embeddings|batch/` activates the fallback provider and rebuilds the whole index on its model (`manager-sync-ops.ts`). An index is bound to its model: the meta row records it, a difference means a full rebuild, and search keeps only rows whose `model` matches.
- **Three silent swaps:** spoken replies fall through to the free Microsoft voice when the chosen provider throws, `audio_say` swaps a stored provider that is not connected for the first that is, and a decision model whose provider cannot serve gives way to the chain with nothing said.
- **Tool gaps:** the `models` tool's `set` has no transcription or video-description setting, and for voice it always writes the model id where the page writes null for the catalogue default.

## The design in one paragraph

A candidate is a row (a model on a provider, for a kind) and an account. Both must be routable for an automatic choice: the first pick, a failover, a pick by need or role, Auto's pick, the move to another account. A choice on purpose (a pin, the first model of a rule, a model named in a tool call, an agent's own voice) works from the not-routable list too. By default a plan account (subscription or included) is routable, and an API key is routable only where no plan account can serve, never beside a plan account on the same provider. Chat keeps `resolveRoute`; every other kind asks one kind resolver; one canon rule answers both; one list component draws every page. Embeddings and live voice are bound: the order chooses once, and a failure never moves to another model.
