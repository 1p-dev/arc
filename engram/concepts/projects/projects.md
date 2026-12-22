---
created: 2026-07-11
updated: 2026-11-01
---

# Projects

Projects is a first-class platform primitive that groups related work. A project
groups agents, workspaces, memory systems, jobs, flows, scheduled tasks and
contact lists, and every indexed chat belongs to exactly one project. Existing
data is assigned to an immutable-id **Default** project.

Full build history: an internal note
(`projects v1 implementation`), an internal note
(live validation, scoping/tools/skill/backup), an internal note
(avatars, gateway-owned pins, canonical routes and selector polish),
an internal note (project-owned skills,
entity-route project switch) and
an internal note (chat fork project
inheritance, related-work moves). Specs: an internal plan,
an internal plan.

## Ownership: gateway `1p.db`, not the plugin

Projects is a platform primitive owned by the **gateway**, in the new
`<state>/1p.db`. `1p.db` is the default database for future Player One application
data unless a subsystem has a specific reason to stay isolated (existing stores
were not consolidated in this change).

- The plugin-owned `orchestration.db` implementation ("v1", built 2026-07-11)
  was **superseded the same day** by the gateway cutover. No data migration was
  needed (only a disposable dev entry existed), so the cutover has no dual
  read/write or plugin-schema compatibility path.
- The gateway owns the `projects`, `project_links` and `session_projects`
  tables, the Default seed, membership invariants, the `project.*` RPCs, the raw
  `projects.updated` events and the trusted `player-one/plugin-sdk/projects`
  surface.
- `session_projects` is authoritative for chat inheritance. The plugin's
  `session_index.projectId` remains only an indexed query mirror. Session
  reindex deliberately omits `projectId`, so reindexing cannot erase a chat
  assignment. See **Chat project assignment** below for the read/write rules.

## Membership model (7 entity types)

Membership covers agents, workspaces, memory systems, jobs, flows, scheduled
tasks and contact lists. Individual contacts are excluded on purpose because
their list supplies the project boundary. Identity keys: flows are
`<workspaceId>::<flowName>`, scheduled tasks use cron ids, contact lists use
list ids. Flow and cron stores reconcile discovered ids into Default without
pruning on failed or partial reads. An unlinked flow is the exception to
"Default": agents write FLOW.md with the generic workspace file tool, so a flow
has no link until it is built, and `reconcileProjectEntityIds` (called by every
view of the Flows Library through `project.entities.reconcile`) now links it to
the projects its Workspace is linked to, and to Default only when the Workspace
is in none (2026-10-14; it used to link any unlinked entity to
`DEFAULT_PROJECT_ID` permanently, so flows from a project's Workspace listed
only under Default; flows already mis-filed were not looked for). Other entity
types are unchanged and reconcile stays additive. Test:
`runtime/src/projects/store.test.ts`. See an internal note.

- **Many-to-many** for agents, workspaces, memory systems, flows, contact lists.
- **One-to-one** for jobs and scheduled tasks: exactly one project, linking to
  another atomically **moves** the entity, final removal and project deletion
  fall back to Default, and a partial unique index in `1p.db` enforces the
  rule (a migration repairs legacy duplicates before adding the index).
- Removing an entity's last link restores its Default link. Deleting a project
  preserves every entity, restores Default only for entities left without
  another project, and moves the deleted project's chats to Default in the same
  transaction.

### Entity presence and orphan cleanup

Project links live in gateway-owned `1p.db`, while several linked entities live in owner-specific stores. The gateway therefore cannot import each owner merely to validate membership. Owners register tri-state presence checks instead: `present`, `absent`, or `unknown`. Unregistered types and checks that throw return `unknown` and remain permissive, because an owner that is booting or temporarily unavailable must not make Project writes fail closed.

Only a positive `absent` result rejects a membership write (`project_entity_not_found:<type>:<id>`). It also suppresses the normal Default Project fallback during unlink, empty-set, and project-deletion paths, allowing an orphan to be removed instead of silently re-homed. A boot-time `purgeAbsentProjectEntityLinks()` sweep removes existing links only for claimed types after their owners register. Jobs and contact lists are currently claimed; flows, scheduled tasks, agents, workspaces, and memory remain unclaimed until their owners can provide authoritative checks.

Backup import takes the third answer: it drops, rather than rejects. `applyProjectGraph` runs after the entity writes on the same connection and inside the same transaction, so an entity still absent there genuinely failed to arrive; the planner only filters at plan time, so an entity planned as `create` whose write later failed still reaches this point. Throwing would abort an otherwise good restore over one stale reference, so the membership is skipped and returned in `droppedMemberships`, which `plugin/src/backup/import.ts` logs as `evt=membership-entity-missing`. A refusal is right for an operator typing a bad id and wrong for a restore: same guard, different answer per path. The compensation path, `restoreProjectsBackupState`, stays unvalidated by design -- it replays a snapshot of this instance's own prior state during error recovery, when the entity tables have just been rolled back.

Cleanup runs on every boot rather than once. Validating the write paths stops new orphans but cannot remove those already written, and a tenant rolled back to a pre-fix image can still create more before rolling forward. A one-time migration marker would tick on first boot and leave those permanent. The sweep logs `evt=orphan-membership-purge` when it removes anything, so a non-zero count after an instance's first boot is a signal that some writer is still bypassing the guard.

