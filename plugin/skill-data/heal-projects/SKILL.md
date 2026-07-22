---
name: heal-projects
parent: heal
description: Diagnose and safely repair Easy Project faults, including missing or wrong membership, project-scoped Knowledge, Memory and Workspace access, standalone Fold sources, default main/System agents, chat assignment and search-context mismatches.
metadata:
  openclaw:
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

## Invariants

- Default Project always exists. `main` is a required member of every project;
  protected System agents are derived members of every project. Passthrough is
  available only in Default Project.
- `general` starts in every project as an ordinary member. It remains removable
  and is not restored by required-default repair.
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

Re-inspect the changed relationship, preview the affected agent's effective
context, then run a narrow `context_search` in the destination project when the
fault involved recall. Report the project and resource names in plain language.
