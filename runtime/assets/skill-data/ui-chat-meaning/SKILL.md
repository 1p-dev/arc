---
name: ui-chat-meaning
description: "The Admin Search chats by meaning page (/admin/chat-meaning): the switch that embeds chat titles and summaries, its progress, the model it is built on and its rebuild. Load when the operator asks about searching chats by meaning, its progress or time left, or why it is paused."
tags: [chat-meaning, meaning-search, semantic-search, search-by-meaning, embeddings, embedded, vectors, switch, on, off, progress, progress-bar, time-left, estimate, embedding, up-to-date, paused, last-embedded, back-fill, backfill, newest-first, built-on, model, rebuild, rebuild-on, billed, cost, sent, privacy, titles, summaries, memory, page]
parent: ui-admin
metadata:
  player-one:
    emoji: "🔎"
disable-model-invocation: true
---

# Search chats by meaning (/admin/chat-meaning)

In the sidebar: Admin → Memory → Search chats by meaning, after Fold Community. Embedding Models keeps one line about it with **Manage it →**, and the Chat Index's Search tab links here too.

**What it does.** Off by default, one switch for the whole instance. On, Arc embeds each chat's title and its compaction summaries (never the messages themselves, and never a public agent's visitor chats) in the background, newest first, and agents' `context_search` then finds chats by meaning as well as by their words: a chat about "the Lisbon trip" for a question about "where we planned the vacation". A row in a search answer that only meaning found ends with "matched by meaning". The Search page and the `search_query` tool still search by words only. A meaning hit follows the same rules as a word hit: an agent in a project finds only that project's chats, and a jailed agent only its own.

## The switch and its progress

The switch heads the page. While it is on, a progress block sits under it: a bar of how many chat titles and summaries are embedded of how many ("256 of 8,422 chat titles and summaries embedded", with the share, "3%"), and one status line:

- **Embedding** · "About 2h 8m left": the back-fill is running. The time left comes from the pace the runtime measured over its last few minutes of work, shown under the bar ("Newest chats first, about 64 a minute"); for a minute or two after switching on, or after a restart, it says "Working out the time left" until it has measured one. The work is the **Chat meaning search** job on Admin → Background Tasks, a small batch about once a minute, so thousands of chats take an hour or two.
- **Up to date** · "Last chat embedded 3m ago" (the exact time on hover): every title and summary is embedded; new chats and new summaries are picked up by the same job within a minute or so. The time is the indexer's own record of its newest vector for the model, so it survives a gateway restart; "Every chat is embedded" shows only when no vector has been stored yet.
- **Paused**, in amber, with why and what to do:
  - the model it is built on is turned off for Memory search: chat searches use words only until the operator turns it back on, under **Turned off** on Memory search (**Open Memory search**), or rebuilds on another model. Everything already embedded is kept, so turning it back on embeds nothing again.
  - the model it is built on is ignored: the same pause, until the main agent stops ignoring it (`models`, action `unignore`, with the full `provider/model`), or the operator rebuilds on another model. Turned off and ignored, both have to be undone. Giving the model back starts the embedding again, which can bill its account.
  - the model it is built on cannot serve: the runtime's reason, which names the fix (an account switched off, signed out, or connected by a sign-in where embeddings need an API key), with **Open Accounts & Pools**. Chat searches use words only until it can embed again, or until the operator rebuilds on another model.
  - the last round failed, with the provider's words (a rate limit, a refused key): it tries again by itself in about a minute; if it keeps failing, check that provider's account on Accounts & Pools (**Open Accounts & Pools**).
  - the chat index is not answering, so nothing can be counted or embedded: it carries on by itself when the index is back.

While it is embedding (or a round has just failed) and the page is open in front of the operator, the page reads its status again every few seconds, so the bar, the count and the time left move without a reload; it stops once every chat is embedded and while the tab is hidden. Off, there is no progress block.

**Switching off** stops the background work and meaning in searches, and keeps what is embedded: switching on again carries on where it stopped, on the same model. If nothing can embed, the switch stays off and says why (connect a provider that embeds on Accounts & Pools).

## Model

"Built on Gemini Embedding 2 (Gemini)." names the model the meaning search is built on and the account it bills, with a link to **Embedding Models**. Before it is first switched on it says which model it would start on: the first model on Embedding Models that can serve.

**It stays on its model.** Reordering Embedding Models, switching a provider off, turning the model off for Memory search or ignoring it (either pauses it) or an embedding error never moves it. When the first model there differs, a row says "Your first embedding model is now …" and offers **Rebuild on <model>…**, which asks before anything happens ("Keep <model>", or "Stay paused" while its model is turned off or ignored, or "Rebuild on <model>"): a rebuild embeds every chat again on the operator's account, and until it finishes, newest chats first, meaning search finds only what is rebuilt, and the progress block shows the rebuild.

## What is sent where, and the cost

While its model is turned off or ignored, nothing is sent. The chats stay on the instance; only the titles and summaries are sent to the embedding model's provider. The cost is embeddings only, no language model: a title is a few tokens and a summary about a thousand, so a back-fill of thousands of chats is cents to well under a dollar at list prices, and each search adds one tiny embedding. It bills the embedding model's account, which the page names.

## Acting on this page

The switch and the rebuild are the operator's to press on this page; you cannot change them. You can explain what it does and costs, read what the progress and a pause mean, and send the operator to fix a paused account. Do not suggest changing the embedding model to improve Fold or Memory Space search: they embed with their own models.

## Related places

Common destinations from here, with the routes to build links from -- the route is the link target, shown to the operator only as a readable label (`[Accounts & Pools](/admin/accounts)`, never the bare path). Or use the `page.navigate` panel command when they ask to be taken there:

- Memory search (Routing & Models), the order it starts on and where a model turned off is turned back on -- `/admin/routing/other/embeddings`
- Accounts & Pools, to fix a paused account -- `/admin/accounts`
- Background Tasks, where the back-fill job runs -- `/admin/background-tasks`

The `web-ui-pages` skill is the authority for any route not listed here -- never guess one.

Coverage is partial: you explain and diagnose; the switch and the rebuild are the operator's.
