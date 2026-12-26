import { getContextConnectionsService } from "../../context-connections/default-service.js";
import {
  ContextConnectionsError,
  type ContextConnectionsBulkUpdateInput,
  type ContextConnectionsEntityProjectsInput,
  type ContextConnectionsInheritanceUpdateInput,
  type ContextConnectionsInspectInput,
  type ContextConnectionsPreviewInput,
} from "../../context-connections/types.js";
import { isOwnerOperatorCaller } from "./agent-config-writer.js";
import type { GatewayRequestHandlers } from "./types.js";

/**
 * The `context_connections.*` runtime methods: the Knowledge UI's view over
 * which agents can reach which context sources, and the project/global policy
 * writes behind it.
 *
 * Core handlers since plugin-migration chunk 23 (bodies verbatim from the
 * plugin's `rpc/context-connections.ts`, cutover batch 2; the registrar's
 * optional service injection became the test's `vi.mock` of
 * `default-service.ts`). The four were already classified by name in
 * `method-scopes.ts` while plugin-registered -- the three reads READ,
 * `bulk_update` WRITE -- so the cutover changes nothing about what they
 * resolve to. The `bulk_update` handler still refuses the legacy memory-ACL
 * fields by name: policy here is project/global only.
 */

function rpcError(error: unknown): Record<string, unknown> {
  if (error instanceof ContextConnectionsError) {
    return {
      error: error.code,
      message: error.message,
      ...(error.issues.length > 0 ? { issues: error.issues } : {}),
    };
  }
  return {
    error: "context_connections_failed",
    message: error instanceof Error ? error.message : String(error),
  };
}

export const contextConnectionsHandlers: GatewayRequestHandlers = {
  "context_connections.inspect": async ({ params, respond }) => {
    try {
      const input = (params ?? {}) as ContextConnectionsInspectInput;
      if (typeof input.project !== "string" || !input.project.trim()) {
        respond(false, { error: "project_required", message: "project is required" });
        return;
      }
      const service = await getContextConnectionsService();
      respond(true, await service.inspect(input, { actor: "ui" }));
    } catch (error) {
      respond(false, rpcError(error));
    }
  },

  "context_connections.entity_projects": async ({ params, respond }) => {
    try {
      const input = (params ?? {}) as ContextConnectionsEntityProjectsInput;
      if (typeof input.entityId !== "string" || !input.entityId.trim()) {
        respond(false, { error: "entity_id_required", message: "entityId is required" });
        return;
      }
      const service = await getContextConnectionsService();
      respond(true, await service.entityProjects(input, { actor: "ui" }));
    } catch (error) {
      respond(false, rpcError(error));
    }
  },

  "context_connections.preview": async ({ params, respond }) => {
    try {
      const input = (params ?? {}) as ContextConnectionsPreviewInput;
      if (typeof input.project !== "string" || !input.project.trim()) {
        respond(false, { error: "project_required", message: "project is required" });
        return;
      }
      const service = await getContextConnectionsService();
      respond(true, await service.preview(input, { actor: "ui" }));
    } catch (error) {
      respond(false, rpcError(error));
    }
  },

  "context_connections.bulk_update": async ({ params, respond, client }) => {
    if (client && !isOwnerOperatorCaller(client)) {
      respond(false, { error: "owner_only", message: "Only an owner connection may update context connections." });
      return;
    }
    try {
      const raw = params ?? {};
      if ("accessPreset" in raw || "confirmPublicWrite" in raw) {
        respond(false, {
          error: "memory_acl_update_not_supported",
          message:
            "Context connections manages project/global policy only. Use Memory admin for legacy ACL maintenance.",
        });
        return;
      }
      const input = raw as ContextConnectionsBulkUpdateInput;
      if (!input.allCurrentProjects && (typeof input.project !== "string" || !input.project.trim())) {
        respond(false, { error: "project_required", message: "project is required unless allCurrentProjects is true" });
        return;
      }
      const service = await getContextConnectionsService();
      respond(true, await service.bulkUpdate(input, { actor: "ui" }));
    } catch (error) {
      respond(false, rpcError(error));
    }
  },

  // Project parents (private-repo/1p/plans/projects/sections/07-project-parents.md C7): one project's
  // pass-on switch and its own access to an item it inherits. WRITE scope,
  // beside bulk_update. The service validates the item reference.
  "context_connections.inheritance_update": async ({ params, respond, client }) => {
    if (client && !isOwnerOperatorCaller(client)) {
      respond(false, {
        error: "owner_only",
        message: "Only an owner connection may update context connection inheritance.",
      });
      return;
    }
    try {
      const input = (params ?? {}) as ContextConnectionsInheritanceUpdateInput;
      if (typeof input.project !== "string" || !input.project.trim()) {
        respond(false, { error: "project_required", message: "project is required" });
        return;
      }
      const service = await getContextConnectionsService();
      respond(true, await service.inheritanceUpdate(input, { actor: "ui" }));
    } catch (error) {
      respond(false, rpcError(error));
    }
  },
};
