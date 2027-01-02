# Projects

This page explains how [Projects](https://docs.1p.dev/parts/projects/) works.

A project is Player One's context boundary for one initiative. It groups chats and durable entities so that lists, search, prompt assembly and skill resolution show one body of work rather than everything on the installation. Projects belong to the runtime, and every installation has at least one.

## The project record

Project state lives in `1p.db`, the runtime's SQLite database in the resolved state directory. The tables are defined in `runtime/src/player-one-db/schema.ts`.

| Table | Holds |
|---|---|
| `projects` | id, name, description, avatar reference, pin flag, `default_workspace_id`, `parent_id`, timestamps |
| `project_links` | membership: one row per project and entity, with an `access` column checked to `use` or `manage` |
| `session_projects` | the authoritative chat-to-project assignment |
| `global_links` | explicit installation-wide access, for `workspace` and `memory` only |
| `fold_sources`, `project_fold_sources` | manually added search sources and their per-project priority |
| `project_knowledge_settings` | per project and knowledge item, only where it differs from the defaults: the pass-on switch and the project's own setting for an item it gets from above |

A further table, `project_browser_profiles`, records the managed-browser profiles a project may drive.

Ids are UUIDs and never change, so renaming a project moves nothing on disk. The Default Project's id is the all-zero UUID and its name is `Default Project` (`DEFAULT_PROJECT_ID` and `DEFAULT_PROJECT_NAME` in `runtime/src/projects/types.ts`). Everything unfiled belongs to it, and it is where every resolution that fails closed lands.

The store is `runtime/src/projects/store.ts`; the wire surface is the `project.*` methods in `runtime/src/gateway/server-methods/projects.ts`. `runtime/src/gateway/method-scopes.ts` classifies `project.list` and `project.get` as reads, so a read-only client can load the selector; every mutation is a write.

## What a project owns

`PROJECT_ENTITY_TYPES` names the eight things membership covers: `agent`, `workspace`, `memory`, `job`, `flow`, `scheduled_task`, `contact_list` and `team`. Individual contacts are excluded because the list already carries the boundary. A flow's entity id is `<workspaceId>::<flowName>`. A team is a group of agents with roles ([Teams](teams.md)); its presence check is registered by `runtime/src/teams/project-links.ts`, and backups do not carry its links in this version ([Teams, Backups](teams.md#backups)).

Most types are many-to-many. Jobs and scheduled tasks are not: `SINGLE_PROJECT_ENTITY_TYPES` holds them to one project each, enforced by a partial unique index on `project_links`, so adding one elsewhere is a move. Removing an entity's last link restores its Default Project link, and deleting a project keeps every entity, re-homing only those left with no other project and moving that project's chats to Default Project in the same transaction.

Agent membership has fixed points. `main` is a required immutable member of every project, and System-tagged agents are derived members that membership calls cannot change, except that `engram` and `passthrough` are derived into Default Project alone. The ordinary `general` agent is seeded into each project once and stays removable, and so are the seeded harness agents `claude` and `codex` (21 November 2026): a new project starts with the ones the instance has (`createProject`, through `agents/agent-harness/seeded-here.ts`, so an ordinary agent holding one of the ids is not added), each joins every project when first seeded (`agents/agent-harness/projects.ts`), and those seeded before that build joined every project once (`migrations/2026-11-21-seeded-harness-agents-in-projects.ts`). Their links are ordinary `use` membership; a project-wide or all-agents Vault grant still never reaches a harness agent, and where membership alone lets an ordinary agent change a project (`context_connections`, and a shared Fold source through `fold_sources`), a harness agent needs a `manage` link to the project (`agents/harness-permissions/projects.ts`, asked by both services). Membership does give a harness agent the project's shared Workspaces and Memory Spaces, through Arc's MCP tools, which enforce their access (22 November 2026). A known limit: on Arc's own installation no sandbox runs, so a harness's own shell can reach the folders inside the container directly. Because linked entities live in stores the projects module does not import, owners register tri-state presence checks: only a positive `absent` rejects a membership write, and a booting owner answers `unknown`.

## Parents

A project can have one parent, recorded as `projects.parent_id`, and a tree is at most `PROJECT_MAX_DEPTH = 3` levels deep (`runtime/src/projects/types.ts`; `project.list` sends it as `maxProjectDepth`). `runtime/src/projects/ancestry.ts` is the only module that reads or writes the pointer. It caches nothing, and every walk is bounded with a visited set, so a corrupted cyclic chain still terminates. The pure rules live in `runtime/src/projects/project-forest.ts`.

Changing a parent moves the whole subtree and touches no file, chat or membership, because project content is keyed by the immutable id. The store refuses, with the codes in `runtime/src/projects/project-refusal.ts`, a parent that is the project or one of its descendants (`project_parent_cycle`), Default Project as a parent or a child (`project_parent_default_project`), and a move that would make the tree deeper than three (`project_parent_too_deep`): the new parent's depth, plus one, plus the height of the moved subtree. Deleting a project that has children is refused with `project_has_children`, before its instruction file is touched. `project.create`, `project.setup.create` and `project.update` take `parentId`; `project.get` returns `ancestors` and `children`; the `project_admin` tool takes `parent`. Both backup formats and Move by code carry the parent and insert parents first; a parent an archive does not carry, or one the target's tree refuses, leaves the project top level and is logged.

The project list stays one list. The UI draws it as a tree in every picker from `ui/src/lib/project-tree.ts`, the only UI module that reads `parentId`. Selecting a parent does not roll up its children's chats, jobs or runs.

## Scope in the browser

`ProjectProvider` (`ui/src/contexts/ProjectContext.tsx`) owns one scope for the whole application, typed in `ui/src/lib/project-scope.ts` as a concrete project, `allProjects`, or `unresolved` while the handshake and project list load. It persists the scope and the last concrete project separately, so leaving global scope restores the previous selection.

The selector in the global header is the only ongoing scope control. All projects is its first option but never the default: first use selects Default Project. Legacy `?scope=all` links seed the context once on arrival rather than becoming a second source of truth.

Three rules follow from the tri-state:

1. Unresolved scope sends no scoped request and paints no retained rows; request keys reject late results from an earlier scope.
2. Writes needing an implicit current project call `requireProjectId()`, which returns `null` in All projects, so create controls disable themselves rather than guessing.
3. Switching project on an entity detail page navigates to the Dashboard (`/dashboard`), since that record may not exist in the destination; collection pages refresh in place. `ui/src/lib/project-routes.ts` holds that classification and the canonical `/project` routes.

The provider treats Projects as a capability, enabled when the handshake advertises `project.list` in `features.methods`. That handler is part of the core method table, so Projects is on by default; the gate exists for a newer UI talking to an older runtime.

## How scope reaches a call

Scope is never ambient. Project-aware methods take it as explicit parameters and validate them: `sidebar.chats.list` requires `projectId`, accepts an `allProjects` boolean, and rejects a folder reference belonging to another project. The browser passes `scopeProjectId` for reads and `requireProjectId()` for writes, so a stale value fails validation instead of widening a query.

## Scope inside a turn

The browser's selection does not decide what an agent sees. A chat's own project does, read through `getSessionProjectId()` against `session_projects`. Moving a chat is therefore a real operation, not a view change: it clears session-pinned skills and appends a durable system notice for the next turn. A move takes the chat's whole team with it. `changeSessionProjects` (`runtime/src/sessions/session-project-change.ts`), the one path behind `session_index.setProject`, `session_index.setProjects`, `project_current` and `project_sessions`, expands the named chats to every chat under the same root (`sessionIndexTeamKeys`) and assigns them as one, so a failure moves none of it, and each moved chat gets the notice and the skill clear. `session_index.setProjects` answers every key it changed, which is how the UI drops the whole team from the old project's lists and counts it in its toast.

New entities inherit. `resolveCreationProjectIds()` takes an explicit project id or name when supplied, otherwise the creating chat's project, otherwise Default Project. Server-spawned children inherit through `inheritSessionProjectId()`, covering subagent spawns and team-chat threads, and a fork copies its source's project directly rather than going through the move path.

Agents reach this through two tool groups in `runtime/src/agents/tools/policy/agent-tool-groups.ts`: every active internal agent gets `TOOLS_PROJECTS` (`project_list`, `project_get`, `project_current`, `project_skills`, `chat_folders`), and the operator-facing main agent adds `TOOLS_PROJECT_ADMIN` (`project_admin`, `project_membership`, `project_sessions`, `project_skills_admin`).

## Knowledge and context access

Shared Memory Spaces and standalone Workspaces do not use the generic membership routes: `project.link` and `project_membership` refuse `memory` and `workspace` with `context_connections_required_for_project_resource`. They go through the context-connections service instead (`context_connections.inspect`, `entity_projects`, `preview` and `bulk_update`), which is what Settings > Agents and data > Project (`/project/knowledge`) drives.

A connection carries one of two access levels: `use` grants read, search and preview, `manage` adds writes and edits. The same two values appear on `global_links` for access applying across every project. Effective memory resolution is deterministic: the caller's own primary Memory Space, then explicitly global shared Memories, then shared Memories connected to the current project or passed on to it by its parent and grandparent (below), then retained legacy access. Explicit `sources` narrows that set and never widens it, and automatic fan-out is capped at `MAX_SEARCH_SOURCES = 8` in `runtime/src/search/context-search-scope.ts`. Two rules sit above both: automatic fan-out covers genuinely shared Memory Spaces only, so a Space that records owners in `access.json` reaches its owners, an agent holding a named grant, a global connection or a public audience, and nobody else, project membership is the project's inventory, not a search grant; and the caller's own Spaces are always searched, placed first and free of the cap, so neither the trim nor a pin of other Spaces can be the reason an agent misses its own memory. Another agent's Space stays reachable by pinning it in `sources`.

Two limits matter. Neither access level attaches Fold, so a Workspace joins semantic search only when someone deliberately binds it; Memory Spaces remain the normal durable knowledge layer. Ownership also beats membership: an agent's primary Memory Space and canonical Workspace follow that agent, and a Workspace containing a Memory Space follows it, so neither moves on its own.

### Knowledge from the levels above

A sub-project gets the shared Memory Spaces, standalone Workspaces and standalone Fold sources connected to its parent and grandparent, resolved live on every call and never written into its own `project_links` or `project_fold_sources` rows. Nothing flows up or sideways. Agents, jobs, flows, scheduled tasks, contact lists, teams, instructions, the Vault, browser profiles and OAuth connection visibility never inherit (project skills pass down on their own terms, below), and a parent's default Workspace reaches a sub-project only when the operator switches it on, and then as an ordinary Workspace, never as its default.

Each level has a per-item pass-on switch that decides whether its sub-projects get the item automatically; a middle level has it for the items it inherits too. It is on by default for every item except the level's own default Workspace (`projects.default_workspace_id`, its working files), which starts off (operator ruling 2026-11-01). A sub-project has its own setting for each inherited item: follow the level above (the default), `use`, or `none`. The rule is `eff(P, i) = max(direct(P, i), inherited(P, i))`, where `inherited(P, i)` is `none` unless the parent passes the item on, and otherwise the lower of `eff(parent, i)` and P's own setting. A child never goes higher than the level above, and a direct connection is never lowered. Global links stay outside the recursion. `project_knowledge_settings` holds only the exceptions: a row back at the defaults is deleted, so a stored pass-on of on is the exception for a project's default Workspace and off for every other item, and `manage` is never stored, because following the level above is the same as a `manage` cap.

`runtime/src/projects/knowledge-inheritance-rule.ts` is the only implementation of the rule, and `runtime/src/projects/knowledge-inheritance.ts` the only module that gathers its facts; neither caches, because project and access facts may not be cached. `resolveEntityLinks` merges inherited access for Memory Spaces and Workspaces into `access` (the highest of direct, inherited and Global) and reports where it came from in `inherited`; its `memberProjectIds` input carries #285 direct agent membership and is never walked for ancestors. Fold sources have two readers in `runtime/src/context-sources/service.ts`: `getProjectDirectSourceIds` for writes, management, the Fold inventory and backups, and `getProjectEffectiveSourceBindings` for search only. Inherited access behaves exactly like a direct connection for ordinary local agents; the sandbox and imported-agent clamps apply to it unchanged, and a job's base-path grant stays its own project's.

Search keeps the caller's own primary Memory Space first and outside the cap, then the project's own and Global sources in the usual order, then the parent's, then the grandparent's; a project with no parent keeps exactly the old order. `save_memory` lists the project's own writable Spaces first, labels an inherited one with the project it comes from, and returns the list rather than a single Space's guide when the only writable Space is inherited. `context_connections.inspect` shows inherited rows as `from_project` with `fromProject`, and `context_connections.inheritance_update` (write scope) changes the switch and the setting. The settings travel with both backup formats and Move by code. These settings organise what each project's Knowledge page and search include; they are not an access boundary, and nothing should describe them as keeping information private.

A connection can also be set to be searched only when named (`search_mode = 'named'` on `project_knowledge_settings`, written by `context_connections.inheritance_update` with `search_mode`). The Memory Space, Workspace or Fold source stays connected and reachable, with its access and saves unchanged, but the automatic `context_search` fan-out leaves it out and frees its slot under the cap. A call that names it in `sources` searches it, and an automatic call reports a compact count with the caller's read-only on-demand discovery hint (`context_search({ action: "named_sources" })` on native/session `context_search`; `memory_spaces` on MCP `memory_search`) rather than repeating the full source directory every turn. A setting on a project applies to it and the projects below it; nothing set means the item's default, which is automatic for every item but a repository space, so every connection made before the setting keeps its behaviour. A repository space is searched only when named until a project, or a level above it, says `auto`, which is stored outright (`search_mode = 'auto'`; `memory-space-registry/repository-search.ts`), and named on any level holds over `auto` below it. The caller's own primary Space and its own Workspace are never set aside. `inspect` shows the effective `searchMode` on every row the project reaches (its own link, a Global link, or one from above it still gets) and on no other, and `inheritance_update` takes `search_mode` on exactly those rows: a row the project stopped getting from above is refused (`project_knowledge_item_not_connected`) until it is shown again, in the same call or before (2026-11-20, after a live check found such a row with no mode that still took one; `projects/knowledge-inheritance-update.ts`). The Knowledge page shows it as that row's search select (Search automatically or Only when asked for), which writes through the same `inheritance_update`. Named on a level above holds below whatever the lower level stores, so the page reads the row back after a write and says when a project above keeps it named.

## Instruction files

Three instruction scopes render into every ordinary agent's prompt in a locked order (`runtime/src/agents/prompt-config/instruction-files.ts`).

| Scope | File | Applies to |
|---|---|---|
| Site | `ALL-AGENTS.md` | every agent on this installation |
| Project | `PROJECT-AGENTS.md` | every agent and chat in the current project |
| Agent | `AGENTS.md` | one agent, from its workspace |

The project file resolves from the immutable project id under the project content root, so renaming a project changes nothing. Each scope renders its heading and resolved path even when the file is missing, so an agent asked to record a standing rule knows where to write. Files are read fresh on every turn and each is limited to 25,000 characters, a save over that refused with how much to cut; sandboxed agents and `engram` are excluded. The site file is edited at Settings > Agents and data > Agents > All agents (`/agents/all`), the project file at Settings > Agents and data > Project (`/project/instructions`). Those page edits are saved at once; an agent changes the site or project file only with the operator's yes on an `instructions-edit` card, through the `instructions` tool, and the file tools refuse the real files (22 Nov 2026; `docs/technical/runtime/prompt-assembly.md`).

## Project-owned skills and the default workspace

A project can own skill bundles, stored under `projects/<projectId>/` in the state directory as `skills/` (searchable), `skill-data/` (routed children, exact-name only) and `skills-config.json` for visibility. They are selected by the authoritative project of the current chat, job, scheduled task or flow run, and take the highest ordinary precedence, above an agent's workspace skills, but cannot replace protected or sandbox-boundary skills.

A sub-project also reads the skill libraries of every level above it (operator ruling 2026-11-03). `projectSkillScope` in `runtime/src/agents/skills/project-skill-scope.ts`, the one owner of which projects' libraries a context reads, lists the active project and then `listProjectAncestors`, nearest first; every consumer (the precedence chain, search, the prompt build, the native snapshot, the skills status and `project_skills`) reads through it. An inherited skill is searchable and loadable, routed children by exact name, and the nearest level wins a name. Only the project's own `skills-config.json` force-loads or hints, and the note overlay is the project's own. Nothing passes up or sideways, Default Project is never in a tree, and sandboxed and passthrough contexts get no project skills. The native snapshot is keyed by the joined ids and versioned by the highest of their versions, so a change at any level above, or a move to another parent, rebuilds it. It is a convenience, not a privacy wall.

Every project also owns one default Workspace, recorded as `projects.default_workspace_id`. It must be standalone and linked with `manage`, and cannot be unlinked, downgraded or deleted while it holds that role. Default Project adopts the original Home Workspace; every later project gets its own, and a job created without an explicit workspace uses it.

## What a project is not

A project organises and scopes resource access, but it is not a sandbox. The guarded Workspace and Memory tools enforce `use` and `manage`, and a job reaches only its own recorded subtree, yet the general host `read`, `write` and `exec` tools remain a privileged operating-system surface bounded by agent policy rather than project membership. Vault items and grants do not travel with a chat or an entity, so moving work does not carry its credentials.

## Creating one

Setup is agent-first. Asking the assistant for a project runs `project_admin`; the create control in the header selector takes the same path. `project.setup.create` provisions the project, its workspace, the `manage` link and the default pointer in one operation, then the UI mints a session key, assigns it with `session_index.assignInitial` before the first turn, and opens a chat whose hidden kickoff loads the `setup-project` skill. That skill offers existing agents, knowledge, workspaces, chats and automations as explicit choices, applying only what is confirmed.

## Related

- [Agents and Forge](agents.md)
- [Workspaces and cloud sync](workspaces.md)
- [Jobs and orchestration](jobs.md)
- [Fold, full-text search and context search](../memory/search.md)
- [Prompt assembly and instruction scopes](../runtime/prompt-assembly.md)
- [Skills mechanism](../runtime/skills.md)
- [Sessions and chat history](../runtime/sessions.md)
- [Runtime RPC methods](../reference/rpc-methods.md)
- [Projects](https://docs.1p.dev/parts/projects/), the customer page this explains