`reconcileProjectEntityIds` stays deliberately additive. Its callers often pass a project-scoped or otherwise partial list, so pruning against that input would delete live membership outside the current view. Full-table orphan cleanup belongs in the separate owner-backed boot sweep. The presence registry crosses the plugin SDK boundary through `resolveGlobalMap` and `Symbol.for(...)`; a module-local map can split under source/Jiti evaluation. See an internal note and an internal note.

### System agents and passthrough

- System-tagged real agents (coordinator, Flowdown compiler, Engram, and the
  canonical set) have **derived, immutable** membership in every project. The
  plugin repairs the canonical tag every boot then syncs tagged real-agent ids
  into the gateway. Direct mutation or removal of the reserved tag is rejected;
  the UI hides editing controls and shows System members as belonging to all
  projects. `main` remains ordinarily scoped.
- **Passthrough** is a deliberate exception: implicitly Default-only for runtime
  scoping, with no stored link, no project count, and absent from reconciliation
  and all project-management UI.

## RPCs, tools and skill

- `project.*` RPCs are gateway-owned. Project **reads** are explicitly
  `operator.read` in `runtime/src/gateway/method-scopes.ts`; without that
  classification plugin methods default to `operator.write` and read-only
  clients cannot load the selector.
- **Tool groups.** All active internal agents receive the basic `project-set`:
  `project_list`, `project_get`, `project_current` and `project_skills` (list
  and inspect project-owned skills). The operator/main agent also receives
  `project-admin-set`: those four plus `project_admin`, `project_membership`,
  `project_sessions` and `project_skills_admin` (`TOOLS_PROJECTS` /
  `TOOLS_PROJECT_ADMIN` in `runtime/src/agents/tools/policy/agent-tool-groups.ts`, assembled in
  `runtime/src/agents/tools/registry/toolsets.ts`). `project.pin.set` is a separate gateway RPC
  classified `operator.write`.
- **Creation inheritance.** New agents, workspaces, memory systems, jobs, flows,
  scheduled tasks and contact lists inherit the creating chat's project unless an
  explicit `project_id` (id or exact case-insensitive name) is supplied. Agent
  membership is written only **after** the atomic config write succeeds
  (otherwise a failed persist leaves an orphan project link). Scheduled-task
  creation rolls the cron entry back if project assignment fails; contact-list
  and flow creation link only after successful creation/build.
- The shipped `projects` skill explains the Player One-specific model, invariants, the
  two toolsets, safe navigation, administration and destructive-delete
  confirmation. Written from the canonical skill first-principles guidance;
  passes the skill validator. A companion `ui-projects` page-assistance skill
  (with updates to `player-one-ui`, `ui-layout`, `ui-assistant-sitemap` and
  `web-ui-pages`) describes the operator UI on the canonical routes.

## Chat project assignment

A chat's project lives in `1p.db.session_projects`. The plugin's
`session_index.projectId` is a query mirror and can be stale, so anything that
needs a chat's project must read `sessionIndexGetProjectId()`, which delegates
to the gateway's `getSessionProjectId()`, and must not trust
`sessionIndexGet(key).projectId`. Since the 07-20/07-22 chat-catalogue
migration that mirror is the chat-catalogue `session_index` row **inside the
gateway `1p.db`**, not a plugin database: `runtime/src/chat-catalog/session-index.ts`
reaches it through `getChatCatalogDb()` (`runtime/src/chat-catalog/store.ts`,
which returns `getPlayerOneDb()`). 1p.db additionally carries triggers
(`trg_session_projects_index_insert|update|delete` and
`trg_session_index_project_insert`, `runtime/src/player-one-db/schema.ts`) that
realign `session_index.projectId` from the authoritative `session_projects`. The
old `jobs/orchestration.db` copy (`runtime/src/player-one-db/orchestration-schema.ts`) is the retired
pre-catalogue mirror only: nothing reads it since the chat-trash migration was
deleted on 2026-08-28, and
`runtime/src/agents/tools/sessions/session-index-repair.ts` never reads or writes it.
Writes go through `sessionIndexSetProjectId()` / `sessionIndexSetProjectIds()`
in `runtime/src/chat-catalog/session-index.ts`: the authoritative `session_projects` write
happens first, then the `session_index` mirror row and any matching
`trash_index` row are updated in one `BEGIN IMMEDIATE` transaction, and a failed
mirror transaction rolls the authoritative assignment back to each session's
previous project. Because the authoritative table and the mirror now share one
`1p.db` file, this is a two-table write within one file, so that rollback
guards a row-level mirror failure, not cross-database divergence.

### Fork inheritance

`chat.fork` copied the coherent transcript, created the per-agent SessionStore
entry and inserted the `session_index` row, but never wrote the fork's project
to `session_projects`. `sessionIndexOnStart()` takes no project and infers no
inheritance, so every forked chat stayed on Default Project. Fixed 2026-07-17 in
`plugin/src/rpc/chat.ts`: after `sessionIndexOnStart()` / `sessionIndexOnFork()`
it reads `sessionIndexGetProjectId(sourceSessionKey)` and then calls
`sessionIndexSetProjectId(newSessionKey, sourceProjectId)`, and carries
`projectId` in both the `fork` `session_index.updated` event and the RPC success
payload.

