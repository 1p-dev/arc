import type { OpenClawPluginApi } from "easy/plugin-sdk";

import { getContextConnectionsService } from "../context-connections/default-service.js";
import type { ContextConnectionsService } from "easy/plugin-sdk/easy-context-sources";
import {
  ContextConnectionsError,
  type ContextConnectionsBulkUpdateInput,
  type ContextConnectionsEntityProjectsInput,
  type ContextConnectionsInspectInput,
  type ContextConnectionsPreviewInput,
} from "easy/plugin-sdk/easy-context-sources";

type ServiceProvider =
  | ContextConnectionsService
  | (() => ContextConnectionsService | Promise<ContextConnectionsService>);

async function serviceFrom(provider?: ServiceProvider): Promise<ContextConnectionsService> {
  if (!provider) return getContextConnectionsService();
  return typeof provider === "function" ? provider() : provider;
}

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

export function registerContextConnectionsRpcs(
  api: OpenClawPluginApi,
  serviceProvider?: ServiceProvider,
): void {
  api.registerGatewayMethod("context_connections.inspect", async ({ params, respond }: any) => {
    try {
      const input = (params ?? {}) as ContextConnectionsInspectInput;
      if (typeof input.project !== "string" || !input.project.trim()) {
        respond(false, { error: "project_required", message: "project is required" });
        return;
      }
      const service = await serviceFrom(serviceProvider);
      respond(true, await service.inspect(input, { actor: "ui" }));
    } catch (error) {
      respond(false, rpcError(error));
    }
  });

  api.registerGatewayMethod("context_connections.entity_projects", async ({ params, respond }: any) => {
    try {
      const input = (params ?? {}) as ContextConnectionsEntityProjectsInput;
      if (typeof input.entityId !== "string" || !input.entityId.trim()) {
        respond(false, { error: "entity_id_required", message: "entityId is required" });
        return;
      }
      const service = await serviceFrom(serviceProvider);
      respond(true, await service.entityProjects(input, { actor: "ui" }));
    } catch (error) {
      respond(false, rpcError(error));
    }
  });

  api.registerGatewayMethod("context_connections.preview", async ({ params, respond }: any) => {
    try {
      const input = (params ?? {}) as ContextConnectionsPreviewInput;
      if (typeof input.project !== "string" || !input.project.trim()) {
        respond(false, { error: "project_required", message: "project is required" });
        return;
      }
      const service = await serviceFrom(serviceProvider);
      respond(true, await service.preview(input, { actor: "ui" }));
    } catch (error) {
      respond(false, rpcError(error));
    }
  });

  api.registerGatewayMethod("context_connections.bulk_update", async ({ params, respond }: any) => {
    try {
      const raw = (params ?? {}) as Record<string, unknown>;
      if ("accessPreset" in raw || "confirmPublicWrite" in raw) {
        respond(false, {
          error: "memory_acl_update_not_supported",
          message: "Context connections manages project/global policy only. Use Memory admin for legacy ACL maintenance.",
        });
        return;
      }
      const input = raw as ContextConnectionsBulkUpdateInput;
      if (!input.allCurrentProjects && (typeof input.project !== "string" || !input.project.trim())) {
        respond(false, { error: "project_required", message: "project is required unless allCurrentProjects is true" });
        return;
      }
      const service = await serviceFrom(serviceProvider);
      respond(true, await service.bulkUpdate(input, { actor: "ui" }));
    } catch (error) {
      respond(false, rpcError(error));
    }
  });
}
