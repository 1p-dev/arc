---
name: context-sources
parent: search-router
description: Manage which agents, Memory Spaces, Workspaces and standalone Fold sources contribute to context_search in a Project. Load when inspecting effective context, connecting project context, changing Memory Space search access, or diagnosing why a project can or cannot search a source.
metadata:
  player-one:
    emoji: "📚"
    always: false
disable-model-invocation: true
tier: deferred
---

# Project context sources

`context_search` resolves dynamic context from structural connections. It does not keep a separate per-agent defaults list.

Four relationships matter:

1. The agent belongs to the project.
2. A shared Memory Space has project/global `use` or `manage` policy. An agent's canonical primary follows only its owner.
3. A Workspace contributes a semantic source only when it has a durable Fold binding. Access comes from project/global policy, or from canonical ownership for an agent's own Workspace.
4. A standalone Fold source is connected directly to the project.

A sub-project also gets the shared Memory Spaces, standalone Workspaces and standalone Fold sources its parent and grandparent pass on (see "Knowledge from the levels above").

Memory Space and Workspace sources are derived from their resource links. Never connect the same Fold source directly as a standalone project source. That would leave a stale path after the resource is removed.

Project access and semantic indexing are separate. A Project default or other standalone Workspace is normally just a working file area and is intentionally created without a Fold binding. Its project policy still controls file access. Memory Spaces are the normal home for durable searchable knowledge and new ones receive their own Fold binding. Attach Fold to a Workspace only when the operator deliberately wants that Workspace's files to become a semantic source.

The operator sees this graph on [Project Knowledge](/project/knowledge). The global project selector supplies the page's project lens.

Project Knowledge is the canonical editor for project resource connections. The Memories page also exposes explicit global shared-Memory policy.

## Inspect before changing

Use `context_connections`:

- `inspect` lists one `kind`: `agents`, `memory_spaces`, `workspaces`, or `sources`. Use `membership: linked|available|all`, `query`, `limit`, and the returned opaque `cursor` to page without loading the whole catalogue. On a Memory Space list, `agent_id` adds that agent's effective structural and legacy compatibility access.
- `preview` takes `agent_id` and shows automatic, on-demand, unavailable, missing and runtime-trimmed sources in resolver order. It also reports the applied source cap, project skills, and built-in providers.

Every standalone Fold source carries an `availability`, reconciled against its endpoint's live project list at startup and on every catalogue sync. `ok` is searchable and connectable. `missing` means the endpoint answered and did not list the project: the source stays visible with the endpoint's reason and the date it went that way, refuses a new connection, and is skipped by search with one line saying so rather than a 404 per query. `unreachable` means the endpoint could not be asked, which is not evidence the project is gone: nothing is removed and the next sync retries it. A search never triggers a check.

Inspect reports an unbound Project default or ordinary standalone Workspace as `not_attached`, and preview does not classify it as unavailable. `source_unavailable` means Fold is attached but its discovered source cannot be resolved, which is a real search fault. A canonical Agent Workspace may report `missing_fold_binding` because Agent Workspaces have a separate automatic Fold corpus.

The current chat project is the default. Pass an explicit project only when the operator clearly names a different one.

For the standalone Fold catalogue only, this compatibility view remains useful:

```text
context_search({ action: "sources" })
```

Run `context_search({ action: "sync" })` when a newly attached Fold project has not appeared in the catalogue yet.

## A project indexed on this instance's own Fold

A Fold project on this instance's own endpoint is a source the moment the catalogue has seen it, and searchable the moment a project connects it. Indexing alone does neither, so after indexing a repository or a folder:

```text
context_search({ action: "sync" })
context_search({ action: "sources" })
context_search({ action: "add_defaults", sourceIds: ["fold:<slug>"] })
```

`sync` re-reads this instance's Fold; the project then lists as `(on this instance)` and connects like any other standalone source. Until a project connects it, its row also reads `(not searched from this chat)`. No API key is involved: the endpoint is this instance's own and its credential is already held. `context_connections({ action: "bulk_update", source_ids: [...], membership_action: "ensure" })` makes the same connection, and is the route when the operator is working through Project Knowledge.

## Manage connections

Use `context_connections({ action: "bulk_update", ... })` for project membership and resource connection policy. Select targets with `agent_ids`, `memory_ids`, `workspace_ids`, and `source_ids`.

Use `fold_sources` to list, create, update or delete explicitly added custom Fold sources. Its list excludes discovered catalogue sources and resource bindings. On an endpoint this instance registers, the instance's own credential opens the project, so nothing is captured and the project's slug is accepted in place of its UUID; the durable id is what gets stored. Another server's Fold needs a captured credential and its project UUID. The source sends that key to its endpoint, so ask the operator for it with a secret field in a form card and pass the `credential_ref` it gives within half an hour; a key already in the Vault is accepted only where a source or memory account already sends it to that same address, because otherwise any stored key could be sent to any host. A refusal says this; ask for the key, or point the operator to Project Knowledge. Explicit creation may register a discovered non-resource identity as custom. A source owned by a Memory Space or Workspace is always managed through that resource, even if an old row also marked it custom. A source a project you are not in also uses is refused (`source_access_denied`), since changing it changes their searches: pass the change to the operator (that project's Fold Sources page) or the main agent, as the refusal says. A plain Fold source has no description; one that indexes a git repository gets one agents see as a repository space (the `memory-providers` skill), which the refusal names.

