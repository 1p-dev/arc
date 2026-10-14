---
name: player-one-gateway-usage
description: "Explain the Background services tile in the status corner's provider panel, how outside tools use Player One's language models, why Fold indexing uses tokens, and the difference between its live gauge and persisted per-item Fold usage."
metadata:
  player-one:
    emoji: "🔌"
tier: deferred
tags: [runtime, usage, fold, memory, completions, providers, tokens]
disable-model-invocation: true
---

# Background services and usage

The provider panel, opened from the status corner, includes a **Background services** tile. It answers "what is using my AI in the background?". Keep it distinct from the provider account rows:

- **Provider accounts** show where language-model use lands, including quotas and account faults.
- **Background services** show which Player One services are calling those models.
- The [Fold page](/admin/fold) shows persisted Fold usage for each searchable-memory item.

That tile is a live in-memory gauge. Its one-hour and 24-hour figures only reach back to the last runtime restart, so it is not an accounting ledger. The Fold page and the `fold_status` tool read persisted per-item Fold usage; the Usage page is the wider provider and agent accounting view.

## What the completions runtime is

Player One exposes an OpenAI-compatible HTTP endpoint (`POST /v1/chat/completions`). It lets outside tools use Player One's configured language models instead of storing separate credentials. A request runs as a plain single-turn completion without agent tools.

`GET /v1/models` lists what this surface accepts, behind the same bearer token as the POSTs, in OpenAI's list shape. It answers with what the endpoint will actually admit rather than with the configured set -- the two differ, and a model absent from `1p models list` can still be servable. Agent selectors appear in the same list as `player-one:<id>`, marked `owned_by: "player-one"`, because they are valid values for the same `model` field.

It is off by default and is an operator-level private-network surface.

## Who the clients are

Services identify themselves so the gauge can attribute activity:

- **Memory indexing** is Fold keeping searchable memory up to date. It uses language and semantic processing, so activity consumes tokens. The row links to **View Fold** at `/admin/fold`.
- Other outside clients may include command-line tools, voice services or private API callers.

## How to explain it (user-facing)

Lead with: "Background services shows work Player One is doing for you outside the current chat. Memory indexing keeps your searchable memory up to date and uses tokens while it works."

For exact Fold health and persisted usage, use the `fold_status` tool or link to the [Fold page](/admin/fold). Use the `fold_indexing` tool when the operator asks to pause or resume indexing. Do not expose provider or model identities from Fold health.

## Related skills

- The `player-one-gateway` skill covers the WebSocket connection used by the UI and voice.
- The `player-one-models-auth` skill covers connected model accounts.
- The `player-one-memory-search` skill and the `player-one-context-search` skill explain how searchable memory is used.
- The `fold-api-runtime` skill covers health, usage and indexing controls.
