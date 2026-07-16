import { getContextConnectionsService } from "../context-connections/default-service.js";
import type { ContextConnectionsService } from "../context-connections/service.js";
import { ContextConnectionsError } from "../context-connections/types.js";

type ServiceProvider =
  | ContextConnectionsService
  | (() => ContextConnectionsService | Promise<ContextConnectionsService>);
type CurrentProjectProvider = (sessionKey?: string) => string | Promise<string>;

async function resolveService(provider?: ServiceProvider): Promise<ContextConnectionsService> {
  if (!provider) return getContextConnectionsService();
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
    return toolResult({
      ok: false,
      error: error.code,
      message: error.message,
      ...(error.issues.length > 0 ? { issues: error.issues } : {}),
    }, true);
  }
  return toolResult({
    ok: false,
    error: "context_connections_failed",
    message: error instanceof Error ? error.message : String(error),
  }, true);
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
      "Inspect and manage which agents, Memory Spaces, Workspaces and standalone Fold sources apply to a project. preview shows the exact effective context for an agent. bulk_update keeps project membership separate from Memory access and supports use_for_context, use_for_work, read_only and remove_access. The current chat project is used unless project or all_current_projects is supplied.",
    parameters: {
      type: "object",
      properties: {
        action: { type: "string", enum: ["inspect", "preview", "bulk_update"] },
        project: { type: "string", description: "Project id or exact name. Defaults to the current chat project." },
        kind: { type: "string", enum: ["agents", "memory_spaces", "workspaces", "sources"] },
        membership: { type: "string", enum: ["linked", "available", "all"] },
        query: { type: "string" },
        cursor: { type: "string", description: "Opaque cursor returned by inspect." },
        limit: { type: "integer", minimum: 1, maximum: 100 },
        agent_id: { type: "string", description: "Agent to preview or project into Memory Space access rows. preview defaults to the caller." },
        all_current_projects: { type: "boolean", description: "Expand this update to every project that exists now. Cannot be combined with project." },
        agent_ids: { type: "array", items: { type: "string" } },
        memory_ids: { type: "array", items: { type: "string" } },
        workspace_ids: { type: "array", items: { type: "string" } },
        source_ids: { type: "array", items: { type: "string" } },
        membership_action: {
          type: "string",
          enum: ["ensure", "remove"],
          description: "Add or remove the selected entities from projects. This never changes Memory access.",
        },
        access_preset: {
          type: "string",
          enum: ["use_for_context", "use_for_work", "read_only", "remove_access"],
          description: "Apply shared Agent-to-Memory access for every selected pair. This ACL is shared across projects, not scoped to project; current-project membership is a separate membership_action. remove_access never removes project membership.",
        },
        confirm_public_write: { type: "boolean" },
        confirm_sandbox_targets: { type: "boolean" },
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
          : await import("../projects.js").then(({ getSessionProjectId }) =>
              getSessionProjectId(sessionKey ?? ""));
        const context = {
          actor: callerAgentId || "agent",
          currentProjectId,
          callerAgentId,
          requireProjectAccess: true,
        };
        const service = await resolveService(serviceProvider);
        if (action === "inspect") {
          return toolResult(await service.inspect({
            project: typeof raw.project === "string" ? raw.project : undefined,
            kind: raw.kind as "agents" | "memory_spaces" | "workspaces" | "sources",
            membership: raw.membership as "linked" | "available" | "all" | undefined,
            query: typeof raw.query === "string" ? raw.query : undefined,
            cursor: typeof raw.cursor === "string" ? raw.cursor : undefined,
            limit: typeof raw.limit === "number" ? raw.limit : undefined,
            agentId: typeof raw.agent_id === "string" ? raw.agent_id : undefined,
          }, context));
        }
        if (action === "preview") {
          const preview = await service.preview({
            project: typeof raw.project === "string" ? raw.project : undefined,
            agentId: typeof raw.agent_id === "string" && raw.agent_id.trim()
              ? raw.agent_id
              : callerAgentId,
          }, context);
          return toolResult(slimPreviewForTool(preview));
        }
        if (action === "bulk_update") {
          return toolResult(await service.bulkUpdate({
            project: typeof raw.project === "string" ? raw.project : undefined,
            allCurrentProjects: raw.all_current_projects === true,
            agentIds: raw.agent_ids as string[] | undefined,
            memoryIds: raw.memory_ids as string[] | undefined,
            workspaceIds: raw.workspace_ids as string[] | undefined,
            sourceIds: raw.source_ids as string[] | undefined,
            membershipAction: raw.membership_action as "ensure" | "remove" | undefined,
            accessPreset: raw.access_preset as
              | "use_for_context"
              | "use_for_work"
              | "read_only"
              | "remove_access"
              | undefined,
            confirmPublicWrite: raw.confirm_public_write === true,
            confirmSandboxTargets: raw.confirm_sandbox_targets === true,
          }, context));
        }
        throw new ContextConnectionsError("invalid_action", "Unknown context_connections action.");
      } catch (error) {
        return errorResult(error);
      }
    },
  };
}
