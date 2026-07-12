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
- System-tagged agents are implicitly present in every project and cannot be changed through project membership. Passthrough is implicitly Default-only and is not project-managed.
- A contact list belongs to projects; individual contacts do not. A flow's identity is `<workspaceId>::<flowName>`.
- Removing an entity's final membership moves it to Default. Deleting a project moves chats and true membership orphans to Default.
- Switching a chat with `project_current` changes that chat's inheritance and project-aware search. It does not change the operator's sidebar selection.

## Inspect and navigate

Use the `project-set` toolset. It is available to every active internal agent:

- `project_list` lists projects with counts for every supported entity type.
- `project_get` returns one project and its members. Pass an optional entity type when the full member list would be noisy.
- `project_current` reads or switches this chat's project by id or exact name.

Inspect before changing anything. Use exact ids from these tools for entity membership; names are accepted only for identifying projects.

## Full management

The operator-facing main agent can load `project-admin-set`. It includes `project-set` plus:

- `project_admin` creates, updates, or deletes projects.
- `project_membership` lists, adds, removes, or replaces an entity's memberships. For add/remove, omitting `project` means this chat's current project. `set` replaces the complete list.
- `project_sessions` inspects or assigns batches of existing chats by exact session key. Use `dry_run` before a large move. The result includes every previous project assignment so the batch can be reversed.

When the operator says "put X in Y", inspect X's current memberships, make the smallest requested change, then inspect again and report the resulting project names. Do not use raw SQLite or filesystem edits.

## Deleting a project

Treat project deletion as a logged, staged operation, not a single tool call:

1. Inspect the project, every supported entity type, all chats, and memberships in other projects.
2. Give the operator an itemised proposal. Each item must say whether it will move to a named destination, be unlinked only from this project because it is shared, or be permanently deleted with the correct supported tool.
3. Call out irreversible actions, system agents, shared resources, and anything that cannot be deleted safely with the available tools. Never use raw SQLite or filesystem edits.
4. Get explicit confirmation of the exact proposal before any write. A general request to review deletion is not confirmation.
5. Execute confirmed actions in small, verifiable batches. Inspect after each batch and call `project_admin` delete only after the project is empty. Report a complete audit summary.

If an item has no confirmed action, preserve it. The store moves any remaining chats and true membership orphans to Default when the project container is deleted, but that fallback does not replace the review.

If `project-admin-set` is unavailable, you are not the operator-facing agent. Do not work around the policy. Report what you found with `project-set` and ask the operator to make the change through main or the Projects UI.
