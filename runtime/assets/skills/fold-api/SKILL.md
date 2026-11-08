---
name: fold-api
description: "Router for using a Fold instance over its HTTP API. Use when an agent needs to search or read indexed content, write a memory, inspect a project, control indexing, check health or token usage, manage authentication, or diagnose a failure. Routes to the focused fold-api-* child skills and the Player One-specific fold-tools skill."
metadata:
  player-one:
    emoji: "🪺"
    always: false
    summary: "Router for a Fold instance over its HTTP API, for what context_search cannot do: save, update or delete a Fold memory; list, create, relocate, remove or sync a Fold project and inspect its indexing jobs; read an exact file slice; check health, indexed counts or token usage; pause, resume or reindex; 401, 403 and 404 auth errors; empty search or indexing faults; Player One's workspace binding to Fold (fold-tools). For an ordinary where-is-X lookup the context_search tool is the first stop, not this."
tier: core
tags: [fold, api, client, semantic-search, memory, router]
disable-model-invocation: true
---

# Fold over the API (router)

Fold indexes source files, notes and git history so they can be found by meaning. A search returns relevant summaries with file paths; read the original files before using their content.

These are the skills for driving Fold **directly over its HTTP API**. Protected calls use the Fold item's immutable command reference through `player-one-vault`, so the token stays out of model context and shell text. Pick one child and stop reading; each is self-contained.

## First, decide: the context_search tool or the HTTP API?

On Player One, the `context_search` tool is the normal first stop for "where is X?" or "how does Y work?". Reach for these API skills when you need something it does not provide:

- writing a memory with the `fold-api-write` skill;
- inspecting project records or terminal jobs with the `fold-api-projects` skill;
- reading an exact file slice with the `fold-api-search` skill;
- checking health or usage, pausing, resuming or indexing with the `fold-api-runtime` skill;
- managing a Player One workspace binding with the `fold-tools` skill;
- diagnosing a fault with the `fold-api-troubleshooting` skill.

For how the `context_search` tool works and which Fold items feed it, see the `player-one-context-search` skill and the `context-sources` skill.

## Dispatch table

| If you want to... | Skill |
|---|---|
| Find code, read indexed files or get an AI-ready context bundle | the `fold-api-search` skill |
| Save, update or delete a Fold memory | the `fold-api-write` skill |
| List, create, relocate or remove a project; sync it; inspect a terminal job | the `fold-api-projects` skill |
| Check health, indexed counts or token usage; pause, resume or index | the `fold-api-runtime` skill |
| Verify authentication or understand 401, 403 and 404 | the `fold-api-auth` skill |
| Diagnose an empty search, unavailable service or indexing fault | the `fold-api-troubleshooting` skill |
| Use Player One's `fold.*` runtime methods or manage workspace attachment state | the `fold-tools` skill |

If a request straddles two (e.g. "search is empty because the project never indexed"), load both. They're short.

## The three values every child assumes

These skills need two non-secret values and one vault item:

1. **`$FOLD_URL`** -- the instance base URL, no `/api` prefix, routes sit on root (default `http://localhost:8765`). Public probe: `GET $FOLD_URL/health` (no auth).
2. **A Fold vault reference** -- find the item with `oc_vault` and use its `vault:{item-id}` command form. An existing grant works immediately; otherwise request access with `oc_vault`.
3. **`$PROJECT`** -- the project slug (preferred, e.g. `fold-example`) or UUID. Almost every route is scoped: `/projects/$PROJECT/...`. If you don't know it, list projects (`fold-api-projects`).

### Where the values come from on Player One

Read the Fold URL from the configured integration metadata or `fold-tools`. Search vault metadata for the existing Fold item. Never inspect runtime ENV, `1p.json` or a process environment for the bearer value.

Child examples use `$FOLD_TOKEN` as a visual placeholder. Execute them by prefixing `curl` with `player-one-vault` and replacing the whole bearer value with the literal `vault:{item-id}` reference. If Fold is not configured, say so rather than trying to mint or recover a token.

## Quirks that bite, stated once

- **Search ignores `tags`, `author`, and `file_pattern`.** Both search endpoints accept those fields and silently drop them. Only `source`, `min_score`, and date ranges actually filter a semantic search. To filter by tag or author, list memories instead (`fold-api-search` covers both). This one is not guessable, hence the warning.
- **Search returns summaries, not file contents.** The `content` field is the LLM summary of a chunk. To get real code, read the file at `file_path` (`fold-api-search`).
- **Slug or UUID, your choice**, everywhere a project id is taken.
- **Destructive calls** (delete a memory, delete a project, detach, flush) need explicit human go-ahead. Never fire one off your own initiative.

## Talking to a user about this

The person you're helping does not care about endpoints or scores. Tell them what you found and what you're doing ("I searched the codebase and the auth logic lives in two files, I'm reading them now"), not the HTTP. Keep tokens and error codes out of anything user-facing.