- The fork deliberately does **not** use `changeSessionProject()`
  (`runtime/src/sessions/session-project-change.ts`). It is born inside the source scope,
  so it must not receive the project-move system notice or have inherited
  session skill state cleared as if an existing chat had crossed projects.
- The UI still sends only `sourceSessionKey` and an optional transcript cut-off.
  That is intentional: source membership is server authority, and a
  client-supplied project could be stale or forged.
- `tests/unit/chat-fork-project.test.ts` drives the registered handler against
  real temporary Player One and orchestration databases, mocking only the transcript
  and SessionStore boundaries. It assigns the source chat to a non-default
  project, deliberately corrupts the orchestration mirror back to Default, then
  asserts the fork returns and stores the authoritative id in both stores,
  appears in the destination project list and not Default, and emits the
  inherited id on its fork event.
- The live report came from an older `.74` deployment, but the same gap was
  still present in source, so this was not only deployment lag. Deployments
  older than this build keep the defect.
- `chat.fork` is not the only project-inheritance path. Server-spawned children
  inherit through `inheritSessionProjectId()` (`runtime/src/projects/store.ts`),
  used by subagent spawn (`runtime/src/agents/subagent-spawn.ts`) and team-chat
  threads (`runtime/src/agents/team-chat/runtime-thread.ts`, wired via
  `runtime.ts` deps); it copies the source's authoritative project via
  `getSessionProjectId()`, which short-circuits Engram session keys to Default.
  Added 2026-07-20 in `aeb2194fa` (#186).

**UI hardening still open.** All three fork entry points continue the returned
session and navigate to its chat route without reconciling `ProjectContext` from
the returned `projectId`; the UI `ForkResult` in
`ui/src/contexts/SessionContext.tsx` still carries only `sessionKey`, `title`
and `messagesCopied`. This is harmless on the normal path, because the source
project is already selected and backend membership is now correct, but a stale
or deep-linked selector can stay visually scoped to another project after a
successful fork. If that becomes visible, widen `ForkResult` with `projectId`
and use the existing project-aware navigation helper `useProjectAwareNavigate`
(`ui/src/hooks/useProjectAwareNavigate.ts`, alongside
`useSelectProjectForNavigation`) in the chat header, sidebar and message-level
fork handlers, keeping assignment server-side.

### Moving a chat: review the conversation worktree

A chat moves to a project with its team (operator, 2026-09-23: "when moving a chat to a project all the helper chats and the lead chat should move together"). `changeSessionProjects` (`runtime/src/sessions/session-project-change.ts`) is the one move path, behind `session_index.setProject`, `session_index.setProjects`, `project_current` and `project_sessions`; it asks `sessionIndexSetProjectIds(..., { withTeams: true })` to expand the named chats with `sessionIndexTeamKeys` (`runtime/src/chat-catalog/session-index.ts`): one point read for each chat's `rootKey`, then one range read per root on `idx_session_index_root_depth_recency`, plus the root row itself (a pre-lineage root has `rootKey` NULL). The whole team is one assignment, so a failure moves none of it, and every moved chat gets the transcript notice, the skill-state clear and the `session_index.updated` `project` event a single moved chat gets. Trashed team rows stay put (a restore stamps the trash row's project) and an engram helper stays on the default project rather than refusing the move. Initial stamps, forks and restores (`assignInitialSessionProject`, `chat.fork`, `restoreChatSession`) do not expand. Before this a helper could sit in another project than its lead (spawned before the lead moved, or moved on its own); nothing relied on it. Tests: `runtime/src/sessions/session-project-change.team.test.ts`.

`project_sessions` inspects or assigns batches of existing chats by exact session key, supports `dry_run` before a large move, and returns every previous assignment so a batch can be reversed. Beyond the team, which its dry run lists with `withTeam: true`, it moves only the keys supplied and never discovers or cascades related work. The shipped `projects` skill therefore frames a chat move as a review of that conversation's worktree: inspect descendant subagent chats, associated jobs or runs, and durable resources created or used for the work; reassign single-project jobs and scheduled tasks separately through `project_membership`; and list shared agents, Memory Spaces, Workspaces, flows and contact lists separately, because a reference alone does not prove ownership. `tests/unit/projects-skill.test.ts` pins that guidance against the skill text.

## Project-owned skills

Projects can own reusable skill bundles. A project skill belongs to one project
and is selected by the **authoritative** project of the current chat, job,
scheduled task or flow run, not the browser's selected project and not a
membership. Project scope has the **highest ordinary skill precedence**,
including over an agent workspace, but cannot replace protected `nano-*` or
sandbox boundary skills. Sandboxed and passthrough agents receive no project
skills. Project-specific process, terminology, business rules and knowledge
belong in the project library; an agent's generally reusable craft stays in its
workspace, and shared scope is reserved for behaviour that applies to every agent
and project.

