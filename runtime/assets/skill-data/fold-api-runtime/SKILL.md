---
name: fold-api-runtime
parent: fold-api
description: "Read Fold health and token usage, pause or resume background indexing, and start an incremental or confirmed full re-index. Prefer the `fold_status` tool and the `fold_indexing` tool on Player One; use the direct HTTP routes only when working with Fold itself."
metadata:
  player-one:
    emoji: "⏯️"
tier: deferred
tags: [fold, api, health, pause, indexing, token-usage]
disable-model-invocation: true
---

# Fold runtime controls

Use this skill for Fold health, indexed counts, token usage, pauses and indexing. Keep explanations simple: Fold keeps searchable memory up to date in the background.

## Prefer the Player One tools

The `fold_status` tool reads either one item by its opaque `runtime_id` or every accessible item. It returns stable health, what is indexed, memory and file counts, pause state, queued changes and the current indexing job's actual token amount. Set `include_usage` to request persisted project usage. Use either `range: 24h|7d` or both `from` and `until` for an explicit half-open range.

The `fold_indexing` tool controls indexing:

| Action | Scope | Confirmation |
|---|---|---|
| `pause` | one or all | `confirm_all: true` for all; optional RFC 3339 `until` |
| `resume` | one or all | `confirm_all: true` for all |
| `index` | one | none; processes changes and skips unchanged files |
| `full_reindex` | one | `confirm_full_reindex: true` after showing the indexed scale and token warning |

The `all` scope is deliberately limited to pause and resume. Mutations require an operator-capable agent and Fold's current project authority remains the final check. If the tool is unavailable or returns an owner-only result, explain that the operator must make the change.

## Pause behaviour

A pause is durable and idempotent. Active indexing stops at safe boundaries, completed provider work is checkpointed, queue position is preserved and incoming changes are coalesced. Fold resumes automatically after a timed pause.

`pause.paused: true` can mean either Pausing or Paused, so use the returned phase. Search and recall continue while indexing is paused. Those synchronous requests may still spend tokens, so avoiding all further Fold spend also means stopping searches and context requests.

Use these plain status labels with users: Ready, Updating, Waiting, Pausing, Paused, Language service unavailable, Search indexing unavailable, Needs attention and Unknown. Never expose provider names, model names, endpoints, credentials or raw errors.

## Token usage

Persisted usage is isolated per Fold project, grouped by UTC day and retained for seven days. It separates Indexing, Searches and Other Fold work, and distinguishes language from semantic use within each purpose. The current indexing job amount is separate from the selected historical range and may appear in health even when `include_usage` is false. Treat displayed amounts as estimates.

## Direct Fold API

Use the authenticated flow in the `fold-api-auth` skill. Slugs resolve to canonical project IDs.

| Purpose | Route |
|---|---|
| Health, optionally with usage | `GET /projects/:id/health?include_usage=true&range=7d` |
| Project usage | `GET /projects/:id/token-usage?range=24h|7d` |
| Current or completed job usage | `GET /projects/:id/jobs/:job_id/token-usage` |
| Pause indefinitely or until a time | `PUT /projects/:id/pause`, with an optional `{"until":"RFC3339"}` body |
| Resume | `DELETE /projects/:id/pause`, with no body |

Usage also accepts explicit half-open `from` and `until` timestamps. The upstream Fold runtime API document is the authority for exact response fields; do not copy it into another skill.
