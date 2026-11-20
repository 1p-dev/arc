import { getContextConnectionsService } from "./default-service.js";
import type { ContextConnectionsService } from "./service.js";
import { ContextConnectionsError } from "./types.js";

type ServiceProvider =
  | ContextConnectionsService
  | (() => ContextConnectionsService | Promise<ContextConnectionsService>);
type CurrentProjectProvider = (sessionKey?: string) => string | Promise<string>;

async function resolveService(provider?: ServiceProvider): Promise<ContextConnectionsService> {
  if (!provider) {
    return getContextConnectionsService();
  }
  return typeof provider === "function" ? provider() : provider;
}

function toolResult(data: unknown, isError = false) {
  return {
    content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }],
    ...(isError ? { isError: true } : {}),
  };
}

function errorResult(error: unknown) {
  if (error instanceof ContextConnectionsError) {
    return toolResult(
      {
        ok: false,
        error: error.code,
        message: error.message,
        ...(error.issues.length > 0 ? { issues: error.issues } : {}),
      },
      true,
    );
  }
  return toolResult(
    {
      ok: false,
      error: "context_connections_failed",
      message: error instanceof Error ? error.message : String(error),
    },
    true,
  );
}

function slimPreviewForTool(
  preview: Awaited<ReturnType<ContextConnectionsService["preview"]>>,
): Record<string, unknown> {
  const { resolver: _resolver, projectSkills, ...effective } = preview;
  return {
    ...effective,
    projectSkills: {
      count: projectSkills.length,
      items: projectSkills.slice(0, 20),
      truncated: projectSkills.length > 20,
    },
  };
}

/**
 * Report shared resources that no caller can manage, instance-wide.
 *
 * The store answers the link half: every connection the resource holds grants
 * `use` only. Ownership lives in the orchestration database, so agent-owned and
 * Memory-Space-owned containers are filtered out here -- they carry no link of
 * their own and are managed through their owner, so they are not stranded.
 *
 * Deliberately read-only. It names the repair rather than performing it,
 * because raising a resource to `manage` widens who can write to it and that is
 * an operator decision, not a cleanup.
 */
async function listUnmanagedResources(kind?: string, limit = 25, query?: string) {
  const [{ listUnmanageableResources, getProject }, { isDirectProjectResourceLinkable }] = await Promise.all([
    import("../projects/store.js"),
    import("../projects/workspace-scope.js"),
  ]);
  const wanted = kind === "workspaces" ? "workspace" : kind === "memory_spaces" ? "memory" : null;
  if (kind && !wanted) {
    throw new ContextConnectionsError("invalid_kind", "Use kind:workspaces or kind:memory_spaces.");
  }
  const candidates = listUnmanageableResources().filter(
    (row) => (!wanted || row.entityType === wanted) && isDirectProjectResourceLinkable(row.entityType, row.entityId),
  );
  const names = await resourceNames(candidates.some((row) => row.entityType === "workspace"));
  // Ordering is by id, so on an instance carrying dozens the resource somebody
  // actually asked about is as likely to fall outside the cap as inside it.
  // query narrows by name or id first, which is how this gets reached: a caller
  // hit a refusal on one resource and wants to know why.
  const needle = query?.trim().toLocaleLowerCase();
  const matched = needle
    ? candidates.filter(
        (row) =>
          row.entityId.toLocaleLowerCase().includes(needle) ||
          (names.get(row.entityId) ?? "").toLocaleLowerCase().includes(needle),
      )
    : candidates;
  // One repair template rather than a rendered call per row: an instance that
  // has carried this for a while lists dozens, and the per-row strings differed
  // only by the id while costing more than the findings themselves.
  const shown = matched.slice(0, limit);
  return {
    count: matched.length,
    ...(needle ? { query: needle, ofTotal: candidates.length } : {}),
    ...(shown.length < matched.length ? { shown: shown.length, truncated: true } : {}),
    items: shown.map((row) => ({
      entityType: row.entityType,
      entityId: row.entityId,
      name: names.get(row.entityId) ?? row.entityId,
      projects: row.projectIds.map((projectId) => getProject(projectId)?.name ?? projectId),
    })),
    note:
      "Every connection these hold grants use only, so nobody can edit or delete them. " +
      "Resources owned by an agent or a Memory Space are excluded: they follow their owner. " +
      "A use-only link is also how a resource shared deliberately read-only looks, so treat this as " +
      "candidates to discuss rather than a list to sweep.",
    fix:
      'context_connections(action=bulk_update, workspace_ids|memory_ids=["<entityId>"], ' +
      'membership_action=ensure, link_policy=manage, project="<one of its projects>")',
  };
}

async function resourceNames(includeWorkspaces: boolean): Promise<Map<string, string>> {
  const names = new Map<string, string>();
  const [{ listMemorySpaces }, workspaces] = await Promise.all([
    import("../memory-space-registry/registry.js"),
    includeWorkspaces
      ? import("../workspaces/manager.js").then(({ workspaceList }) => workspaceList())
      : Promise.resolve([]),
  ]);
  for (const workspace of workspaces) {
    names.set(workspace.id, workspace.name);
  }
  // Memory spaces are linked by their registry id, every kind from the one registry.
  for (const space of listMemorySpaces()) {
    names.set(space.id, space.title);
  }
  return names;
}

