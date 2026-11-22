---
name: heal-projects
parent: heal
description: Diagnose and safely repair Project faults, including missing or wrong membership, project-scoped Knowledge, Memory and Workspace access, standalone Fold sources, default main/System agents, chat assignment and search-context mismatches.
metadata:
  player-one:
    emoji: "🧭"
    always: false
disable-model-invocation: true
---

# Heal Projects

Load `projects` for the entity model and tools. Load `context-sources` when the
fault involves Knowledge, Memory Spaces, Workspaces, Fold sources or
`context_search`.

## Establish the fault

Inspect before changing anything:

1. Resolve the affected project and current chat with `project_list`,
   `project_current` and `project_get`.
2. Inspect the relevant entity type rather than loading every member.
3. For Knowledge faults, page the relevant `context_connections` kind and use
   its bounded preview for the affected agent.
4. Distinguish a missing project connection from a missing or stale Fold binding. A Memory Space is expected to have a valid binding. A Project default or ordinary standalone Workspace with `not_attached` is healthy. `source_unavailable` means an intentional Workspace attachment cannot resolve its source and needs diagnosis.
5. When the complaint is that something cannot be edited, moved or deleted, run `context_connections({ action: "unmanaged" })` before anything else. It lists, instance-wide, the shared Memory Spaces and standalone Workspaces whose every connection grants `use` only. Those are readable and listable and refuse every mutation including their own deletion, which reads as a broken delete rather than as a policy.

## A resource nobody can manage

`workspace_manage_access_required`, or the Memory equivalent, on a resource the operator can plainly see is this fault, not a broken tool. `use` grants read; `manage` is what deletion and editing need, and a resource holding only `use` links has no caller who can supply it.

It arises from history rather than from a live defect. Deleting a project used to re-home its members into Default Project on `use` regardless of the access they held, stranding them there (old tracker #403, fixed in 0.3.157). The re-home now carries the access forward, so this stops being created, but existing rows were never rewritten: once the source project is gone there is no record of what the access should have been, so nothing repairs them automatically.

`unmanaged` reports each one with its projects, plus the `bulk_update` template that raises it. Pass `query` with the resource name or id when you are chasing a specific complaint: an instance that has carried this a while lists dozens, and the list is capped, so the one you were asked about may not be in the first page. Two things it deliberately does not do:

- It never repairs. Raising a resource to `manage` widens who may write to it, so it is the operator's decision and not a cleanup you perform while diagnosing.
- It excludes anything owned by an agent or a Memory Space. Those follow their owner, carry no link of their own, and are manageable already.

A `use` link is also the correct state for a resource someone deliberately shared read-only. Do not sweep the list. Raise only the resource the operator named, and only after saying what gaining `manage` there lets other members of that project do.

### Recovering one resource

Once the operator has agreed, raise the access and then delete or edit. Run both from a chat that is **in the project holding the link**, naming that project explicitly:

```
context_connections(action=bulk_update,
                    project="<project holding the link>",
                    workspace_ids=["<id>"],
                    membership_action=ensure,
                    link_policy=manage)

workspace_delete(workspaceId="<id>")
```

Use `memory_ids` for a Memory Space. `ensure` raises an existing link rather than skipping it: it only leaves a link alone when the policy already matches.

**Check the chat's project before you conclude anything.** A caller outside that project is refused with `workspace_in_another_project`, not `workspace_manage_access_required`, and the two are different faults with different fixes. Reading the first as the second sends you to repair access that was never the problem. `project_current` settles it in one call.

## A channel agent with no chats

"The bot replies fine, but I see no conversations for it" is a filing fault,
not a missing chat. An inbound channel message carries no Project of its own,
so the session takes the one named on the binding that routed it, and falls
back to Default when the binding names none. An agent that lives in another
Project therefore answers customers all day while its chats sit somewhere the
operator never looks -- and the agent-scoped view of a Project the agent is not
in shows nothing either, so the chats appear to not exist.

Confirm before repairing: `project_sessions({ action: "inspect" })` on the
session key reports where it actually sits. The chats are intact; they are
filed elsewhere.

Two separate repairs, and the first without the second only helps once:

- **The existing chats** move with `project_sessions({ action: "set" })`.
  Dry-run first; the result carries each previous project, so a wrong move is
  reversible.
- **The binding** needs `projectId`, or the next conversation strands the same
  way. See `config-bindings`.

## Invariants

- Default Project always exists. `main` is a required member of every project;
  protected System agents are derived members of every project. Passthrough is
  available only in Default Project.
- `general` starts in every project as an ordinary member, and so do the seeded harness agents `claude` (Claude Code) and `codex` (Codex). They remain removable and are not restored by required-default repair.
- Jobs and scheduled tasks have one project. Agents, shared Memory Spaces, standalone Workspaces, flows and contact lists may have several.
- An agent's primary Memory and canonical Workspace follow that owner. A Workspace containing a Memory Space follows the Memory Space. Shared resources use project or explicit Global `use|manage` policy.
- A resource-derived Fold source comes from its Memory Space or Workspace. It
  must not also be connected as a standalone source.
- Wildcard Memory ACL rows create no project, Global or automatic search scope.

## Repair safely

- If required main/System membership has drifted, the main agent may run
  `project_admin({ action: "repair_defaults" })`. It is idempotent and changes
  only required tags, membership and owner-resource setup. It re-registers
  configured required agent Workspaces and checks core primary Memory setup;
  those resources then follow their owners without separate project links.
- If another project agent has no primary Memory, inspect first, then load
  `memory-system` and create its first canonical Memory with `owner_agent`.
  Never replace a missing agent Workspace with a generic project Workspace.
- Use `project_membership` for the smallest agent, automation or contact-list repair. Inspect again after the change. Adding a job or scheduled task to its intended project reassigns it from the old project. Dry-run `project_sessions` before moving chats in bulk.
- Use `context_connections` for shared Memory and Workspace policy. For Memory,
  `use` grants recall. For a Workspace, `use` grants file read/search/preview;
  semantic `context_search` also requires a Fold binding. `manage` adds
  write/edit. Confirm explicit Global manage access with the operator before
  applying it.
- Repair a missing durable binding through the owning Memory tool, or through the Workspace tool when that Workspace is an intentional semantic source. Use standalone Fold-source management only for manually connected sources.
- For project-skill faults, inspect `project_skills` and confirm the chat is in
  the intended project. After a chat move, re-load the destination project
  skills before judging behaviour. Use `project_skills_admin` for content or
  visibility repair; never edit the project skill directory directly.
- Load `delete-project` for deletion or migration. Do not reduce that workflow
  to a direct delete call.

Never repair project state with raw SQLite or filesystem edits. Do not create a
new named Memory ACL as a substitute for project policy. If an operator-only
tool is unavailable, report the exact discrepancy and hand the repair to main.

## Verify

Re-inspect the changed relationship, preview the affected agent's effective context, then run a narrow `context_search` with `raw: true` in the destination project when the fault involved recall: raw mode shows what retrieval found, before a ranker could drop it. Report the project and resource names in plain language.