- `membership_action: "ensure"|"remove"` changes membership or a resource connection. For a standalone Fold source, it changes the project's direct source connection.
- `memory_ids` takes the memory spaces inspect lists, by the `id` it shows (the registry id); a Memory Space's slug and a connected memory's source id are read as the same space. It is the one attach path the Knowledge page and `memory_accounts` use too. A memory space's own Fold source is never a `source_ids` edge: the refusal names the space's id to use instead.
- An agent's `bulk_update` links only a shared Memory Space or Workspace it already reaches, through a project it belongs to or a global link, and at no more than the access it reaches it with, so that a resource is never handed to a project that was not given it: anything else is refused with `resource_not_reachable`. The operator connects it on the Project page, or an agent that manages it links it.
- A memory connected from a memory account (`kind: "connected"` in inspect, or `kind: "repository"` for a repository space: a Fold Community project that indexes a git repository) is the account holder's to place, so that who may search and save to what an account reaches stays with them: an agent's `bulk_update` or `inheritance_update` on one is refused with `connected_memory_owner_only`. The operator changes it on the Memories or Knowledge page, and the main agent with `memory_accounts action=update`; ask one of them.
- Ensuring a Memory Space or Workspace requires `link_policy: "use"|"manage"`. For Memory, `use` grants recall and `manage` also lets agents save to it, capped by what the space's provider allows: a connected space held as Viewer, or kept by a provider that takes no saves from Arc, refuses `manage` and names the level. For a Workspace, `use` grants file read/search/preview; semantic `context_search` also requires a Fold binding. `manage` also grants write/edit.
- `connection_scope` defaults to `project`. `global` (every project) is valid for shared and connected memory spaces and shared Workspaces. Global `manage` requires `confirm_global_write: true` after explicit operator confirmation.
- Canonical primary Memory Spaces and agent Workspaces follow their owner and cannot be connected separately.

`all_current_projects: true` expands a bulk update to normal direct links for the projects which exist now and is mutually exclusive with `project`. It is not a permanent global rule and does not include projects created later.

The service validates the complete batch before its first write. Global and system-derived (`inherited`) memberships, canonical owner resources and System agents are locked; passthrough is not manageable. A project connection targeting a sandboxed agent asks for `confirm_sandbox_targets`. Repeat the unchanged request with the requested confirmation only after the operator confirms.

Standalone project connections are capped at eight. `bulk_update` rejects an addition which would exceed the cap before writing anything. Resource-derived Memory Space and Workspace sources do not consume or enter that editable list. `context_connections` source inspection and bulk updates cover the sources a project may connect: every project on this instance's own Fold, plus the ones added with `fold_sources`. A project on a Fold server this instance does not register is rejected until `fold_sources` registers it with its credential.

The older `context_search` actions `set_defaults`, `add_defaults` and `remove_defaults` remain aliases for replacing, adding and removing the current project's standalone Fold connections. They do not change agent defaults and cannot manage resource-derived sources.

## Connect only what the work needs

Every connected source is searched on every call and takes one of the ten places, Memory Spaces first, so too many push code out of search. Connect a source only where the work needs it, and set one needed now and then to search only when named: `inheritance_update` with `search_mode: "named"` (`"auto"` puts it back), on any Memory Space, Workspace or Fold source the project reaches, its own, Global or from above: the rows `inspect` gives a `searchMode`, the effective one. A row the project stopped getting from above (`fromProject.access: "none"`) has none and refuses one (`project_knowledge_item_not_connected`) until `inherited_access` shows it again, which can carry `search_mode` in the same call. It changes search only, never access or saves. Named on a project holds for every project below it and cannot be undone there, so `auto` below a named level is stored but the row still reads `searchMode: "named"`, and `searchModeFrom` names the nearest project above that set it: change it there. A repository space starts named on each project it joins, since a repository would take a place in every search; name it in `sources` when its code or notes matter. The operator sees it as each Knowledge row's **Search automatically** or **Only when asked for**.

## Knowledge from the levels above

A project with a parent gets every shared Memory Space, standalone Workspace and standalone Fold source its parent and grandparent connect, resolved live on each call and never copied into the project's own connections. Nothing passes up or sideways. Agents and every other kind of connection never pass down. Project skills pass down on their own terms: load `projects`. A project's own default Workspace is not passed on unless the operator switches it on; once on, it passes down as an ordinary standalone Workspace and never becomes the sub-project's default.

Two settings shape it, both changed with `context_connections({ action: "inheritance_update", item_type: "memory"|"workspace"|"source", item_id, ... })`:

