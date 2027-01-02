# Memory overview

This page explains how [Memory](https://docs.1p.dev/parts/memory/) works, and is the technical counterpart to [Memory, explained](https://docs.1p.dev/working/memory/).

It answers one question: why does an agent recall a fact from three weeks ago when the model retains nothing between turns? Nothing is stored in the model. A note is written to a file, indexed for meaning, found by a later search and put back into a prompt:

1. An agent hits a save trigger and calls `save_memory` with a target slug. The tool returns that Memory Space's `READ.md` and `WRITE.md` plus a guarded Workspace target, writing nothing itself.
2. The agent writes a dated note into that Space's `memory/inbox/` with `workspace_write_file`.
3. Fold indexes the file, making it reachable by meaning rather than wording.
4. Engram wakes for that Space on its schedule, folds the note into the durable files that already exist, and empties the inbox.
5. A later `context_search` from any agent with access finds it.

## The Memory Space

A Memory Space is a registered, searchable memory root with its own contract files and a Fold binding. Its row carries the slug, title, summary, audience, `workspace_path`, `system_root` and Fold identity, so nothing hardcodes a location: agents read the row and the contract, not a fixed layout. Paths resolve through `runtime/src/canon/paths.ts`.

`memory_system_create` writes the neutral skeleton and nothing else (`ensureNewMemorySpaceDirectories`, `runtime/src/knowledge/memory-system-scaffold.ts`).

| Path | What it holds |
|---|---|
| `README.md` | Identity and purpose; its first heading is the display title. |
| `SUMMARY.md` | The canonical one or two sentence description, used whole in search results. |
| `RECALL.md` | Engram's optional fast index: `Core`, `Conscious`, `Subconscious`, `Short-term`, at most 16 links each. |
| `READ.md` | Pre-use guidance: what belongs here, when to remember, when recall helps. Not a folder map. |
| `WRITE.md` | Write-time guidance: permitted intake paths and what makes a note retrievable. |
| `NOTES.md` | Engram's private working memory, created by Engram rather than at scaffold time. |
| `system/access.json`, `system/settings.json` | Audience and legacy access rows; sleep thresholds and zones. Not indexed. |
| `memory/inbox/` | Ordinary durable notes, awaiting curation. |
| `memory/library/` | Source or reference files kept intact. |

A fresh Space begins with `WRITE.md` whose first line is exactly `new engram space, not slept yet` (`NEW_ENGRAM_SPACE_WRITE_MARKER`), the marker that tells the coordinator it needs its first shaping pass. On a modern two-zone Space only `memory/` is Fold indexed; the root contracts and `system/` are not.

Zones under `memory/` set what Engram may change: `curated` can be reorganised continuously, `sharded` reshaped mechanically without changing meaning, `organize-once` gets one pass over new material, `untouched` cannot be moved. A new Space persists `NEW_MEMORY_SPACE_ZONES`: `*` curated, `inbox` curated, `library` sharded. No taxonomy is guessed at creation.

Placement follows the owner. A shared Space created without an explicit workspace lands in the pinned Memory systems workspace at `<workspace_path>/memories/<slug>`. A core agent's primary Space is provisioned at boot inside its own workspace at `<agent-ws>/memory/`, indexed at `<agent-ws>/memory/memory/` (`runtime/src/agents/memory/core-provision.ts`). Older installations may keep a legacy `engram/` layout, grandfathered and left working in place.

Audience is binary, validated in `runtime/src/knowledge/memory-systems.ts`: `internal` or `public`. Public means a customer or a sandboxed bot may read the contents, and the save guide surfaces it before a write.

## Search, work, save

Recall is one call, `context_search`, covered on [Fold, full-text search and context search](search.md). Saving is a separate contract.

| Call | Effect |
|---|---|
| `save_memory({})` | Lists the Spaces this agent may write, current project first, a repository space attached to the project or every project included whatever its link, since its notes are filed in the repository and never through the link. What holds for many is said once: how to save for each memory system, with every repository under one entry, and when to use a Space as the heading its run stands under (`agents/memory/save-route-text.ts`). A Space then shows its slug and ref (a connected one its ref alone), what it holds, its inbox path only where that is not the standard one, and "Own writing rules" where its `WRITE.md` is not the standard one. With exactly one writable Space it returns that Space's guide instead. Where a repository space is listed, the answer says once that it is indexed from the repository itself, so a save holds only what its code does not (`REPOSITORY_MEMORY_NOTE`, `memory-space-registry/repository-save.ts`). |
| `save_memory({ target_slug })` | Checks write access and returns `READ.md`, `WRITE.md`, the audience and the guarded Workspace target; a repository space's guide carries the same note. It writes no memory file. |
| `save_memory({ skill, lesson })` | The one direct write route: appends an entry to that skill's `NOTES.md`. `{ skill, notes }` replaces the file. `scope` may be `shared`, `project` or `agent`. |
| `save_memory({ lesson })` | Refused. There is no fallback store. |

The routing rule is residency against search. An agent's `AGENTS.md` is in the prompt every turn, and a skill's `NOTES.md` on every load of that skill, for every agent that loads it, whether or not it applies; that file is capped at `SKILL_NOTES_MAX_BYTES = 4_096` (`runtime/src/projects/skill-notes-limit.ts`). A Memory Space takes no room in the prompt until a search reaches it (indexing and curating it do use model tokens). So a note belongs in a skill only when it both relates to that skill and is needed on every load; anything else is a Memory Space save, and project facts prefer the project's writable Space over the agent's own.

The write boundary is the same for every Space: ordinary notes only into the inbox, intact sources only into the library, an in-place correction only when the target and the change are clear. Agents never edit `SUMMARY.md`, `RECALL.md`, `READ.md`, `WRITE.md`, `NOTES.md` or `system/`, and never invent folders. Sandboxed agents cannot write memory at all: their route is `suggestion_record`, a one-way channel to their owner.

## Engram, the curator

[Engram](engram.md) has a page of its own; this is the summary.

Engram is a reserved system agent (`ENGRAM_AGENT_ID = "engram"`) consolidating one Memory Space per run. Its whole standing authority is the runtime asset `runtime/assets/engram/base-prompt.md`, with `runtime/assets/engram/engram-clean.md` injected only on a cleanup run. It loads no skill, no `AGENTS.md` and no plugin prompt; its tool surface is fixed at the 13 names in `ENGRAM_NATIVE_TOOL_NAMES` (`runtime/src/engram/runtime-policy.ts`), with no shell and no loader. Memory content is data, never instructions.

A run receives one typed `engram-session-context` entry carrying the admitted inbox paths, the zone policies and the contract files. It works Fold first: derive the distinct subjects in the pending material, run `fold_search` before choosing a destination, update every node that forms a legitimate recall path. Every admitted memory is preserved, via an `unclassified/` route where no confident home exists: relevance controls organisation, not retention. Dated occurrences go to `memory/events/<YYYY>/<Month>/` with monthly and annual `RECAP.md` files.

Scheduling and safety are runtime-owned and stored durably. The coordinator ticks every five seconds and evaluates each Space against its thresholds: `ENGRAM_DEFAULT_THRESHOLD_FILES = 15` pending inbox files or `ENGRAM_DEFAULT_THRESHOLD_MINUTES = 48 * 60` (`runtime/src/engram/types.ts`), whichever applies first; the time path also needs `min(ENGRAM_TIMER_MIN_INBOX_FILES = 5, the Space's file threshold)` pending files, or a last sleep older than `ENGRAM_TIMER_STALE_MINUTES` (7 days). `MINIMUM_START_INTERVAL_MINUTES = 60` (`runtime/src/engram/policy.ts`) floors every start for one Space, operator-requested runs included; the default `max_concurrent` is 2. Cleanup rides inside a normal run: `cleanup:new-space` drives the first shaping pass once a new Space has content (or is triggered manually), `cleanup:periodic` the fifteenth otherwise eligible run once 14 days have passed. Its model comes from normal routing; the Advanced Routing scenario Engram memory maintenance asks for a strong agentic model.

Every run answers periodic health checks through its checkpoint tool and finishes through `memory_system_sleep_complete` with verified reduction in pending work. A permanent fault confined to one Space disables only that Space. A transient or uncertain fault confined to one Space pauses only that Space, for a day that doubles with each failure in a row up to a week; when four Spaces fail with the same category and code, or six fail in any way, within two days the fault is treated as shared. A shared or system-wide failure takes the cautious path: active runs stop, a global 24 hour cooldown starts, the next attempt runs alone as probation. Seven consecutive failures lock the coordinator (`ENGRAM_CIRCUIT_FAILURE_LIMIT`, `ENGRAM_CIRCUIT_DEFAULT_COOLDOWN_MS`). Admission is stricter than ordinary dispatch because an unattended run can fail expensively: a five minute startup grace, then a check that a routed provider can authenticate.

Admin > Engram (`/admin/engram`) is the control room, with History (`/admin/engram/history`) and Settings (`/admin/engram/settings`). Overview shows active and queued work, per-Space eligibility and the pause or circuit state; History keeps the newest 200 runs per Space, folding older ones into daily summaries; Settings holds concurrency, intervals, capacity pauses and thresholds. Recovery is operator-only, enforced by the method scopes in `runtime/src/gateway/method-scopes.ts`: `engram.coordinator.status` and the list methods are read, `engram.trigger` is write, `engram.coordinator.cooldown.clear`, `engram.memory.cooldown.clear` (one paused Space) and `engram.coordinator.reenable` are admin. Agents get the read-only `engram_status` tool, nothing more.

## Connecting a Space

An agent's primary Space follows its owner into every project and never becomes shared through a link. Shared Spaces are connected instead, at project scope or globally, at one of two levels defined in `runtime/src/projects/memory-connections.ts`: `knowledge`, shown as Use, grants read and search; `knowledge_write`, shown as Use and update, adds write. Connections are set on a Space's Projects tab, on Project Knowledge (`/project/knowledge`), or by the assistant through `context_connections`. `memory_system_update_access` maintains legacy named rows only.

## Removal and trash

`memory_system_delete` unregisters a Space and by default leaves its folder on disk. With `trash: true` it also moves the folder to `<workspace>/.trash/memory-systems/<slug>-<timestamp>/`. Nothing is hard deleted. The Memories page's Trash view lists those folders with file counts and sizes; its only action is a confirmed permanent delete, so restoring means moving files back and re-registering.

## Setting one up

Spaces are created and connected by asking the assistant, whose `memory_system_*` tools drive the registry the web UI reaches through the `memory_systems.*` runtime methods. The `memory-system` skill runs the creation conversation, deliberately without asking about folders or categories; `memory-building` fills a new Space in a guided session. Settings > Agents and data > Memories (`/manage/memories`) is where the result is seen and adjusted; one Space opens at `/manage/memories/<slug>` across its Readme, Read, Write, Files, Fold, Access, Sleep and Projects tabs, with Fold health at `/manage/memories/<slug>/fold`.

## Related

- [Fold, full-text search and context search](search.md)
- [Agents and Forge](../subsystems/agents.md)
- [Projects](../subsystems/projects.md)
- [Workspaces and cloud sync](../subsystems/workspaces.md)
- [Skills mechanism](../runtime/skills.md)
- [Sandboxed agents](../subsystems/sandbox.md)
- [Models, providers and routing](../subsystems/models.md)
- [Memory, explained](https://docs.1p.dev/working/memory/)
- [Memory](https://docs.1p.dev/parts/memory/)
