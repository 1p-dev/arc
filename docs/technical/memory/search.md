# Fold, full-text search and context search

This page explains the search behind [Memory](https://docs.host.example.com/parts/memory/) and [It remembers](https://docs.host.example.com/can-do/it-remembers/).

Easy keeps two indexes over the same content and one tool that reads them together. Fold is the semantic index: text is embedded and found by meaning. The chat index is the keyword index, a SQLite FTS5 table. An agent chooses neither, because `context_search` fans out to both and to the live catalogues beside them.

## What Fold is

Fold is a separate server with its own HTTP API, deployed beside the runtime rather than built here; [Fold](fold.md) describes what it is and how its proto-holographic recall works. It stores vectors in Qdrant; this repository holds the client, `runtime/src/knowledge/fold-client.ts`.

Content is organised into projects, each with a slug, an immutable UUID, a `root_path` and include and exclude patterns. Indexing summarises and embeds each chunk, so a result's `content` is a summary and `metadata.file_path` is what to read next. Hits carry `line_start` and `line_end`, and same-file matches group: the best span is the hit, up to five more hang off it in `related_sections`.

Fold needs a language model to summarise and takes one from the runtime rather than a second set of provider keys: it calls the runtime's OpenAI-compatible endpoint, enabled with `gateway.http.endpoints.chatCompletions.enabled`, with the model field `agent:passthrough`, which routes to the passthrough agent (no system prompt, no tools, no memory writer). The runtime resolves the Fold endpoint from `FOLD_URL` or `fold.url` and its token through the vault, so the secret never reaches model context; `FOLD_ENDPOINTS` declares further endpoints, each with its own credential.

## What gets indexed in Fold

Three things carry a Fold binding.

| Bound thing | Where the binding lives | Indexed root |
|---|---|---|
| Memory Space | `fold_project_id` on the `memory_systems` row | `<system_root>/memory/` |
| Workspace | `foldProjectId` and `foldSubdir` on the `workspaces` row | the workspace directory, or `foldSubdir` within it |
| Standalone Fold source | the context-sources store, linked to a project | whatever that Fold project indexes |

A project indexed on the installation's own Fold, a repository an agent indexed for instance, is a standalone source the moment the catalogue has seen it and searchable the moment a project connects it; indexing alone does neither, and `context_search` `sync` is the step between, after which the project lists as on this instance. `runtime/src/knowledge/fold-instance-endpoints.ts` is the one place that says which endpoints are the installation's own, and `sourceManageableAsProjectConnection` in the resolver decides from two facts on the policy source, whether it was added by hand and whether its endpoint is ours, so the management view, the `context_connections` listing and its bulk update all answer the same way. No key is captured for such a source: the instance's credential opens it, and a slug is accepted for its id. A Memory Space's own index on the same endpoint is still rejected as resource-derived, which is the rule of #688. `context_connections` `inspect` lists one kind, `agents`, `memory_spaces`, `workspaces` or `sources`, with `membership` `linked`, `available` or `all` and a cursor; `preview` shows an agent's sources in resolver order; `bulk_update` with `source_ids` and `membership_action: "ensure"` connects them, capped at eight standalone connections per project. On screen, the Knowledge tab of Manage > Project lists the connectable projects above the form that registers another server's Fold.

`foldAttach` and `attachFoldToMemorySystem` in `runtime/src/knowledge/fold-manager.ts` create the project, write the binding back to the row and start indexing in one operation; `foldDetach` reverses it. Attaching over an existing binding is verify-and-heal, not a no-op: a moved root is relocated, a dead binding is cleared and re-attached, and `MemorySystemFoldHealth` names each verdict.

Semantic indexing is a separate decision from access. Agent workspaces index a `fold` subdirectory and are attached at boot when Fold is configured; a project's default workspace stays unbound unless someone indexes it.

Fold's own file watcher is off in the shipped deployments, so indexing is driven from this side. `runtime/src/events/fold-change-notifier.ts` batches filesystem events per binding and posts them to `POST /projects/:id/notify-changes` after 30 seconds idle, two minutes, or 50 files, whichever comes first. Paths are relative to the project's indexed root rather than the workspace root, because Fold joins them onto `root_path` verbatim, and a notify landing while another job for that project runs has its file list dropped, so batches are re-queued with bounded retries.

Indexing is queued by a change or by a request, never by a reading. A file changed on disk, a binding the runtime just made, or a one-time migration repairing rows it owns may queue work; so may an operator or an agent through `memory_system_attach_fold`, `memory_system_rebuild_fold`, `fold.reindex` and `fold.runtime.reindex`. Nothing queues indexing because Fold looks unhealthy. Comparing Fold's memory count with a count of files is not a health test at all: one file chunks to several memories, Fold skips files it will not index, and a file whose embedding failed yields none. The mechanism that did compare them queued the same reindex on every boot forever and was removed ([#681](https://github.com/agency-agent/agency-agent/issues/681)).

Boot no longer reads the index at all. `runtime/src/knowledge/fold-heal.ts` keeps only its two one-time repair sweeps, each gated by a persisted version: the binding heal and the pre-0.5.50 skip-marker heal. What replaced #681's probe, a pass that read every fold-bound project's status and stats on every boot and logged a line per changed reading, was removed on 2026-09-04: nothing consumed the line, and on one tenant the reading cost 54 seconds of the first minute after a roll. The index state is answered on demand, where somebody is waiting for it. `memory_systems.scan` (the Memories page's Rescan, and the `memory_system_rescan` tool) reconciles the registry from disk and binds what it discovers; `memory_systems.fold_status`, `fold.status`, `fold.runtime.health` and `memory_system_get` read a project's health, memory count, `files_skipped` and current job live, which is what the Fold tab and `/manage/fold` render. `GET /projects/:id/stats` carries no completeness fields on any version of Fold, so completeness comes from `GET /projects/:id/status` or not at all.

## The full-text chat index

`services/search-indexer/` owns the keyword index: an FTS5 table in external-content mode, tokenised `porter unicode61`, kept in step by triggers on `search_documents`. Eight document types are indexed: `job`, `task`, `session`, `session_message`, `compaction_report`, `workspace_file`, `agent` and `skill`.

The indexer never reads transcripts, session databases or trash tables directly. It pages three reader endpoints on the runtime, `GET /sessions/catalog`, `GET /sessions/:sessionKey/history` and `GET /sessions/:sessionKey/reports`, with a least-privilege `history.read` credential the runtime provisions under the state directory, mounted read-only and revalidated before every request so rotation needs no restart.

Two paths keep it current. Domain events request bounded scope refreshes: `runtime/src/search/search-indexer.ts` debounces them by exact scope and calls `/ingest/reindex-scope` or `/ingest/replace`. A delta reconciliation, hourly by default under `SEARCH_INDEXER_REINDEX_INTERVAL_MS`, catalogues every session and reads history only where revision, lineage, title or completion changed. Cursors let an interrupted sweep continue, and the stored index version advances only after a complete pass.

Crawling filters rather than indexing everything: a workspace file needs an allowed text extension, directories such as `node_modules` are skipped, and a workspace caps at 5,000 files. Tool results, hidden kickoff turns and Forge bootstrap messages are dropped at the source, since hiding them in the UI would leave the text matchable.

## Skills and the other catalogues

The skill layer is not an index at all. `searchSkills` in `runtime/src/agents/skills/sync.ts` scores against a pre-stemmed in-memory table: a Snowball English stemmer tokenises each skill's name, description and tags, and a query stem scores on exact and prefix matches, with bonuses for the name or a tag. Role-tagged skills are filtered to the caller's role, and workspace-local skills shadow globals of that name. Tools, toolsets, flows, triggers, agents and Forge templates are searched live the same way, so a new skill is findable at once.

## context_search, the one read entry point

`context_search` (`runtime/src/search/context-search.ts`) is in the tool kernel, so searching is an agent's first move rather than a tool it must load. Every search runs the same fan-out (`runtime/src/search/context-search-fanout.ts`); what differs is how many rows each source may return and what happens to them afterwards. Ranked mode is the default for every agent, and `raw: true` returns the unranked list (operator decisions of 2026-09-24, recorded in `planning/context-search-ranking/README.md`).

The fan-out does this in both modes.

1. The caller's scope is built once from the effective project: its Memory Spaces, workspaces, standalone Fold sources, flows, agents, jobs and chats, resolved against the memory-system access rows (`runtime/src/search/context-search-scope.ts`). At most `MAX_SEARCH_SOURCES` (8) semantic sources run, and a trimmed set is reported.
2. Providers run in parallel: FTS5, skills, tools, toolsets, flows, triggers, agents, Forge templates and one call per eligible Fold source.
3. Each has its own deadline: 2,000 ms by default, 3,500 ms for a Fold source, 5,000 ms for full text, the last two counted after admission to a process-wide gate. A sub-search not admitted within the call budget is shed as `skipped (search backend at capacity)`, not a timeout.

`query` is natural language and drives the semantic layer, `keywords` drives the keyword layers, and `keywords` alone skips the semantic sources. `query2` adds a second angle in the same round trip. `after` and `before` restrict the search to timestamped sources and skip the catalogues, so recent and latest are semantic terms rather than date constraints.

### Ranked, the default

A ranked call carries a `brief` as well as `query` or `keywords`: what the agent is working on, what it needs to find and what kind of thing that is (the kind it needs most first), facts it already knows rather than guesses, any exact names or error text, and what to leave out; never contact details. `query`, `query2` and `keywords` decide what is found; the brief decides what is kept. The runtime attaches nothing else, no user message and no transcript. A ranked call takes only `brief`, `query`, `query2`, `keywords`, `after`, `before`, `sources` and `providers`; any other parameter is an error that names it, and a call with `query` or `keywords` but neither a brief nor `raw: true` is an error that shows both shapes. The management actions (`action` with `sourceIds`) are not searches and are unaffected.

1. Retrieve with ranked caps: every source on, agents and Forge templates included, each up to its own cap (`RANKED_SOURCE_CAPS`): 15 for each Fold source and for full text, 10 for skills and tools, 3 toolsets, and 5 each for flows, triggers, agents and Forge templates. In `providers`, 0 turns a source off and a positive number caps it lower, never higher. Raw mode's relevance gates still apply: Forge templates under `FORGE_TEMPLATES_MIN_SCORE` take no slot, and the primary-field gate for templates and agents is never relaxed.
2. Build one candidate per thing from the structured hits (`UnifiedResult` and its `rank` facts), never from formatted text (`runtime/src/search/context-search-candidates.ts`). A skill sends its name and whole description, a tool its name and first 400 characters, a Fold hit its `path:lines`, chunk title, summary and section titles (a hit from a Memory Space is a memory note, one from Fold's git source a commit note), a job or task its title, status and the matched text the index returned, a workspace file its path and matched text without the search index's header block (the path and the workspace's name, slug and description, which the indexer writes above the file's text), and a chat its title, date and up to two matched messages as `role: text`. Highlights, HTML comments, `<chat-attachments>` manifests and transcript locator fields are removed, and long text is clipped through `truncateForModel`.
3. Drop what cannot be judged: a workspace file whose only matches are in that header block, a chat that matched only on its title or only in platform system entries (role `system`, or the stored `[system]` prefix owned by `sessions/system-entry.ts`), and a Memory Space's scaffold files at its system root (`SUMMARY.md`, `READ.md`, `WRITE.md`, `NOTES.md`, `RECALL.md`), whether Fold or the full-text index found them.
4. Merge duplicates: a skill found by the skills catalogue, as a full-text `skill:` row and as its `SKILL.md` in Fold is one candidate, the catalogue's; a file Fold and the full-text index both hold is one candidate when both resolve to the same absolute path in Fold's path space, Fold's; an agent the registry and the index both found is the registry's. One message copied to several chats (an a2a briefing sent to three agents) is one candidate, the first the index returned.
5. Fill 80 slots in two levels (`RANKED_BUCKETS`, beside `RANKED_SOURCE_CAPS`). Each source is first cut to its own cap. Buckets by kind of source then take a guaranteed share: memory (every Fold source together) 24, full text 15, tools and toolsets 12, skills 10, flows and triggers 8, agents and templates 6, with 5 spare; a bucket with fewer candidates than its share passes the rest, with the spare, to the buckets that still have candidates, one place each in turn. Inside memory every Fold source first gets its top two, then the share fills by best Fold score across sources; a two-source bucket alternates between them. Before this, a candidate whose name carries every word of the search (`keywords`, else `query`) moves to the front of its own source's queue: its title, file name and folder, or id, lowercased and split on anything that is not a letter or digit in any script, words under two characters ignored, no aliases.
6. Rank. Each candidate gets a short key (`c01`...). The ranker's model is chosen in one place, `chooseRankerModel` in `runtime/src/search/context-search-rankers.ts`, in the operator's order: an Advanced Routing rule whose conditions name the scope `search-ranking` ("Search ranking" in the rule editor; a rule that matches the run without naming the scope does not count; a judgement model there runs the judgement route with it, any other model the chat route); otherwise the connected judgement model (`resolveJudgementTarget`, which honours `agents.defaults.judgementModel`); otherwise the Model Router's `fast` need-tier chain for the provider the turn runs on, led by `agents.defaults.modelPicks` when that names the same provider; otherwise the model the turn runs on. Both routed steps ask `resolveModelForJob` (`runtime/src/agents/model-selection.ts`) with the scope `search-ranking` and the need `fast`: the rule step takes its answer only when the `ruleId` it returns names a rule scoped to `search-ranking`, and the fast step passes the turn's provider, which narrows the answer to that provider's own need-tier chain. The judgement route asks one `noul` question per candidate through the judge service (`runtime/src/judge/service.ts`) with a 3-second deadline; the chat route sends one prompt through `completeSimpleText` with a 10-second deadline. It runs each chain entry at the level the entry carries, or, with none, at the level `pickEffort` gives the model, passed as `thinking`, with a budget of `CHAT_RANKER_MAX_TOKENS` doubled at a thinking level (`chatRankerMaxTokens`). An entry that fails (an empty or reasoning-only answer, an unreadable one, a provider error, a timeout) hands over to the chain's next entry. An entry with a next one gets what is left of the deadline less a 3-second reserve for it (`CHAT_RANKER_NEXT_ENTRY_RESERVE_MS`, beside `RANKER_DEADLINE_MS`), so an entry that hangs is cut at 7 seconds and the next still has 3; the last entry gets whatever remains, and an entry the reserve leaves no time for is passed over. When every entry tried fails, ranking fails with the reason, which names the last entry tried when the chain had more than one. The model answers with JSON listing only the candidates at 0.3 or above (`CHAT_RANKER_FLOOR`); a candidate it leaves out counts as below 0.3, and `{}` means nothing is needed. Both rankers read the same definition of each kind (`KIND_GUIDE`): shared words or a shared subject never count, only whether the agent would be worse off without the item. The definitions carry the operator's directions rather than numeric weights: a memory note that covers the subject is usually the answer; a past chat counts only when it holds what a stored note is unlikely to; a job, task or commit only when it is the same work or its result is needed now; a toolset only when several of its tools are needed; and every means of doing something (skill, tool, toolset, flow, trigger, agent, template) only when the brief asks to do something that needs it or which one to use, never when it asks about a subject. The chat prompt adds one line preferring memory notes over chats and files on the same thing.
7. Join the keys back. A key the ranker invented maps to nothing and drops out.
8. Render one list, best first across kinds: everything at or above 0.7, then the band from 0.5 best first, ten rows at most (`RANKER_THRESHOLDS`, per ranker, and `MAX_SHOWN`), and at most four of one kind or four files from one folder (`VARIETY_CAPS`), the next best filling any place the cap frees. Each row is the probability, the kind, the identifier the next call takes and a one-line label: a first sentence, a title or a full-text file's matched text from just before its first match, cut at a word with a bare ellipsis, and the header says once that labels are shortened. A label that only repeats the identifier is left out, and context_search never lists itself. A file's identifier is a path on this host: a Memory Space's own root, a Fold root mapped back through the canon's `fromFoldPath` (the inverse of `toFoldPath`), or a workspace's local root. A file that exists only inside Fold (a GitHub or GitLab project's clone, or any root with no copy here) is `fold:<slug> <path>:<lines>`, shown as `file, via read`, with the repository and path heading its label; it opens with the read action below. a chat's is `chat:main/aa/<uuid>@<entryId>` at the best matched message (a subagent, cron or a2a chat, known from its session key, is labelled by its date and matched text alone), a Memory Space file other than the caller's own carries `[memory space <slug>, <audience>]`, and a tool not yet attached is marked `tool, needs tools_load`. Sources that failed or were skipped are named on one `Not searched:` line.

When ranking fails the tool says so, with the reason, and returns nothing ranked; the agent decides whether to repeat the call with `raw: true`. Every ranked search writes one structured log line (subsystem `context-search`, message `ranked search`): the ranker, the step that chose it (`rule`, `judgement`, `fast` or `session`, with the rule's id when a rule did), the model and its level, each chain entry that failed with its level and reason, latency and tokens, and for every candidate its kind, identifier, source, probability, whether it was shown, why it was dropped, and whether the variety cap held it back. No candidate text is logged. The thresholds are set from these lines.

### Reading a file that exists only in Fold

`context_search({ action: "read", source: "fold:<slug>", path, lines })` opens a file that exists only inside Fold (`runtime/src/search/context-search-read.ts`). A `file, via read` row's identifier maps straight onto the three arguments. Access is the search's own source policy asked about one source (`resolveReadableFoldSource` beside the fan-out), so a read never reaches a source the caller could not search. The path must stay inside the Fold project: absolute paths, drive letters, backslashes and parent segments are refused before Fold is asked. The answer is the numbered range under a header naming the source, path, lines and the file's length; it stops at 300 lines or 12,000 characters at a whole line and says, through `truncateForModel`, which `lines` to ask for next. A missing file names the source and the path.

### Raw, with raw: true

`raw: true` returns the unranked output, byte for byte as before ranking (a call that also carries a brief gets one line first saying raw ignores it) (`runtime/src/search/context-search.raw-pin.test.ts` holds it), and is the only mode that takes `limit`, `timeout`, `types`, `verbose`, `detail` and `relaxed`. Forge's template matching uses it, because it needs whole template sections.

1. Fold rows are trimmed by score banding rather than a hard cap: fetch ten, band them at a `FOLD_BAND_WIDTH` gap of 0.05, return whole bands to a soft cap of five, so a cluster at one score is not split.
2. Results are interleaved, deduplicated across both angles and rendered as `[provider:type] score | path` plus a snippet, errors inline. `query2` halves the per-provider caps.

Chats are cited in a form that cannot be replied to. `toChatReference` in `runtime/src/sessions/chat-reference.ts` renders `chat:main/aa/<uuid>`, because a session key is byte-identical to a `teammate` send target; the structured hit channel keeps the raw `session_key`.

Jailed agents get `sandbox_search` in the sandboxed runner instead, which reads only their own files through the guarded filesystem bridge.

## On screen

Search is set up by asking the assistant, which drives the same runtime methods as the pages: `fold.attach`, `fold.detach` and the `fold.runtime.*` verbs in `runtime/src/gateway/server-methods/fold.ts`, and `search.query`, `search.index.status` and `search.index.reindexFull` in `server-methods/search-events.ts`. Its tools are `fold_status`, `fold_indexing`, `search_query`, `search_index_status`, `search_reindex` and `context_connections`.

| Page | Route | What it holds |
|---|---|---|
| Search | `/search` | Manual search over the full-text index: jobs, agents, chats, files |
| Admin > Fold | `/admin/fold` | Every accessible Fold item: health, contents, memory and skipped-file counts, usage, pause, resume, re-index |
| Memory Space Fold tab | `/manage/memories/<slug>/fold` | One Space's index, with a search linking to file and line |
| Workspace Knowledge tab | `/workspaces/<workspaceId>?tab=knowledge` | The Fold source over one workspace |
| Manage Project > Knowledge Fold Sources | `/project/knowledge/fold-sources` | Standalone Fold sources for the project |
| Admin > Chat Index | `/admin/search` | The sidebar chat cache and its rebuild, behind Advanced |
| Chat Index: Search | `/admin/search/index` | The index `context_search` queries, its counters, Rebuild everything |
| Chat Index: Recent runs | `/admin/search/runs` | The last fifty runs: outcome, duration, counts |

Two readings are easy to get wrong. Whether a rebuild is alive is a question about its last progress report, never elapsed time. A Fold pause stops background indexing but not searching, so a paused index can still spend tokens.

Deploying the search stack is [Search deployment](../operate/search.md).

## When indexing fails

Fold calls the runtime without a model field, so its work resolves through generic passthrough; if that route exhausts its fallback chain with nothing available, indexing stops with no visible cause. The failure is therefore raised rather than logged. `reportImplicitPassthroughModelFailure` in `runtime/src/gateway/passthrough-model-alert.ts` emits one aggregate `agent_end` event carrying `terminal`, `failureReason` and `implicitModel`, and the hook in `runtime/src/gateway/passthrough-hooks.ts` turns it into a critical Site Assist notification whose **Fix with Easy** action opens the Help panel with a repair prompt.

The alert is narrow by design: a request naming a model stays silent, `agent:passthrough` included, as do provider test sessions keyed `agent:passthrough:test:<provider>/<model>`; a `dedupeKey` holds one pending alert at a time.

## Related

- [Memory overview](README.md)
- [Workspaces and cloud sync](../subsystems/workspaces.md)
- [Sessions and chat history](../runtime/sessions.md)
- [Skills mechanism](../runtime/skills.md)
- [Sandboxed agents](../subsystems/sandbox.md)
- [Search deployment](../operate/search.md)
- [The LLM endpoint](../reference/llm-endpoint.md)
- Customer pages: [Memory](https://docs.host.example.com/parts/memory/) and [It remembers](https://docs.host.example.com/can-do/it-remembers/)
