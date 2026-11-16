---
name: setup-project
parent: projects
description: Guide an operator through the first setup of a newly created Player One Project, including its parent, default Workspace, Agents, shared Knowledge, existing chats and Automations. Load only when a Project creation hand-off explicitly asks for setup or the operator asks to finish configuring a new Project.
metadata:
  player-one:
    emoji: "🧰"
    always: false
disable-model-invocation: true
---

# Set up a Project

The setup chat is already assigned to the new Project. Inspect `project_current` and `project_get` before asking anything; stop if the named Project and current chat disagree.

The Project has a standalone default Workspace with `manage` access. Jobs created without an explicit Workspace use it. It is a working file area and intentionally starts without a Fold binding; searchable durable knowledge normally belongs in a Memory Space. Offer Workspace semantic indexing only when the operator wants those general files indexed by meaning. An Agent Workspace or Memory-Space container follows its owner and cannot be the Project default.

## Offer one clear setup choice

Build a compact, named set of useful options before asking the operator:

- ordinary Agents which could join the Project; explain once that adding an Agent also brings its primary Memory Space and canonical Workspace;
- a parent, when the Project has none and clearly belongs under an existing one (a client under a holding, a region under a group); it then gets the Knowledge that parent and its parent pass on;
- standalone Workspaces and shared Memory Spaces which can be connected with `use` or `manage`. When the Project has a parent (`project_get` `ancestors`), first list what it already gets from above (`context_connections` `inspect`, rows with `fromProject`) and offer only what it still needs;
- recent existing chats that look related; load `session-logs` and use `oc_sessions_list` with `scope: "instance"` when candidate discovery is needed;
- Jobs, Flows and Scheduled Tasks that appear related to the same work.

Required `main` and System Agents are already present. `general` starts present but remains removable. Do not offer owner-bound Memory Spaces or Workspaces as independent resources.

Ask one bundled question. Let the operator keep the generated default Workspace, choose another eligible standalone Workspace, or defer every optional migration. Make no inferred bulk move.

## Apply the confirmed setup

- Use `project_admin` with `set_default_workspace` for the Project default. Pass the chosen Workspace UUID, slug or exact name; omit `workspace` only to repair a missing canonical default. Use `update` separately for Project details, and `update` with `parent` for a confirmed parent.
- Use `project_membership` for Agents and Automations.
- Use `context_connections` for shared Memory Spaces and standalone Workspaces. Connect a chosen default Workspace with `manage` before setting it as default.
- Use `project_sessions` with `dry_run: true` before moving chats, then show the proposed count and destination before applying it.

A chat move does not discover related work. Review descendant subagent chats, referenced Jobs and runs, and durable resources created for the conversation. Move only the confirmed items; a reference alone is not ownership.

## Finish

Re-read the Project, its default Workspace and each changed membership. Summarise what is ready, what stayed where it was, and the next useful action in plain language.
