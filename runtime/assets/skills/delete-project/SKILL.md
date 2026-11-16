---
name: delete-project
tags: [project, delete, remove, retire, decommission, merge, clean-up, migrate, unlink, admin]
description: "Safe procedure for decommissioning a Player One Project: inventory its chats and resources, give each one outcome in a numbered proposal, get explicit confirmation, then execute in batches. Applies when the operator asks to delete, remove, merge, retire or clean up a project, including moving its chats, sub-projects, skills and other resources elsewhere first. Any agent can prepare the plan; executing needs project-admin-set."
---

# Delete a project

Delete the project container only after its chats and resources have an explicit outcome. Keep the work logged in the current conversation.

## Available project tools

- Use `project_list` and `project_get` from `project-set` to identify the project, its default Workspace and its supported resource types.
- Use `project_membership`, `project_sessions` and `project_admin` from `project-admin-set` for operator-authorised operational changes. `project_membership` handles agents, jobs, flows, scheduled tasks and contact lists. Run `project_sessions` with `dry_run` before moving batches of chats.
- Use `project_skills` to inventory the project-owned skill libraries (its `skills`; the `inherited` entries belong to the levels above and are not part of the deletion). Use `project_skills_admin` to move, copy, trash or permanently delete them through the supported lifecycle.
- Use `context_connections` with `inspect` and `preview` to inventory Memory Space access, standalone Workspace bindings and standalone Fold connections which shape the project's effective context. Its `bulk_update` action moves or unlinks these resources through the ownership and `use`/`manage` guards.
- Use the resource's own supported delete tool only when the confirmed plan says to destroy that resource permanently. Never substitute raw SQLite or filesystem edits.

If `project-admin-set` is unavailable, prepare the review with the read tools you have, state what remains uninspected, and ask the operator-facing main agent to continue. Do not work around the policy.

## Required workflow

1. Inspect the project's sub-projects (`project_get` `children`), every supported resource type, all project chats, both project skill libraries, context connections, the Project default Workspace and each resource's other project memberships. Treat page counts as hints, not the inventory.
2. Produce a numbered, itemised proposal. Give every chat and resource exactly one outcome:
   - migrate to a named destination project;
   - unlink only from this project because it remains shared elsewhere;
   - preserve it pending a decision; or
   - permanently delete it with a named supported tool.
3. Call out irreversible actions, shared resources, system agents and anything the available tools cannot safely delete. System agents are immutable; passthrough is not project-managed; jobs and scheduled tasks have exactly one project.
4. Ask for explicit confirmation of that numbered proposal before any write. If the proposal changes, ask again. A request to review deletion is not confirmation to execute it.
5. Execute only confirmed outcomes, in small verifiable batches. Inspect after each batch. A confirmed default Workspace deletion must wait until its Project container has been deleted and released the Workspace guard; otherwise migrate or preserve it. Delete the empty Project container with `project_admin` only after all other Project memberships are settled.
6. Report an audit summary: what moved, was unlinked, was preserved, was permanently deleted, or failed.

A project with sub-projects cannot be deleted: `project_admin` refuses with `project_has_children` and names them. Give each sub-project its own outcome in the proposal: a new parent (`project_admin` `update` with `parent`) or top level (an empty `parent`). A moved sub-project stops getting the Knowledge this project passed on, so name in the proposal what it will lose and whether it needs a direct connection instead.

## Clearing many throwaway projects

`project_admin` `delete` takes one project per call, and its answer is short (the project, `sessionsMoved`, `movedToDefault`, `totalProjects` left), so a long run of deletes stays readable. Find the projects with `project_list` and `name_prefix` or `name_contains`, with `compact` for just ids and names, rather than reading the whole list. Put that list to the operator as one proposal that names the count and the first few names, get one confirmation for it, then delete each by id. A project that cannot go (it still has sub-projects or skills, or it is Default Project) is refused with the reason: note it and go on.

Deleting the container moves any remaining chats and true membership orphans to Default Project. Project-owned skill content blocks container deletion until it has been moved, trashed or permanently deleted. Treat the membership fallback as a safety net, not as the migration plan.

Direct standalone Fold connections disappear with the Project container; the registered Fold source itself remains available for other Projects. Memory Space and Workspace sources follow their resource memberships. Do not delete a shared Fold project merely because one Player One Project stopped using it.
