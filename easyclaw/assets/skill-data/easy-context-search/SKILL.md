---
name: easy-context-search
description: "The unified `context_search` tool: one natural-language search that fans out to memory, full-text, skills, tools, flows, and semantic (Fold). How to query it and when to reach for narrower tools."
metadata:
  openclaw:
    emoji: "🔍"
disable-model-invocation: true
---

# Unified context search

`context_search` is the one read tool every agent calls first. It replaces a dozen narrower search tools (memory search, skill search, Fold search, FTS query, etc.) with a single natural-language entry point that fans out in parallel and returns an interleaved, deduplicated result set.

## What it searches

In one call:

- **Memory systems** — your private primary Memory, explicit Global Memory,
  shared Memory Spaces linked to the effective project, and retained legacy
  grants, searched through their attached Fold projects.
- **Workspaces** — a Workspace contributes semantic results only when it has a durable Fold binding; access comes from canonical ownership or an effective project/Global connection.
- **Full-text search index** — sessions, jobs, tasks, workspaces, agents, skills, per-message content. Keyword-match via FTS5.
- **Skill catalogue** — live skill metadata with stemmed matching. The current project's searchable skills take precedence by name; routed project `skill-data` remains exact-load only.
- **Tool catalogue** — so an agent can ask "what tool do I have for X" and get hits.
- **Flow matches** — Flowdown flows in the workspace and shared locations.
- **Fold** — semantic vector search over standalone Fold sources connected to
  the current project.

Agent-local flows get a boost over shared / default flows so "local process for X" surfaces the right one.

## How to query

Two inputs, either or both:

- `query` — natural language. Used for the semantic (Fold) layer and also accepted by the keyword layers as fallback.
- `keywords` — explicit keywords. Used for the keyword layers (full-text, skills). Supply this when you care about exact tokens rather than meaning.

Behaviour:

| Input | Fold (semantic) | Keyword layers |
|-------|-----------------|----------------|
| `query` only | Uses `query` | Uses `query` as keywords |
| `keywords` only | Skipped | Uses `keywords` |
| Both | Uses `query` | Uses `keywords` |

### Recency

Words such as "today", "recent" and "latest" in `query` are semantic terms, not date constraints. To find recent work about a subject, describe the subject and pass `after` and/or `before`; use `query2` only for a second subject angle. A date range searches timestamped full-text and Fold sources and skips catalogue providers. Results remain relevance-ranked within the range, so an unscoped "what changed today?" audit needs a source's chronological list or history surface when one is available.

Other knobs the agent rarely needs, but useful for tuning:

- `limit` — overall result cap.
- `timeout` — milliseconds before a slow source gets dropped. Overrides every per-source default (2000; Fold 3500; full-text 5000 — Fold and full-text measure it after backend admission).
- `types` — narrow the full-text layer to specific document types (e.g. `sessions`, `workspace_file`).
- `after` / `before` — ISO dates for time-range filtering. Restricts the search to timestamped full-text and Fold sources.
- `providers` — per-provider limits, or 0 to skip a source.
- `sources` — specific Fold source IDs to include. This narrows your eligible
  primary, Global, project or legacy sources; it never widens access. Eligible
  sources remain selectable even when automatic fan-out has trimmed them.

## One call per turn — the backends are gated

Fold and full-text sub-searches queue through shared per-backend gates (a few in flight at once, process-wide). Parallel `context_search` calls in one turn don't run faster — they queue behind each other and burn the shared admission budget. For a second angle, pass `query2` in the SAME call (that's the fast path); save a second call for a genuinely different follow-up. If a sub-search reports `skipped (search backend at capacity)`, narrow — fewer sources, drop `query2`, or just use the partial results — do NOT retry wider or in parallel.

## Result shape

Each hit tells you:

- The source it came from
- A score
- A path or ID you can use to follow up (read the file, open the session, read the skill)

Results are grouped for readability: Fold uses dynamic score banding (clusters of similar-score hits stay together rather than being truncated mid-band); keyword sources return ranked lists.

**Same-file Fold hits are grouped.** When several sections of one file match, the best one shows as the normal hit and the other spans hang off it inline:

```
[fold:agency-agent] 0.68 | crates/.../memory.rs:1249-1648
  Implements cleanup operations for memories...
  ↳ also in this file: :869-1268 0.65, :340-540 0.63
```

This is an annotation on a single result, not a new group — a file that matches in five places still counts as **one** result against the cap and frees the other slots for different files. The extra spans are ordered by score and trimmed to the top few (with a `+N more` overflow). Read a span directly with the file tool rather than re-searching the file.

Errors and timeouts from any source are shown inline — the agent still gets results from the sources that answered in time.

## When to reach for narrower tools

After `context_search` has pointed at the target:

- Need the file content? Call the file read tool.
- Want to paginate the skill catalogue specifically? Use `skills_search`.
- Want to run a semantic query over a specific Fold project you already know? Pin it with `sources: [...]` in the same call — or load the `fold-api` skill for direct Fold calls. (There is no platform `fold_search` or `memory_search` agent tool; those are Fold-MCP names.)

The rule: **`context_search` first for discovery, then narrow as needed.**

Dynamic context follows the chat's project. Moving a chat can change its Memory
Spaces, Workspaces, standalone Fold sources and project skills. Re-run
`context_search` after a project move instead of relying on results gathered in
the previous project.

## Project Knowledge

The selected project's connection workbench is [Project Knowledge](/project/knowledge).
Its routed tabs manage Agents, shared Memory Spaces, shared Workspaces and
manually added standalone Fold Sources for the selected project.

Agents manage the same graph with `context_connections`:

- `inspect` returns searchable, cursor-paged agents, Memory Spaces, Workspaces,
  or standalone Fold sources for one project.
- `preview` explains one agent's effective sources and resolver reasons without
  adding a separate preview page to Project Knowledge.
- `bulk_update` changes project membership and sets shared resources to `use`
  or `manage`.
- Global actions manage shared Memory or Workspace access across projects;
  Global `manage` requires strong confirmation.

Project access belongs to the selected project. Global access is a separate,
explicit connection, so remove only the relationship the operator named.

## Creative compositions

- **"What have we done about X?"** One `context_search` call surfaces past sessions, job plans, flows, and skill references that touch X — across every indexed source.
- **Agent onboarding to a new workspace.** First turn after switching workspaces: `context_search` for the workspace's domain, read the top few hits, now the agent has context.
- **Skill discovery without guessing.** An agent about to attempt something unfamiliar can search for a matching skill or flow before inventing from scratch.
- **Finding prior precedents.** For a customer workspace with a Fold-attached archive of past work, `context_search` finds the closest past example by meaning, not keyword.
- **Scoped debug.** Use `types` + `after` to find recent failing sessions touching a specific agent without trawling the full index.

## Sandbox variant

Sandboxed agents see a clamped `context_search` — workspace files only, no Fold, no skills, no cross-workspace. The same ergonomics; a tighter boundary.

## Related skills

- `search-router`: advanced tuning, result interpretation and diagnostic routes
- `context-sources` — Project Knowledge and the `context_connections` contract
- `easy-memory-search` — the full memory framework this tool plugs into
- `easy-workspaces` — workspaces and Fold attachment
- `easy-flows` — flows `context_search` surfaces
- `fold-api` — Fold-specific direct calls when you already know the target (router)
