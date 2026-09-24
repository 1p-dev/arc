---
name: search-router
description: "Tune, fix or explain a `context_search` call: a sharper brief, a second query angle, date windows, raw mode and its filters, source access, reading ranked or raw results, and backend-capacity errors. Load when a search missed, ranking failed, or a result needs explaining."
metadata:
  easy:
    emoji: "🔍"
    always: false
tags: [search, brief, ranking, raw, query2, filters, sources, missed, recall, scores, diagnose]
disable-model-invocation: true
---

# Search router

`context_search` is the default discovery tool, and your loop and the tool description cover routine use. Use this router when a search missed, when its result needs interpreting, or when its sources need changing.

## A search missed: fix the brief first

The ranker keeps only what your `brief` says you need, so a miss is usually a brief problem before it is a retrieval problem.

- **The kind was not asked for.** Name every kind of thing you would use: a skill or tool, a past decision, a chat, code, a file, an agent to hand off to. A brief asking only for notes drops the skill that does the job.
- **The exact term is missing.** Put names, IDs, paths and error text in the brief, and the same terms in `keywords`.
- **The brief is stale.** A brief written before the topic shifted ranks for the old topic. Write a new one; do not reuse the last call.
- **The brief is the user's message.** It lacks what you know and what you have already tried. Rewrite it in your own words.

A short list is the ranker being strict, not a missing source. Switch to `raw: true` only when the question is whether retrieval finds the item at all.

## Tune retrieval

These decide what is found, before anything is ranked:

- **A genuinely different angle:** add `query2`. Use a different route to evidence, such as concrete task plus capability, literal term plus symptom, or implementation plus concept. A paraphrase only splits the retrieval budget.
- **Exact terms:** add `keywords`. They drive the keyword backends while `query` continues to drive semantic search. With `keywords` alone, semantic sources are skipped.
- **A real time window:** use `after` and/or `before` with ISO dates. Words such as "recent" and "latest" are semantic terms, not date constraints.
- **Known semantic sources:** use `sources` to narrow the available Fold-backed set. It never widens access.
- **A noisy source:** turn it off with `providers`, for example `providers: { agents: 0 }`. The tool schema names the providers.

## Raw mode

`raw: true` returns every hit, grouped by provider and unranked. It needs no brief and costs far more context. Reach for it for:

- exact lookups and recall checks: does retrieval find this known name, phrase or file at all;
- catalogue sweeps you judge row by row, such as Forge template matching;
- after `ranking failed`, when you still need the search.

Only raw mode takes `types` (narrow the full-text layer to document types), `limit` and `timeout` (overall cap and deadline; a timeout overrides every provider deadline, and Fold and full-text deadlines start after backend admission), per-provider limits in `providers`, and the Forge sweep's `verbose` and `relaxed`.

## Interpret the result

Ranked:

- One list, best first across every kind. The number is the ranker's estimate that you need the item for your brief; each ranker keeps its own thresholds, so read it as an order and a rough confidence.
- Each row carries the identifier for the next call: the skill to load, the tool to call (loaded first when marked `needs tools_load`), the file and line range to read, the chat to open.
- `ranking failed (<reason>)` returns nothing. Decide whether to repeat the call with `raw: true`; nothing falls back by itself.

Raw:

- Results are grouped by provider. Skill rows are load candidates only when their full description adds guidance specific to the task.
- Compare scores only within one provider. Hits below roughly 0.35 times that provider's top score are usually noise; tightly bunched scores need checking at the source.
- Fold keeps similarly scored hits together and groups additional matching spans from the same file. Read the returned span directly instead of searching the file again.

## Backend pressure

Use one `context_search` call per turn where possible. `query2` is the fast path for a second angle because Fold and full-text searches share process-wide admission gates.

- `timed out (Nms)` means the admitted backend exceeded its own deadline. Repeating the same query rarely helps.
- `skipped (search backend at capacity)` means the backend shed the request before it started. Use the partial results or narrow the next call.
- `SOURCES TRIMMED` means more semantic sources were available than one call can search. Pin a smaller `sources` list or fix the project's context connections.

## Route deeper work

| Need | Load |
|---|---|
| Full `context_search` reference: brief examples, result shapes, raw parameters | `easy-context-search` |
| Inspect or change Project, Memory Space, Workspace or standalone Fold source access | `context-sources` |
| Direct Fold administration or known-project operations | `fold-api` |
| Full-text index health and indexing behaviour | `search-index` |
| Invoke a flow found in search | `flowdown-invoke` |