export function createContextConnectionsTool(
  callerAgentId: string,
  sessionKey?: string,
  serviceProvider?: ServiceProvider,
  currentProjectProvider?: CurrentProjectProvider,
) {
  return {
    name: "context_connections",
    label: "Context Connections",
    description:
      "Inspect and manage which agents, shared Memory Spaces, standalone Workspaces and standalone Fold sources apply to a project. Agent-owned and Memory-Space-owned Workspaces follow their owner and cannot be linked separately. Project default and ordinary standalone Workspaces are valid file areas without Fold; inspect reports not_attached and preview does not treat them as unavailable semantic sources. kind:sources covers standalone Fold sources: this instance's own Fold projects and any added with fold_sources. It excludes Memory Space and Workspace bindings, and projects on a Fold server this instance does not register. preview shows the exact effective context for an agent. Memory access follows project/global scope and canonical primary ownership; this tool does not create legacy per-agent Memory links. The current chat project is used unless project or all_current_projects is supplied. unmanaged lists, instance-wide, the shared Memory Spaces and standalone Workspaces whose every connection grants use only: they refuse edits and deletion until one is raised to manage. It is read-only and takes an optional kind of workspaces or memory_spaces, plus query to narrow by resource name or id. remove_stale takes kind:sources and deletes, instance-wide, every standalone Fold source whose Fold project no longer exists on its endpoint, together with its project connections; inspect kind:sources reports that state per source as availability, with the endpoint's reason. A source marked unreachable is never removed: its endpoint could not be asked, which is not evidence its project is gone. A project also gets the shared Memory Spaces, standalone Workspaces and standalone Fold sources its parent and grandparent pass on: inspect lists those rows as membership from_project with fromProject (the project it comes from, its access, the ceiling the level above allows and this project's own setting), and passOn on a project that has sub-projects. inheritance_update changes one item for this project: pass_on switches whether its sub-projects get it automatically, and inherited_access sets what this project takes of an item it gets from above (use, manage to follow the level above, or none to stop getting it here). It can never go higher than the level above, and bulk_update cannot remove a row the project only gets from above. inheritance_update with search_mode named keeps a connected Memory Space, Workspace or Fold source reachable but out of automatic search: context_search searches it only when a call names it in sources, and lists it as available; inspect shows searchMode on each row, and searchModeFrom (the nearest project above that set it named) where a level above did, which this project cannot make automatic. A repository space (kind repository) is attached as named by default.",
    parameters: {
      type: "object",
      properties: {
        action: {
          type: "string",
          enum: ["inspect", "preview", "bulk_update", "inheritance_update", "unmanaged", "remove_stale"],
        },
        project: { type: "string", description: "Project id or exact name. Defaults to the current chat project." },
        kind: { type: "string", enum: ["agents", "memory_spaces", "workspaces", "sources"] },
        membership: { type: "string", enum: ["linked", "available", "all"] },
        query: { type: "string" },
        cursor: { type: "string", description: "Opaque cursor returned by inspect." },
        limit: { type: "integer", minimum: 1, maximum: 100 },
        agent_id: {
          type: "string",
          description: "Agent whose effective project knowledge should be previewed. preview defaults to the caller.",
        },
        all_current_projects: {
          type: "boolean",
          description: "Expand this update to every project that exists now. Cannot be combined with project.",
        },
        agent_ids: { type: "array", items: { type: "string" } },
        memory_ids: { type: "array", items: { type: "string" } },
        workspace_ids: { type: "array", items: { type: "string" } },
        source_ids: {
          type: "array",
          items: { type: "string" },
          description:
            "Standalone Fold Source ids: this instance's own Fold projects, and sources added with fold_sources. Resource-derived sources, and projects on a Fold server this instance does not register, are rejected.",
        },
        membership_action: {
          type: "string",
          enum: ["ensure", "remove"],
          description:
            "Add or remove selected entities from projects. Shared Memory Spaces become readable/searchable through that scope; write policy is managed on the project edge.",
        },
        link_policy: {
          type: "string",
          enum: ["use", "manage"],
          description:
            "Required when connecting a shared Memory Space or standalone Workspace. For Memory, use grants recall. For a Workspace, use grants file read/search/preview; semantic context_search also requires an existing Fold attachment. manage adds write/edit. This tool never attaches Fold.",
        },
        connection_scope: {
          type: "string",
          enum: ["project", "global"],
          description:
            "Defaults to project. Global scope is available for shared Memory Spaces and standalone Workspaces.",
        },
        confirm_global_write: {
          type: "boolean",
          description: "Required when enabling global manage access because every agent can contribute.",
        },
        confirm_sandbox_targets: { type: "boolean" },
        item_type: {
          type: "string",
          enum: ["memory", "workspace", "source"],
          description: "inheritance_update only: the kind of item.",
        },
        item_id: {
          type: "string",
          description: "inheritance_update only: the Memory Space slug, Workspace id or Fold source id.",
        },
        pass_on: {
          type: "boolean",
          description:
            "inheritance_update only: whether sub-projects get this item automatically. Any project can still connect it directly.",
        },
        inherited_access: {
          type: "string",
          enum: ["use", "manage", "none"],
          description:
            "inheritance_update only, for an item this project gets from a project above: use, manage (follow the level above; refused when it only allows use) or none.",
        },
        search_mode: {
          type: "string",
          enum: ["auto", "named"],
          description:
            "inheritance_update only: named keeps the item connected but context_search searches it only when a call names it in sources; auto searches it on every call. Applies to this project and those below it.",
        },
      },
      required: ["action"],
    },
    async execute(_id: string, raw: Record<string, unknown>) {
      try {
        if (typeof callerAgentId !== "string" || !callerAgentId.trim()) {
          throw new ContextConnectionsError(
            "caller_identity_required",
            "A caller agent identity is required to use context_connections.",
          );
        }
        if (callerAgentId === "passthrough") {
          throw new ContextConnectionsError(
            "passthrough_agent_not_manageable",
            "The passthrough agent cannot use context_connections.",
          );
        }
        const action = typeof raw.action === "string" ? raw.action : "";
        const currentProjectId = currentProjectProvider
          ? await currentProjectProvider(sessionKey)
          : await import("../projects/store.js").then(({ getSessionProjectId }) =>
              getSessionProjectId(sessionKey ?? ""),
            );
        const context = {
          actor: callerAgentId || "agent",
          currentProjectId,
          callerAgentId,
          requireProjectAccess: true,
        };
        const service = await resolveService(serviceProvider);
        if (action === "inspect") {
          return toolResult(
            await service.inspect(
              {
                project: typeof raw.project === "string" ? raw.project : undefined,
                kind: raw.kind as "agents" | "memory_spaces" | "workspaces" | "sources",
                membership: raw.membership as "linked" | "available" | "all" | undefined,
                query: typeof raw.query === "string" ? raw.query : undefined,
                cursor: typeof raw.cursor === "string" ? raw.cursor : undefined,
                limit: typeof raw.limit === "number" ? raw.limit : undefined,
                agentId: typeof raw.agent_id === "string" ? raw.agent_id : undefined,
              },
              context,
            ),
          );
        }
        if (action === "preview") {
          const preview = await service.preview(
            {
              project: typeof raw.project === "string" ? raw.project : undefined,
              agentId: typeof raw.agent_id === "string" && raw.agent_id.trim() ? raw.agent_id : callerAgentId,
            },
            context,
          );
          return toolResult(slimPreviewForTool(preview));
        }
        if (action === "bulk_update") {
          return toolResult(
            await service.bulkUpdate(
              {
                project: typeof raw.project === "string" ? raw.project : undefined,
                allCurrentProjects: raw.all_current_projects === true,
                agentIds: raw.agent_ids as string[] | undefined,
                memoryIds: raw.memory_ids as string[] | undefined,
                workspaceIds: raw.workspace_ids as string[] | undefined,
                sourceIds: raw.source_ids as string[] | undefined,
                membershipAction: raw.membership_action as "ensure" | "remove" | undefined,
                linkPolicy: raw.link_policy as "use" | "manage" | undefined,
                connectionScope: raw.connection_scope as "project" | "global" | undefined,
                confirmGlobalWrite: raw.confirm_global_write === true,
                confirmSandboxTargets: raw.confirm_sandbox_targets === true,
              },
              context,
            ),
          );
        }
        if (action === "inheritance_update") {
          return toolResult(
            await service.inheritanceUpdate(
              {
                project: typeof raw.project === "string" ? raw.project : undefined,
                itemType: raw.item_type as "memory" | "workspace" | "source",
                itemId: raw.item_id as string,
                ...(raw.pass_on !== undefined ? { passOn: raw.pass_on as boolean } : {}),
                ...(raw.inherited_access !== undefined
                  ? { access: raw.inherited_access as "use" | "manage" | "none" }
                  : {}),
                ...(raw.search_mode !== undefined ? { searchMode: raw.search_mode as "auto" | "named" } : {}),
              },
              context,
            ),
          );
        }
        if (action === "remove_stale") {
          if (raw.kind !== "sources") {
            throw new ContextConnectionsError(
              "invalid_kind",
              "remove_stale takes kind:sources. Only standalone Fold sources carry an availability state.",
            );
          }
          return toolResult(await service.removeStaleSources(context));
        }
        if (action === "unmanaged") {
          return toolResult(
            await listUnmanagedResources(
              raw.kind as string | undefined,
              typeof raw.limit === "number" ? raw.limit : undefined,
              typeof raw.query === "string" ? raw.query : undefined,
            ),
          );
        }
        throw new ContextConnectionsError("invalid_action", "Unknown context_connections action.");
      } catch (error) {
        return errorResult(error);
      }
    },
  };
}
