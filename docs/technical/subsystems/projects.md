# Projects

This page explains how [Projects](https://docs.host.example.com/parts/projects/) works.

A project is Player One's context boundary for one initiative. It groups chats and durable entities so that lists, search, prompt assembly and skill resolution show one body of work rather than everything on the installation. Projects belong to the runtime, and every installation has at least one.

## The project record

Project state lives in `easy.db`, the runtime's SQLite database in the resolved state directory. The tables are defined in `runtime/src/easy-db/schema.ts`.

| Table | Holds |
|---|---|
| `projects` | id, name, description, avatar reference, pin flag, `default_workspace_id`, timestamps |
| `project_links` | membership: one row per project and entity, with an `access` column checked to `use` or `manage` |
| `session_projects` | the authoritative chat-to-project assignment |
| `global_links` | explicit installation-wide access, for `workspace` and `memory` only |
| `fold_sources`, `project_fold_sources` | manually added search sources and their per-project priority |

A further table, `project_browser_profiles`, records the managed-browser profiles a project may drive.

Ids are UUIDs and never change, so renaming a project moves nothing on disk. The Default Project's id is the all-zero UUID and its name is `Default Project` (`DEFAULT_PROJECT_ID` and `DEFAULT_PROJECT_NAME` in `runtime/src/projects/types.ts`). Everything unfiled belongs to it, and it is where every resolution that fails closed lands.

The store is `runtime/src/projects/store.ts`; the wire surface is the `project.*` methods in `runtime/src/gateway/server-methods/projects.ts`. `runtime/src/gateway/method-scopes.ts` classifies `project.list` and `project.get` as reads, so a read-only client can load the selector; every mutation is a write.

## What a project owns

`PROJECT_ENTITY_TYPES` names the seven things membership covers: `agent`, `workspace`, `memory`, `job`, `flow`, `scheduled_task` and `contact_list`. Individual contacts are excluded because the list already carries the boundary. A flow's entity id is `<workspaceId>::<flowName>`.

Most types are many-to-many. Jobs and scheduled tasks are not: `SINGLE_PROJECT_ENTITY_TYPES` holds them to one project each, enforced by a partial unique index on `project_links`, so adding one elsewhere is a move. Removing an entity's last link restores its Default Project link, and deleting a project keeps every entity, re-homing only those left with no other project and moving that project's chats to Default Project in the same transaction.

Agent membership has fixed points. `main` is a required immutable member of every project, and System-tagged agents are derived members that membership calls cannot change, except that `engram` and `passthrough` are derived into Default Project alone. The ordinary `general` agent is seeded into each project once and stays removable. Because linked entities live in stores the projects module does not import, owners register tri-state presence checks: only a positive `absent` rejects a membership write, and a booting owner answers `unknown`.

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

Shared Memory Spaces and standalone Workspaces do not use the generic membership routes: `project.link` and `project_membership` refuse `memory` and `workspace` with `context_connections_required_for_project_resource`. They go through the context-connections service instead (`context_connections.inspect`, `entity_projects`, `preview` and `bulk_update`), which is what Manage > Project (`/project/knowledge`) drives.

A connection carries one of two access levels: `use` grants read, search and preview, `manage` adds writes and edits. The same two values appear on `global_links` for access applying across every project. Effective memory resolution is deterministic: the caller's own primary Memory Space, then explicitly global shared Memories, then shared Memories connected to the current or inherited project, then retained legacy access. Explicit `sources` narrows that set and never widens it, and automatic fan-out is capped at `MAX_SEARCH_SOURCES = 8` in `runtime/src/search/context-search-scope.ts`. Two rules sit above both: automatic fan-out covers genuinely shared Memory Spaces only, so a Space that records owners in `access.json` reaches its owners, an agent holding a named grant, a global connection or a public audience, and nobody else, project membership is the project's inventory, not a search grant; and the caller's own Spaces are always searched, placed first and free of the cap, so neither the trim nor a pin of other Spaces can be the reason an agent misses its own memory. Another agent's Space stays reachable by pinning it in `sources`.

Two limits matter. Neither access level attaches Fold, so a Workspace joins semantic search only when someone deliberately binds it; Memory Spaces remain the normal durable knowledge layer. Ownership also beats membership: an agent's primary Memory Space and canonical Workspace follow that agent, and a Workspace containing a Memory Space follows it, so neither moves on its own.

## Instruction files

Three instruction scopes render into every ordinary agent's prompt in a locked order (`runtime/src/agents/prompt-config/instruction-files.ts`).

| Scope | File | Applies to |
|---|---|---|
| Site | `ALL-AGENTS.md` | every agent on this installation |
| Project | `PROJECT-AGENTS.md` | every agent and chat in the current project |
| Agent | `AGENTS.md` | one agent, from its workspace |

The project file resolves from the immutable project id under the project content root, so renaming a project changes nothing. Each scope renders its heading and resolved path even when the file is missing, so an agent asked to record a standing rule knows where to write. Files are read fresh on every turn and each is limited to 25,000 characters, a save over that refused with how much to cut; sandboxed agents and `engram` are excluded. The site file is edited at Manage > Agents > All agents (`/agents/all`), the project file at Manage > Project (`/project/instructions`).

## Project-owned skills and the default workspace

A project can own skill bundles, stored under `projects/<projectId>/` in the state directory as `skills/` (searchable), `skill-data/` (routed children, exact-name only) and `skills-config.json` for visibility. They are selected by the authoritative project of the current chat, job, scheduled task or flow run, and take the highest ordinary precedence, above an agent's workspace skills, but cannot replace protected or sandbox-boundary skills.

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
- [Projects](https://docs.host.example.com/parts/projects/), the customer page this explains
