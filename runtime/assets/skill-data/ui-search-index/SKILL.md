---
name: ui-search-index
description: "The Admin Chat Index page (/admin/search) and its Chats, Search and Recent runs tabs, behind the Advanced toggle: the sidebar's chat cache, the full-text index agents search, and their rebuilds. Load when the operator asks why a chat is missing from the sidebar or from search, or what a rebuild does."
tags: [chat-index, index, full-text, cache, chat-cache, sidebar, rebuild, reindex, recent-runs, runs, advanced, missing-chat, sessions, rebuild-sidebar-cache, rebuild-everything, still-rebuilding, pinned, deleted]
parent: ui-admin
metadata:
  player-one:
    emoji: "\U0001F50E"
disable-model-invocation: true
---

# Chat Index (`/admin/search`)

In the sidebar: Admin → Memory → Chat Index, shown only while **Advanced** is on (Admin → Runtime). Diagnostics for the two indexes behind search, plus the buttons that rebuild them. Nothing here performs a search: when the operator wants to find something, use the `context_search` tool and answer from it.

Three routed tabs, each its own URL so a deep link opens the view it names:

- **Chats** (`/admin/search`) -- the cache behind the sidebar's chat list: Total, Active, Pinned and Deleted counts, token totals once there are any, the oldest chat and latest activity, and per-agent counts, with **Refresh** to re-read them. **Rebuild Sidebar Cache** refreshes counts and previews. It does not change chat titles, which is the usual worry when someone is about to press it. On a large instance the rebuild runs on the runtime a page at a time, so the page may answer "Still rebuilding: N chats read so far. The sidebar refreshes when it finishes." (or "A rebuild is already running"); that is progress, not a failure.
- **Search** (`/admin/search/index`) -- the full-text index `context_search` queries over chats, sessions, workspace files and documents. Described in full below. Under its description a line links to **Search chats by meaning**, which adds finding chats by what they are about (the `ui-chat-meaning` skill).
- **Recent runs** (`/admin/search/runs`) -- one table row per indexing run, up to the fifty the service keeps: outcome, when it started, how long it took, and its counts, with any error on the row beneath. Older runs are pruned automatically, so an absent run is not evidence of anything.

## Reading the Search tab

It answers three questions in order, and that order is deliberate: what is it doing now, what does it hold, and only then the service plumbing.

**Is it working?** A state panel leads the page. While a rebuild runs it shows a moving bar, the counters climbing (processed, updated, removed, errors), how long the run has been going, and how long ago it last reported progress.

**Alive or wedged is a question about the last progress report, never about elapsed time.** A full rebuild on a real instance can legitimately run for seven minutes or more, so "it has been going a while" says nothing. The page says *Working, but quiet* only when the run itself has stopped reporting. If the operator asks whether a run is stuck, ask what the "updated Ns ago" figure says: seconds means healthy however long the run has lasted, minutes means genuinely quiet. A run started before the indexer gained progress reporting shows *this run does not report progress*; that is a missing instrument, not a stall, and nothing can be concluded from it either way.

**Status unavailable**, with the age of the last good reading, means the instance's own check of the indexer timed out, usually because the instance was busy: the figures shown are that last reading, and the index is not down. **Unreachable** is the indexer genuinely not answering, or quiet for more than ten minutes. The `search_index_status` tool marks the same case as stale rather than down.

**What is searchable** breaks the index down by type, largest first, so a missing category (no workspace files, no chats) is visible at a glance.

**Service** is last on purpose: run tallies, watched roots, index name, version and address. It matters when something is broken and is noise the rest of the time.

The page keeps itself current **only while it is open**: it polls quickly while a run is moving, slowly when nothing is happening, and stops entirely when the operator leaves the page or backgrounds the tab. So the live figures come from the operator's screen. Do not assume you can read them elsewhere, and do not tell the operator a number is live if they have navigated away.

## The rebuild button

**Rebuild everything** on the Search tab re-reads every chat and file. It is heavy, runs in the background, and takes minutes on a real instance. It is disabled while a run is already going, because the page is already following that run.

There is no progress percentage. The indexer reports how much it has done but not how much there is to do, so the page shows throughput and counts rather than inventing a fraction. If the operator asks for a percentage, say that plainly instead of estimating one.

## Acting on this area

- The `search_index_status` tool returns the same reading this page shows, including the live counters and the last progress stamp, so "is my search index healthy" can be answered from anywhere.
- The `search_reindex` tool triggers the same rebuild as the button. It is heavy: confirm with the operator first, say it will take minutes, and never fire it to "make sure" when the status already reads healthy.
- To actually find something, use `context_search`. Reading this page tells you whether search is working, not what is in it.

## Related places

- Memory indexing and per-item Fold health -- `/admin/fold`
- Finding chats by meaning as well as by words -- `/admin/chat-meaning`
- A Memory Space's own index -- `/manage/memories`
- Files a workspace exposes to search -- `/workspaces`

The `page.navigate` panel command can take the operator to any of these; the `web-ui-pages` skill is the authority for routes not listed here.
