---
name: projects
description: "Understanding and managing Projects: what one contains, when a separate domain (home, work, a hobby, a business or a group of them) is worth a project of its own, which project a chat, agent or job belongs to, switching this chat's project or moving chats (with their helpers) to another, putting an agent, job, flow, scheduled task, contact list or team in a project, creating, renaming, nesting as a sub-project or deleting one (setup-project, delete-project), its default workspace, project skills, and Project Knowledge connections for shared memory and workspaces. For any agent; the instance-wide audit is `organize-projects`."
metadata:
  player-one:
    emoji: "📁"
    always: false
---

# Projects

A Project is Arc's context boundary for one initiative. It groups chats, skills and durable entities so lists, search, Activity, the Dashboard, Automations and skill resolution show the relevant work instead of the whole instance.

Projects are the normal context and shared-resource access scope. Agent ownership, explicit Global links, legacy compatibility and sandbox/operator policy still add their own boundaries.

## When a project is worth making

One instance can hold separate domains of a person's life and work: home, work, a hobby, one business, or a group of businesses as sub-projects under one parent. A project gives each domain its own chats, memory, files and teams, so search, lists and agents stay on that domain; under a parent, its sub-projects get the parent's shared knowledge by default.

Too many projects get in the way: work scatters across them, the operator keeps switching, and the answer to a question sits in another project, outside this chat's search. So it is a balance: suggest a new project for a genuinely separate domain, and keep related work together in one. Ask the operator before creating one, and never create one unprompted, since it is their structure, and moving work into a project changes what each chat can see.

## The model that matters

- Every chat has one current project, and everything an agent creates lands in it. Jobs, agents, workspaces, memory systems, contact lists and teams all take the chat's project, and their creation tools have no `project_id` to override it: to create something in another project, move the chat with `project_current` first. A job placed elsewhere was the reason -- its coordinator is spawned as a child of the creating chat and inherits that project, so the coordinator could not read the job's own Workspace.
- Every Project has one default standalone Workspace connected with `manage` access. `Default Project` reuses the instance's original automatic Workspace; other Projects receive a stable `<Project name> Workspace`. A Job without an explicit Workspace uses its Project default. An explicit local Job Workspace must be registered and available with `manage` access in that Project. Agent-owned and Memory-owned Workspaces cannot be selected as Project defaults. Project defaults are working file areas and are intentionally created without a Fold binding; ordinary durable searchable knowledge belongs in a Fold-backed Memory Space. Attach Fold to a Workspace only when the operator deliberately wants that Workspace's files indexed semantically.
- Most entities may appear in several projects. Jobs and scheduled tasks belong to exactly one, so adding either to another project is a reassignment.
- `main` is a required immutable member of every project. System-tagged agents are implicitly present and cannot be changed through project membership. New projects get both automatically; boot and `project_admin repair_defaults` repair drift. The ordinary `general` agent is also seeded into each project once, but remains removable, and so are the seeded harness agents `claude` (Claude Code) and `codex` (Codex). Passthrough is implicitly available only in Default Project and is not project-managed.
- A contact list belongs to projects; individual contacts do not. A flow's identity is `<workspaceId>::<flowName>`.
- Project skills belong to one project. For agents working in that project they resolve before same-named workspace, role, shared or bundled skills. `skills/` entries are searchable; `skill-data/` entries are routed by exact name. Visibility may make a project skill force-loaded, hinted or search-only.
- A sub-project also gets the project skills of every level above it. Agents there find and load them like the project's own, routed children included, and when two levels have a skill with the same name the nearest level's wins. An inherited skill is never always-loaded or hinted, whatever its own project marks it; only a project's own skills are. Nothing passes up or sideways, and an inherited skill is changed in the project that owns it.
- Project Knowledge is the canonical editor for project context. A shared Memory Space or standalone Workspace connection uses `use` for read access and `manage` for write/edit access; a Workspace contributes semantic results only when it also has an intentional Fold binding. An explicit Global link applies that policy across projects. An agent's primary Memory and canonical Workspace follow only that owner across projects; a Workspace containing a Memory Space follows the Memory Space.
- Put project-specific process, terminology, business rules and knowledge in project skills. Keep an agent's generally reusable craft and working methods in its workspace, and use shared scope only for skills that genuinely apply to every agent and project.
- Removing an entity's final membership moves it to Default Project. Deleting a project moves chats and true membership orphans to Default Project.
- A project can have one parent, and a tree is at most three levels deep (Northwind Holding › Europe › Acme Ltd). Moving a project to another parent takes its sub-projects with it and changes no chat, member, file or instruction. The runtime refuses a cycle, a tree deeper than three, and Default Project as a parent or a child, because every unfiled chat lands there; a project with sub-projects cannot be deleted until they are moved. `project_get` reports `ancestors` (nearest first) and `children`, `project_current` reports `ancestors`, and `project_list` gives each project's `parentId` and the instance's `maxProjectDepth`.
- A project gets the knowledge of every level above it: the shared Memory Spaces, standalone Workspaces and standalone Fold sources its parent and grandparent connect, resolved live at the access that level has, and searched after the project's own. Nothing passes up or sideways. Each level decides per item whether sub-projects get it automatically ("Pass on to sub-projects", on by default for everything except the level's own default Workspace, which starts off), and a sub-project can take an item at a lower level or remove it, never higher than the level above; a direct connection at any level still works as it always has. Agents, chats, Automations, contact lists, instructions and the Vault never pass down, and a parent's default Workspace reaches sub-projects only once the operator switches it on, and then as an ordinary Workspace, never as their default. Parents exist for tidiness: inherited access works exactly like a direct connection, so never tell the operator that a parent, a switched-off item or a removed item keeps information private or separate. Load `context-sources` for `inheritance_update` and the search order.
- Switching a chat with `project_current` changes that chat's inheritance, project-aware search, base prompt and skill resolution. The move clears session-pinned skills and appends a system notice for the next turn without starting one. In the current turn, treat previously loaded project-specific guidance as stale and re-check the destination project's skills before continuing. The chat's team, its lead and every helper chat, moves with it. It does not change the operator's own project selection in the sidebar.

