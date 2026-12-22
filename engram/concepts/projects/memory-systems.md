---
created: 2026-05-19
updated: 2026-10-19
---

# Memory Systems

## September 2026 corrections

Pending inbox work is not Markdown-only: `pendingInboxEntries` and `countInboxFiles` count direct regular files of any type, exclude dotfiles/directories and reject symlinks or unsafe directory shapes. Run context lists name, size and path rather than injecting file bodies, so binary sources can be admitted for intact deposit. Memory-container workspaces are not standalone Project workspaces; access requires a path inside a registered Memory Space root. Missing that root (often dropping save_memory's basePath) returns `workspace_holds_memory_spaces`, not a misleading generic Project-link refusal, for main and members alike.

The registry, not a directory's presence, decides whether an agent owns a primary Memory Space. An unregistered primary can be recovered only when its settings agree with the owner and kind; scanner discovery is scoped to a workspace the agent still owns. A re-forged agent may recover its former root, while a deleted agent's unowned files remain untouched.

Newly discovered spaces receive the same Fold attachment as created spaces. Scans compare canonical paths so name aliases for one physical root are not reported as copies. Primary slugs are registry-derived (`<owner>-mem`), not a settings-file property. Agent teardown removes a successfully deleted Fold project and its source row through both memory-space and workspace-corpus paths. The former boot-wide Fold index report was removed: it had no consumer and memories-versus-files is not a health invariant under chunking and skips.

Memory systems are registered, searchable memory roots with their own contract files and Fold binding. They replace the older assumption that every agent should write directly into one workspace-local Engram.

Scheduling, run isolation, failure classification and cleanup injection are an internal note; what Engram actually writes inside a Space, including `RECALL.md`, is [[engram-memory-curation]]. The current provider and registry implementation live under `runtime/src/knowledge/` and `runtime/src/memory-spaces/`; team orchestration consumes those services but does not own their contract. Full verbatim narrative for the July 2026 contract and baseline work is in an internal note (`memory contract separation and legacy style retirement`) and an internal note (`memory space structural baseline`).

## v0.2.2 Shape

- Legacy engrams are upgraded in place. The canonical legacy root is usually `fold/engram/`, with `engram/` as fallback.
- Upgrades are LLM-driven, not tool-driven. The agent inspects the actual layout, writes `README.md`, `READ.md`, `WRITE.md`, and `system/access.json`, removes inbox `.foldignore`, registers the system, then verifies through `context_search`.
- Stray sibling engram folders are swept into `lost-and-found/` under the canonical engram. The upgrade preserves paths and avoids deduplication or semantic merging.
- Legacy intake paths must remain truthful. `READ.md` describes the Space's purpose and when to remember or recall knowledge there. `WRITE.md` names only the real inbox and library intake paths plus the guidance needed to create a retrievable note. Neither file maps the legacy taxonomy.

## Fold Binding

`memory_systems.fold_project` is a slug, not durable identity. A robust attachment stores:

- `fold_project_id`
- `fold_endpoint_url`
- `fold_token_var`

Resolution should prefer `context_sources.config.projectId === fold_project_id`, then fall back to `fold:<slug>`. If neither resolves, surface a reattach hint rather than treating the memory as unconfigured.

## Fold Relocation

Relocating a memory system in Fold is metadata-first. `fold_relocate` / `relocateFoldForMemorySystem` should update the Fold project root and preserve the registry binding; do not re-embed by default. Incremental reindex is optional and explicit, and "force" is not part of the normal operation.

Player One's workspace watcher and memory-system binding are intentionally disjoint: watcher notifications use `workspaces.foldProjectId`, while memory-system search uses `memory_systems.fold_project_id`. Moving a memory-system directory usually fires zero Player One `notify-changes` events unless the memory root also sits inside a watched agent workspace such as `<ws>/fold/engram`.

Expected errors should be specific: `fold_not_configured`, `not_found`, `fold_not_bound`, and `new_root_missing`.

## Named Workspace Registration

Core memory must have both a `memory_systems` row and a named workspace row. Without the named workspace, generic workspace tools cannot read or write the memory root even if `save_memory` can route to it.

## Agent-facing contracts

`SUMMARY.md` is the canonical one- or two-sentence description used in compact agent search results. Repeat its meaning at the start of `READ.md`.

`READ.md` is short pre-use guidance. It says what the Space is for, what durable knowledge belongs there, when an agent should remember something there, and when recalling the Space may help. It does not carry folder structure, taxonomy or a navigation map. It has narrow, stable navigation exceptions only: the scaffold appends `MEMORY_SPACE_RECALL_READ_GUIDANCE`, whose literal value is `For a quick curated overview, read [RECALL.md](RECALL.md).`, and Engram may add one concise events-and-recaps pointer. See [[engram-memory-curation]] for the `RECALL.md` contract itself.

`WRITE.md` is short write-time guidance. It names the exact permitted inbox and library intake paths and explains how to make a note self-contained and easy to retrieve. For current Spaces that is principally `memory/inbox/` for notes, with dated descriptive filenames, and `memory/library/` for source or reference files that must stay intact. It may include a verified cross-reference convention, provenance requirements and audience safety restrictions when a writer needs them. It does not describe curated destinations, sharding or Engram's internal taxonomy, and it must not teach agents how Engram organises the graph.

Engram owns the internal graph through its base prompt, the actual tree and `NOTES.md`. Ordinary agents may make a minor correction to an existing memory file when the destination is already certain, but they do not invent folders and they do not maintain `READ.md`, `WRITE.md`, `SUMMARY.md` or the wider taxonomy.

New Spaces begin with only the neutral `memory/inbox/`, `memory/library/` and `system/` skeleton (`ensureNewMemorySpaceDirectories` in `runtime/src/knowledge/memory-system-scaffold.ts`). Their provisional `WRITE.md` starts with the exact marker line `new engram space, not slept yet` (`NEW_ENGRAM_SPACE_WRITE_MARKER`); the first successful sleep includes cleanup and derives the useful structure from real material. The same module supplies the repaired variants used when a contract file has gone missing, and `repairedMemorySpaceWriteContract` degrades honestly when a Space has no established library route.

### Legacy memory styles are retired

Superseded 2026-07-22. The seven bundled `memory-style-*` protocols (`agent-history`, `coding-agent`, `document-archive`, `entity-profile`, `personal-notebook`, `support-kb`, `wiki`) moved from universal skills to hidden child skill data under `plugin/skill-data/`. In `plugin/skills-index.json` each is `kind: "child"`, `tier: "core"`, and its description states that it loads by exact name only. `runtime/src/agents/skills/sync.ts` keeps them in `LEGACY_OURS` so a stale universal shadow is pruned rather than rediscovered. Current creation, save and sleep paths never select, inject or advertise them. Exact-name loading remains available while an existing legacy Space contract or explicit operator configuration names one, and must stop once Engram cleanup replaces that contract.

`memory_write_skill` remains parsed and round-tripped in `runtime/src/knowledge/memory-systems.ts` as compatibility metadata and as a legacy scaffold fingerprint, but it is inert in current routing. The server preserves it when settings are updated so a stale client cannot revive or replace it, and the primary-metadata backfill leaves an existing value such as `memory-style-agent-history` untouched while it corrects `space_kind` and `owner_agent_id`. Startup no longer rewrites recognised old core-memory scaffolds to strip that setting: the core-agent provisioner is purely idempotent and skips any slug that already exists, and the first Engram cleanup owns the eventual contract replacement.

## Claude Runtime Directory

Do not use `.claude/` as project memory. Keep it limited to runtime configuration that must live there, and route notes, session summaries, decisions, and Engram material into `engram/inbox/` with the date of the experience. A tracked `.claude/README.md` guardrail records this rule even though the rest of `.claude/` stays ignored.

## Core Team Defaults

Core agents are provisioned with neutral default Memory Spaces through the core-agent memory provisioner, including owner id, slug, identity, summary and provisional agent-facing contracts. The provisioner is idempotent and runs on boot. It does not preselect a taxonomy, categories or a style skill.

Current memory recall is `context_search` over registered V2 memory systems, not prompt-loading a workspace-local `memory.md`. The owning agent does receive its primary Memory Space's short `READ.md` so it knows when to remember or recall there. Save is guide-first: `save_memory({ target_slug })` returns `READ.md`, `WRITE.md` and a guarded Workspace target, then the agent writes to the permitted inbox or library. Bare `save_memory({ lesson })` without a target is refused; only the skill-note form writes directly.

Bootstrap should not generate new workspace-root `memory.md` files for agents. Legacy memory files inside existing memory-system zones are searchable history, not prompt slots. Dead generated-memory builders should stay removed; current core-agent memory comes from the V2 memory-system provisioner.

Forged agents should not get a bespoke memory store from PEK mechanics. The platform memory system, `agent-memory` skill, and force-loaded `nano-loop` tier rule own persistence. Forge may seed owner facts into non-sandbox `USER.md` and install `welcome-pek.md`; the new agent then saves first-meeting learnings using the normal rule: genuinely every-turn facts go into the agent's own `AGENTS.md` sparingly and self-curated, everything else durable goes into a memory system.

Legacy agent Engrams are transitional. Modernise only when the current root and ownership are clean; if an agent has mixed Fold roots or a risky old layout, leave the detailed record in place rather than moving, deleting, or merging it by guesswork.

## v2 In-Place Features

The memory-systems-2 rollout shipped in-place features before physical migration. Existing systems stay where they are while title/summary caches, per-agent search defaults, self-serve search access, router skills, provenance, zones, and deep links operate against registry rows and contract files.

`title` comes from the README's first ATX heading at any level. `summary` comes from the complete `SUMMARY.md`, with the old README summary retained only as a legacy fallback. Access flag `s` means "auto-search this system" for named agents. Context search ignores the `*` row for fan-out, so stale legacy `*: { r:true }` cannot make every agent search every memory.

New memory systems without an explicit workspace now land in a pinned shared `Memory systems` workspace under `memories/<slug>`. This is migration-free: legacy rows keep their own `workspace_path` and `system_root`. Agent primary memory placement and legacy relocation remain separate future work, and any migration must preserve full Fold bindings.

## Structural Baseline Maintenance

Added 2026-07-23 in commit `fae4938d9`. Every registered Memory Space gets runtime-coordinated, provider-executed structural baseline maintenance. The runtime owns both filesystem reconciliation and the durable version, identity, status and recheck state in `1p.db`; the plugin SDK exposes compatibility surfaces only.

`MEMORY_SPACE_BASELINE_VERSION = 1` (`runtime/src/memory-spaces/provider.ts`) is the shared contract version. Baseline version 1 requires `system/`, an established inbox and a sibling `library/`. The three plans live in `runtime/src/memory-spaces/baseline.ts`:

- `modern`: `system`, `memory/inbox`, `memory/library` (plus the `memory` parent). Used for every non-legacy row.
- `legacy-wrapped`: `system`, `engram/inbox`, `engram/library`. A wrapped legacy Space retains its `engram/inbox` and gains `engram/library`.
- `legacy-root`: `system`, `inbox`, `library`. The oldest legacy Spaces retain root `inbox/` and gain root `library/`.

Legacy selection reads `is_legacy_engram` and requires exactly one established safe inbox. A legacy Space that also has a modern `memory/inbox`, or that has both `engram/inbox` and root `inbox`, raises `memory_space_baseline_layout_ambiguous`; none at all raises `memory_space_baseline_layout_missing`. The pass creates only missing directories through `createWorkspaceDirectory` and never moves, deletes, rewrites or guesses user content.

`maintainMemorySpaceBaseline` preflights every path with `inspectDirectoryPath`, rejecting symlinks, non-directory components, unreadable paths, paths that escape the registered root, nested Space roots at or below a baseline target, and mounted zones occupying the `inbox` or `library` route. Immutable identity is checked before each write and again after reconciliation: `assertExpectedIdentityMatches` against the gateway's expected `{ id, bindingVersion, rootFingerprint }`, then `assertIdentityUnchanged` against the live registry plus `memorySpaceRootFingerprint` (canonical realpath, device, inode, birthtime, lowercased on win32). The whole call runs under mutation locks over `MEMORY_SPACE_BASELINE_LOCK_PATHS`, which covers all nine candidate directories across the three layouts so two layouts cannot race each other.

Stable local layout failures throw `MemorySpacePermanentFaultError` and use the existing permanent Memory Space fault path, disabling and alerting only that Space; fault-disabled Spaces stay untouched until an operator re-enables them. Registry or path races raise `BaselineDeferredSignal` (`memory_space_baseline_target_changed`, `memory_space_baseline_directory_race`) and defer the Space rather than failing it.

The provider returns `healthy`, `repaired` or `deferred`. The gateway persists a wider set: `engram_memory_settings.baseline_status` is checked to `healthy | repaired | deferred | unsupported | failed`, alongside `baseline_maintenance_version`, `baseline_checked_version`, `baseline_memory_id`, `baseline_binding_version`, `baseline_root_fingerprint`, `baseline_checked_at`, `baseline_next_check_at`, `baseline_code` and `baseline_reason`. Those columns arrived with `MEMORY_SPACE_BASELINE_MAINTENANCE_SCHEMA_VERSION = 27`; the note recorded 27 as the current gateway schema, but `PLAYER_ONE_DB_SCHEMA_VERSION` has since moved to 28 for the browser-profile rename.

Scheduling constants are in `runtime/src/engram/coordinator.ts` and `runtime/src/engram/types.ts`. A successful check re-runs after `ENGRAM_BASELINE_MAINTENANCE_RECHECK_MS = 24 h`, or immediately after a baseline-version, Memory Space ID or binding-version change. `maintainBaseline` is optional on the provider contract, so a missing implementation or a version mismatch fails closed for that Space with `memory_baseline_provider_unsupported` or `memory_baseline_version_incompatible` and retries after `BASELINE_PROVIDER_UPGRADE_RETRY_MS = 60_000`, which is what makes gateway-first rolling deployments safe. Each call has a 15 s timeout (`BASELINE_MAINTENANCE_TIMEOUT_MS`), and an inventory scan attempts at most `MAX_BASELINE_MAINTENANCE_ATTEMPTS_PER_SCAN = 4` due baselines, so a large upgrade cannot hold the scheduler. Launch and manual-trigger paths force the same gate: a run that is not baseline-ready is refused with `engram_memory_space_baseline_not_ready`, preventing queued pre-upgrade work from bypassing maintenance.

Baseline maintenance does not create a queue item, model turn or synthetic cleanup request. Normal eligible sleep and cleanup work remains responsible for semantic contract maintenance.

Live verification recipe, from the dev-host test Spaces: confirm the deployed commit and schema version, inspect only dedicated test roots, remove an exact empty test `library/`, allow one normal coordinator scan, then compare the baseline row, directory state and the Engram queue and run tables. The removed directory came back as `repaired`; an untouched Space stayed `healthy`. For idempotence, make only the test Space's `baseline_next_check_at` due and confirm the second result is `healthy` with unchanged directory metadata and no queue or run row. Fleet backfill settled 18 eligible Spaces as 11 healthy and seven repaired with no baseline error logs, and one pre-existing fault-disabled Space stayed pending by design.

## Workspace-registry gap and legacy inbox admission

A Memory Space's root must sit inside a registered workspace row. `workspaceAddress` (`runtime/src/knowledge/memory-space-provider.ts`) used to throw a permanent `memory_workspace_not_registered` fault whenever no row contained the root, even with the Space's files, contracts and Fold index intact. Preflight (`disableMemoryAfterPreflightFailure`) then set `sleep_enabled = 0` for good, and the only notice was an in-memory Engram system event prefixed to the next main-session turn, so the operator could easily never hear of it.

- **Repair.** `planMemorySpaceContainerRepair` (`runtime/src/knowledge/memory-space-container.ts`) lets the platform register `row.workspace_path` itself only when the root is an ordinary directory with contracts, the registered folder exists and contains the root, the folder does not contain the state dir, config home or workspace base (a registration can never expose Player One's own state), and, for an agent Space, the owner still has an agent workspace row. It registers through `ensureNamedWorkspaceForLocalPath` (owner-managed, named after the folder) and sends an fyi bell notice. Otherwise the fault stays, with a reason and a remediation naming the folder.
- **A deleted agent's folder stays unregistered** (operator ruling, 2026-09-30). `agents.delete` is unchanged: with files kept, the agent's primary Space stays registered with no workspace row, so it faults and the operator is told on the bell. Agent deletion removes its workspace rows through `forgetAgentWorkspaces`.
- **`workspaceDelete` refuses a workspace that holds a registered Space** no other registered workspace contains (`cannot_delete_workspace_holding_memory_spaces`, naming each Space and saying to move it to Trash or unregister it on the Memories page first). A Space another workspace also contains does not block. Callers: the `workspace.delete` RPC (the UI toasts the message verbatim), the `workspace_delete` tool, and project setup's rollback of a workspace it just created.
- **Notices.** `notifyOperatorOfMemorySpace` (`runtime/src/memory-spaces/operator-notice.ts`) posts to the operator channel (`notifyOperator` in `channels/operator/registry.ts`: bell plus routed channels), best effort, with a dynamic import and source `{ kind: "agent", agentId: "system" }`. `engramOperatorBellNotice` (`runtime/src/engram/operator-notices.ts`) sends `memory_fault` (every permanent Space disable, preflight and accepted-outcome paths) and `memory_advisory` to the bell as well as the main chat. Self-resolving notices stay chat-only.
- **Legacy inbox admission (#900).** The active inbox of a modern row is always `<root>/memory/inbox` (`memorySystemInboxPath`). `runtime/src/knowledge/memory-space-legacy-inbox.ts` admits notes from its legacy routes: the Space's own `engram/inbox` and root `inbox`, plus `engram/inbox` and `fold/engram/inbox` in its workspace when it is an agent primary at `<workspace>/memory`. A folder inside another registered Space's root belongs to that Space. Files are copied (temp dotfile, sha256 verified, hard-linked into place, never over an existing file; a clash with different content gets `<stem>.legacy-<sha8><ext>`), originals untouched, and each is recorded in `<root>/system/legacy-inbox.json` keyed by route, name and hash, so a consolidated copy is never re-admitted. All writes stay inside the Space's root. Folders, links, files over 64 MiB, clashes and held-back notes are reported. Admission from the old routes is ongoing on purpose: an agent or an old skill still writing to `engram/inbox` must not strand notes again.
- **Baseline integration.** The modern baseline admits on every check (daily, and forced before launch). Leftovers come back as `code: memory_space_legacy_inbox_unadmitted` on a healthy or repaired result, which the coordinator treats as an advisory: one `memory_advisory` notice when the code first appears (the stored `baseline_code` remembers it), cleared by the first check that finds nothing. The advisory path awaits only when there is a new code: an extra `await` on the healthy path of `maintainMemoryBaseline` broke `keeps work queued without a failure until routed provider authentication is ready` in `coordinator.test.ts`, which drives `start()` and one `flushMicrotasks()`.
- **Migrations.** Both are `boot-once` with `introducedIn: "0.3.278"` (`runtime/src/migrations/2026-09-30-*.ts`), the first release that ships them; v0.3.277 was already out without them. `2026-09-30-memory-space-workspace-gap-resume` re-enables Spaces with `sleep_enabled = 0`, a permanent memory_space fault coded `memory_workspace_not_registered` and no run started since the fault; it keeps the fault columns as history and clears `baseline_next_check_at` like an operator re-enable. `2026-09-30-memory-legacy-inbox-admission` runs the admission once for every modern Space and holds back a note whose name the Space already consolidated (from `engram_runs.inbox_items_cleared_json`), most likely a copy an operator made by hand; held notes are recorded as held so the baseline surfaces them instead of admitting a duplicate.

Related surfaces: the `heal-engram` and `modernise-memory-space` skills and `docs/technical/memory/engram.md`. Coordinator-side classification is in an internal note. Chronology: [workspace gap and legacy inbox](../../events/2026/09/2026-09-30-memory-space-legacy-inbox-and-workspace-gap.md).

## Zones And Sleep

Memory systems can define zones under `memory/` with mutation policies: `curated`, `sharded`, `organize-once`, and `untouched`. Engram applies those policies through its base prompt, the actual tree and its private `NOTES.md`; `WRITE.md` does not govern internal organisation. The sleep candidate check must look for pending zone work as well as inbox files, and must skip spawning when no work is pending.

Zone roots carry provenance so cleanup can tell a real configuration from a guess. `runtime/src/knowledge/memory-space-provider.ts` sets `zoneRootsExplicit: settings.zones !== null` on the provider snapshot, and the flag is persisted on the queued target binding. When `settings.zones` is absent the compatibility fallback `DEFAULT_ZONES` in `runtime/src/knowledge/memory-systems.ts` applies: `inbox` curated, `concepts` curated, `events` curated, `library` sharded, `user` organize-once. Those guessed roots, and a wildcard-created directory such as `unclassified`, are not permanent, so `isProtectedDirectoryRoot` in `runtime/src/engram/mutation-policy.ts` lets cleanup remove them when empty. Explicitly configured zone roots stay protected, as do `inbox`, `library` and `library/inbox` unconditionally, along with nested Space boundaries and untouched mounts. A binding written before the field existed has no `zoneRootsExplicit` key at all, and the check reads `!== false`, so old persisted bindings are treated as explicit. That conservative default avoids widening mutation authority for a run queued before the field existed.

New Spaces avoid the fallback entirely: `NEW_MEMORY_SPACE_ZONES` persists `*` curated, `inbox` curated, `library` sharded, giving Engram explicit root-level authority without restoring the guessed default tree.

LLM-written manifests are shape-unstable. Backend readers should be tolerant, for example by collecting strings deeply from `.organized.json`, rather than depending on one rigid schema. Tolerant is not unbounded: the manifest reads under 1 MiB and is refused above 25,000 values before it is parsed on the event loop, and every Space file the gateway reads goes through the descriptor-based safe readers described in an internal note.

## Sleep Schedule Defaults

Changed 2026-07-22, superseding the earlier 10 files / 60 minutes shape. Automatic sleep defaults to `ENGRAM_DEFAULT_THRESHOLD_FILES = 15` pending inbox files or `ENGRAM_DEFAULT_THRESHOLD_MINUTES = 48 * 60`, whichever applies first (`runtime/src/engram/types.ts`). The separate safety gate still prevents starts for the same Space less than `MINIMUM_START_INTERVAL_MINUTES = 60` apart (`runtime/src/engram/policy.ts`).

The schedule defaults are 15 files / 48 hours. The gateway's one-time fleet-wide reset to those values -- PlayerOneDB schema version 25 and its `engram_schedule_defaults_v25` marker in `player_one_meta`, completed after the first full provider inventory -- was deleted on 2026-08-29, once the fleet floor (v0.3.171) had passed the release that introduced it (v0.3.97). Nothing resets a Space's schedule now: an import writes each Space's own thresholds and operator edits persist. The orchestration store's own one-time reset of the `memory_systems` registry rows (`engram_quieter_schedule_v1`) was retired on 2026-08-29 by the same floor argument; `MEMORY_SLEEP_DEFAULT_THRESHOLD_FILES`/`MEMORY_SLEEP_DEFAULT_THRESHOLD_MINUTES` remain the column defaults in `runtime/src/player-one-db/orchestration-schema.ts`. Coordinator-side mechanics are in an internal note.

## History

- 2026-05-19: Added LLM-driven legacy Engram upgrades, robust Fold binding, and the guide-first memory-system write flow.
- 2026-05-20: Finalised v0.2.2 shape: named workspace registration for core memory, `memory_write_skill` in settings, core-team defaults, and immediate memory-system recommendation in Forge.
- 2026-06-10: Added `.claude/` no-memory-store guardrail and inbox-only note
  routing.
- 2026-06-25: Added current V2 recall/save shape and removed generated
  workspace-root memory.md as an active architecture.
- 2026-06-29: Added memory-systems-2 in-place features, shared workspace for
  new systems, zones, deep links, and zone-aware sleep guidance.
- 2026-06-30: Added Forge v2 rule: PEKs do not own memory mechanics; welcome
  learnings use the normal AGENTS.md-vs-memory tiering rule.
- 2026-07-01: Added Fold relocation boundaries, watcher/binding disjointness,
  and the rule to leave mixed legacy agent Engram roots in place unless the modernisation is clean.
- 2026-07-22: Separated the agent-facing contracts from Engram's internal graph: READ carries purpose and remember/recall cues, WRITE carries intake and retrievable-note guidance, and Engram owns taxonomy through its prompt, tree and NOTES.
- 2026-07-24: Folded in the 2026-07-22 contract-separation and legacy-style-retirement
  session and the 2026-07-23 structural-baseline session. Recorded the neutral `memory/inbox` + `memory/library` + `system` scaffold with the `new engram space, not slept yet` marker, the seven `memory-style-*` protocols demoted to hidden `plugin/skill-data/` children with exact-name loading only, `memory_write_skill` as inert preserved metadata with no startup rewrite, the 15/48 sleep defaults with their two one-time migration markers, `zoneRootsExplicit` provenance for cleanup-safe zone removal, and the full three-layout baseline maintenance contract. Verified against the tree and corrected two note claims: the gateway schema is now 28, not 27 (baseline maintenance is the version-27 step); and `READ.md` does carry the stable `RECALL.md` navigation pointer, so the earlier "no cross-file navigation" wording was too absolute. Cross-linked an internal note, [[engram-memory-curation]] and an internal note.

## Direct saving and primary identity

Trusted working agents carry the small `nano-saving-memory` base rule. A single durable learning takes the shortest authorised route: update a loaded skill through its emitted `Saving changes:` instruction when permitted, otherwise call `save_memory` directly for skill notes or request the named Memory Space write contract. Agents do not load `agent-memory`, run a second search or discover a generic writer merely to classify one ordinary save. Engram, passthrough and sandbox roles remain excluded from this trusted shortcut.

When a primary Memory Space `READ.md` is injected into an agent prompt, the section begins with that Space's name, slug and durable ID. This prevents a copied contract from becoming an anonymous instruction block and gives future diagnostics an exact binding identity. The prompt remains terminal and agent-specific so shared provider prefixes keep their cache value.

Skill-note saving reveals the resulting notes after every write. Bulk correction is a plain full-text replacement under the existing per-path lock, with a 16,000-character reveal cap that explicitly forbids replacing from a truncated view. There is no version token; the accepted trade-off is a small reveal-to-edit race in exchange for a simple agent contract. See an internal note.

## Layout, sandbox and skill-note corrections

Layout detection counts real files across inbox and library, uses a deterministic empty/empty tie-break, and uses `lstat` so symlinks are not ownership evidence. Conversion flips registration and Fold root before file moves and does not synthesize absent zones; two nonempty layouts require the supported merge workflow.

Sandbox memory preview now clamps itself through authoritative sandbox identity and is parity-tested against the jail read policy. `memory_system_create.seed_files` provides bounded basename-only create-time seeding for a Space that its creator will not own afterward.

A bundled skill rename must also migrate user-authored `custom-skills/<old>/NOTES.md` to the successor that owns each lesson; retirement intentionally does not delete user content. See an internal note and an internal note events.