- **Storage** lives under the gateway state directory keyed by immutable project
  id: `projects/<projectId>/skills/<name>/...` (searchable, force-loadable,
  hintable), `projects/<projectId>/skill-data/<name>/...` (routed children,
  exact-name loadable, absent from search) and
  `projects/<projectId>/skills-config.json` (visibility). Project skill notes
  live only in the owning bundle's `NOTES.md`; same-named agent or shared notes
  are not overlaid when a project copy wins.
- The **gateway** owns validation, containment, bundle limits, security
  scanning, atomic create/update/copy/move/trash/restore/delete, visibility
  config, auditing and project change events. Direct project deletion refuses
  while any project skill content remains, so the delete-project workflow must
  resolve skills explicitly.
- The **plugin** uses one project-aware resolution context across exact loading,
  search, force loading, hints, prompt injection, native gateway skill
  snapshots, status and slash commands. The current session or run is
  authoritative. Project skills are never added to the process-wide skill index.
  Explicit search reads only the active project's small `SKILL.md` manifests,
  includes descriptions and tags, and suppresses same-named lower-scope FTS hits,
  so `context_search`, `skills_search` and `skills.search` share project
  precedence while routed children stay exact-name only. Agent tools, RPC search,
  preview lists and native status expose logical project ownership metadata, not
  absolute storage paths; existing non-project path fields stay compatible.
- **Moving a chat between projects** clears `loadedSkills` and `skillsSnapshot`,
  then appends a durable, model-forwarded system notice (no turn started)
  explaining that the base prompt and skills now come from the destination
  project and that task-specific skills may need reloading. All reassignment
  paths use the central change operation. A **fork** is not a move: it inherits
  the source project directly and skips that operation (see Chat project
  assignment above).
- **Flow runs** persist their triggering project and child runs inherit it. A
  live multi-linked flow without explicit context is an error. Flowdown
  acceptance smoke stays project-independent on Default Project, because it runs
  before flow membership is linked and must not become ambiguous when rebuilding
  an already shared flow. Flowdown lint resolves the agent tool's live session
  project while the UI sends an explicit selected project; its catalogue includes
  searchable and routed project skills and excludes other projects' skills.
- **Tools:** `project_skills` (in `project-set`) lists and inspects; agents with
  `project-admin-set` manage via `project_skills_admin`. Neither exposes
  filesystem paths.
- **UI:** Project Manage has a lazy `/project/manage/skills` library reusing the
  established skill list/preview patterns (metadata-only, paged; bundle files
  load only on preview). Agent Skills status shows project ownership and routes
  project-owned edits back to Project Manage. The global `/skills` page stays the
  shared/system catalogue.
- **Memory:** `save_memory` routes project-owned skill notes through the project
  lifecycle append operation, sharing its locking, atomic replacement, audit and
  update event. Lower-scope skills keep their existing notes without project
  overlays.

Committed as one 119-file scope while concurrent model, image-generation,
dashboard and sidebar work stayed untouched. The secret scanner flagged local
variable names ending in `Tokens` as credential assignments; renaming to
`leftTerms` / `rightTerms` cleared the commit guard without bypass. Two-project
live acceptance (colliding skill names, chat reassignment, restart persistence,
Flowdown lint/run context, backup restore) remains the final pre-deployment
check.

## Avatars and hosted assets

Each project carries a small **discriminated avatar reference** in `1p.db`:
regular fallback, generated initials, named icon, or hosted image revision.
Schema **v5** adds `avatar_kind` and `avatar_value`; migration converts any
short-lived legacy `projects.icon` value to `lucide:<name>`. The reference
travels through project CRUD, the plugin SDK, graph import/export and logical
backup/restore. Missing, legacy or invalid values fall back to the regular icon.

- **Manage page** shows a large avatar control with four choices: upload and crop
  a business logo/image, search a broad Iconify catalogue (MDI, Phosphor,
  Tabler), generate deterministic initials, or use the regular icon. A curated
  Lucide starter grid works offline. Name, description and avatar editors appear
  only on Manage.
- **Uploaded bytes never enter** `1p.db`, project-list payloads or routine
  WebSocket traffic. The crop dialog produces a WebP `Blob`; the browser sends it
  once via authenticated HTTP `PUT` to the existing
  `/__avatars__/projects/<projectId>.webp` asset route, then lazy-loads it with a
  normal `<img>` URL whose small revision is a cache-buster (responses are
  immutable-cacheable). Iconify is queried only while the picker is open;
  selected SVGs are sanitised, cached locally and served under
  `/__avatars__/project-icons/...`, so normal rendering makes no third-party
  request.
- **CORS:** cross-origin project assets use the `/__avatars__` prefix, which
  matters in local dev where the Vite UI and gateway differ in origin. CSS masks
  need an `Access-Control-Allow-Origin` response even on a `200` SVG, and a WebP
  `PUT` with `Authorization` + `Content-Type` needs an `OPTIONS` preflight, so
  the project-asset handler adds CORS headers to every success and error response
  and answers preflight itself. No proxy, ingress or k8s route was added.
- **Backup:** project-aware archives include an uploaded image at
  `projects/<sourceId>/avatar.webp` with byte-count and SHA-256 metadata. Import
  validates containment, presence, size and checksum before applying, installs
  the file for a newly created mapped project, and registers filesystem rollback
  if later apply work fails.
