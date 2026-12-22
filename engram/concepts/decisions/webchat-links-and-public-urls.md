---
created: 2026-05-19
updated: 2026-08-14
---
# Webchat Links And Public URLs

Agents should be given canonical URL and link-shape information instead of being expected to infer it from code or invent workspace paths.

## System Paths

`## System paths` in the base prompt is the canonical place to expose environment-derived URLs and paths such as `OPENCLAW_PUBLIC_URL`. The LLM should learn public callback bases from this section, not from local config files or guessed hostnames.

## UI Page Directory

Webchat should offer useful UI links proactively. The page directory belongs in the `web-ui-pages` skill and should describe positive affordances, not wrong routes to avoid.

## Link Rules

- Internal SPA links in chat markdown should render through React Router `Link`, not `target="_blank"` anchors.
- Agents must use actual workspace UUIDs in chat links. `workspace://main/...` is a hallucinated convenience path, not a resolvable workspace link.
- Prefer the universal "everything relevant is a link" rule for webchat answers when pointing users at Player One surfaces.

## Prompt Contract Is Primary

The UUID requirement lives in the prompt, not just in the resolver. `FILE LINK OBLIGATION` (`runtime/src/jobs/model/coordination-context.ts`) states that `workspace://` links MUST use a workspace ID returned by a tool (`workspace_write_file`, `workspace_list`, `workspace_get`) and is ALWAYS a UUID; it names `main` as the default agent's name (not a workspace ID) and calls out `workspace://main/...` as the broken shape that shows the operator a "Workspace main not found" page. The `channel-webchat` skill (`plugin/skills/channel-webchat`) and the coordinator/worker skills carry the same rule. The resolver below is a safety net, never the documented shape.

## Resolver Safety Net: The Wrong Value Is The Agent ID

When an agent slips, the value it substitutes for the UUID is its own **agent id**, not the workspace slug.

- Agent workspaces are named for the persona (for example "Main Assistant", "Coordinator", "Generalist"), so the slug never equals the agent id. Example:

  | id | name | slug | agentId | kind |
  |---|---|---|---|---|
  | `<workspace-uuid>` | Main Assistant | `main-assistant` | `main` | `agent` |

  The `main` agent emitted `workspace://main/reports/...` after earlier carrying the correct UUID twice in the same session. Clicking it hit the gateway RPC error `Workspace main not found.`

- `plugin/src/rpc/workspace.ts` call sites that fail `workspaceGet` respond with `Workspace ${id} not found.`, so a `workspace://main/...` link surfaces "Workspace main not found." to the operator.

### The 2026-05-19 slug fallback was not enough (superseded 2026-08-13)

The original fix added a slug fallback to `workspaceGet(idOrSlug)`, assuming a workspace *named* "main" would exist to catch `workspace://main/...`. It does not: the `main` agent's workspace is named for its persona (e.g. slug `main-assistant`). The fallback only looked at `id` and `slug`, never `agentId`, so it never met the wrong value the prompt rules had already identified.

### Current resolution (2026-08-13)

`workspaceGet(idOrSlug)` in `runtime/src/workspaces/manager.ts`:

- A UUID input short-circuits to a direct `SELECT ... WHERE id = ?`.
- A non-UUID reference resolves against `id`, `slug` and `agentId` together, with `id` winning, then `slug`, then the owning `agentId`:

  ```sql
  SELECT * FROM workspaces
    WHERE id = ? OR slug = ? OR agentId = ?
    ORDER BY CASE WHEN id = ? THEN 0 WHEN slug = ? THEN 1 ELSE 2 END, createdAt ASC
    LIMIT 1
  ```

  The precedence guarantees a real workspace is never shadowed by an agent that happens to share its name; ties break on `createdAt ASC`.

- Test coverage: `tests/unit/workspace-get-resolution.test.ts` exercises the agent-id resolution, the id/slug/agentId precedence, and the unknown-reference `null`.
- Shipped in commit `f501eeb18` ("fix(workspace): resolve workspace:// links that carry the agent id").

### Take-away

When a resolver gets a "be forgiving about the identifier" fallback, enumerate the values actually substituted in the wild rather than the one that seems natural. Here the prompt rules had already named `workspace://main/...` as the canonical wrong shape and explained that `main` is the agent name, but the resolver had been written as if `main` were the workspace slug, so the two fixes never met until `agentId` was added to the lookup.

## Related

- [[coordinator-workspace-links]] -- coordinators presenting deliverables as bare file names instead of `workspace://` links, and the three-point prompt/tool reinforcement.

## History

- 2026-05-19: Added `OPENCLAW_PUBLIC_URL` to system paths, UI page directory guidance, SPA-link rendering, positive prompt phrasing, and workspace UUID link correction.
- 2026-08-14: Folded in the agent-id resolver fix. `workspaceGet` now resolves non-UUID references against `id`, `slug` and `agentId` (id > slug > agentId precedence) in `runtime/src/workspaces/manager.ts`; documented that the substituted wrong value is the agent id, not the slug, superseding the 2026-05-19 slug-only assumption; recorded the `FILE LINK OBLIGATION` prompt contract as primary. Shipped in commit `f501eeb18`.
