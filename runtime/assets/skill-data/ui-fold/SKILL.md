---
name: ui-fold
description: "The global Fold page (/admin/fold): health, indexed content, memory counts, token usage, search, pause or resume, and incremental or full re-index across every accessible Fold item. Load when the operator asks whether Fold is healthy, what it indexed, or wants indexing paused or rerun."
tags: [indexing, index, reindex, re-index, full-reindex, index-changes, incremental, health, skipped-files, token-usage, memory-count, pause, resume, search]
parent: ui-admin
metadata:
  player-one:
    emoji: "🪺"
disable-model-invocation: true
---

# Fold (/admin/fold)

Fold keeps searchable memory and knowledge up to date. This Advanced page is the global overview across every Fold item the operator can access. It is not limited by the project selected in the sidebar.

Items are deduplicated, grouped by their Player One projects and connections, and identified to tools by an opaque `runtime_id`. Search filters the visible rows only. **Pause all** and **Resume all** still apply to the full accessible inventory, so state that scope clearly before confirming.

## Acting on this page

- The `fold_status` tool reads one item or the accessible inventory. Use it for health, what is indexed, file and memory counts, queued changes, the current indexing job amount, and optional `24h`, `7d`, or explicit-range token usage.
- The `fold_indexing` tool pauses or resumes one item or all accessible items. Bulk changes require `confirm_all: true`; an optional RFC 3339 `until` makes a timed pause.
- The `fold_indexing` tool with `action: index` processes changes and skips unchanged files.
- The `fold_indexing` tool with `action: full_reindex` reprocesses everything. Show the indexed scale and token warning, then require `confirm_full_reindex: true`.

Mutation requires an operator-capable agent. If the tool reports owner-only or unavailable, tell the operator that the page control needs an authorised owner.

## What states mean

Use the page's plain labels: Ready, Updating, Waiting, Pausing, Paused, Language service unavailable, Search indexing unavailable, Needs attention and Unknown.

A durable pause stops background indexing at safe boundaries, keeps queue position, combines incoming changes and resumes automatically after a timed pause. Search and recall still work while paused and can still use tokens. If the goal is no further Fold spend, avoid those synchronous requests too.

Persisted token usage is per Fold project, grouped by UTC day and retained for seven days. It separates Indexing, Searches and Other Fold work, and distinguishes language from semantic use; the current job amount is shown separately. Values are estimates. Do not expose providers, models, endpoints, credentials or raw errors.

## Files Fold could not index

An amber strip on a Memory Space's page and on a project's Fold Sources panel says "Fold could not index N file(s)" in that source, with **Show the files** listing them and the reason each was skipped (too large, failed to summarise, and so on), and **Retry**, which asks Fold to index exactly those files again; the count updates after the next check, about fifteen minutes apart. Only files worth acting on raise the strip: a file too small to chunk, a binary or a deliberate exclude stay in the breakdown and never do. The `fold_status` tool reads the same figures. When the count rises the operator hears it once, in one chat message naming the sources, and the way forward is in the message's own words: **prepare them** (split an oversize export into one file per document, exclude a raw dump) and then retry. Never ask for a full re-index over unindexed files; it re-pays the whole index for a few files.

A source Fold reports as **unhealthy** says so in Fold's own words (a root that does not exist, a missing collection), and nothing about indexing fixes that; do not tell an operator such a source is fully indexed because its unindexed count is zero.

## Related places

- A Memory Space's Fold tab: `/manage/memories/<slug>/fold`
- Memories: `/manage/memories`
- Workspaces: `/workspaces`
- Project Fold Sources: `/project/knowledge/fold-sources`

Indexing a project here does not by itself make it searchable anywhere. The catalogue has to see it, and then a project has to connect it on its Knowledge tab, where every project indexed on this installation's own Fold is offered ready to connect with no credential; another server's Fold is registered separately and still needs its own. Say that ordering plainly when an operator asks why a freshly indexed project returns nothing.
- Provider-wide usage: `/admin/usage`

Use the `web-ui-pages` skill to build links. The old `/admin/fold` route redirects here.

Useful page-assist prompts include: "Check my search indexes", "Show Fold token usage" and "Pause indexing".

Coverage is full for health, usage and supported indexing controls. Filtering rows and following result links remain operator actions on the page.