## Inspect and navigate

Use the `project-set` toolset. It is available to every active internal agent:

- `project_list` lists projects with counts for every supported entity type, narrow it with `name_prefix` or `name_contains`, and pass `compact` for ids and names only.
- `project_get` returns one project and its members. Pass an optional entity type when the full member list would be noisy.
- `project_current` reads or switches this chat's project by id or exact name.
- `project_skills` lists project skill metadata or reads one project skill by exact name. Omit `project` to use this chat's project. In a sub-project the list adds `inherited`: the skills of the levels above, each with the project that owns it.
- `context_connections` inspects paged project connections, previews bounded effective context for diagnostics, and applies validated project/Global connection policy. It defaults to this chat's project and refuses a project outside the caller's scope. Load `context-sources` for the precise contract.

Inspect before changing anything. Use exact ids from these tools for entity membership; names are accepted only for identifying projects.

## Full management

The operator-facing main agent can load `project-admin-set`. It includes `project-set` plus:

- `project_admin` creates, updates or deletes projects and manages their default Workspace. Use `set_default_workspace` with a Workspace UUID, slug or exact name after connecting that standalone Workspace to the Project with `manage`; omit `workspace` to provision a missing canonical default. If inspection shows that required main or protected System-agent membership is missing, main may run the idempotent `repair_defaults` action directly. It restores required memberships and missing Project defaults without changing valid operator choices or ordinary shared-resource links. Create and update may set `avatar_kind` to `default`, `initials`, or `icon`. For an icon, also pass an accepted `avatar_value`; omit it for the other kinds. Uploaded business images are managed on the Project page because they use the browser's binary upload path. `parent` (a project id or exact name, or an empty string for top level) sets the parent on `create` and `update`; omit it to leave the parent alone. A tree refusal answers with a code and a `message` written for the operator, so relay the message; `project_has_children` also lists the sub-projects to move.
- `project_membership` lists, adds, removes, or replaces memberships for agents, jobs, flows, scheduled tasks, contact lists and teams. For add/remove, omitting `project` means this chat's current project. `set` replaces the complete list. Use `context_connections` for shared Memory Spaces and standalone Workspaces; its ownership guards and `use`/`manage` policy are authoritative.
- `project_sessions` inspects or assigns batches of existing chats by exact session key. Use `dry_run` before a large move. The result includes every previous project assignment so the batch can be reversed.
- `project_skills_admin` creates, updates, copies, moves, changes visibility, trashes, restores or permanently deletes project skills. Address the project, library and skill name; never construct a project skill path yourself. Visibility is prompt budget: `search` is the default and the right mark for nearly every skill, `hint` spends 15-30 tokens of every prompt on the project so it belongs to the few skills an agent must know about without searching (ten is the ceiling), and `force` loads the whole skill into every call, so only the operator can set it, in project settings.

Treat a request to move a chat as a request to review its conversation worktree. Inspect its descendant subagent chats, associated jobs or runs, and durable resources created or used for that work. A chat's team moves with it: `project_sessions` also moves the chat's lead and every helper chat under the same root, and its dry run lists them with `withTeam: true`. Reassign single-project jobs or scheduled tasks separately with `project_membership`. A reference alone does not prove ownership: list shared agents, Memory Spaces, Workspaces, flows and contact lists separately, then preserve or change each membership according to the operator's confirmed scope. Beyond the team, `project_sessions` moves only the exact keys supplied and does not discover or cascade related work automatically.

Vault items and grants do not move with a chat or entity. Before applying the move, identify the Vault items the work relies on, report which will be unavailable in the destination Project, and ask the operator whether access should be shared there; never reassign ownership or broaden access automatically. Existing Global grants remain unchanged, and approved cross-project access follows the Vault UI request flow.

Load `setup-project` for the guided hand-off after creating a Project. It inspects the generated default Workspace, offers existing Agents, shared Knowledge, standalone Workspaces, chats and Automations as explicit choices, and applies only the operator's confirmed setup.

Load `organize-projects` for an instance-wide review. It audits every Project, finds likely misplaced work, checks default Workspaces and context connections, then prepares one confirmation-gated organisation plan without silently moving anything.

When the operator says "put X in Y", inspect X's current memberships, make the smallest requested change, then inspect again and report the resulting project names. Do not use raw SQLite or filesystem edits.

The selected project's connection workbench is [Project Knowledge](/project/knowledge). It uses the same `context_connections` service as agents, so its write guards are authoritative rather than browser-side guesses.

## Deleting a project

Load `delete-project`. It carries the inspection, itemised-plan, explicit-confirmation and audit workflow, including project skills and sub-projects. Never collapse deletion into a single `project_admin` call. `project_admin` `delete` takes one project per call; `delete-project` says how to clear many.

If `project-admin-set` is unavailable, you are not the operator-facing agent. Do not work around the policy. Report what you found with `project-set` and ask the operator to make the change through main or the Projects UI.
