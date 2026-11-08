---
name: organize-projects
description: "Audit and organise every Player One Project on an instance, then prepare a confirmation-gated clean-up of Agents, chats, Automations, default Workspaces, shared Memory Spaces, standalone Workspaces and Fold-backed context. Load for an all-Projects health check, cross-project tidy-up, upgrade migration review, or when the operator asks to find and move existing work into the right Projects."
tier: deferred
tags: [projects, organisation, migration, workspaces, memory, fold]
metadata:
  player-one:
    summary: "An instance-wide audit and tidy-up of every Player One Project: find misfiled or unassigned agents, chats, jobs, flows, scheduled tasks, contact lists, workspaces, shared memory and Fold-backed context, repair project defaults, then move or reconnect them after one confirmation. For 'organize or clean up my projects', all-Projects health checks, an upgrade migration review and bulk moves of existing chats into the right projects; inspecting or moving things in a single project is `projects`."
---

# Organise Projects

Treat this as an instance-wide review. The current chat is only the audit room; inspect every Project returned by `project_list`, including Default Project.

Load `projects` and `context-sources`, then load the `project-admin-set` toolset. Load `session-logs` when the operator wants candidate conversations found by topic, title, agent or date.

## Build the audit

Before asking the operator to choose moves:

1. Call `project_list`, then inspect every Project with `project_get`. Record its default Workspace and members across Agents, Workspaces, Memory Spaces, Jobs, Flows, Scheduled Tasks and Contact Lists.
2. Inspect each linked Workspace and Memory Space with `workspace_get` and `memory_system_get`. Confirm the registered resource exists, its owner or shared status matches how it is linked, and its access policy supports the intended work. Do not rewrite Memory settings as part of an organisation pass.
3. For every Project, page through `context_connections` inspection for Agents, Memory Spaces, Workspaces and standalone sources. Preview effective context for each ordinary Agent that will use shared resources.
4. Classify each default Workspace as healthy only when it exists, is standalone, has `manage` access in that Project and is the Project's recorded default. Treat missing required Agent membership, canonical Agent Workspace or primary Memory setup as a defaults repair, not as an inferred reassignment.
5. Check Fold-backed context in each preview. Distinguish a configured connection from a live search check. A Project default or ordinary standalone Workspace with `not_attached` is healthy: it is a working file area, not an automatic semantic corpus. Only offer Fold when the operator wants that Workspace indexed semantically. Flag unbound Memory Spaces, unavailable sources, stale standalone duplicates and missing automatic Agent-Workspace bindings; use `memory_system_attach_fold` to heal a Memory Space only after confirmation.
6. Summarise likely misfiled or unassigned work without changing it. Agents may belong to several Projects; Jobs and Scheduled Tasks have one Project; other supported resources may be shared.

Adding an Agent to a Project also brings that Agent's primary Memory Space and canonical Workspace into its effective context. Do not offer either owner-bound resource as an independent connection. Shared Memory Spaces and standalone Workspaces use `use` for read access or `manage` for write/edit access, and those rights apply to eligible Agents in the Project through the context graph. A Workspace needs its separate intentional Fold binding before it contributes semantic results.

## Offer a compact plan

Group the proposal by Project and separate:

- safe defaults repairs;
- Agent membership changes;
- shared Memory Space and standalone Workspace connections, with `use` or `manage` stated;
- chat moves;
- Automation moves for Jobs, Flows and Scheduled Tasks;
- Contact List changes;
- Memory Space binding repairs, intentional Workspace indexing or live-search checks which still need operator action.

Offer to search existing conversations when useful. Ask for a topic, date range or Agent if the candidate set would be broad, then use `oc_sessions_list` and inspect only plausible transcripts. Include descendant subagent chats and related Jobs or runs in the review, but do not infer that a referenced shared resource should move.

Ask one bundled confirmation question. Make no membership, connection, Workspace, chat, Automation or Fold change until the operator confirms the named items. Keep deferred items where they are.

## Apply and verify

- Use `project_admin repair_defaults` for confirmed defaults repair across Projects.
- Use `project_membership` for Agents, Jobs, Flows, Scheduled Tasks and Contact Lists.
- Use `context_connections` for shared Memory Spaces, standalone Workspaces and standalone Fold sources.
- Run `project_sessions` with `dry_run: true`, show the exact count and destination, then apply the unchanged confirmed batch.

Re-read every changed Project and preview the affected Agents' effective context. Report which Fold paths were structurally available, which received a live search check and which still need operator action. Finish with a short per-Project summary of what moved, what was repaired and what was deliberately left unchanged.
