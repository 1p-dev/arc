---
created: 2026-07-24
updated: 2026-11-01
---
# Project Knowledge and context access

Project context is one coherent server-owned graph. `1p.db` records project and explicit Global access to shared Memory Spaces and Workspaces, project membership, and manually connected Fold sources. `context_search`, the Project Knowledge UI and the `context_connections` agent tool all resolve the same effective-access rules.

This doc covers the Knowledge and context-access layer. [[projects]] owns the Projects primitive itself (membership model, routes, avatars, pins, project-owned skills). Full build history: an internal note (context search v2, Project Knowledge, live acceptance and the deleted-agent Fold source follow-up), an internal note (management tabs and resource ownership) and an internal note (Workspace and Fold semantics). Specs: an internal plan.

## What this replaced

The old per-agent context-default model is retired. Its defaults could reintroduce a Memory Space from another project *after* project filtering had already run. Normal operation no longer reads or writes that defaults table; the plugin imports legacy context sources and agent defaults exactly once, and thereafter only the deleted-agent boot repair described below touches those rows.

The dead `memory_system_search_access` factory was removed. It was already unregistered, but it could have materialised a new named `s:true` overlay from wildcard read access if reintroduced. Its absence is now a guarded invariant: `tests/unit/memory-system-effective-access.test.ts` reads the tool source and asserts it contains neither `createMemorySystemSearchAccessTool` nor `name: "memory_system_search_access"`. Normal tools and RPCs reject new named legacy rows; existing rows may only be maintained or removed.

