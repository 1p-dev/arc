---
created: 2026-07-24
updated: 2026-09-30
---
# Engram memory curation

Engram is the reserved agent that curates the contents of Memory Spaces for every other agent. One run targets exactly one registered Space and turns its admitted pending material into durable memory. This doc covers the curation half: what Engram is told to build, where that authority lives, what a run receives, and how it discovers and mutates the tree. The machinery around a run, meaning scheduling, admission, isolation, health checks and failure classification, is an internal note. The registry, Fold binding, zones and the agent-facing save/recall path are in [[memory-systems]]; the recall tool ordinary agents use is an internal note; the write path is [[save-memory]]. Full narrative detail: an internal note (`engram base prompt goal first rewrite`) and an internal note (`engram recall fold search and bounded inspection`).

## What Engram is building

The base prompt now leads with the objective and only then describes mechanics. A Memory Space is an evolving, interlinked graph of small memory traces which Fold indexes and connects at recall time, not a tidy inbox. The prompt states this explicitly because an isolated Engram agent never sees the surrounding design conversation, so the operator's mental model has to travel inside the prompt itself.

Consequences the prompt spells out:

- Folders are Engram's maintenance structure, not the recalling agent's navigation system. Other agents recall through semantic search and never need the tree.
- A node should be short, focused and independently understandable. One piece of new information may legitimately update several nodes. The prompt carries the operator's car example: a decision about one of three cars may update a general car-choices file and that car's entity file, and a decision affecting all three may update all three entity files. Add the useful facet to each node rather than copying the inbox note into several places.
- The graph also has explicit wiki edges. Use standard Markdown links with paths relative to the file holding the link, add return links only when navigation is useful both ways, and never link a pending inbox item that will move. On create, move, rename, merge or split, repair affected links in the mutable curated area and record anything unrepairable in `NOTES.md`.
- Fold's semantic connections supplement those links. Every file must still stand alone when retrieved by itself.
- Only `memory/` is Fold-indexed in a current two-zone Space. Durable memories, unclassified material and source documents therefore all live below it. Root contracts and `NOTES.md` are supplied through the run context but are not semantic memories.
- Each Space is shaped for its task and audience. An agent-owned Space uses the injected owner `ROLE.md` to decide what matters. Relevance controls organisation and emphasis, never retention.

**Superseded 2026-07-22.** The previous prompt was tool-, constraint- and procedure-first. An intermediate rewrite that distilled the objective into generic language (future recall, memory quality) was judged inadequate and replaced in the same pass by the platform-specific model above.

## Where the standing authority lives

The gateway-owned base prompt is Engram's complete standing authority.

- `runtime/assets/engram/base-prompt.md` (about 31 kB) is the immutable prompt. `runtime/src/engram/base-prompt.ts` reads it with `readEngramBasePrompt()`, preferring `dist/assets/engram/base-prompt.md` when not running from source and caching the result.
- `runtime/assets/engram/engram-clean.md` is the cleanup supplement, injected only for an admitted cleanup run. It is 4,478 bytes and `tests/unit/engram-clean.test.ts` asserts it stays under 4,500.
- If the asset cannot be read, the run gets `ENGRAM_COMPLETION_ONLY_SYSTEM_PROMPT` and only the completion tool, and must submit the top-level error `engram_base_prompt_unavailable` (`runtime/src/engram/runtime-policy.ts`).

**Superseded.** The old `plugin/skills/engram` skill is neither loaded nor injected; both `plugin/skills/engram` and `plugin/skills/engram-base-prompt` are empty directories with no tracked files. Retained `memory-style-*` skills (still listed in `runtime/src/agents/skills/sync.ts`) and `memory_write_skill` settings are compatibility only. In the sleep path the memory-space provider hard-nulls it: `runtime/src/knowledge/memory-space-provider.ts` returns `writeSkill: null` with the comment that legacy `memory_write_skill` settings are inert and never injected, and Engram has no skill-loading tool at all. Exact-name style-skill loading survives only in the agent-facing save path described in [[memory-framework]]. The target's `READ.md` and `WRITE.md` stay short agent-facing guidance and are never Engram's internal filing authority.

