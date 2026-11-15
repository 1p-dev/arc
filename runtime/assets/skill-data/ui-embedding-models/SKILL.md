---
name: ui-embedding-models
description: "The Admin Embedding Models page (/admin/embedding-models): the order of the embedding models, whose first usable row is the model a new search index is built on, and what each agent's index is built on now. Load when the operator asks what an embedding model is, which one is used, or wants to change it."
tags: [embedding, embeddings, embedding-models, memory-models, vectors, dimensions, routable, not-routable, used-automatically, right-now, built-on-this, rebuild, re-embed, bound, index, models, per-provider, page]
parent: ui-admin
metadata:
  player-one:
    emoji: "\U0001F522"
disable-model-invocation: true
---

# Admin → Embedding Models

The page is **Embedding Models**; its route is `/admin/embedding-models`, and the old `/admin/memory-models` redirects there. The Admin menu lists it under AI Providers. It orders the **embedding models**: the models that turn text into embeddings, lists of numbers that let text be compared by meaning. Talk to the operator about "the model that turns text into embeddings" and "the search index", not config keys.

The page is the same list as Agent Models and the other model pages. **Right now** at its top names the model a new search index would be built on. **Used automatically** is the order, and **the first row that can serve is the model a new search index is built on**; the row an index is built on says **Built on this**. **Only when you pick it**, below the line, is never the model of a new index by itself. A row is one embedding model on its account (OpenAI, Google, Voyage AI, Mistral, Perplexity, and any local model, Ollama model or custom provider connection the operator placed), with the account's kind and how it bills. A provider that was never connected has no row: **Add a provider** under the list offers it instead. A row whose account cannot serve (signed out, switched off) stays in its list, greyed with the reason and a link to Providers. A provider's other models start below the line until the operator moves one up. The operator drags a row by its grip (or moves it with Alt and the arrow keys, or its menu), or moves it across the line with its button: a drag changes only the order, and a move across the line is that one model's switch. **Reset the order** returns the catalogue's order, with a local model that is on disk first.

**An index that is built is bound to its model.** Vectors made with one model cannot be compared with another's, so an index that exists never moves model by itself: not when another row becomes the first, not when a provider is connected, switched off or removed, and not when indexing fails. When its model cannot serve, search matches by text and the page says why; another row never takes over. There is no fallback provider any more: the old `memorySearch.fallback` setting is removed on load.

Moving another row to the top **asks first**, because it rebuilds the index on that model: every file is embedded again, the provider is billed for all of it, and search is blind until the rebuild finishes. The operator confirms in a dialog that says so, or keeps the current model and nothing is written. Above the list, one line says the rule, and one **Search indexes** card says under its heading what an index is ("Each agent's saved memory, turned into embeddings so its memory search finds notes by meaning.") and has a row for each agent whose index is built, is being rebuilt, or needs the operator: the model it is built on, its state in one quiet line, and **Rebuild…** where the index can move. The state is "Up to date", "First in the list is now ..." (or "Its own setting asks for ..." for an agent with its own embedding setting), "Its provider is switched off: matching by text only" (or another reason the model it is built on cannot serve), or "Rebuilding on ... Search is blind until it finishes."; a rebuild that failed adds why, and the index is as it was. An agent with no index yet has no row: one quiet line under the card's rows counts them ("31 other agents have no index yet. An index is built the first time an agent searches its memory."), and that is the answer when the operator asks why most agents are not listed. The index is made when that agent's memory search first runs, not when it saves a note. **Rebuild…** asks the same question as moving a row to the top. Agents with their own embedding setting keep theirs, and their index differs from the list without being asked about.

Embeddings use the provider's own connection on the Accounts page, the same key chat uses: there is no separate embedding key, endpoint or setting to fill in. When search has no model to embed with, it still works by matching text, and the page says so in one notice above the card, with what to do and a link to Accounts ("Search is matching by text only. Switch Gemini on in Accounts."). There is no other notice. A provider connected only by a sign-in is greyed: embeddings need an API key, added to that provider on the Accounts page. Voyage AI embeds only, and is connected from its own card on the Accounts page.

This page does not change what agents find when they search: that search embeds with its own models, set elsewhere. Do not suggest changing this model to improve search results.

## Acting on this page

- **Choosing the order**: the operator moves rows on this page. You can ask for an embedding model with the `models` tool's `set` (setting `embedding`, a `provider/model` from its `list` with that kind); it puts the model first among those used automatically, and because that can rebuild an index, **every agent's set, the main agent's too, asks the operator on an approval card** in its chat, and approving the card is the confirmation. Pass `reason`, one sentence. Explain the trade-off (cost, languages, what it embeds besides text, and that search is blind during a rebuild) before asking.
- **Testing a model**: every row that can serve has a quiet **Test** in its own controls, at its right. It sends that one model the text "ping" once, on its provider's connection, with no retry and no fallback to another model or provider, and shows the answer on the row's status line, under its name. A passing test shows the model that served it, the time in milliseconds and the length of the vector it answered with ("3,072 dimensions"). A failing one shows why, under "Can't embed right now" when the provider's connection is what is missing (not connected, switched off, no account that can serve now, or connected by a sign-in where an API key is needed, each with where to fix it), or "The key was refused", "Not answering right now" (no answer in 15 seconds) or "The test failed" with the provider's own words, with any key removed. A test costs a fraction of a cent, writes nothing and does not move the order. A row whose account is switched off or cannot serve now has no Test: its status line already says why. The runtime method is `embedding.probe` (write scope); you cannot press the button for the operator.
- **What each index is built on** is `memory.embedding.indexes` (read). The rebuild is `memory.embedding.rebuild` with `confirmed: true`, the agent and the model the dialog showed, which is the operator's alone; it refuses if the index or the first model has moved on since.

## Related places

Common destinations from here, with the routes to build links from -- the route is the link target, shown to the operator only as a readable label (`[Accounts](/admin/accounts)`, never the bare path). Or use the `page.navigate` panel command when they ask to be taken there:

- Connect an embedding provider -- `/admin/accounts`
- Agent Models (chat, jobs, flows) -- `/admin/models`

The `web-ui-pages` skill is the authority for any route not listed here -- never guess one.

## Coverage

Partial: you can explain embedding models and recommend one; the order is the operator's choice on this page, or yours through the `models` tool with their approval on a card, and a rebuild of an index is always the operator's confirmation.
