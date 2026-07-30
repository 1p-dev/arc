import type { OpenClawPluginApi } from "openclaw/plugin-sdk";

import {
  FoldRuntimeServiceError,
  getFoldRuntimeService,
  sanitiseFoldRuntimeError,
} from "../fold-runtime/service.js";
import { FoldReindexActionError } from "../fold-runtime/reindex.js";
import {
  foldAttach,
  foldDetach,
  foldGetProject,
  foldGetStats,
  foldHealth,
  foldListMemories,
  foldListProjects,
  foldReindex,
  foldSearch,
  foldStatus,
} from "../tools/fold-manager.js";

function runtimeIds(value: unknown): string[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) {
    throw new FoldRuntimeServiceError("invalid_runtime_ids", "runtime_ids must be an array.");
  }
  return value.map((item) => {
    if (typeof item !== "string" || !item.trim()) {
      throw new FoldRuntimeServiceError("invalid_runtime_ids", "Every runtime_id must be a non-empty string.");
    }
    return item.trim();
  });
}

function runtimeRpcError(error: unknown): {
  error: string;
  message: string;
  details?: Record<string, unknown>;
} {
  if (error instanceof FoldRuntimeServiceError || error instanceof FoldReindexActionError) {
    return {
      error: error.code,
      message: error.message,
      ...(error.details ? { details: error.details } : {}),
    };
  }
  const safe = sanitiseFoldRuntimeError(error);
  return { error: safe.code, message: safe.message };
}

/**
 * Register every `fold.*` gateway method. Backs the UI's Fold panel —
 * lets operators attach a workspace to a Fold project for semantic
 * indexing, query memory across the project, detach when done.
 *
 * All nine handlers are thin wrappers around `./src/tools/fold-manager.js`
 * helpers; no shared closure state with the rest of the plugin.
 */
