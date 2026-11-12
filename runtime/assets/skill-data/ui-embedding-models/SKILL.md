---
name: ui-embedding-models
description: "The Admin Embedding Models page (/admin/embedding-models): choose this installation's default embedding model, the model that turns text into embeddings so text can be compared by meaning. Load when the operator asks what an embedding model is, which one is set, or wants to change it."
tags: [embedding, embeddings, embedding-models, memory-models, vectors, dimensions, default-model, automatic, not-connected, re-embed, models, per-provider, page]
parent: ui-admin
metadata:
  player-one:
    emoji: "\U0001F522"
disable-model-invocation: true
---

# Admin → Embedding Models

The page is **Embedding Models**; its route is `/admin/embedding-models`, and the old `/admin/memory-models` redirects there. The Admin menu lists it under Models. It picks this installation's default **embedding model**: the model that turns text into embeddings, lists of numbers that let text be compared by meaning. Talk to the operator about "the model that turns text into embeddings", not config keys.

It lists the embedding models of the providers that embed (OpenAI, Google, Voyage AI, Mistral and Perplexity), a group per provider, each with its vector length and what it embeds besides text, the catalogue's **Default** marked, and a check on the current choice. A provider the operator has not connected is greyed out with "Not connected" and a link to Providers. **Automatic** takes the first connected provider that embeds, with its default model. When the config names a model by hand (a local model, Ollama or a custom provider connection), the page says so and shows no card as chosen. When the chosen model cannot embed right now (a bad key, an exhausted quota), the page says so above the list.

Embeddings use the provider's own connection on the Providers page, the same key chat uses: there is no separate embedding key, endpoint or setting to fill in. Connecting a provider once makes its embedding models available here. When no provider that embeds is connected, memory search still works by matching text, and the page says so with a link to Providers. A provider connected only by a sign-in shows "Connected by a sign-in": embeddings need an API key, added to that provider on the Providers page. Voyage AI embeds only, and is connected from its own card on the Providers page.

A pick saves at once. Embeddings made with one model can't be compared with another's, so anything already embedded is embedded again after a change. Agents with their own embedding setting keep theirs.

This page does not change what agents find when they search: that search embeds with its own models, set elsewhere. Do not suggest changing this model to improve search results.

## Acting on this page

- **Choosing the model**: the operator picks on this page, or you set it with the `models` tool's `set` (setting `embedding`); as the main agent you pass `confirm: true`, since everything already embedded is embedded again, and any other agent's set asks the operator on an approval card in its chat. Automatic is the page's alone. A vector length set by hand stays when the new model offers it, and goes when it does not. Explain the trade-off (cost, languages, what it embeds besides text) before changing it.
- **Testing a model**: every model card has a **Test** button under it. It sends that one model the text "ping" once, on its provider's connection, with no retry and no fallback to another model or provider, and the card shows the answer on one line. A passing test shows the model that served it, the time in milliseconds and the length of the vector it answered with ("3,072 dimensions"). A failing one shows why, under "Can't embed right now" when the provider's connection is what is missing (not connected, switched off, no account that can serve now, or connected by a sign-in where an API key is needed, each with where to fix it), or "The key was refused", "Not answering right now" (no answer in 15 seconds) or "The test failed" with the provider's own words, with any key removed (Google answers a bad key with a 400, so it shows here). A test costs a fraction of a cent, writes nothing and does not pick the model. The button is greyed out, with the reason, for a provider that is not connected, switched off or without an account that can serve. The runtime method is `embedding.probe` (write scope); you cannot press the button for the operator.

## Related places

Common destinations from here, with the routes to build links from -- the route is the link target, shown to the operator only as a readable label (`[Providers](/admin/providers)`, never the bare path). Or use the `page.navigate` panel command when they ask to be taken there:

- Connect an embedding provider -- `/admin/providers`
- Agent Models (chat, jobs, flows) -- `/admin/models`

The `web-ui-pages` skill is the authority for any route not listed here -- never guess one.

## Coverage

Partial: you can explain embedding models and recommend one; it is the operator's pick on this page, or yours through the `models` tool with their approval unless you are the main agent.
