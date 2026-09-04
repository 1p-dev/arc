---
name: ui-fold
description: "The global Fold page at /admin/fold: health, indexed content, memory counts, token usage, search, pause or resume, and incremental or full re-index controls across every accessible Fold item."
parent: ui-admin
metadata:
  easy:
    emoji: "🪺"
disable-model-invocation: true
---

# Fold (/admin/fold)

Fold keeps searchable memory and knowledge up to date. This Advanced page is the global overview across every Fold item the operator can access. It is not limited by the project selected in the header.

Items are deduplicated, grouped by their Easy projects and connections, and identified to tools by an opaque `runtime_id`. Search filters the visible rows only. **Pause all** and **Resume all** still apply to the full accessible inventory, so state that scope clearly before confirming.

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