- **Agent surface is intentionally partial.** `project_admin` exposes regular,
  initials and named-icon references through `avatar_kind` / `avatar_value` (a
  known `lucide:`, `mdi:`, `ph:` or `tabler:` icon). Iconify catalogue search and
  binary image upload remain UI-only.

## Pins

Pins are **gateway-owned**, not browser-local. Local-storage pins survived in one
browser but did not follow the operator across browsers, did not converge between
open clients and were absent from backup/restore. Pin state now belongs to the
project record.

- Player One schema **v7** adds `projects.is_pinned` (default false). The project store
  exposes point operations to set a pin and list pinned ids; setting the existing
  value stays successful and creates no divergent state.
- `project.list` returns the authoritative pinned ids with the project page.
  `project.pin.set` is idempotent and classified `operator.write`. The plugin SDK
  declaration mirrors the existing list/backup/update-event shapes (a type
  boundary only, no plugin-owned implementation).
- `projects.updated` with action `pin_set` carries the change to every connected
  browser without a full refetch. `ProjectContext` owns the authoritative pin set
  and applies **optimistic writes with rollback**; the project monitor patches
  `pin_set` events into its current snapshot so other tabs and browsers converge
  immediately. The legacy local-storage pin hook and its ordering authority were
  removed and ordering moved to a source-neutral helper.
- Pinned projects still sort before unpinned, with recent-usage ordering inside
  each group. Pin support is **capability-gated**; an older gateway hides pin
  controls rather than keeping a second browser-local source of truth. Cross-
  browser convergence depends on the raw `projects.updated` subscription staying
  active.
- **Backup:** project backups include an optional `pinned` field; restore accepts
  older backups lacking it and preserves pins in new ones.

## UI scoping

- `ProjectProvider` owns a tri-state scope: one concrete project, **All projects**, or unresolved while capability and project data load. It persists an explicit All-projects sentinel alongside the last valid concrete project; first use still selects Default Project, and leaving global scope restores the last concrete selection.
- The selector lives in the **global header** and is the only ongoing project-scope control. **All projects** is its first option but not its default. Legacy `scope=all` links and exact Active-agents project routes seed the context on a new route intent; they do not remain a second source of truth.
- Project-aware reads across Agents, Workspaces, Memories, Jobs, Flows, Scheduled Tasks, Contacts, Trash, raw sessions, sidebar chats, Search, Activity and dashboard resources consume the same context. Unresolved scope sends no scoped request and paints no retained rows; request and cache keys reject late results from an older scope. Membership hooks still fail open after a settled transient membership error, rather than presenting an empty application.
- In **All projects**, sidebar chats are global while agent and unread filters remain independent. The existing flat **Pinned → Folders → Recent** layout remains: global pins use the normal pinned area, every active project's folder tree is combined in the normal Folders area without project sections, and each chat appears once. Composite `{ projectId, folderId }` identities keep project-local folder IDs collision-safe, preserve bounded independent paging and route safe mutations to the owning project; ownerless and cross-project folder moves remain unavailable. The All-projects agent choice and global folder display preferences persist separately from each concrete project's choices. Projects-disabled gateways retain the legacy global chat list with one concrete/default folder organisation.
- Creation and other writes that need an implicit current-project target require `requireProjectId()` and are disabled while scope is All or unresolved. Create controls explain **Choose a project to create one**; other guarded writes explain **Pick a single project first**. Mutations whose selected target already identifies its scope, such as stopping an active run or restoring a Trash row, remain available. **Project** navigation is hidden in global scope. The sidebar's **New chat** stays and opens `/new-chat` (`ui/src/pages/NewChatProject.tsx`, Frank 2026-11-16), a page listing the projects through `ProjectPickerPanel`'s `page` layout: choosing one calls `setSelectedProjectId` and navigates to `/` in the same event, so the blank-chat rule below finds the chosen project and keeps it. A blank or start-chat route restores the last valid concrete project (or Default Project), while an existing session-shaped chat remains reachable and preserves global scope.
- The Projects route is lazy (own build chunk). Gateways whose handshake does not advertise `project.list` keep the previous unscoped global UI with no All-projects chrome (capability gate).
- Membership is editable from the entity itself through one shared `EntityProjectsTab` component (agent/workspace/memory/job detail; flow rows, scheduled-task edit sheets, contact-list detail). Agents, shared Memory Spaces and standalone Workspaces read their effective and locked assignments through `context_connections.entity_projects`; Memory and Workspace writes use the context policy service rather than generic Project links. Owner-managed resources show one explanation instead of disabled rows. Other many-to-many entities use checkboxes; jobs and scheduled tasks use single-choice radios, and the central Project page frames the action as a move. An operational entity's sole Default assignment cannot be unchecked until another project is selected, while a shared context resource may have no direct Project links.

### Canonical routes

The canonical route family has six top-level tabs: `/project` (Overview), `/project/agents` (Agents), `/project/automations` (Jobs, with routed Flow and Scheduled Task sub-tabs), `/project/manage` (Resources), `/project/knowledge` (Memory Spaces, with routed Workspace and Fold Source sub-tabs), and `/project/advanced` (Advanced). The old `/projects/*`, `/project/edit*`, `/project/manage/job|flow|scheduled_task`, and `/project/knowledge/memory-spaces` URLs are redirect-only compatibility paths. `ui/src/lib/project-routes.ts` owns the route constants and entity paths; `ui/src/pages/projects/ProjectDashboard.tsx` resolves the six tabs, their sub-routes and legacy redirects.

