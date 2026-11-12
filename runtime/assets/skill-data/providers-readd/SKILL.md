---
name: providers-readd
description: "Walking the operator through adding a provider again now that each provider is connected once and serves every kind of model it offers: finding which features (embeddings, decision models, web search) lost their provider or had a retired setting of their own removed, connecting each provider once on the Providers page, and checking what works afterwards. Load when the re-add notice's chat opens, when an update note asks for it, or when the operator says memory search, embeddings, decisions or web search stopped working after an update, or asks to re-add, reconnect or put a key back."
parent: heal
tier: deferred
tags: [providers, provider, re-add, readd, add-again, reconnect, key, api-key, lost, missing, stopped-working, after-update, update, embeddings, embedding, memory-search, decisions, decision-models, judgement, web-search, search, brave, exa, tavily, firecrawl, retired, setting, settings, ollama, endpoint, base-url, headers, custom-provider, connection]
metadata:
  player-one:
    emoji: "🔌"
    tools: [models, providers, gateway]
disable-model-invocation: true
---

# Re-adding providers

Each provider is connected once, on the Providers page, and that one connection serves every kind of model the provider offers: chat, embeddings, decision models and web search today, and images, transcription and voice as each moves onto it. A feature on the connection keeps only its choice of provider and model, never a key, an endpoint or a provider list of its own, and never calls a provider on a key from the environment (`OPENAI_API_KEY` in a compose file). Nothing was copied out of the old settings, so a feature whose provider was only ever set up in its own place has none until that provider is connected.

Your goal: every feature that lost its provider works again, or the operator knows exactly what is left and why. Most operators need nothing: a provider they connected for chat already serves its other kinds.

## What the chat opens with

The notice's chat starts with the boot check's findings, one line each, by value:

- `<purpose>: saved choice <provider>, reason <reason>`: the instance's chosen model for that job is on a provider whose connection cannot serve it.
- `<purpose>: retired setting <path>`: the config held a setting of the feature's own, and it was removed on load. You have its name only; its value is gone from the config.

The purposes: `embedding` is memory search's embedding model (Admin > Embedding Models, the `ui-embedding-models` skill); `judgement` is the decision model the `decide` tool asks (Admin > Decision Models, the `ui-decision-models` skill); `web-search` is the provider `web_search` runs on (Admin > Agent Models > Web Search, the `ui-models` skill), and for it the saved choice is the search provider itself (`tools.web.search.provider`), named by the provider it runs on: `google` for Gemini, `moonshot` for Kimi.

An update note may send you here with no list. Then find it yourself, as below.

## Finding what each feature uses now

- The `models` tool's `list` with `kind=embedding`, `kind=judgement` or `kind=web-search` gives each provider for that job, whether it is usable or why not, the default and what this instance uses now: the same answer the admin pages show.
- Memory search's own answer, in this process, is the `embeddingUnavailable` value in a `memory_search` result: `no-provider` when "automatic" found no connected provider that embeds, `does-not-embed` when the setting names a provider with no embedding models, or one of the reasons below for the provider it names.
- The `providers` tool's `list` shows which providers are connected, with which accounts.

What a reason means, and what fixes it:

- `not-connected`: no account for the provider here. Connect it.
- `needs-api-key`: connected only by a sign-in, and this job needs an API key on the same provider. Add an API-key account to that provider; the sign-in stays for chat.
- `switched-off`: the operator switched the provider off on the Providers page. That is their choice: say so, and leave it to them.
- `unavailable`: connected, but no account can serve right now (cooling down or failing). Check the account on the Providers page (`heal-models-providers`) rather than connecting it again.

## The retired settings

- `memorySearch.remote.apiKey`: memory search's own key. The provider's connection gives it now. A key the operator stored for it is still in their Vault, so they can paste the same key into the provider's card.
- `memorySearch.remote.baseUrl`: an endpoint memory search called. Ask what it was for, since you never see the value. An Ollama host belongs in `models.providers.ollama.baseUrl`, which Ollama embeddings read: set it with the `gateway` tool's `config.patch`, as the `config-models` skill says. An OpenAI-compatible endpoint of their own (a proxy, a gateway, a self-hosted server) is a custom provider connection on the Providers page, then chosen as memory search's provider with its model. The provider's own public endpoint needs nothing beyond connecting the provider.
- `memorySearch.remote.headers`: headers sent to that endpoint. They go on the custom provider connection, or on `models.providers.ollama.headers` for Ollama.

A local Ollama needs no key, so for an Ollama host the `apiKey` usually held nothing that matters.

Web search's (purpose `web-search`):

- `tools.web.search.<provider>.apiKey`, `tools.web.search.apiKey` (Brave's old slot), `plugins.entries.<plugin>.config.webSearch.apiKey` and `tools.web.fetch.firecrawl.apiKey`: a search provider's own key. Each search provider now runs on its provider's connection: Brave, Exa, Tavily and Firecrawl connect on the Providers page like any provider, Gemini on Google's connection, Kimi on Moonshot's, Perplexity on Perplexity's, and OpenRouter has a search provider of its own on its connection. A key in an environment variable (`BRAVE_API_KEY`) is not read either. The same key, still in the operator's Vault if they stored it there, goes into the provider's card.
- `...baseUrl` beside those: an endpoint the search called. The provider's public endpoint needs nothing beyond connecting it; ask what a different one was for, since you never see the value.
- With no search provider connected, `web_search` still answers on DuckDuckGo, which needs no key, and says so in its result. Connecting one is better, not required.

A path under `agents.list[<id>]` is that agent's own override, and the same fixes apply to that agent's setting.

## Connecting

One connection for each provider, however many features it serves. Take the operator to [Providers](/admin/providers), or connect an API-key provider yourself with the `providers` tool from a key the operator enters through secure capture, as the `models-providers` skill says. Never ask for a key in the chat, since a key typed there stays in the transcript. A subscription sign-in (Claude, ChatGPT) is theirs to do in the browser, and it serves chat: the other kinds need an API key on the same provider. A key the instance has only in its environment shows on the Providers page as ready to import with one click, which is the operator adding it. Voyage AI embeds only and has its own card.

## After connecting

Decision models and web search read the connection on every call, so they work at once. Memory search chooses its provider once per process: a provider connected now serves it after the next restart, or after its embedding setting changes (picking a model on Embedding Models counts). Say so plainly, and ask before restarting Player One with the `gateway` tool's `restart`, since a restart interrupts every chat in progress.

Then check each feature again with the `models` tool and tell the operator what works now and what is left. A feature with no provider because none was ever set (automatic embeddings with nothing connected, and no retired setting found) is optional: say so once and leave it.

## Talking about it

Tell the operator in their language and plain words, by the pages they know (Embedding Models, Decision Models, Web Search, Providers), which provider each feature needs and where to connect it. Config paths and reason values are for you, unless they go technical.

Never print a key, and never go looking for the value a retired setting held: it is the operator's, and a Vault item stays theirs.