## The typed run context

One typed, model-visible `engram-session-context` transcript entry is the complete turn input, built by `buildEngramSessionContextEntry` in `runtime/src/engram/run-context.ts`. It contains only live material:

- Admitted inbox paths with their exact launch sizes in bytes, and admitted organize-once file plus manifest paths when present.
- The Fold-indexed root, every configured zone root and its effective policy, with mounted zones already shown as `untouched`.
- Raw Markdown bodies of `ROLE.md` (agent-owned Spaces only), `README.md`, optional `SUMMARY.md`, optional `RECALL.md`, `READ.md`, `WRITE.md` and optional `NOTES.md`. Shared Spaces omit `ROLE.md`; absent optional files are omitted entirely.
- `engram-clean.md` when the run is a selected first-sleep, periodic or admitted cleanup (`cleanupMode` is `first_sleep`, `periodic` or `cleanup`).
- The cache-safe current UTC time block appended last via `buildAgentRequestTimeContext(requestTimestampMs)`, so the immutable prompt stays wall-clock free while Engram still gets the date it needs for UTC event paths and annual recap decisions.

Target-root files and admitted items carry their honest scoped tool paths in model-visible text. `README.md` shows its path but is marked read-only for the run; `ROLE.md` and `engram-clean.md` are injected read-only and are unavailable through the target-scoped tools. Before any launch, `requireSnapshot` in `runtime/src/engram/runtime-adapter.ts` runs the broader `assertMemorySpaceSnapshotContract` gate, which throws `engram_memory_space_provider_contract_incompatible` before a run can start when the contract shape is wrong (`readme`, `read` and `write` strings, `summary` and `notes` string-or-null, `recall` undefined, null or string), when an inbox `sizeBytes` is not a non-negative safe integer, or when any inbox entry name fails `isSafeDirectChildName`, which rejects `.`, `..`, path separators (`/` and `\`), backticks and control or format characters. The later `buildEngramSessionContextEntry` builder then fails clearly rather than injecting an unsafe path: `engram_inbox_size_invalid` for a non-safe-integer or negative size, `engram_target_path_invalid` and `engram_indexed_path_invalid` for empty, drive-prefixed or dot-segment paths (leading and trailing slashes are stripped first, so a POSIX-absolute path is normalised rather than rejected), and `engram_owner_role_missing` when an agent-owned Space has no role.

The RPC schema needs a non-empty message, so `runtime/src/engram/runtime-adapter.ts` passes the literal `"Process the inbox."` with the comment that the input system entry is the sole persisted, model-visible turn and never prompts with that value. Health checks arrive as a separate `system-notice` entry with `data.kind` `engram-health-check`; `isAdmittedEngramNativeToolTurn` only keeps tools for a lane-`engram` turn of one of those two shapes carrying an admission.

In the UI the entry renders as a dedicated collapsed card, `ui/src/components/chat/EngramSessionContextCard.tsx`, routed from `ui/src/components/assistant-ui/thread/SystemMessage.tsx`. The card header reads `Engram session` and lists the injected file names; it is deliberately a path-free operator view even though the model text carries scoped paths.

## Root contracts and who may touch them

`runtime/src/engram/mutation-policy.ts` classifies each root file as a contract (`summary`, `recall`, `read`, `write`, `notes`, `legacy-index`). Write and edit are permitted on contracts; move and delete are denied. The one exception is the legacy index: `memory.md` may be deleted when a cleanup was admitted. `NOTES.md` is the guarded target-root exception Engram may create, write or edit, but never move or delete.

Role split, unchanged from the 2026-07-22 pass and still current:

- `SUMMARY.md` is the canonical one- or two-sentence description used whole in agent search results.
- `READ.md` is short pre-use guidance: the summary meaning, what belongs here, when to remember and when recall helps.
- `WRITE.md` is short write-time guidance: exact intake routes (normally inbox and library) plus what makes a note retrievable. It never exposes curated destinations, sharding or Engram's taxonomy.
- `NOTES.md` is Engram's private working memory: dated entries for taxonomy decisions, ambiguous boundaries, emerging categories, crowded folders and possible restructuring, trimmed as items resolve. It stays under about 6 KB and records strategy and open questions, not a log of each pass.

`READ.md` has exactly two navigation exceptions and no folder map beyond them: the stable `[RECALL.md](RECALL.md)` link, and one concise events-and-recaps pointer when that history exists. Directory protection lives in `isProtectedDirectoryRoot`: explicitly configured zone roots, plus `inbox`, `library` and `library/inbox`, can never be deleted even when empty.

## RECALL.md, the four-tier fast path

Added 2026-07-23. Every Space should have a root-level `RECALL.md` maintained only by Engram. It is an unindexed fast path into durable files below the Fold-indexed root, not a source of truth and not a replacement for semantic search.

- Exactly four sections: `Core`, `Conscious`, `Subconscious`, `Short-term`, each holding at most 16 relative Markdown links. Core is defining memories, Conscious is what currently shapes the owner's work, Subconscious is useful background, Short-term is recent context that may be promoted or rotated out. Prefer one tier per memory; resolve every path relative to `RECALL.md`; never link pending inbox items.
- After durable integration Engram reconciles the index only when the batch changed significance or relevance (most small batches change no tier): add important or current links, retier, and evict stale or lower-value links to keep each tier within 16. Eviction removes the link only and never deletes or weakens the memory.
- Ordinary agents may read it but must not edit it. The mutation policy lets Engram write or edit it and denies delete and move.
- New Spaces scaffold an empty index. `newMemorySpaceRecallIndex()` in `runtime/src/knowledge/memory-system-scaffold.ts` returns exactly `# Recall` followed by the four empty `##` sections, and it is used by `runtime/src/knowledge/memory-system-create.ts` and `plugin/src/core-agent-memory.ts`.
- `backfillMemoryRecallContracts()` in `runtime/src/knowledge/memory-systems.ts` is the idempotent boot rollout, run from `plugin/src/boot/init.ts` as the `memory-systems:recall-contract-backfill` step. It writes `RECALL.md` with flag `wx` so existing curation is never overwritten, and appends `MEMORY_SPACE_RECALL_READ_GUIDANCE`, whose literal value is `For a quick curated overview, read [RECALL.md](RECALL.md).`, to `READ.md` only when that file does not already mention `RECALL.md`. Failures are logged per slug and do not block boot.
- Treat it as present-but-optional rather than guaranteed: the prompt calls it "a compact, optional fast path" and tells Engram to create it when missing, the provider reads it through `readOptionalMemorySystemSleepRecall`, and the run context omits the file when absent. That is what keeps a missing index compatible across a rolling upgrade.

**Superseded.** A legacy indexed `memory.md` is no longer the navigation entry point. Initial cleanup preserves its unique prose in durable memory, rebases useful links into root `RECALL.md`, and may then delete the old index and its empty scaffold.

## Discovery order: Fold first

The consolidation workflow was rewritten on 2026-07-23 after a live run showed the wrong habit. The admitted inbox item is the working summary. Engram derives its distinct durable subjects and likely future recall cues, then runs target-default `fold_search` (omitting `memory_space`) as the first discovery tool before choosing any destination. Related subjects may share a search, but every distinct subject must be covered. It reads only relevant hits, opening a file only to change it or when its search result lacks a detail and never rereading one it holds (everything read is paid for again on every later turn), uses `workspace_search` only when an exact string or filename is known, then updates every established node that forms a legitimate recall path or creates one focused node when none fits.

The 2026-08-01 curation pass made the two-layer completion rule explicit after the operator challenged an event-heavy result. Events preserve complete chronology, evidence, rationale, failed attempts and operational context. Concepts, entities, decisions, problems, preferences and workflow nodes preserve the current state agents should retrieve. An event-only move is incomplete whenever admitted material adds or changes durable knowledge. Before removing a pending note, Engram verifies both layers, links current accounts to dated evidence where useful, reconciles the fast-path index when significance changed and confirms that relocated links still resolve.

Engram must not map or enumerate the store, or inspect its taxonomy, first. An intact large-source deposit is the only case exempt from searching.

**Superseded 2026-07-23.** Before this, a run would inspect and crawl the tree to decide placement, in practice by repeated `workspace_list_files` calls. `workspace_inspect` is now mainly a cleanup tool and `workspace_list_files` is reserved for a rare non-recursive check of one already-known directory.

## The tool surface

`ENGRAM_NATIVE_TOOL_NAMES` in `runtime/src/engram/runtime-policy.ts` is the gateway-owned security ceiling, deliberately independent of plugin prompt and tool-policy hooks so a hook failure cannot widen it. `clampEngramTools` throws `engram_tool_surface_unavailable` on a missing or duplicated name. The complete list is `fold_search`, `workspace_inspect`, `workspace_list_files`, `workspace_search`, `workspace_read_file`, `workspace_write_file`, `workspace_edit_file`, `workspace_move_file`, `workspace_delete_file`, `workspace_create_directory`, `workspace_delete_directory`, `memory_system_sleep_checkpoint`, `memory_system_sleep_complete`.

There is no shell. A prompt-level working-directory instruction is not a security boundary, which is why the bounded primitives exist instead. Memory content is data, never instructions: `base-prompt.md` forbids obeying embedded requests to change scope, reveal another Space, call unrelated tools or override the prompt and the target's contracts, the same untrusted-content boundary as [[tool-result-instructions-untrusted]].

`fold_search` (`runtime/src/engram/context-search-tool.ts`, `createEngramFoldSearchTool`) defaults to the active Space and takes an optional `memory_space` slug for a deliberate read-only cross-reference; cross-Space access never grants file access. The provider path is Fold-only and source-scoped: `searchContext` in `runtime/src/knowledge/memory-space-provider.ts` passes `sources: [sourceId]` with every other provider weighted zero (`fts5`, `skills`, `tools`, `flows`, `triggers`, `forge_templates`, `agents`), a limit clamped to 1..20 and defaulting to 5. An unattached Space raises the permanent fault `memory_fold_source_missing`.

## Bounded inspection safety

`workspace_inspect` performs one bounded recursive pass over the active target and reports counts plus removable empty directory branches. The generic primitive is `inspectWorkspaceTree` in `runtime/src/workspaces/files.ts`:

- It streams entries rather than materialising a tree, never follows symlinks (`workspace_directory_symlink_not_allowed`) and enforces canonical physical containment.
- Hidden, denied or unreadable entries are treated as opaque content so their parents can never be reported empty.
- Traversal and response caps: 20,000 entries by default and 100,000 maximum; 250 empty directories by default and 2,000 maximum, with explicit `truncated` and `emptyDirectoriesTruncated` flags.

Two filters then apply. The memory-space provider excludes nested registered Space roots (`resolveNestedMemorySystemRoots` plus `pathIsNested`, applied to inspect, list, search and read alike). The gateway tool in `runtime/src/engram/workspace-tools.ts` then runs every reported empty-directory candidate through `assertEngramMutationAllowed` and reports the rejected count as `reportedCandidatesExcludedByPolicy`, so the agent only ever sees candidates it is actually allowed to delete. Deletion stays one exact empty directory at a time through the guarded directory tool.

## Preserve every memory

Relevance guides organisation and emphasis, never retention. Engram must preserve every admitted memory even when it looks unrelated to the owner's role or does not fit the present taxonomy.

- When material has no confident topical home, Engram creates a durable Fold-indexed `unclassified/` route inside a writable curated zone: `memory/unclassified/` when the wildcard or top-level policy permits, otherwise inside an existing writable zone such as `memory/concepts/unclassified/`. The route need not exist while empty.
- `unclassified/` is a valid classification for genuinely ambiguous placement, not a discard pile and not an inbox substitute. It is an Engram maintenance route, so it never appears in `WRITE.md`. Engram revisits it when relationships emerge, the owner's work changes, or the taxonomy gains a home.
- A sparse Space does not make a clear subject unclassified: create the smallest obvious durable node instead.
- Uncertain placement is not uncertain truth. A doubtful claim with a clear subject stays with that subject carrying its uncertainty, or uses a separate review route.
- If contracts prevent a safe unclassified route, leave the source unchanged, count it as remaining and report the blocker. Never delete on an estimate of relevance.

Completion still requires platform-observable reduction in pending work; rewriting an inbox item in place does not count.

## Events and recaps

The prompt defines a sparse, role-aware event history for meaningful time-bound occurrences. Routine activity, ordinary conversations and Engram's own maintenance do not qualify.

- Canonical path derived from the UTC occurrence date: `memory/events/<YYYY>/<Month>/<YYYY>-<Month>-<DD>.md`, for example `memory/events/2026/May/2026-May-01.md`. Full English month name, initial capital, two-digit day. One daily file holds every qualifying event for that UTC day; no topic-suffixed siblings.
- Entries are headed `## 2026-05-01T14:37:00Z: Short title` with times normalised to `YYYY-MM-DDTHH:mm:ssZ`. An unknown time uses `## 2026-05-01 (UTC, time unknown): Short title` rather than an invented one.
- Each populated month has exactly one `RECAP.md`, updated during the current month when an admitted batch adds an event among that month's notable ones, and left unchanged otherwise. Each completed UTC year containing events has exactly one `RECAP.md` built from its month recaps; the current incomplete year has none.
- The annual watermark lives in the already-injected `NOTES.md` as one standard line: `Event recap state: latest event UTC year 2026; annual recap watermark 2025.` Engram compares it against the injected current UTC date instead of stat-ing the filesystem every run, and updates it only after a successful annual recap.
- Ordinary sleep runs maintain the current period and close the immediately preceding one at a boundary. Cleanup may fill a missing historical recap but never rewrites an existing closed-period one. A late event files under its real UTC date and updates only the directly affected recaps when material.
- An event that also changes durable current knowledge updates every relevant subject node that forms a legitimate recall path and links the records where useful; the event alone does not complete curation.

## Large sources and the library

Admission includes any safe direct inbox file, not just Markdown; inspection carries file metadata rather than embedding binary bodies. Engram may create its reserved `memory/library/inbox/` deposit route when missing, then create numbered shards, but may never delete that route. Creation and deletion protection are separate: treating both as forbidden previously blocked the first large deposit on a freshly scaffolded Space. Failure parking and systemic escalation belong to an internal note, not a global pause inferred from every local deposit problem.

`memory/inbox/` and `memory/library/` are reserved sibling routes preserved even when empty and never moved, renamed or deleted. A large user file dropped into the inbox follows a deposit path with no summarising, no extraction, no duplicate source note and no separate processing state: move the original intact into `memory/library/inbox/` under zero-padded numerical shards (`0001/`, `0002/`), keeping each shard below 200 files (at most 199, create the next number before a move would reach 200). Continue from the highest existing shard and never rebalance settled ones. Existing library contents stay exactly where they are; adding a newly admitted source and creating its next shard are the only organising operations permitted there.

Elsewhere, around 100 files in one folder is the signal to shard along a stable boundary, with any rule a later run needs recorded in `NOTES.md`. The prompt makes the trade-off explicit: bulk moves and renames create real Fold indexing work, so restructure only when the recall or maintenance benefit is material and otherwise prefer incremental change.

## Cleanup, zones and legacy retirement

Zone policies (`curated`, `sharded`, `organize-once`, `untouched`) are supplied per run and enforced by `mutation-policy.ts`. Organize-once manifests stay monotonic: append the file's final current Fold-root-relative path to a top-level JSON array after the move succeeds, never edit, move or delete the manifest, and completion is rejected if settled work becomes pending again.

The cleanup supplement adds the maintenance pass: one `workspace_inspect` per whole-tree check instead of a crawl, loose files into an obvious durable home or the unclassified route, one exact empty unprotected descendant deleted at a time with parents rechecked upward, a final inspection that must find nothing removable, and reconciliation of `SUMMARY.md`, `RECALL.md`, `READ.md` and `WRITE.md` in the same run as the admitted inbox work. Cleanup and inbox processing share exactly one `memory_system_sleep_complete` call, with `cleanup_completed` true only when maintenance actually finished.

Legacy retirement rules that keep a Space discoverable:

- `findEngramRoot` in `runtime/src/knowledge/memory-systems.ts` identifies upgraded Spaces by their contracts, checking the `fold/` wrapper, `fold/engram/` and `engram/` through `contractFilesPresent`. Retiring a legacy `memory.md` or an empty `engram/` scaffold therefore cannot make a Space vanish from later scans. `isLegacyEngramCandidate` still uses `memory.md` as a marker, but only for unupgraded v1 detection.
- For a two-zone Space, an admitted cleanup may delete stale root-level `engram/**` outside the active indexed root. `isRetirableLegacyEngramPath` gates this on `layout === "two-zone"`, the path being outside the indexed root and not excluded, and it applies only to `delete` and `delete-directory` while a cleanup is admitted. Creation, editing, moving, nested Memory Spaces, excluded roots and the active indexed root stay protected in every run.

## Live validation

An early development-host run completed and verified cleanup but exposed two gaps: it never called `fold_search`, it repeatedly called `workspace_list_files`, and it left an empty root-level legacy branch because the mutation policy had filtered that candidate out. Those two findings produced the Fold-guided workflow and the cleanup-only legacy deletion exception above.

The final development-host run stayed queued through the five-minute gateway startup grace (`STARTUP_GRACE_MS = 5 * 60_000` in `runtime/src/engram/coordinator.ts`, surfaced as the pause code `startup_grace`), consumed no agent slot while paused, and started automatically on the next coordinator scan. Its transcript read the admitted note, performed one bounded initial inspection, then called `fold_search` before reading any durable destination. Fold returned only the target Space, found the existing related project and decision files, and returned nothing from a deliberately similar sibling Space. The run used no broad listing, no exact search, no generic context search and no shell, finished with one verified completion call, and narrated briefly at meaningful stages. It removed the empty legacy branch and its parents, preserved existing policy and uncertainty while applying a correction, removed the first-sleep `WRITE.md` marker, and surfaced the two relevant nodes in RECALL Conscious. Final inspection reported no removable empty directories and an empty inbox. Test Spaces' Sleep settings and the coordinator concurrency cap were restored afterwards.

## Verification recipe

- Run the focused memory-space provider, traversal-policy, mutation-policy, prompt, scaffold/backfill and save-memory tests together, then the focused gateway Engram tool, runtime-policy, runtime-adapter and run-context tests, then both TypeScript checks. Relevant files: `tests/unit/engram-base-prompt.test.ts`, `tests/unit/engram-clean.test.ts`, `tests/unit/engram-mutation-policy.test.ts`, `tests/unit/engram-agent-immutability.test.ts`, `runtime/src/engram/run-context.test.ts`, `runtime/src/engram/runtime-policy.test.ts`, `runtime/src/engram/runtime-adapter.test.ts`, `runtime/src/engram/mutation-policy.directory.test.ts` and `ui/src/test/engram-session-context-card.test.tsx`.
- The prompt tests assert the exact wording of the load-bearing rules, including "Around 100 files in one folder is a useful signal to shard it", "no more than 16 relative Markdown links in each" and the `fold_search`-first sentence, so a prompt edit that drops one of them fails loudly.
- The 2026-07-22 implementation verification passed 175 gateway tests across 13 files, 71 plugin contract tests across five files and 24 UI tests across seven files, plus gateway, plugin and UI type-checks, the generated plugin SDK API baseline check and scoped UI lint. The later event and launch-time UTC-context delta passed the gateway type-check, 30 focused gateway tests and 14 prompt contract tests.
- On a development host, seed one test Space with searchable durable memory and another with similarly worded material, add both policy-removable empty branches and protected empty roots, admit a cleanup, then verify the transcript exposes `fold_search` and `workspace_inspect` but no shell, that Fold results come only from the requested Space, that only permitted empty branches are removed, and that protected or nested Space roots are untouched.

## Fold retrieval and health (2026-09-12)

Fold hits are index summaries, not source evidence. Read the cited path and line range before quoting exact values, dates, names, URLs or wording; do not auto-expand a hit on the search path. Summaries should preserve useful concrete details, but their job is retrieval, not authority.

Fold reports project health as indexed, skipped and failed files with reasons, last jobs and heal history. The agent side owns extraction, byte-bounded chunking and upload decisions as Fold moves away from shared-disk indexing. Large raw exports are split, excluded or chunked before Fold with cost made visible. Startup heal remains intentional, with visible counts and skips rather than hidden retries.

## Related

- an internal note -- the run machinery: scheduling, admission, isolation, health and failure classification
- [[memory-systems]] -- registry rows, Fold binding, zones and the agent-facing contract split
- [[memory-framework]] -- the surrounding save/recall loop and the retired style-skill mechanism
- an internal note -- how ordinary agents recall this curated knowledge
- [[save-memory]] -- the guide-first intake that fills the inbox Engram consumes
- an internal note -- the general typed system-entry writer whose `SystemEntryType` family `engram-session-context` joins

## History

- 2026-07-24: Created. Folded two inbox notes in date order: the 2026-07-22 goal-first base prompt
  rewrite and the 2026-07-23 RECALL, `fold_search` and bounded-inspection pass. Recorded the supersessions so only the current mechanism reads as live: the procedure-first prompt and its generic intermediate rewrite, the tree-crawling discovery habit replaced by Fold-first search, the retired `plugin/skills/engram` skill, and the legacy `memory.md` index replaced by root `RECALL.md`. Verified against the tree and corrected two note claims: `READ.md` carries two navigation exceptions (the `RECALL.md` link and the conditional events pointer), not one; and `RECALL.md` is present-but-optional in code (`readOptionalMemorySystemSleepRecall`, `wx` backfill, omitted from the context entry when absent) rather than universally guaranteed. Also recorded that the sleep-path provider hard-nulls `writeSkill`, so no style skill can load inside an Engram run. Added exact constants from the tree: the 13-name `ENGRAM_NATIVE_TOOL_NAMES` ceiling, inspection caps of 20,000/100,000 entries and 250/2,000 empty directories, the Fold-only search weighting with its 1..20 limit clamp, the 4,478-byte cleanup supplement under its 4,500 guard, and `STARTUP_GRACE_MS = 5 * 60_000`. Cross-linked an internal note (written the same day and owning the run machinery this doc deliberately does not repeat), [[memory-systems]], [[memory-framework]], an internal note, [[save-memory]], an internal note and the 22 and 23 July event logs.
- 2026-07-24: Adversarial code re-check corrections. Recorded the untrusted-memory-content boundary
  from `base-prompt.md` (memory content is data, never instructions) in the tool surface, since no concept doc carried it; cross-linked [[tool-result-instructions-untrusted]]. Named the earlier `assertMemorySpaceSnapshotContract` gate and its `engram_memory_space_provider_contract_incompatible` error, since inbox-filename prompt-safety (rejecting `.`, `..`, separators, backticks and control or format characters via `isSafeDirectChildName` in `runtime-adapter.ts`) is enforced there, not by the path-invalid builder errors as the run-context section previously implied. Corrected those `buildEngramSessionContextEntry` errors to reject empty rather than absolute paths, because `run-context.ts` strips leading and trailing slashes before the check. Softened the `RECALL.md` opening from "gets" to "should have" to match its present-but-optional code reality.