export function registerFoldRpcs(api: OpenClawPluginApi): void {
  api.registerGatewayMethod("fold.status", async ({ respond }: any) => {
    try {
      const status = foldStatus();
      if (status.configured) {
        const health = await foldHealth().catch(() => null);
        respond(true, { ...status, healthy: !!health, version: health?.version });
      } else {
        respond(true, status);
      }
    } catch (error) {
      respond(false, { error: "fold_status_failed", message: (error as Error).message });
    }
  });

  api.registerGatewayMethod("fold.projects", async ({ respond }: any) => {
    try {
      const result = await foldListProjects();
      respond(true, result);
    } catch (error) {
      respond(false, { error: "fold_projects_failed", message: (error as Error).message });
    }
  });

  api.registerGatewayMethod("fold.attach", async ({ params, respond }: any) => {
    const { workspaceId, slug, name, description, include, exclude } = params as {
      workspaceId: string;
      slug?: string;
      name?: string;
      description?: string;
      include?: string[];
      exclude?: string[];
    };
    try {
      const project = await foldAttach({ workspaceId, slug, name, description, include, exclude });
      respond(true, project);
    } catch (error) {
      respond(false, { error: "fold_attach_failed", message: (error as Error).message });
    }
  });

  api.registerGatewayMethod("fold.detach", async ({ params, respond }: any) => {
    const { workspaceId } = params as { workspaceId: string };
    try {
      const result = await foldDetach(workspaceId);
      respond(true, result);
    } catch (error) {
      respond(false, { error: "fold_detach_failed", message: (error as Error).message });
    }
  });

  api.registerGatewayMethod("fold.project", async ({ params, respond }: any) => {
    const { workspaceId } = params as { workspaceId: string };
    try {
      const project = await foldGetProject(workspaceId);
      respond(true, project);
    } catch (error) {
      respond(false, { error: "fold_project_failed", message: (error as Error).message });
    }
  });

  api.registerGatewayMethod("fold.stats", async ({ params, respond }: any) => {
    const { workspaceId } = params as { workspaceId: string };
    try {
      const stats = await foldGetStats(workspaceId);
      respond(true, stats);
    } catch (error) {
      respond(false, { error: "fold_stats_failed", message: (error as Error).message });
    }
  });

  api.registerGatewayMethod("fold.reindex", async ({ params, respond }: any) => {
    // force = full rebuild (re-summarise every file, full token spend). Omitted
    // or false keeps the cheap incremental pass. The UI gates force behind a
    // confirmation that shows the index size; see ui FoldPanel.
    const { workspaceId, force, confirm_full_reindex } = params as {
      workspaceId: string;
      force?: boolean;
      confirm_full_reindex?: boolean;
    };
    try {
      const result = await foldReindex(workspaceId, {
        force: !!force,
        confirmFullReindex: confirm_full_reindex === true,
      });
      respond(true, result);
    } catch (error) {
      api.logger.warn(`[fold.reindex] ${error instanceof Error ? error.message : String(error)}`);
      respond(false, runtimeRpcError(error));
    }
  });

  api.registerGatewayMethod("fold.search", async ({ params, respond }: any) => {
    const { workspaceId, query, limit, min_score, source } = params as {
      workspaceId: string;
      query: string;
      limit?: number;
      min_score?: number;
      source?: "agent" | "file" | "git";
    };
    try {
      const result = await foldSearch(workspaceId, { query, limit, min_score, source });
      respond(true, result);
    } catch (error) {
      respond(false, { error: "fold_search_failed", message: (error as Error).message });
    }
  });

  api.registerGatewayMethod("fold.memories", async ({ params, respond }: any) => {
    const { workspaceId, limit, offset } = params as { workspaceId: string; limit?: number; offset?: number };
    try {
      const result = await foldListMemories(workspaceId, { limit, offset });
      respond(true, result);
    } catch (error) {
      respond(false, { error: "fold_memories_failed", message: (error as Error).message });
    }
  });

  api.registerGatewayMethod("fold.runtime.list", async ({ params, respond }: any) => {
    try {
      const result = await getFoldRuntimeService().list({
        refresh: params?.refresh === true,
      });
      respond(true, result);
    } catch (error) {
      api.logger.warn(`[fold.runtime.list] ${error instanceof Error ? error.message : String(error)}`);
      respond(false, runtimeRpcError(error));
    }
  });

  api.registerGatewayMethod("fold.runtime.health", async ({ params, respond }: any) => {
    try {
      const result = await getFoldRuntimeService().health(runtimeIds(params?.runtime_ids));
      respond(true, result);
    } catch (error) {
      api.logger.warn(`[fold.runtime.health] ${error instanceof Error ? error.message : String(error)}`);
      respond(false, runtimeRpcError(error));
    }
  });

  api.registerGatewayMethod("fold.runtime.usage", async ({ params, respond }: any) => {
    try {
      const range = params?.range;
      if (range !== undefined && range !== "24h" && range !== "7d") {
        throw new FoldRuntimeServiceError("invalid_range", "range must be 24h or 7d.");
      }
      const result = await getFoldRuntimeService().usage({
        runtime_ids: runtimeIds(params?.runtime_ids),
        ...(range ? { range } : {}),
        ...(typeof params?.from === "string" ? { from: params.from } : {}),
        ...(typeof params?.until === "string" ? { until: params.until } : {}),
      });
      respond(true, result);
    } catch (error) {
      api.logger.warn(`[fold.runtime.usage] ${error instanceof Error ? error.message : String(error)}`);
      respond(false, runtimeRpcError(error));
    }
  });

  api.registerGatewayMethod("fold.runtime.pause", async ({ params, respond, context }: any) => {
    try {
      const operationId = typeof params?.operation_id === "string"
        ? params.operation_id.trim()
        : "";
      if (
        Object.prototype.hasOwnProperty.call(params ?? {}, "until") &&
        params.until !== null &&
        typeof params.until !== "string"
      ) {
        throw new FoldRuntimeServiceError(
          "invalid_until",
          "until must be an RFC 3339 timestamp or null.",
        );
      }
      const pauseOptions: Parameters<ReturnType<typeof getFoldRuntimeService>["pause"]>[0] = {
        runtime_ids: runtimeIds(params?.runtime_ids),
        all: params?.all === true,
        ...(Object.prototype.hasOwnProperty.call(params ?? {}, "until")
          ? {
              until: params.until as string | null,
            }
          : {}),
        ...(operationId
          ? {
              progress: (event) => context?.broadcast?.("fold.runtime.bulk.progress", {
                operation_id: operationId,
                action: "pause",
                ...event,
              }),
            }
          : {}),
      };
      const result = await getFoldRuntimeService().pause(pauseOptions);
      context?.broadcast?.("fold.runtime.updated", { action: "pause" });
      respond(true, result);
    } catch (error) {
      api.logger.warn(`[fold.runtime.pause] ${error instanceof Error ? error.message : String(error)}`);
      respond(false, runtimeRpcError(error));
    }
  });

  api.registerGatewayMethod("fold.runtime.resume", async ({ params, respond, context }: any) => {
    try {
      const operationId = typeof params?.operation_id === "string"
        ? params.operation_id.trim()
        : "";
      const result = await getFoldRuntimeService().resume({
        runtime_ids: runtimeIds(params?.runtime_ids),
        all: params?.all === true,
        ...(operationId
          ? {
              progress: (event) => context?.broadcast?.("fold.runtime.bulk.progress", {
                operation_id: operationId,
                action: "resume",
                ...event,
              }),
            }
          : {}),
      });
      context?.broadcast?.("fold.runtime.updated", { action: "resume" });
      respond(true, result);
    } catch (error) {
      api.logger.warn(`[fold.runtime.resume] ${error instanceof Error ? error.message : String(error)}`);
      respond(false, runtimeRpcError(error));
    }
  });

  api.registerGatewayMethod("fold.runtime.reindex", async ({ params, respond, context }: any) => {
    try {
      const runtimeId = typeof params?.runtime_id === "string"
        ? params.runtime_id.trim()
        : "";
      if (!runtimeId) {
        throw new FoldRuntimeServiceError("runtime_id_required", "runtime_id is required.");
      }
      const result = await getFoldRuntimeService().reindex({
        runtime_id: runtimeId,
        force: params?.force === true,
        confirm_full_reindex: params?.confirm_full_reindex === true,
      });
      context?.broadcast?.("fold.runtime.updated", { action: "reindex", runtime_id: runtimeId });
      respond(true, result);
    } catch (error) {
      api.logger.warn(`[fold.runtime.reindex] ${error instanceof Error ? error.message : String(error)}`);
      respond(false, runtimeRpcError(error));
    }
  });
}
