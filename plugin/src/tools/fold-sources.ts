import { getFoldSourcesService } from "../fold-sources/default-service.js";
import type { FoldSourcesService } from "../fold-sources/service.js";
import { FoldSourcesError } from "../fold-sources/types.js";
import { vaultConsumeOnce } from "../vault.js";

type ServiceProvider =
  | FoldSourcesService
  | (() => FoldSourcesService | Promise<FoldSourcesService>);
type CurrentProjectProvider = (sessionKey?: string) => string | Promise<string>;

async function resolveService(provider?: ServiceProvider): Promise<FoldSourcesService> {
  if (!provider) return getFoldSourcesService();
  return typeof provider === "function" ? provider() : provider;
}

function result(data: unknown, isError = false) {
  return {
    content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }],
    ...(isError ? { isError: true } : {}),
  };
}

function errorResult(error: unknown) {
  if (error instanceof FoldSourcesError) {
    return result({
      ok: false,
      error: error.code,
      message: error.message,
      ...(error.details ? { details: error.details } : {}),
    }, true);
  }
  return result({
    ok: false,
    error: "fold_sources_failed",
    message: error instanceof Error ? error.message : String(error),
  }, true);
}

function consumeSecretToken(value: unknown): string | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  const token = typeof value === "string" ? value.trim() : "";
  if (!token.startsWith("vault:")) {
    throw new FoldSourcesError(
      "secret_token_required",
      "Collect the API key with a user_prompt secret field and pass its vault token. Do not put a raw key in chat or tool arguments.",
    );
  }
  const secret = vaultConsumeOnce(token); // secret-scan-ok: one-use runtime vault value
  if (!secret) {
    throw new FoldSourcesError(
      "secret_token_expired",
      "The secure API key entry expired. Ask for it again with a user_prompt secret field, then retry with the new vault token.",
    );
  }
  return secret;
}

export function createFoldSourcesTool(
  callerAgentId: string,
  sessionKey?: string,
  serviceProvider?: ServiceProvider,
  currentProjectProvider?: CurrentProjectProvider,
) {
  return {
    name: "fold_sources",
    label: "Fold Sources",
    description:
      "List and manage explicitly added custom Fold sources for an Easy project. Lists exclude discovered catalogue sources and Fold bindings derived from Memory Spaces and Workspaces. An explicit create may register a non-derived catalogue identity as custom; update, delete and project-link mutations reject non-custom or resource-derived sources. Create/update accepts only a vault token from a user_prompt secret field, never a raw API key. The current chat project is used by default.",
    parameters: {
      type: "object",
      properties: {
        action: { type: "string", enum: ["list", "create", "update", "delete"] },
        project: { type: "string", description: "Easy project id or exact name. Defaults to the current chat project." },
        query: {
          type: "string",
          maxLength: 200,
          description: "List only. Search display names, endpoints, Fold project IDs and source IDs.",
        },
        cursor: { type: "string" },
        limit: { type: "integer", minimum: 1, maximum: 100 },
        id: { type: "string", description: "Easy Fold Source id. Required for update and delete." },
        display_name: { type: "string", description: "Human-readable name. Required for create." },
        endpoint_url: { type: "string", description: "Fold endpoint URL. HTTPS is required except for localhost." },
        fold_project_id: { type: "string", description: "Durable Fold project UUID, not its name or slug." },
        api_key_token: {
          type: "string",
          description: "Optional vault: token returned by user_prompt type:secret. Never pass a raw API key.",
        },
        link_to_project: {
          type: "boolean",
          description: "Create/update only. Whether this standalone source applies to the selected Easy project. Defaults true on create.",
        },
        confirm: {
          type: "string",
          description: "Delete only. Exact Fold Source id. Deletion removes its Easy project links and saved API key, but never deletes the Fold project.",
        },
      },
      required: ["action"],
    },
    async execute(_id: string, raw: Record<string, unknown>) {
      try {
        const agentId = typeof callerAgentId === "string" ? callerAgentId.trim() : "";
        if (!agentId) throw new FoldSourcesError("caller_identity_required", "A caller agent identity is required.");
        if (agentId === "passthrough") {
          throw new FoldSourcesError("passthrough_agent_not_manageable", "The passthrough agent cannot manage Fold Sources.");
        }
        const action = typeof raw.action === "string" ? raw.action : "";
        const project = typeof raw.project === "string" ? raw.project : undefined;
        const currentProjectId = project
          ? undefined
          : currentProjectProvider
            ? await currentProjectProvider(sessionKey)
            : await import("../projects.js").then(({ getSessionProjectId }) =>
                getSessionProjectId(sessionKey ?? ""));
        const service = await resolveService(serviceProvider);
        const context = {
          actor: agentId,
          currentProjectId,
          callerAgentId: agentId,
          requireProjectAccess: true,
        };

        if (action === "list") {
          return result(await service.list({
            project,
            query: typeof raw.query === "string" ? raw.query : undefined,
            cursor: typeof raw.cursor === "string" ? raw.cursor : undefined,
            limit: typeof raw.limit === "number" ? raw.limit : undefined,
          }, context));
        }
        if (action === "create") {
          return result(await service.create({
            project,
            displayName: typeof raw.display_name === "string" ? raw.display_name : "",
            endpointUrl: typeof raw.endpoint_url === "string" ? raw.endpoint_url : "",
            foldProjectId: typeof raw.fold_project_id === "string" ? raw.fold_project_id : "",
            apiKey: consumeSecretToken(raw.api_key_token), // secret-scan-ok: one-use runtime vault value
            linkToProject: raw.link_to_project !== false,
          }, context));
        }
        if (action === "update") {
          return result(await service.update({
            project,
            id: typeof raw.id === "string" ? raw.id : "",
            displayName: typeof raw.display_name === "string" ? raw.display_name : undefined,
            endpointUrl: typeof raw.endpoint_url === "string" ? raw.endpoint_url : undefined,
            foldProjectId: typeof raw.fold_project_id === "string" ? raw.fold_project_id : undefined,
            apiKey: consumeSecretToken(raw.api_key_token), // secret-scan-ok: one-use runtime vault value
            linkToProject: typeof raw.link_to_project === "boolean" ? raw.link_to_project : undefined,
          }, context));
        }
        if (action === "delete") {
          return result(await service.delete({
            project,
            id: typeof raw.id === "string" ? raw.id : "",
            confirm: typeof raw.confirm === "string" ? raw.confirm : undefined,
          }, context));
        }
        throw new FoldSourcesError("invalid_action", "Unknown fold_sources action.");
      } catch (error) {
        return errorResult(error);
      }
    },
  };
}