- `pass_on: true|false` on the level that has the item, directly or from above: whether its sub-projects get it automatically. It is on by default, except for the level's own default Workspace (its working files), which is off until switched on; `inspect` reports each row's state as `passOn`. Off only leaves the item out of what they get automatically; any project can still connect it directly.
- `inherited_access: "use"|"manage"|"none"` on a project that gets the item from above: `use` takes it as knowledge (or files, for a Workspace), `manage` follows the level above, and `none` stops getting it here. It can never go higher than the level above has: `manage` at a `use` limit is refused with `project_knowledge_access_above_parent`, and a Fold source only takes `use` or `none`.

Effective access is the higher of the project's direct connection and what it gets from above, and what it gets from above is the lower of the parent's effective access and the project's own setting. A direct connection is never lowered by these settings, so a sub-project that needs more than the level above allows gets a direct connection.

`inspect` lists an item the project only gets from above as `membership: "from_project"`, after the project's own rows and nearest level first, with `fromProject` (where it comes from, `depth` 1 for the parent and 2 for the grandparent, `access`, the `ceiling` and the project that sets it, and the project's own `setting`). The `linked` filter keeps removed rows, at `access: "none"`. A row the project also connects directly stays `direct` and may carry `fromProject` too. `passOn` appears only on a project that has sub-projects. `bulk_update` cannot remove a `from_project` row (`project_knowledge_inherited_row`); use `inheritance_update` with `inherited_access: "none"`.

Inherited access behaves exactly like a direct connection at that level, under the same sandbox and imported-agent rules, so pass-on and removal are about what each project's Knowledge page and search include. Never present them to the operator as keeping information private or separate.

## Search rules

- Automatic Memory fan-out follows canonical ownership, project/global policy, or an additive positive legacy direct row. Shared legacy owners retain read/search only. The wildcard row never creates normal scope.
- Explicit Memory selection requires effective read access through the same resolver.
- Fold-bound Workspace sources follow canonical ownership or project/global policy.
- A standalone source requires a direct project connection or one passed on from a level above.
- Passing `sources` to `context_search` narrows the allowed set. It never widens project scope or permissions. A pinned source this chat cannot search is ignored, never searched: the search runs on the rest, or on the chat's own sources, under a first line naming it, why, and what is searchable here.
- At most ten dynamic Fold sources run in one search, beside the caller's own. A `missing` source takes no place unless the call names it. Automatic context is trimmed deterministically; an oversized explicit request fails before search.
- Order before that limit: the caller's own primary Memory first and outside the limit, then the project's own and Global sources (Memory Spaces, standalone sources, then Workspaces), then the parent's in the same order, then the grandparent's. A project with no parent keeps exactly that first order, and the limit trims the furthest level first. The eight-connection cap on standalone sources counts only the project's own connections.
- Without a resolved project, project-only resources fail closed. Primary, global and legacy-direct Memory plus the caller's canonical Workspace remain.

Moving a chat changes its effective context. Re-run `context_search` and reload any task-specific project skill instead of relying on results from the old project.

## Binding problems

- Memory Space missing Fold: use `memory_system_attach_fold` to attach or heal the durable binding.
- Workspace intentionally selected for semantic indexing but not attached: use the Workspace/Fold management tools after operator confirmation; do not create a duplicate standalone source. An unbound Project default or ordinary standalone Workspace is healthy.
- Workspace `source_unavailable`: sync the source catalogue, inspect again, then use the owning Workspace/Fold repair path if it remains unavailable.
- Canonical Agent Workspace missing its automatic Fold binding: use the Workspace/Fold management tools to repair that Agent corpus. Its primary Memory Space has a separate binding.
- Registered source missing from one project: inspect first, then connect the standalone source to that project.
- Newly indexed Fold project missing from `sources`: the catalogue has not re-read the instance's Fold. Run `context_search({ action: "sync" })`, which is also what `fold_index` work leaves for you to do.
- Explicit source refused as "connected to project X, ...; this chat is in project Y": the source IS connected, but to another project the agent belongs to, while this chat resolves to a different project (often Default, when the chat has no project assignment). This is not a platform bug. Switch the chat with `project_current`, or connect the source to this project. Never record it as a fault: the availability check is session-project-scoped while the connection listing is agent-scoped, so the two can legitimately disagree.
- Source `missing`: its Fold project no longer exists on the endpoint. Re-create or re-index the project in Fold, or clear the row with `context_connections({ action: "remove_stale", kind: "sources" })`, which deletes every missing source and its project connections instance-wide. The startup sweep removes one on its own once it has been missing for seven days. Both keep one that is the search index of a Workspace or a Memory Space: `remove_stale` lists it under `kept` with the reason, and `fold_sources` `delete` refuses it with the same reason. For a Workspace nothing needs doing: its files just aren't in semantic search. Give a Memory Space a new index with `memory_system_attach_fold`. An `unreachable` source is never removed by either.
- Remote Fold unavailable: report the source and endpoint label. Credentials stay in the configured credential or environment reference and must never be copied into project rows or chat.

## Related skills

- `player-one-context-search` explains the brief, queries, raw mode and the result shape.
- `player-one-memory-search` explains Memory Space access and recall.
- `projects` explains project membership and chat moves.
- `fold-api` covers direct Fold administration when the target is already known.