### Selector polish

`ui/src/components/ProjectSelector.tsx` owns list ordering, search, infinite loading, pinning, row actions, highlight state, mobile layout and the scroll shadow. The selector **is** the project list: the selected project shows in the trigger and is omitted from the opened list. Remaining rows order pinned first then recent, with a small spacer between the groups and subtle inset dashed dividers. Each row has a pencil (selects the row then opens `/project`) and a pin action, visible on hover/keyboard focus on desktop and always on mobile. The footer provides quick actions for the current Project and Project creation. A soft full-width shadow fades in below the search header once the list is scrolled.

- `cmdk` treats an empty controlled value as permission to select the first item;
  pass a stable unmatched sentinel when no row is highlighted so the first
  project is not auto-selected on open.
- `cmdk` retains the last pointer-highlighted item; clear the controlled
  highlight when the pointer leaves a row, when the search field is focused, when
  the footer is entered and when the picker closes.
- Do not force `scrollTop` while resetting the search shadow: infinite-scroll
  tests can define geometry properties read-only. Reset the React shadow state
  and let real scroll events reflect position.
- Mobile reuses the same selector inline in the mobile menu; when expanded the
  trigger and list form one full-width container (only outer corners rounded). It
  needs an explicit navigation callback from
  `ui/src/components/mobile/MobileMenuSheet.tsx`, because closing only the
  selector's internal state leaves the outer menu open after selecting or
  managing a project.

The avatar is a **separate Dashboard link** beside the selector. Uploaded images
and initials render as clean 40 px avatars with no container; named and default
icons render as a smaller glyph in a rounded box sharing the name control's dark
background and white foreground. Only the dark, truncating name-and-chevron
button opens the picker, at the indicator control height and as the fit-content
popover anchor, so the nub centres on the dark title box. During project
hydration the whole control stays absent (rather than flashing Default Project)
then fades in over 200 ms once the persisted selection resolves, with animation
disabled for reduced motion. Opening the picker or any header indicator popover
renders one shared, mildly dark scrim below the top bar, dismissed by each menu's
existing outside-click handling.

### Project switch from an entity route

Selecting another project from the header while viewing an entity that may not
belong to the destination navigates to that project's **dashboard**, so a chat,
job, agent, workspace, scheduled task, flow run or Memory Space detail page never
stays open under the wrong project context. Collection and global pages stay put
and refresh for the new project. The route classifier preserves new-chat routes
(`/chat`, `/chat/<agent-id>`); only persisted session paths count as
project-bound chat items. Explicit row actions keep their intent, so managing
another project still opens that project's Manage page. The entity-route matrix
is centralised in `ui/src/lib/project-routes.ts` and covered by pure route tests
and a ProjectSelector navigation test.

## Agent-side search scoping

`context_search` derives the current chat's project and scopes entity-backed
results: jobs, tasks, workspaces, agents, sessions, authored flows, runtime
workspaces, runtime triggers and live-agent suggestions respect membership.
Global catalogues and explicitly selected Fold sources remain global; skills stay
unscoped, except that project-owned skills follow project precedence (see
Project-owned skills above).

## Backup

The first Projects backup used a **logical snapshot** of the Projects-owned
`1p.db` tables (not a database-file replace, which would overwrite unrelated
tables), restored in one SQLite transaction with full rollback on failure and
skip-existing by default. This was later treated as transitional: the finished
model makes the existing resource exporters project-aware. See
an internal note for the import/export V2 project-scope design.

Backup now also carries the newer project state: an optional `pinned` field
(restore tolerates older backups without it), uploaded avatar images at
`projects/<sourceId>/avatar.webp` with byte-count and SHA-256 metadata, and, at
backup schema **v3**, `projectSkill` entities holding the complete skill
directory and visibility (v1 and v2 still read). Skill and avatar restore only
after source-to-target project mapping and use the gateway lifecycle methods.
Selective Memory Space exports include a project-owned writer skill from each
selected linked project where it resolves; import planning blocks two same-named
source skills converging on one target project, and apply rollback covers newly
created projects and earlier skill writes.

## Test-harness gotcha

A real agent turn can emit an **initial lifecycle completion** after
`skills_load`/`tools_load`, then continue with the requested tool calls. An agent
test that asserts on only the first `TraceCollector.waitForCompletion()` result
finishes too early. The Projects agent test waits for the continuation tool calls
to appear in the collected trace before asserting completion and tool use.

## Parents (the project tree)

Built 2026-11-01 (plan of record an internal plan; commits `906c0f2668`, `4ab27a485f`, `a65bd905b5`, `dacce228ac`). A project has at most one parent (`projects.parent_id`), and a tree is at most three levels deep (`PROJECT_MAX_DEPTH = 3`, `runtime/src/projects/types.ts`; the UI reads `maxProjectDepth` from `project.list`). Default Project can neither have a parent nor be one, because every unfiled, Engram and missing-row session resolves to it. The project list stays one list; the hierarchy is the parent pointer and nothing else.

