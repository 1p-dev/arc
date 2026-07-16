---
name: context-sources
description: Manage which agents, Memory Spaces, Workspaces and standalone Fold sources contribute to context_search in an Easy Project. Load when inspecting effective context, connecting project context, changing Memory Space search access, or diagnosing why a project can or cannot search a source.
metadata:
  openclaw:
    emoji: "📚"
    always: false
disable-model-invocation: true
tier: deferred
---

# Project context sources

`context_search` resolves dynamic context from the current chat's project. It
does not keep a separate per-agent defaults list.

Four relationships matter:

1. The agent belongs to the project.
2. A Memory Space belongs to the project and its `access.json` permits the
   agent.
3. A Workspace belongs to the project and has a durable Fold binding.
4. A standalone Fold source is connected directly to the project.

Memory Space and Workspace sources are derived from their resource links. Never
connect the same Fold source directly as a standalone project source. That would
leave a stale path after the resource is removed.

The operator sees this graph on [Project Knowledge](/project/knowledge). The
global project selector supplies the page's project lens.

## Inspect before changing

Use `context_connections`:

- `inspect` lists one `kind`: `agents`, `memory_spaces`, `workspaces`, or
  `sources`. Use `membership: linked|available|all`, `query`, `limit`, and the
  returned opaque `cursor` to page without loading the whole catalogue. On a
  Memory Space list, `agent_id` adds that agent's effective owner/named/wildcard
  access row.
- `preview` takes `agent_id` and shows automatic, on-demand, unavailable, missing
  and runtime-trimmed sources in resolver order. It also reports the applied
  source cap, project skills, and built-in providers.

The current chat project is the default. Pass an explicit project only when the
operator clearly names a different one.

For the standalone Fold catalogue only, this compatibility view remains useful:

```text
context_search({ action: "sources" })
```

Run `context_search({ action: "sync" })` when a newly attached Fold project has
not appeared in the catalogue yet.

## Manage connections

Use `context_connections({ action: "bulk_update", ... })` for project
membership and Memory Space access. Select targets with `agent_ids`,
`memory_ids`, `workspace_ids`, and `source_ids`.

- `membership_action: "ensure"|"remove"` changes project membership. For a
  standalone Fold source, it changes the project's direct source connection.
- `access_preset` changes every selected agent-to-Memory-Space pair. Access is
  shared across projects; the selected project does not scope the ACL.

The four access presets are:

- **Use for context**: read and automatic search on; preserve write.
- **Use for work**: read, write and automatic search on.
- **Read only**: read on; write and automatic search off.
- **Remove access**: write a named deny so wildcard access cannot leak through.

Project removal and access removal are different operations. A multi-project
agent may still need the same Memory Space access elsewhere, so never revoke
both unless the operator asks for both.

For the normal Connect operation, send `membership_action: "ensure"` together
with the chosen `access_preset`. **Remove access** is ACL-only. **Remove from
project** sends only `membership_action: "remove"`.

`all_current_projects: true` expands a bulk update to normal direct links for
the projects which exist now and is mutually exclusive with `project`. It is not
a permanent global rule and does not include projects created later.

The service validates the complete batch before its first write. Inherited
memberships and System agents are locked; passthrough is not manageable. An
owner's access cannot be reduced. `use_for_work` on a public Memory Space asks
for `confirm_public_write`, and any grant or project connection targeting a
sandboxed agent asks for `confirm_sandbox_targets`. Repeat the unchanged request
with the requested confirmation flag only after the operator confirms. A later
runtime failure is returned per entity while successful writes remain applied.

Standalone project connections are capped at eight. `bulk_update` rejects an
addition which would exceed the cap before writing anything. Resource-derived
Memory Space and Workspace sources do not consume or enter that editable list.

The older `context_search` actions `set_defaults`, `add_defaults` and
`remove_defaults` remain aliases for replacing, adding and removing the current
project's standalone Fold connections. They do not change agent defaults and
cannot manage resource-derived sources.

## Search rules

- Automatic Memory Space fan-out requires current-project membership plus
  owner status or a named `s: true` row. The wildcard row never enables
  automatic fan-out.
- Explicit Memory Space selection still requires current-project membership and
  read access. A named row overrides the wildcard row, including a named deny.
- A Workspace source requires current-project Workspace membership.
- A standalone source requires a direct or inherited project connection.
- Passing `sources` to `context_search` narrows the allowed set. It never widens
  project scope or permissions.
- At most eight dynamic Fold sources run in one search. Automatic context is
  trimmed deterministically; an oversized explicit request fails before search.

Moving a chat changes its effective context. Re-run `context_search` and reload
any task-specific project skill instead of relying on results from the old
project.

## Binding problems

- Memory Space missing Fold: use `memory_system_attach_fold` to attach or heal
  the durable binding.
- Workspace missing Fold: use the Workspace/Fold management tools to attach it;
  do not create a duplicate standalone source.
- Registered source missing from one project: inspect first, then connect the
  standalone source to that project.
- Remote Fold unavailable: report the source and endpoint label. Credentials
  stay in the configured credential or environment reference and must never be
  copied into project rows or chat.

## Related skills

- `easy-context-search` explains queries, providers and result shape.
- `easy-memory-search` explains Memory Space access and recall.
- `projects` explains project membership and chat moves.
- `fold-api` covers direct Fold administration when the target is already known.
