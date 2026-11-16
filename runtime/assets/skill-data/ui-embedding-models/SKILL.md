---
name: ui-embedding-models
description: "The Admin Embedding Models page (/admin/embedding-models): the order of the embedding models, whose first usable row is the model used to turn text into embeddings, with a Test button on each. Load when the operator asks what an embedding model is, which one is used, or wants to change it."
tags: [embedding, embeddings, embedding-models, memory-models, vectors, dimensions, routable, not-routable, used-automatically, right-now, bound, index, models, per-provider, page, test, manage-it]
parent: ui-admin
metadata:
  player-one:
    emoji: "\U0001F522"
disable-model-invocation: true
---

# Admin → Embedding Models

The page is **Embedding Models**; its route is `/admin/embedding-models`, and the old `/admin/memory-models` redirects there. The Admin menu lists it under AI Providers. It orders the **embedding models**: the models that turn text into embeddings, lists of numbers that let text be compared by meaning. Talk to the operator about "the model that turns text into embeddings", not config keys.

The page is the same list as Agent Models and the other model pages. **Right now** at its top names the model in use. **Used automatically** is the order, and **the first row that can serve is the one used** by whatever in Player One turns text into embeddings. **Only when you pick it**, below the line, is never used by itself. A row is one embedding model on its account (OpenAI, Google, Voyage AI, Mistral, Perplexity, and any Ollama model or custom provider connection the operator placed), with the account's kind and how it bills. A provider that was never connected has no row: when any were left out, **Add an embedding provider** under the list opens the Add an account dialog on its Embeddings group and offers it instead. A row whose account cannot serve (signed out, switched off) stays in its list, greyed with the reason and a link to Accounts. A provider's other models start below the line until the operator moves one up. The operator drags a row by its grip (or moves it with Alt and the arrow keys, or its menu; below the line there is no order, since nothing there is used by itself, so a row there has no Move earlier or later and only crosses the line), or moves it across the line from the row's options, the sliders button at its right as on Accounts (**Use automatically** below the line or **Stop using automatically** above it, and beside it **Turn off for embeddings**): a drag changes only the order, and a move across the line is that one model's switch. **Turn off for embeddings** takes a row off both lists for that use alone, with no question: it is then never used for it, by itself, when the operator picks it or when a call or an agent names it (a call that names it is refused, saying how to turn it back on), and its other uses are untouched. A toast says so, with **Undo**. The rows turned off sit in **Turned off (N)**, collapsed at the foot of the page, each with **Turn back on**, which puts it back where it was before it was turned off: the switch it had then, or none, so it follows its account again. Only the operator turns one back on; an agent can turn one off. A new index is never built on a model turned off; an index already built on it keeps its model, since an index never changes model under it. Its account's Used for switch on Accounts is the other way to keep a whole account's rows below the line. A row the operator chose to use automatically whose account bills and was never allowed for embeddings shows **Needs your OK** below the line, with the line "Needs your OK: you chose to use it automatically, but its account is not allowed for <use> yet, and it bills." Player One never uses it by itself until then (nothing that can bill is used automatically without the operator's yes for that use). **Allow** asks once, in the dialog the account's Used for switch uses, then switches that account on for embeddings, and the row is used automatically where it was placed. **Reset the order** returns the catalogue's order.

**An index keeps the model it was built on.** Vectors made with one model cannot be compared with another's, so anything that stores embeddings stays on the model that made them, whatever the order says later. The order chooses the model for new work, never for what is already built. The page says so in one line under its intro: "Anything already built with an embedding model keeps that model, whatever this order says."

Two things use this order: the agents' `embeddings` tool, which compares texts by meaning on the first model that can serve, and **Search chats by meaning**, which starts on that model when it is switched on and then stays on it. Fold and the Memory Spaces embed with their own models, so changing this one does not change how they search.

## Search chats by meaning

It has its own page, Admin → Memory → Search chats by meaning (the `ui-chat-meaning` skill): the switch, its progress, the model it is built on and the rebuild onto another. This page keeps one line about it under the intro, "Search chats by meaning starts on the first model here.", with **Manage it →** to that page. It starts on the first model here that can serve when it is switched on, then stays on that model: reordering this list never moves it, and its own page offers the rebuild when the first model differs. Do not suggest changing the embedding model to improve Fold or Memory Space search.

Embeddings use the provider's own connection on the Accounts page, the same key chat uses: there is no separate embedding key, endpoint or setting to fill in. A provider connected only by a sign-in is greyed: embeddings need an API key, added to that provider on the Accounts page. Voyage AI embeds only, and is connected from its own card on the Accounts page. Each account's Used for panel calls this kind **Embeddings**.

## Acting on this page

- **Choosing the order**: the operator moves rows on this page. You can ask for an embedding model with the `models` tool's `set` (setting `embedding`, a `provider/model` from its `list` with that kind); it puts the model first among those used automatically. The main agent's set is applied at once unless the model bills per use and would go ahead of the rows in the operator's plan, which asks on an approval card; any other agent's set asks on a card. Pass `reason`, one sentence. Explain the trade-off (cost, languages, what it embeds besides text) before asking.
- **Testing a model**: every row that can serve has a quiet **Test** in its own controls, at its right (a model the operator wrote in by hand, on an Ollama or custom connection, has none). It sends that one model the text "ping" once, on its provider's connection, with no retry and no fallback to another model or provider, and shows the answer on the row's status line, under its name. A passing test shows the model that served it, the time in milliseconds and the length of the vector it answered with ("3,072 dimensions"). A failing one shows why, under "Can't embed right now" when the provider's connection is what is missing (not connected, switched off, no account that can serve now, or connected by a sign-in where an API key is needed, each with where to fix it), or "The key was refused", "Not answering right now" (no answer in 15 seconds) or "The test failed" with the provider's own words, with any key removed. A test costs a fraction of a cent, writes nothing and does not move the order. A row whose account is switched off or cannot serve now has no Test: its status line already says why. You cannot press the button for the operator.

## Related places

Common destinations from here, with the routes to build links from -- the route is the link target, shown to the operator only as a readable label (`[Accounts](/admin/accounts)`, never the bare path). Or use the `page.navigate` panel command when they ask to be taken there:

- Connect an embedding provider -- `/admin/accounts`
- Search chats by meaning, its switch and progress -- `/admin/chat-meaning`
- Agent Models (chat, jobs, flows) -- `/admin/models`

The `web-ui-pages` skill is the authority for any route not listed here -- never guess one.

## Coverage

Partial: you can explain embedding models and recommend one; the order is the operator's choice on this page, or yours through the `models` tool.
