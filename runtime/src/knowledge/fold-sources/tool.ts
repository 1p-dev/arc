import { getFoldSourcesService } from "./default-service.js";
import { cleanFoldSourceBackend } from "./fold-space.js";
import { type FoldSourcesService } from "./service.js";
import { FoldSourcesError, optionalFoldSourceCredentialRef, rejectLegacyFoldSourceCredentialInput } from "./types.js";

type ServiceProvider = FoldSourcesService | (() => FoldSourcesService | Promise<FoldSourcesService>);
type CurrentProjectProvider = (sessionKey?: string) => string | Promise<string>;

async function resolveService(provider?: ServiceProvider): Promise<FoldSourcesService> {
  if (!provider) {
    return getFoldSourcesService();
  }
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
    return result(
      {
        ok: false,
        error: error.code,
        message: error.message,
        ...(error.details ? { details: error.details } : {}),
      },
      true,
    );
  }
  return result(
    {
      ok: false,
      error: "fold_sources_failed",
      message: error instanceof Error ? error.message : String(error),
    },
    true,
  );
}

const NativeVaultRefSchema = {
  type: "object",
  additionalProperties: false,
  required: ["source", "provider", "id"],
  properties: {
    source: { type: "string", const: "vault" },
    provider: { type: "string", const: "player-one" },
    id: { type: "string", minLength: 1, maxLength: 200 },
  },
} as const;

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
      "List and manage explicitly added custom Fold sources for a project. Lists exclude discovered catalogue sources and Fold bindings derived from Memory Spaces and Workspaces. An explicit create may register a non-derived catalogue identity as custom; update, delete and project-link mutations reject non-custom or resource-derived sources. A Fold endpoint this instance registers opens with the instance's own credential, so credential_ref is only for another server's Fold, and is then a permanent native credential_ref. It sends that key to endpoint_url, so it must be a key the operator typed for this source in a form card's secret field you asked for, used within half an hour, or the key a source or memory account already sends to that same address; any other Vault item is refused, and so is moving a source with a key to a new endpoint_url without a fresh one. Raw credentials and legacy vault: tokens are rejected. The current chat project is used by default. To connect a Fold Space (hosted Fold), create with backend \"fold-spaces\", endpoint_url set to the space's query address, fold_project_id set to its space id, optional control_url, and a credential_ref holding a personal access token with the fold area; the space is then searched and read as fold:<space id>. A refusal names what Fold Spaces said and why, so report it as given. A memory (a space to search and save to as memory, from the operator's Fold or Fold Community account) is connected with memory_accounts instead: a space is connected once, so a plain source for a space a memory account holds is refused.",
    parameters: {
      type: "object",
      properties: {
        action: { type: "string", enum: ["list", "create", "update", "delete"] },
        project: {
          type: "string",
          description: "Project id or exact name. Defaults to the current chat project.",
        },
        query: {
          type: "string",
          maxLength: 200,
          description: "List only. Search display names, endpoints, Fold project IDs and source IDs.",
        },
        cursor: { type: "string" },
        limit: { type: "integer", minimum: 1, maximum: 100 },
        id: { type: "string", description: "Fold Source id. Required for update and delete." },
        display_name: { type: "string", description: "Human-readable name. Required for create." },
        backend: {
          type: "string",
          enum: ["fold", "fold-spaces"],
          description:
            "Create only. fold (Fold Opensource, the default) or fold-spaces (a Fold Space). A source keeps its backend.",
        },
        endpoint_url: {
          type: "string",
          description: "Fold endpoint URL, or a Fold Space's query address. HTTPS is required except for localhost.",
        },
        fold_project_id: {
          type: "string",
          description:
            "Durable Fold project UUID. On a Fold endpoint this instance registers, its slug is accepted and stored as the UUID it resolves to. For a Fold Space, its space id.",
        },
        control_url: {
          type: "string",
          description: "Fold Spaces only. The space's control address, where changes go. HTTPS.",
        },
        credential_ref: {
          ...NativeVaultRefSchema,
          description:
            "Optional permanent native VaultRef: a key the operator typed for this source in a form card's secret field in the last half hour, or one a source or memory account already sends to endpoint_url. Raw strings and legacy vault: tokens are invalid.",
        },
        link_to_project: {
          type: "boolean",
          description:
            "Create/update only. Whether this standalone source applies to the selected project. Defaults true on create.",
        },
        confirm: {
          type: "string",
          description:
            "Delete only. Exact Fold Source id. Deletion removes its project links and saved API key, but never deletes the Fold project.",
        },
      },
      required: ["action"],
    },
    async execute(_id: string, raw: Record<string, unknown>) {
      try {
        const agentId = typeof callerAgentId === "string" ? callerAgentId.trim() : "";
        if (!agentId) {
          throw new FoldSourcesError("caller_identity_required", "A caller agent identity is required.");
        }
        if (agentId === "passthrough") {
          throw new FoldSourcesError(
            "passthrough_agent_not_manageable",
            "The passthrough agent cannot manage Fold Sources.",
          );
        }
        const action = typeof raw.action === "string" ? raw.action : "";
        const project = typeof raw.project === "string" ? raw.project : undefined;
        const currentProjectId = project
          ? undefined
          : currentProjectProvider
            ? await currentProjectProvider(sessionKey)
            : await import("../../projects/store.js").then(({ getSessionProjectId }) =>
                getSessionProjectId(sessionKey ?? ""),
              );
        const service = await resolveService(serviceProvider);
        const context = {
          actor: agentId,
          currentProjectId,
          callerAgentId: agentId,
          requireProjectAccess: true,
        };

        if (action === "list") {
          return result(
            await service.list(
              {
                project,
                query: typeof raw.query === "string" ? raw.query : undefined,
                cursor: typeof raw.cursor === "string" ? raw.cursor : undefined,
                limit: typeof raw.limit === "number" ? raw.limit : undefined,
              },
              context,
            ),
          );
        }
        if (action === "create") {
          rejectLegacyFoldSourceCredentialInput(raw);
          return result(
            await service.create(
              {
                project,
                displayName: typeof raw.display_name === "string" ? raw.display_name : "",
                backend: cleanFoldSourceBackend(raw.backend),
                endpointUrl: typeof raw.endpoint_url === "string" ? raw.endpoint_url : "",
                foldProjectId: typeof raw.fold_project_id === "string" ? raw.fold_project_id : "",
                controlUrl: typeof raw.control_url === "string" ? raw.control_url : undefined,
                credentialRef: optionalFoldSourceCredentialRef(raw.credential_ref),
                linkToProject: raw.link_to_project !== false,
              },
              context,
            ),
          );
        }
        if (action === "update") {
          rejectLegacyFoldSourceCredentialInput(raw);
          return result(
            await service.update(
              {
                project,
                id: typeof raw.id === "string" ? raw.id : "",
                displayName: typeof raw.display_name === "string" ? raw.display_name : undefined,
                endpointUrl: typeof raw.endpoint_url === "string" ? raw.endpoint_url : undefined,
                foldProjectId: typeof raw.fold_project_id === "string" ? raw.fold_project_id : undefined,
                controlUrl: typeof raw.control_url === "string" ? raw.control_url : undefined,
                credentialRef: optionalFoldSourceCredentialRef(raw.credential_ref),
                linkToProject: typeof raw.link_to_project === "boolean" ? raw.link_to_project : undefined,
              },
              context,
            ),
          );
        }
        if (action === "delete") {
          return result(
            await service.delete(
              {
                project,
                id: typeof raw.id === "string" ? raw.id : "",
                confirm: typeof raw.confirm === "string" ? raw.confirm : undefined,
              },
              context,
            ),
          );
        }
        throw new FoldSourcesError("invalid_action", "Unknown fold_sources action.");
      } catch (error) {
        return errorResult(error);
      }
    },
  };
}
