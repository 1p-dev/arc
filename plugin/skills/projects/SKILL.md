---
name: projects
description: "Understand, inspect, switch, create, update, delete, and organise Easy Projects. Load when the operator asks what a project is, which project a chat or entity belongs to, to move chats or agents/workspaces/memories/jobs/flows/scheduled tasks/contact lists between projects, to create or rename a project, or to change the current chat's project. Uses the project-set toolset for inspection/navigation and project-admin-set for operator-only management."
metadata:
  openclaw:
    emoji: "📁"
    always: false
---

# Projects

A Project is Easy's context boundary for one initiative. It groups chats and durable entities so lists, search, Activity, the Dashboard, and Automations show the relevant work instead of the whole instance.

Projects are organisation, not a security boundary. Access rules still come from agent, workspace, memory, and sandbox policy.

## The model that matters

- Every chat has one current project. New agents, workspaces, memory systems, jobs, flows, scheduled tasks, and contact lists inherit it unless their creation tool receives an explicit `project_id`.
- Most entities may appear in several projects. Jobs and scheduled tasks belong to exactly one, so adding either to another project is a reassignment.
- System-tagged agents are implicitly present in every project and cannot be changed through project membership. Passthrough is implicitly available only in Default Project and is not project-managed.
- A contact list belongs to projects; individual contacts do not. A flow's identity is `<workspaceId>::<flowName>`.
- Removing an entity's final membership moves it to Default Project. Deleting a project moves chats and true membership orphans to Default Project.
- Switching a chat with `project_current` changes that chat's inheritance and project-aware search. It does not change the operator's global header selection.

## Inspect and navigate

Use the `project-set` toolset. It is available to every active internal agent:

- `project_list` lists projects with counts for every supported entity type.
- `project_get` returns one project and its members. Pass an optional entity type when the full member list would be noisy.
- `project_current` reads or switches this chat's project by id or exact name.

Inspect before changing anything. Use exact ids from these tools for entity membership; names are accepted only for identifying projects.

## Full management

The operator-facing main agent can load `project-admin-set`. It includes `project-set` plus:

- `project_admin` creates, updates, or deletes projects. Create and update may set `avatar_kind` to `default`, `initials`, or `icon`. For an icon, also pass an accepted `avatar_value`; omit it for the other kinds. Uploaded business images are managed on the Project page because they use the browser's binary upload path.
- `project_membership` lists, adds, removes, or replaces an entity's memberships. For add/remove, omitting `project` means this chat's current project. `set` replaces the complete list.
- `project_sessions` inspects or assigns batches of existing chats by exact session key. Use `dry_run` before a large move. The result includes every previous project assignment so the batch can be reversed.

When the operator says "put X in Y", inspect X's current memberships, make the smallest requested change, then inspect again and report the resulting project names. Do not use raw SQLite or filesystem edits.

## Deleting a project

Load `delete-project`. It carries the inspection, itemised-plan, explicit-confirmation and audit workflow. Never collapse deletion into a single `project_admin` call.

If `project-admin-set` is unavailable, you are not the operator-facing agent. Do not work around the policy. Report what you found with `project-set` and ask the operator to make the change through main or the Projects UI.