Note that an internal note still documents the old default fan-out (union of the agent's source defaults and memory systems with a named `s:true` row) as current. That description is stale from 2026-07-16 onwards; this doc is authoritative for how sources are chosen.

## Authority and schema

`1p.db` is authoritative. The relevant tables in `runtime/src/player-one-db/schema.ts`:

- `project_links` -- membership plus an `access` column checked to `use|manage`,
  applied independently to shared Memory Spaces and Workspaces;
- `global_links` -- explicit durable Global policy (`workspace|memory` only),
  independent of any direct project link;
- `fold_sources` -- safe registry of Fold source metadata and credential
  references, with first-class `endpoint_url`, `fold_project_id` and `is_manual` columns;
- `project_fold_sources` -- direct project-to-standalone-source edges with a
  `priority` ordering;
- `projects` (now including `default_workspace_id`), project pins and
  `session_projects` chat assignment.

The link-policy, Global-link and Fold-registry work landed at 1p.db schema version 12 and `general` seeding at version 13; those are landing versions, not the live number. `PLAYER_ONE_DB_SCHEMA_VERSION` is a rolling constant and stood at 28 on 2026-07-24, so read it from `schema.ts` rather than quoting a number.

Legacy import runs once and writes its marker in the same transaction, so deleted legacy state cannot return on restart. A standalone legacy default becomes a connection to each current project containing that agent. A default whose agent no longer has project membership is orphaned state and is skipped rather than attached to Default Project. Resource-backed defaults are skipped because their Memory Space or Workspace already supplies the relationship.

## Effective context resolution

Local-resource eligibility is a prerequisite to the graph below. The shared agent-principal resolver owns `local | sandboxed | none`; an imported A2A agent resolves to `none`, so project membership cannot grant it local primary/global/project Memory, Workspace, Fold context, tools or credentials. Do not equate “not jailed” with local eligibility or add separate imported-agent exceptions at each resource reader. Execution kind and resource policy are distinct from organisational membership; unknown execution kinds must not become local by default. A locally hosted agent is different: its own principal still governs its allowed local resources, while the authenticated peer remains non-owner input. Sources: [access ruling](../../events/2026/09/2026-09-19-a2a-plan-sections-and-access-boundary.md) and [principal consolidation](../../events/2026/09/2026-09-20-a2a-01c-local-resource-principal.md). Current product and boundary details: an internal note and an internal note.

For an eligible local resource principal, Memory resolves in deterministic order:

1. the caller's canonical primary Memory;
2. explicitly Global shared Memories;
3. shared Memories connected to the current project, then those its parent and grandparent pass on;
4. retained positive named legacy access and historical shared owners.

Primary Memory is private to its owner and follows that owner through projects. Project and Global `use` both grant read and search; `manage` also grants writes. The legacy wildcard ACL is ignored by the effective resolver: it creates no automatic, explicit, project or Global access.

The caller's canonical Workspace follows that owner. Shared Workspaces use the same project/Global policy. Standalone Fold sources require a direct project connection or one passed on from a parent or grandparent, and resource-derived sources cannot also be stored as standalone connections.

Explicit `sources` narrows the eligible set and can never widen it. One rejected explicit source rejects the request before any Fold call begins. Automatic Fold fan-out is capped after deterministic ordering at `MAX_SEARCH_SOURCES = 8` (`runtime/src/search/context-search-scope.ts`), threaded through as `sourceLimit` in `runtime/src/context-connections/default-service.ts`; the same limit bounds how many standalone sources a project may hold on bulk update. Eligible-but-trimmed sources stay available for an explicit bounded search. With no project, project-only resources fail closed while owner, Global and retained named legacy access still resolve.

Correction (2026-11-01): the claim that the resolver already accepted inherited project ids at its public boundaries, so that a hierarchy would need no rewrite, was wrong. `WorkspaceCallerContext.inheritedProjectIds` carried #285 direct agent membership (`directAgentProjectIds`), `jobBasePathConnection` and `memoryAccessForPath` read that field directly, and Fold sources were direct-only through `getProjectSourceIds`, which was both the write path's read-back and the search input. Project parents ([[projects]], an internal plan) removed those seams instead of feeding them: `runtime/src/projects/knowledge-inheritance.ts` is the only module that computes inherited access, `resolveEntityLinks` merges it for Memory Spaces and Workspaces (`inherited` names the origin; `access` is the highest of direct, inherited and Global), the #285 input is renamed `memberProjectIds` and is never walked, and Fold sources split into `getProjectDirectSourceIds` (writes, management, Fold inventory, backups) and `getProjectEffectiveSourceBindings` (search only). The search scope's `direct|inherited` relation now carries that meaning: `inherited` marks an item reached only from a level above, with its depth (1 parent, 2 grandparent), and such items search after the project's own.

## Workspace and Fold semantics

Current model, settled 2026-07-22. Project default and ordinary standalone Workspaces are working file areas. Project `use` grants file read, search and preview; `manage` also grants file writes and edits. **Neither policy attaches Fold.** A Workspace joins semantic `context_search` only when the operator deliberately attaches Fold from Workspace management.

Memory Spaces remain the normal durable semantic-memory layer. New Memory Spaces receive and verify their own Fold binding. An agent's primary Memory Space is separate from its canonical Agent Workspace, and Agent Workspaces may additionally carry an automatically managed Fold corpus.

`runtime/src/context-connections/types.ts` encodes three Workspace binding states and two Memory states:

- Workspace `binding: "bound" | "not_attached" | "source_unavailable"`. `bound`
  means the Fold attachment resolves to an available source; `not_attached` means no attachment was requested and is healthy for project defaults and ordinary standalone Workspaces; `source_unavailable` means an intentional attachment exists but its source cannot resolve.
- Memory `binding: "bound" | "missing"`.

Preview omits ordinary `not_attached` Workspaces, retains `missing_fold_binding` for canonical Agent Workspaces that should have automatic Fold, and reports `fold_source_unavailable` for unresolved intentional attachments. `trimmed_by_source_limit` is the third preview-unavailable reason.

Project Knowledge mirrors these states in `ui/src/pages/projects/ProjectContextPanel.tsx`: an ordinary unbound Workspace shows no warning, a resolved attachment shows a green checked `Fold connected` badge, and an unresolved attachment shows a destructive `Fold unavailable` badge. Memory rows show `Fold connected` or `Missing Fold binding`. Workspace policy controls use file-specific wording and say plainly that the policy "does not attach Fold".

## Write and Workspace enforcement

The sanctioned Workspace and Memory tool surface enforces the same effective policy:

- Workspace list, get, read and search require `use`;
- create, update, delete and file mutations require `manage`;
- a registered Memory root is the more specific write boundary, so Memory `use`
  blocks a write even inside a manageable Workspace, while Memory `manage` permits its files without granting the surrounding Workspace;
- a project job grants access only to that job's recorded
  `workspaceId + basePath` subtree, never the shared root or sibling jobs;
- hosting, audio, Flowdown, flow steps, trigger administration and panel flow
  actions pass caller context through the same guards.

The general host `read|write|exec` tools remain an intentional privileged operating-system surface, not a resource sandbox. Platform Memory guidance teaches only guarded Workspace file tools for normal Memory writes.

`save_memory` (`runtime/src/agents/memory/save-memory.ts`) resolves a writable Memory root back to its registered Workspace and returns the exact Workspace UUID, optional `basePath` and relative Memory path the guarded file tools need. Listing writable targets uses the same mapping. Every failure mode names the repair rather than guessing: no registered Workspace for the container path, a Memory root outside or physically escaping its Workspace, an inbox or library outside the registered root, and linked paths all raise "ask the operator to repair" errors. See [[save-memory]].

## Ownership rules

Settled 2026-07-17 and still current. An Agent's primary Memory Space and canonical Workspace follow that Agent and cannot be moved independently. A Memory-Space-owned Workspace follows its Memory Space. The shared Workspace catalogue contains only standalone Workspaces with neither an Agent nor a Memory Space owner. The same standalone classification is enforced in Project Knowledge, `context_search` and guarded Workspace access; owner Workspaces stay reachable through their owner relationship, and stale generic project links cannot widen runtime access.

Generic project mutation routes no longer accept Memory Space or Workspace membership. `project_membership` throws `context_connections_required_for_project_resource` for `entityType` `memory` or `workspace` (`plugin/src/tools/project-membership.ts:60`), and `project.link`, `project.unlink`, `project.entity.created` and `project.entities.reconcile` direct callers to `context_connections`. Deletion cleanup remains available. This stops a caller bypassing resource policy or owner rules through the lower-level Projects store.

Boot reconciliation and creation-time registration apply the same rule. Agent Workspaces and Memory-Space containers register as owner-managed with no transient generic edge, shared Memory registration removes a container Workspace's stale edge, and boot removes historical project and Global links from owner-bound resources before backfilling only shared Memory Spaces and standalone Workspaces. The plugin-level ensure and reconcile wrappers fail closed if a future caller supplies an owner-bound resource.

## Surfaces: RPCs, tools and UI

Gateway RPCs registered by `plugin/src/rpc/context-connections.ts` and consumed by `ui/src/gateway/contextConnectionsApi.ts`:

- `context_connections.inspect`
- `context_connections.entity_projects`
- `context_connections.preview`
- `context_connections.bulk_update`
- push event `context_connections.updated`

`entity_projects` is the one authoritative read of an entity's effective project state, including locked, inherited and owner-managed relationships. The UI uses it instead of combining generic links or issuing one request per project; its result carries `projectIds`, `lockedProjectIds`, `membershipMutable`, optional `sandboxed` and an `owner` reason of `agent_memory_follows_agent`, `agent_workspace_follows_agent` or `workspace_contains_memory_spaces`.

Agent tools:

- `context_connections` -- actions `inspect`, `preview`, `bulk_update` only. The
  bounded `preview` action stays for agent and API diagnostics. `entity_projects` is an RPC, not an agent action.
- `fold_sources` -- actions `list`, `create`, `update`, `delete`.
- `context_search` -- compatibility management actions `sources`, `sync`,
  `set_defaults`, `add_defaults`, `remove_defaults`.
- `project_admin` -- actions `create`, `update`, `set_default_workspace`,
  `delete`, `repair_defaults`.

The management surface separates Agents and Automations from Knowledge. The six top-level tabs resolved in `ui/src/pages/projects/ProjectDashboard.tsx` are Overview, Agents, Automations, Resources, Knowledge and Advanced. Automations holds Jobs, Flows and Scheduled Tasks; Resources holds Contact Lists and Project Skills; Knowledge holds shared Memory Spaces, standalone Workspaces and custom Fold Sources.

Knowledge routes come from `ui/src/lib/project-routes.ts`: `/project/knowledge` **is** the Memory Spaces tab (`PROJECT_KNOWLEDGE_MEMORY_SPACES_ROUTE` is defined equal to `PROJECT_KNOWLEDGE_ROUTE`), with `/project/knowledge/workspaces` and `/project/knowledge/fold-sources` beside it. The literal `/project/knowledge/memory-spaces` URL survives only as a redirect.

Agents, shared Memory Spaces and standalone Workspaces also carry reusable Projects editors on their own management pages through `ui/src/components/projects/EntityProjectsTab.tsx`. Explicit Global Memory access and the legacy ACL compatibility summary live on the Memory Space detail page in `ui/src/pages/Memories.tsx` (`getGlobalMemoryAccess` / `setGlobalMemoryAccess`), not inside Project Knowledge; Agent Memory is shown there as an effective read-only summary.

### UI iterations, superseded

- The first Project Knowledge iteration put everything on one page with a sticky
  access card, four presets and a Preview tab. Superseded 2026-07-16: too little room for the lists, and it mixed project and Global concepts. The shipped design is one resource per routed tab, one compact sticky control area per tab (`ProjectKnowledgeStickyHeader.tsx`), page-level infinite scrolling and no repeated page or tab headings. Search, membership filtering, result counts, selection and bulk actions form one visual toolbar rather than stacked bands. Desktop actions are compact while mobile keeps full touch targets. The Knowledge surface bleeds through the PageShell's right padding while its controls keep their original inset, removing the stray right gutter without changing the global shell. Fold Source rows use the same direct page-list treatment as other rows, with compact Edit and Delete controls.
- Knowledge briefly carried an Agents tab at `/project/knowledge`, with Memory
  Spaces at `/project/knowledge/memory-spaces`. Superseded 2026-07-17 by the top-level Agents tab; Knowledge is now three tabs and its base route is Memory Spaces.

## Manual Fold sources and credentials

Manual Fold sources are first-class `1p.db` rows that both the UI and agents can add, inspect, update and remove. Credentials are vault-native. Agent creation and update accept only a permanent native Player One `VaultRef` (`{source: "vault", provider: "easy", id}`): raw keys and legacy `vault:` tokens are rejected by `LEGACY_CREDENTIAL_FIELDS` and `rejectLegacyFoldSourceCredentialInput()` (code `raw_credential_rejected`) in `runtime/src/knowledge/fold-sources/types.ts`, and `parseFoldSourceCredentialRef()` accepts only the three native ref keys. The UI captures the key in the browser through `vault.create()` and sends only the resulting `credentialRef` to the RPC (`ui/src/pages/projects/FoldSourcesPanel.tsx`: "Sent directly to the encrypted vault and never shown again."). `fold-source-credentials.ts` links the captured item to an integration-specific grant (`linkFoldSourceCredential`, `withFoldSourceCredential`); deleting a source revokes that grant but keeps the vault item, and `setFoldSourceCredential` survives only as a restricted legacy endpoint-migration writer. `1p.db`, events, logs and backups retain only a reference. See an internal note.

**Superseded credential mechanism.** The original 2026-07-16 design accepted a one-use vault token rather than a raw key, had the UI send a password field through the operator RPC pattern, and stored the API key in a private file with restrictive permissions. All three clauses were retired on 2026-07-16: the former plaintext file is now migrated into vault items with integration-specific grants, and the tool surface rejects both raw keys and legacy `vault:` tokens.

Fold identity is UUID-first: runtime and backup read the first-class `fold_project_id` column before legacy configuration. Updating or deleting a manual source invalidates the cached Fold client so an endpoint or key change cannot reuse stale connection state. Source creation requires a durable project UUID and HTTPS except for local development endpoints.

Custom-source management is a strict boundary, not a UI filter:

- `fold_sources`, `context_connections` and the compatibility management actions on
  `context_search` list only explicit custom standalone sources;
- Memory Space and Workspace-derived Fold identities are excluded even when an old
  row still has `is_manual=1`, and all three tool paths reject attempts to add, remove, update or delete those identities directly;
- discovered catalogue rows cannot be linked directly. An explicit
  `fold_sources create` may register a non-resource catalogue identity as custom, which is the only normal runtime promotion path;
- 1p.db direct-link writes require a manual source, so callers cannot silently
  promote a discovered row while adding a project edge;
- export and import mapping remove resource-derived identities from the manual set,
  and import rechecks immediately before writing an edge. Raw Projects restore also rejects non-manual sources.

Legacy reconciliation deliberately grandfathers historical direct connections for agents that still exist by marking their rows manual. This preserves old intent but never overrides live resource classification: if such an identity now belongs to a Memory Space or Workspace, every management and backup surface treats it as derived and leaves it with its owner resource.

### Deleted-agent Fold sources shown as manual

A read-only deployment audit on 2026-07-16 found former-agent Fold sources listed as available manually added sources although none was linked to the selected project. Their agent IDs were absent from the active registry and the source UUIDs had no current Memory Space or Workspace owner, yet each still had a Default Project edge and `is_manual=1` from the context-source cutover.

The UI and agent tools were correctly applying their `custom && !resourceDerived` guard. The fault was older provenance: the legacy importer treated an automatic default belonging to a *deleted* agent as an unlinked *active* agent, fell back to Default Project and thereby marked the discovered source manual. Removing the owner Workspace also removed the evidence the live derived-source classifier needs. These sources could therefore affect Default Project search as well as mislead the management catalogue.

Boot repair now skips legacy defaults whose agent has no central project membership; removes already-imported orphan links and demotes their source rows only when the source was not modified after the recorded cutover; removes only the erroneous pre-cutover Default Project edge while preserving non-default and post-cutover links; treats only enabled defaults with no active agent or resource owner as candidates, preserving shared and disabled source intent; and repairs an eligible fallback *after* agent membership is removed, deleting the legacy default only once the repair succeeds so a failed pass keeps its retry evidence. The sanctioned agent-deletion path follows the same order.

The `fold-api-projects` skill (`plugin/skill-data/fold-api-projects/`) routes explicit requests to remove the underlying orphaned Fold projects. It requires a fail-closed comparison against live Workspace, Memory Space and custom-source bindings, an itemised preview and exact operator confirmation before calling Fold's destructive project endpoint.

## Default agents and self-repair

`main` is an immutable required member of every project. Protected System agents are derived members with immutable membership: most are derived into every project, but `engram` and `passthrough` are derived into Default Project only (`DEFAULT_ONLY_SYSTEM_AGENT_IDS = {ENGRAM_AGENT_ID, PASSTHROUGH_AGENT_ID}` in `runtime/src/projects/store.ts`, honoured by `derivedAgentProjectIds()`, `bulkMembership()` and `projectMembershipSet()`). `engram` joined `passthrough` as Default-only in `dfee3d526` (2026-07-21); it is additionally pinned by the `trg_session_projects_engram_default_insert` and `_update` triggers in `runtime/src/player-one-db/schema.ts`, which abort any attempt to assign an engram session to a non-default project. Project creation, boot reconciliation and restore preserve those rules.

`general` (`DEFAULT_PROJECT_AGENT_IDS` in `runtime/src/projects/types.ts`) is seeded into every existing project once at schema version 13 and into each new project at creation. It stays an ordinary mutable membership, so removing it is respected by later boot and repair passes.

`project_admin repair_defaults` is an idempotent self-correction that restores missing main and System membership and checks their owner-resource setup without touching ordinary entity membership or shared-resource policy. Canonical primary Memory and Workspace access follows the repaired owner dynamically, so repair does not create duplicate resource links. Core Memory provisioning and metadata backfill continue to repair existing main, coordinator and general primaries at boot. Stateless System agents are not given artificial primary Memories.

**Idempotency defect, fixed 2026-07-16 (`305df2dbe`).** The deployed build reported `mainLinksRestored=208`, then 209 on the next run, with effective memberships unchanged. The live `main` agent carries a System tag, so the old System derivation deleted main's canonical direct links before reconciliation recreated them. The fix excludes `main` from the derived System set while keeping its direct primary link. The regression test simulates a System-tagged main with a missing link: the first repair restores one link, the second reports zero work.

## Backup and restore

Portable backup schema version 5 introduced project membership access policy, filtered explicit Global links, and credential-free standalone Fold intent keyed by durable Fold project UUID. Endpoint, local path, token variable, API key and local source row ID never travel. Import maps the Player One project first and connects Fold only when exactly one local source carries the UUID; missing or ambiguous sources produce visible warnings without creating a source row.

V5 has since been extended, not replaced: `BACKUP_SCHEMA_VERSION` is **6** in `plugin/src/backup/manifest.ts`, adding per-project `defaultWorkspaceSourceId` (`MasterManifestV6`). Supported read versions are 1 through 6; old membership rows default to `use`. Real staged V1 and V4 archive tests cover validation, planning, application, legacy defaults and the absence of V5 Global-link leakage. Internal rollback snapshots also carry project access and Global state so a failed import can restore the prior graph. See an internal note.

**Host-path leak, fixed 2026-07-16 (`f13496209`).** A live backup archive contained an absolute source-machine `localPath` in `workspaces/<id>/metadata.json`: a portability and information-disclosure defect, even though credentials and Fold endpoints were correctly absent. Workspace `localPath` and agent workspace path fields are now stripped from Workspace and agent payloads before redaction and packing (`plugin/src/backup/export.ts` contains no `localPath`). Import already derives portable target-machine paths, so no restore contract was lost.

Superseded detail: the manifest has since moved to schema 7 and the backup code to `runtime/src/backup/`. A full restore overwrites the new instance's built-in items (the `main` and `general` agents, the core Memory Spaces, the Main contact list) with the source's and never writes Engram's agent, Workspace or memory; selective imports keep what is here unless the operator picks overwrite. See an internal note and an internal note.

## Skills

- `projects` (`plugin/skills/projects/`) -- the entity model, invariants and tools.
- `organize-projects` (`plugin/skills/organize-projects/`, deferred) -- instance-wide
  audit and confirmation-gated clean-up across every project including Default, covering default Workspaces, shared Memory Spaces, standalone Workspaces and Fold-backed context.
- `delete-project` (`plugin/skills/delete-project/`).
- `heal-projects` (`plugin/skill-data/heal-projects/`, `parent: heal`,
  `disable-model-invocation: true`) -- the hidden specialist routed from `heal`. It diagnoses project membership, Knowledge, bindings, default-agent drift, chat assignment and project-aware recall using only sanctioned project and context tools, tells main when to use `repair_defaults`, dry-runs bulk chat moves, treats jobs and scheduled tasks as reassignments, and routes deletion through `delete-project`.
- `setup-project` (`plugin/skill-data/setup-project/`, `parent: projects`) -- the
  new-project hand-off, below.
- `context-sources` (`plugin/skills/context-sources/`) -- loaded alongside the
  above when source policy matters.

## Project creation hand-off

[[project-default-workspaces-and-setup]] owns this area in full: `project.setup.create`, the invariant that a Project's default Workspace must be **standalone with `manage` access** and its error codes (`project_default_workspace_must_be_standalone`, `project_default_workspace_requires_manage`), boot `ensureProjectDefaults()`, Job Workspace inheritance and the `CreateProjectDialog` kickoff. The summary below is a pointer, not the authority.

The 2026-07-17 note recorded this as a plan. It has since been delivered: `runtime/src/projects/setup.ts` exposes `createProvisionedProject`, `resolveProjectDefaultWorkspace`, `ensureProjectDefaultWorkspace`, `setManagedProjectDefaultWorkspace`, `ensureProjectDefaults`, `canonicalProjectWorkspacePath` and `registerProjectSetupRpcs`; `projects` has a nullable `default_workspace_id`; `project_admin` gained `set_default_workspace`; and backup v6 remaps the default Workspace by portable identity rather than raw local UUID. Null still means no local override, leaving room for future project hierarchy inheritance. New jobs prefer the project default and then the existing global default; existing jobs do not move automatically. The intended shape stands: create and select the project, assign a stable fresh main-agent chat before its first turn, then send a hidden instruction to load `setup-project`, which inspects the project, explains its defaults and asks which Agents, standalone Workspaces, chats, jobs and related resources to migrate before applying confirmed changes.

Do not use the device-wide Site Assist session for this hand-off, because it may already belong to another project. Keep the setup action in a project-specific session.

**Superseded assignment call.** The 2026-07-17 note said to assign the new session through `session_index.setProject` before the turn. Superseded 2026-07-22: use `session_index.assignInitial` (helper `assignInitialSessionProject` in `ui/src/monitors/projects.ts:315`) for a chat whose transcript does not exist yet. `session_index.setProject` is the *existing-chat move* path: it clears project-sensitive state and appends a durable migration notice, which is wrong for a fresh key. See [[session-index]].

## Live acceptance, 2026-07-16

The acceptance matrix was split across parallel lanes and run against the deployed dev-host instance. Passing lanes:

- deployment fundamentals: gateway RPC and plugin surfaces reachable, systemd
  active, `1p.db.player_one_meta.schema_version` at 13; project create, list, get, update and delete; case-folded duplicate names rejected with `project_name_exists`; new projects included `main`, `general`, coordinator, flowdown-compiler, engram and live System-tagged agents (a 2026-07-16 observation; since `dfee3d526` on 2026-07-21 engram is derived into Default Project only, so new non-default projects no longer include it); main and System agents could not be unlinked; passthrough could not be linked outside Default Project; `general` could be removed and was not restored by default repair;
- Knowledge connections: `context_connections` inspect, preview and bulk update
  through the deployed RPC surface; agent, Memory Space and Workspace connections added and removed under both `use` and `manage`; the Fold list exposed custom sources only and derived sources could not be promoted, duplicated or mutated; custom source list, search, filter and project linking passed with no credential or token fields in responses;
- chat moves and healing: moving a fixture chat changed the authoritative project
  and added one silent system notice with no assistant turn; `session_index.get` and `project_current` agreed afterwards; a project-only skill was visible before and absent after; a valid local Fold fixture appeared in the source project preview and not the destination; the main heal router selected the project-heal skill and its child exposed the expected repair action;
- browser and backup: all Knowledge tabs on desktop and mobile, bulk add and
  remove, RPC-originated relationship and policy changes refreshing without a page reload; backup v5 export, preview, mapped restore plan and apply for a disposable project with restored Workspace relationships retaining `manage`.

Live cursor pagination was not exercised because the instance had only seven custom sources; pagination is covered deterministically instead. Browser evidence is retained under ignored local paths `.local/artifacts/dev-host-project-knowledge-mutations/2026-07-16T17-53-24-858Z/`, `.local/artifacts/dev-host-project-knowledge/2026-07-16T17-20-54-813Z/`, `.local/artifacts/dev-host-backup-v5-browser/2026-07-16T18-03-46-739Z/` and `.local/artifacts/localhost-project-knowledge-diagnostic-1784224061593/`.

Each lane used disposable prefixes and exact cleanup: no matching Fold projects, Player One projects, Workspaces, Memory rows, session index rows, project links, transcript files or harness files remained. The browser lane left only the cancelled import audit record, because no import-delete RPC exists and server retention owns that record. Device identities and pairings were untouched.

### Still unproven

The full two-project real-agent context-isolation lane must not be recorded as a product pass **or** failure. Its harness never reached the project assertions: Fold indexed the correct Memory file and returned the correct source and path, but the generated semantic summary omitted the exact opaque canary token, so the readiness loop expired after 90 seconds. That leaves unproven: two-project `context_search` isolation, legacy unlinked Memory non-leakage, Global Memory visibility in both projects, live `use` versus `manage` write enforcement, and exact `save_memory` target selection.

An earlier real-agent turn did load the project and context-source skills, inspect the active project and connections and invoke source-scoped `context_search`, and deterministic resolver tests passed seven fail-closed cases including undefined project handling. Useful evidence, but not a substitute.

Two harness attempts were invalid and discarded: one queried a Memory-specific Fold project by Workspace ID; one passed a poller directly to `Array.map`, so the array index became the poller's optional timeout argument. **The reliable rerun gates Fold readiness by source ID, path and index state, then uses a natural-language canary for semantic search and raw-file checks for exact tokens.** Never gate on an opaque token appearing in a generated summary.

Also outstanding from that run: `health.ready` was false because bare-metal warmup tried to scan `/app/dist`, a pre-existing ESM path-resolution problem in gateway warmup outside this work; the boot journal carried unrelated provider refresh, ACP and Fold-heal errors; and a non-empty credentialled Fold source was never created, so Fold UUID backup intent was not exercised live.

## Verification notes

Gate shapes used across this work, useful as a template rather than a score: gateway persistence and method scopes; plugin context, Memory, Workspace, Fold-source and backup suites; staged backup compatibility archives; Project Knowledge and related UI; project heal and System membership regressions; gateway and plugin `tsgo`; plugin SDK declaration build, export check and API baseline; UI TypeScript; scoped whitespace and LF checks. The 2026-07-22 pass added the bundled skill validator across 364 skills.

Two standing gotchas:

- **Overlapping groups must not be summed.** The 2026-07-16 lanes reported plugin
  279/279, UI 163/163, gateway 55/55, backup-focused 56/56 and Project Knowledge 18/18 over overlapping files.
- **The generic `tests` TypeScript project is not a repository-wide type gate.** It
  still reports its existing broad set of plugin SDK and legacy fixture errors; use the affected Vitest files plus UI and plugin typecheck instead.

A full gateway production build once produced no diagnostic output yet exceeded the 125-second command wrapper on Windows. The targeted declaration, API and full gateway/plugin type gates all completed, so treat that as a wrapper-duration issue rather than a compile failure.

## Related

- [[projects]] -- the Projects primitive, membership model, routes and pins
- an internal note -- the search tool (its default fan-out section predates this
  work and is stale)
- [[memory-systems]] -- Memory Space model and provisioning
- an internal note -- Workspace registration and roots
- [[save-memory]] -- writable Memory target resolution
- an internal note -- portable archive design
- [[session-index]] -- chat project assignment and moves
- [[project-default-workspaces-and-setup]] -- default Workspace invariants,
  `project.setup.create`, boot `ensureProjectDefaults()` and the guided setup hand-off
- an internal note -- vault-native credential storage, grants and native references

## History

- 2026-07-16: Context search v2. Server-owned context graph in `1p.db`
  (`project_links.access`, `global_links`, `fold_sources`, `project_fold_sources`), one-shot legacy import with in-transaction marker, `memory_system_search_access` removed, effective resolver with `direct|inherited` provenance and an eight-source automatic cap, guarded Workspace/Memory write boundary, `save_memory` target mapping, manual Fold sources with vault tokens and a strict custom-only boundary, Project Knowledge UI, `heal-projects`, backup v5. See an internal note.
- 2026-07-16: Live acceptance on dev-host. Fixed a non-idempotent `repair_defaults` for
  System-tagged `main` (`305df2dbe`) and a portable-backup host `localPath` leak (`f13496209`). Two-project real-agent context isolation left unproven after an opaque-canary readiness probe expired. Follow-up boot repair for deleted-agent Fold sources wrongly marked manual, plus `fold-api-projects` orphan cleanup routing.
- 2026-07-17: Management tabs split into Overview, Agents, Automations, Resources,
  Knowledge and Advanced; `context_connections.entity_projects` became the single authoritative entity-project read; owner rules enforced so agent Memory and Workspace and Memory-Space-owned Workspaces follow their owners; generic project mutation routes now reject Memory Space and Workspace membership. See an internal note.
- 2026-07-22: Workspace and Fold semantics separated. Project `use`/`manage` are
  file policies that never attach Fold; three Workspace binding states (`bound`, `not_attached`, `source_unavailable`) with matching preview reasons and Knowledge badges. See an internal note.
- 2026-07-24: Folded into this concept doc. Corrected against the tree: Knowledge
  has three tabs with `/project/knowledge` as Memory Spaces; backup schema is now 6 (project default Workspace); `PLAYER_ONE_DB_SCHEMA_VERSION` has moved well past 12/13; the project-creation hand-off has shipped and its session assignment now uses `session_index.assignInitial`.
- 2026-07-24: Review corrections against the tree. Fold source credentials are now
  documented as vault-native (permanent native `VaultRef` only; raw keys and legacy `vault:` tokens rejected; the grant is revoked but the vault item kept on delete), superseding the retired one-use-token / private-file mechanism. `engram` is recorded as derived into Default Project only alongside `passthrough` since `dfee3d526` (2026-07-21), correcting the "derived into every project" claim and the stale 2026-07-16 live-acceptance bullet. Cross-links added to [[project-default-workspaces-and-setup]] (the default-Workspace authority, including the standalone-plus-`manage` invariant) and an internal note. The one-shot legacy-import note reworded so the deleted-agent boot repair is named as the sole later writer.

## Fold markers, memory conversion and file recall

Fold's internal no-index marker is never analyzed or embedded. Genuine short nonempty notes embed their raw content, old marker vectors are purged, and Player One's one-time repair removes a binding only on definitive source absence. Deleting a Player One memory can still leave a Fold project and remains separate cleanup work.

Memory-layout conversion changes registration/settings and Fold root before moving files, writes the newline keep marker, rescans, then moves content. Move-first ordering can be observed as deletion and temporarily empty the index. Empty directories are layout evidence only; selection counts actual inbox/library content and sends genuine dual-content cases to the supported merge flow.

Workspace-file FTS now includes bounded content while preserving no-churn base hashes. Project access still comes from mutable gateway membership and is pushed into query ranking. See an internal note and an internal note events.