Moving a project moves its subtree and touches no file, chat, membership or instruction. The store refuses a cycle or self-parenting (`project_parent_cycle`), Default Project in the tree (`project_parent_default_project`) and a move past the depth limit (`project_parent_too_deep`, checked as the new parent's depth + 1 + the moved subtree's height). Deleting a project with children is refused (`project_has_children`, naming them) before its instruction file is touched. Refusals are `ProjectRefusal`s in `runtime/src/projects/project-refusal.ts`: the `Error` message is the bare code and a sentence rides alongside for the RPC and `project_admin`. `runtime/src/projects/ancestry.ts` is the only reader and writer of `parent_id`, caches nothing and walks with a bound and a visited set (no recursive CTE: `UNION` with a depth column is not cycle-safe); `ancestry.one-owner.test.ts` pins it.

Knowledge passes down, never up or sideways: a project gets the shared Memory Spaces, standalone Workspaces and standalone Fold sources its parent and grandparent connect, live and never copied into its own rows. Each level has a per-item "Pass on to sub-projects" switch (on by default, except the level's own default Workspace, which stays off until the operator switches it on: operator ruling 2026-11-01), and a sub-project has its own per-item setting (follow the level above, `use`, or `none`), never higher than the level above. `eff(P, i) = max(direct(P, i), inherited(P, i))`; `inherited` is `none` unless the parent passes the item on, else the lower of the parent's effective access and P's own setting. Exceptions only are stored in `project_knowledge_settings`. The details, readers and search order are in [[project-knowledge-and-context-access]] and `docs/technical/subsystems/projects.md`.

Operator rulings that shape it (2026-10-31 and 2026-11-01): parents are for tidiness, not confidentiality, so inherited access behaves exactly like a direct connection for ordinary local agents and no copy, skill or doc may describe a parent, pass-on or removal as keeping information private or separate; the sandbox and imported-agent clamps stay and a job's base-path grant never widens to ancestors. Instructions, project skills, agents, chats, jobs, scheduled tasks, flows, contact lists, the Vault, browser profiles and the default Workspace do not inherit, and selecting a parent does not roll up its children's work. The UI draws the tree in every project picker from `ui/src/lib/project-tree.ts` (the only UI reader of `parentId`); the Knowledge page shows inherited rows with a "From <Project>" chip, never the "Inherited" badge, which means Global.

Known gap from R1: an import creates a project only when something is restored into it, so a parent project with nothing of its own in an archive is not created and its child lands top level (logged as `project-parent-dropped`). Research and the superseded "include" design: an internal note until inbox processing files it.

## Related

- an internal note -- project-scoped export/import V2
- [[session-index]] -- `session_index.projectId` query mirror
- an internal note, an internal note

## History

- 2026-07-11: Plugin-owned v1 built (`orchestration.db`), then superseded the
  same day by the gateway `1p.db` cutover; membership extended to 7 entity
  types; System-agent derived membership and jobs/tasks single-project rules.
- 2026-07-12: Activity/dashboard scoping, `context_search` scoping, `project-set`
  / `project-admin-set` tool groups, shipped `projects` skill, logical backup;
  live-validated on the dev-host development host.
- 2026-07-13: Project avatars (schema v5 `avatar_kind`/`avatar_value`, hosted
  `/__avatars__` WebP + Iconify picker, CORS for local dev); gateway-owned pins
  (schema v7 `is_pinned`, `project.pin.set`, `pin_set` events, optimistic
  rollback); canonical `/project` route family with `/projects/*` redirects and
  selector polish; selector moved to the global header with a separate Dashboard
  avatar link. See an internal note.
- 2026-07-14: Project-owned skills across runtime, search, backup (schema v3
  `projectSkill`) and a lazy `/project/manage/skills` library, with
  `project_skills` / `project_skills_admin` tools and `save_memory` note routing;
  project switch from an entity route redirects to the destination dashboard. See
  an internal note.
- 2026-07-17: `chat.fork` now inherits the source chat's authoritative project
  (`sessionIndexGetProjectId` then `sessionIndexSetProjectId`, `projectId` on the
  fork event and RPC payload) instead of leaving forks on Default Project;
  regression pinned by `tests/unit/chat-fork-project.test.ts`. The `projects`
  skill gained the conversation-worktree review for chat moves, and the UI
  `ForkResult` reconciliation was deliberately left open. See
  an internal note.
- 2026-07-24: Corrected the storage location of the `session_index` mirror in
  **Chat project assignment**. The 07-17 note placed it in
  `jobs/orchestration.db`, which was true then; the 07-20/07-22 chat-catalogue
  migration moved the plugin's `session_index` / `trash_index` rows into the
  gateway `1p.db` (reached via `getChatCatalogDb()`), so the rollback now
  guards a same-file two-table write, not cross-database divergence, and
  `orchestration.db` retains only the retired pre-catalogue copy. Named the
  `useProjectAwareNavigate` helper for the open UI fork reconciliation, and
  pointed to the newer `inheritSessionProjectId()` spawn/team-chat inheritance
  path (`aeb2194fa`, #186).
- 2026-08-16: Added owner-backed tri-state entity presence, write-time absent
  rejection, Default-fallback suppression for absent entities, and a separate
  full-table orphan sweep. Additive partial-list reconciliation remains
  non-pruning.
- 2026-11-01: Project parents: one parent, three levels, knowledge passed down with per-item pass-on and child settings (see **Parents (the project tree)**).

## Operations-page scope

Operations pages follow the persisted global Project selector. A concrete project narrows lists, counts, histories, empty states and nested panels; **All projects** broadens them to the instance. Page-local project switches and bespoke Trash/raw-session scope controls are gone. Legacy `scope=all` links remain reloadable seeds into the global choice, while the URL no longer owns scope. Projects-disabled gateways preserve the legacy global view without All-projects chrome.

The page hierarchy remains submenu and actions first, then PageHeader, filters and content. Agents cards and tag counts use the same authority. Flow Library and Runs follow it, while Flow Providers and Configs and the global top-bar counters remain deliberately instance-wide. Project-owned creation does not inherit an invisible last project in global mode; it stays disabled until the operator chooses one.

## Membership, re-home and chat scope corrections

Every entity type must be claimed by its owning subsystem in the tri-state presence registry. Agents use the composed registration authority; scheduled tasks query the loaded cron service through a getter; flows assert only the Workspace portion they can know certainly. Empty or unavailable owner state remains `unknown`, never positive absence, and boot purging skips derived/primary agents.

Re-homing after Project deletion, last unlink or an empty set preserves the removed resource's access policy; collapsing several links keeps the strongest prior access without promoting a newly named Project. Existing `use`-only rows are candidates, not automatically broken shares, so `context_connections(action=unmanaged)` reports and filters but never repairs without an operator decision.

Opening an existing chat adopts its recorded Project once and does not override a later operator switch. Chats search treats Project and agent as independent axes and filters by the chat's own link. Out-of-band HTTP turns do not inherit an agent's Project: assign the session over the WebSocket RPC before its first turn or use the started-session change path afterwards. See an internal note events.

## Chat project routing, as checked in October 2026

- **Adoption and stamping.** A chat opened by link, search or Back adopts its recorded Project within about 100 to 130 ms (`ui/src/hooks/useAdoptChatProject.ts`, called from `ui/src/pages/Index.tsx`), and a manual switch while reading sticks. A new chat is stamped by `stampNewChatProject` (`ui/src/components/assistant-ui/AgentRuntimeProvider.tsx`) through `session_index.setProject` (the move path), fire-and-forget and skipped for Default Project. It is sent in the same millisecond as the first `agent` request and won every time, by 0 to 5 ms. If it ever lost, the move path would add a "moved from project" notice to a brand-new chat; `session_index.assignInitial` is the stamp made for that moment.
- **The search trap that is by design.** "Search all chats" opens `/search?scope=sessions`, which is scoped to the selected Project, so from project B it cannot find a chat in A. The only way is "Search all projects", which switches the saved header scope to All projects, and that button appears only when B has no match at all. Under All projects an opened chat deliberately does not adopt its Project (`useAdoptChatProject` returns early), so the header stays on All projects and New chat is hidden; a new chat started afterwards lands in the last concrete Project picked, which the header does show. The consequence is that the search-path half of the original #317 fix (8c5d9e419) is unreachable for a chat in another project. Changing it touches the locked decisions of an internal plan, so it is an operator decision, not a bug fix.
- **A failed first `project.list` is retried.** It was not: the scope stayed unresolved, `ProjectScopeRouteGuard` rendered nothing and the header selector was absent until the socket reconnected. `ProjectsMonitor` (`ui/src/monitors/projects.ts`) now retries a failed first load after 1, 2, 5 and 10 seconds and then every 30; a failed refresh keeps the list it has (`ui/src/test/projects-monitor.test.ts`).
- **Sidebar fixes in 0.3.257:** #761 (All projects pins stale), #766 (pin reversal after search), #779 (chats vanish from nested folders); moving a chat moves its team from 0.3.257 (`8784cb8f7`).
- **Channel chats follow the binding's Project.** The #435 stamp lived only in `recordInboundSession`, which several channels never call: email (straight to `dispatchReplyFromConfig`), WhatsApp and Google Chat (`recordSessionMetaFromInbound`), Mattermost, Feishu, Synology Chat and Tlon, so their chats ignored a binding's `projectId`. The stamp is now `channels/inbound-session-project.ts` (`b02646387`), called from `recordInboundSession` and from `dispatchReplyFromConfig` after the unclaimed-message drop, never for a web chat turn. It reads the binding before `1p.db`, so a message with no project binding does no database read, and every buffered dispatcher reaches `dispatchReplyFromConfig`. Verified live with email: the owner chat and the `unverified:` chat both land in the bound Project.
- **`project.delete` keeps the home Workspace, deliberately.** `deleteProject` re-homes every surviving member into Default Project, and the delete-project skill (step 5) makes deleting the default Workspace a separate confirmed step after the container is deleted. The design dates from `e97a6eeed` (2026-07-18): the home can hold the operator's files, and a project's default can be a pre-existing Workspace the operator chose, so removing it with the container would orphan files and defeat the skill's migrate and preserve outcomes. A leftover home record after delete is therefore expected; see [[project-default-workspaces-and-setup]].

Evidence: an internal note, an internal note.
