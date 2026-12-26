import {
  FOLD_EMBEDDING_UNAVAILABLE_MESSAGE,
  isFoldEmbeddingUnavailableError,
} from "../../knowledge/fold-embedding-outage.js";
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
  foldWorkspaceProjectId,
} from "../../knowledge/fold-manager.js";
import { FoldReindexActionError } from "../../knowledge/fold-runtime/reindex.js";
import {
  FoldRuntimeServiceError,
  getFoldRuntimeService,
  sanitiseFoldRuntimeError,
} from "../../knowledge/fold-runtime/service.js";
import { findFoldUnindexedEntryByProject, foldUnindexedRpcPayload } from "../../knowledge/fold-unindexed.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { isOwnerOperatorCaller } from "./agent-config-writer.js";
import type { GatewayRequestHandlers } from "./types.js";

/**
 * The `fold.*` runtime methods: the UI's Fold panel (attach a workspace to a
 * Fold project for semantic indexing, query memory across the project, detach
 * when done) and the runtime controls behind the Fold admin surface.
 *
 * Core handlers since plugin-migration chunk 23 (bodies verbatim from the
 * plugin's `rpc/fold.ts`, cutover batch 2). All fifteen resolve to the WRITE
 * scope they resolved to as plugin registrations (`method-scopes.ts`); the
 * project handlers are thin wrappers around `knowledge/fold-manager.ts` and
 * the `fold.runtime.*` verbs around the one `FoldRuntimeService` instance --
 * no shared state lives here.
 */

const log = createSubsystemLogger("fold");

/**
 * Whether this gateway runs from the self-hosted compose bundle, which sets
 * `PLAYER_ONE_DEPLOY: compose` in its own `environment:`. The hosted chart
 * never sets it, so anything else (unset included) reads as not self-hosted
 * and the UI keeps its docker-command hints off.
 */
function selfHostedField(): { selfHosted?: true } {
  return process.env.PLAYER_ONE_DEPLOY === "compose" ? { selfHosted: true } : {};
}

function runtimeIds(value: unknown): string[] | undefined {
  if (value === undefined) {
    return undefined;
  }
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

export const foldHandlers: GatewayRequestHandlers = {
  "fold.status": async ({ respond }) => {
    try {
      const status = foldStatus();
      // `unindexed` is the sweep's cache and NOTHING else: no Fold call is made
      // to build it, on this or any other read path. A page that opens before
      // the first pass sees `checkedAt: null`, which means "not checked yet",
      // not "nothing is unindexed".
      const unindexed = foldUnindexedRpcPayload();
      if (status.configured) {
        const health = await foldHealth().catch(() => null);
        respond(true, { ...status, healthy: !!health, version: health?.version, unindexed, ...selfHostedField() });
      } else {
        respond(true, { ...status, unindexed, ...selfHostedField() });
      }
    } catch (error) {
      respond(false, { error: "fold_status_failed", message: (error as Error).message });
    }
  },

  "fold.projects": async ({ respond }) => {
    try {
      const result = await foldListProjects();
      respond(true, result);
    } catch (error) {
      respond(false, { error: "fold_projects_failed", message: (error as Error).message });
    }
  },

  "fold.attach": async ({ params, respond, client }) => {
    if (client && !isOwnerOperatorCaller(client)) {
      respond(false, { error: "owner_only", message: "Only an owner connection may attach Fold projects." });
      return;
    }
    const { workspaceId, slug, name, description, include, exclude, initialIndex } = params as {
      workspaceId: string;
      slug?: string;
      name?: string;
      description?: string;
      include?: string[];
      exclude?: string[];
      /** Queue the first index of a newly made project; the Knowledge tab sends it after its cost dialog. */
      initialIndex?: unknown;
    };
    try {
      const project = await foldAttach({
        workspaceId,
        slug,
        name,
        description,
        include,
        exclude,
        initialIndex: initialIndex === true,
      });
      respond(true, project);
    } catch (error) {
      respond(false, { error: "fold_attach_failed", message: (error as Error).message });
    }
  },

  "fold.detach": async ({ params, respond, client }) => {
    if (client && !isOwnerOperatorCaller(client)) {
      respond(false, { error: "owner_only", message: "Only an owner connection may detach Fold projects." });
      return;
    }
    const { workspaceId } = params as { workspaceId: string };
    try {
      const result = await foldDetach(workspaceId);
      respond(true, result);
    } catch (error) {
      respond(false, { error: "fold_detach_failed", message: (error as Error).message });
    }
  },

  "fold.project": async ({ params, respond }) => {
    const { workspaceId } = params as { workspaceId: string };
    try {
      const project = await foldGetProject(workspaceId);
      respond(true, project);
    } catch (error) {
      respond(false, { error: "fold_project_failed", message: (error as Error).message });
    }
  },

  "fold.stats": async ({ params, respond }) => {
    const { workspaceId } = params as { workspaceId: string };
    try {
      const stats = await foldGetStats(workspaceId);
      // Additive: every existing field is untouched. The block is read from the
      // sweep's cache, so this handler still makes exactly the one Fold call it
      // always made.
      const entry = findFoldUnindexedEntryByProject(foldWorkspaceProjectId(workspaceId));
      respond(true, { ...stats, unindexed: entry ? { runtime_id: entry.runtimeId, ...entry.block } : null });
    } catch (error) {
      respond(false, { error: "fold_stats_failed", message: (error as Error).message });
    }
  },

  "fold.reindex": async ({ params, respond, client }) => {
    if (client && !isOwnerOperatorCaller(client)) {
      respond(false, { error: "owner_only", message: "Only an owner connection may reindex Fold projects." });
      return;
    }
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
      log.warn(`[fold.reindex] ${error instanceof Error ? error.message : String(error)}`);
      respond(false, runtimeRpcError(error));
    }
  },

  "fold.search": async ({ params, respond }) => {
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
      // A provider outage is its own answer, not a search failure: Fold keeps
      // the index and recovers by itself (1p-dev/fold#41).
      if (isFoldEmbeddingUnavailableError(error)) {
        respond(false, { error: "fold_embedding_unavailable", message: FOLD_EMBEDDING_UNAVAILABLE_MESSAGE });
        return;
      }
      respond(false, { error: "fold_search_failed", message: (error as Error).message });
    }
  },

  "fold.memories": async ({ params, respond }) => {
    const { workspaceId, limit, offset } = params as { workspaceId: string; limit?: number; offset?: number };
    try {
      const result = await foldListMemories(workspaceId, { limit, offset });
      respond(true, result);
    } catch (error) {
      respond(false, { error: "fold_memories_failed", message: (error as Error).message });
    }
  },

  "fold.runtime.list": async ({ params, respond }) => {
    try {
      const result = await getFoldRuntimeService().list({
        refresh: params?.refresh === true,
      });
      respond(true, result);
    } catch (error) {
      log.warn(`[fold.runtime.list] ${error instanceof Error ? error.message : String(error)}`);
      respond(false, runtimeRpcError(error));
    }
  },

  "fold.runtime.health": async ({ params, respond }) => {
    try {
      const result = await getFoldRuntimeService().health(runtimeIds(params?.runtime_ids));
      respond(true, result);
    } catch (error) {
      log.warn(`[fold.runtime.health] ${error instanceof Error ? error.message : String(error)}`);
      respond(false, runtimeRpcError(error));
    }
  },

  "fold.runtime.usage": async ({ params, respond }) => {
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
      log.warn(`[fold.runtime.usage] ${error instanceof Error ? error.message : String(error)}`);
      respond(false, runtimeRpcError(error));
    }
  },

  "fold.runtime.pause": async ({ params, respond, context, client }) => {
    if (client && !isOwnerOperatorCaller(client)) {
      respond(false, { error: "owner_only", message: "Only an owner connection may pause Fold runtimes." });
      return;
    }
    try {
      const operationId = typeof params?.operation_id === "string" ? params.operation_id.trim() : "";
      if (
        Object.prototype.hasOwnProperty.call(params ?? {}, "until") &&
        params.until !== null &&
        typeof params.until !== "string"
      ) {
        throw new FoldRuntimeServiceError("invalid_until", "until must be an RFC 3339 timestamp or null.");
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
              progress: (event) =>
                context?.broadcast?.("fold.runtime.bulk.progress", {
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
      log.warn(`[fold.runtime.pause] ${error instanceof Error ? error.message : String(error)}`);
      respond(false, runtimeRpcError(error));
    }
  },

  "fold.runtime.resume": async ({ params, respond, context, client }) => {
    if (client && !isOwnerOperatorCaller(client)) {
      respond(false, { error: "owner_only", message: "Only an owner connection may resume Fold runtimes." });
      return;
    }
    try {
      const operationId = typeof params?.operation_id === "string" ? params.operation_id.trim() : "";
      const result = await getFoldRuntimeService().resume({
        runtime_ids: runtimeIds(params?.runtime_ids),
        all: params?.all === true,
        ...(operationId
          ? {
              progress: (event) =>
                context?.broadcast?.("fold.runtime.bulk.progress", {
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
      log.warn(`[fold.runtime.resume] ${error instanceof Error ? error.message : String(error)}`);
      respond(false, runtimeRpcError(error));
    }
  },

  "fold.runtime.reindex": async ({ params, respond, context, client }) => {
    if (client && !isOwnerOperatorCaller(client)) {
      respond(false, { error: "owner_only", message: "Only an owner connection may reindex Fold runtimes." });
      return;
    }
    try {
      const runtimeId = typeof params?.runtime_id === "string" ? params.runtime_id.trim() : "";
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
      log.warn(`[fold.runtime.reindex] ${error instanceof Error ? error.message : String(error)}`);
      respond(false, runtimeRpcError(error));
    }
  },

  /**
   * Retry the files Fold could not index (task #86).
   *
   * `paths` is optional and is the point of the verb: with it, Fold indexes
   * exactly those files; without it, the project is reindexed incrementally.
   * Never a force reindex -- that is `fold.runtime.reindex` with its own
   * confirmation gate.
   */
  "fold.runtime.retry_unindexed": async ({ params, respond, context, client }) => {
    if (client && !isOwnerOperatorCaller(client)) {
      respond(false, {
        error: "owner_only",
        message: "Only an owner connection may retry unindexed Fold files.",
      });
      return;
    }
    try {
      const runtimeId = typeof params?.runtime_id === "string" ? params.runtime_id.trim() : "";
      if (!runtimeId) {
        throw new FoldRuntimeServiceError("runtime_id_required", "runtime_id is required.");
      }
      const rawPaths = params?.paths;
      if (rawPaths !== undefined && !Array.isArray(rawPaths)) {
        throw new FoldRuntimeServiceError("invalid_paths", "paths must be an array of file paths.");
      }
      const paths = (rawPaths as unknown[] | undefined)?.map((value) => {
        if (typeof value !== "string" || !value.trim()) {
          throw new FoldRuntimeServiceError("invalid_paths", "Every path must be a non-empty string.");
        }
        return value.trim();
      });
      const result = await getFoldRuntimeService().retryUnindexed({ runtime_id: runtimeId, paths });
      context?.broadcast?.("fold.runtime.updated", { action: "retry_unindexed", runtime_id: runtimeId });
      respond(true, result);
    } catch (error) {
      log.warn(`[fold.runtime.retry_unindexed] ${error instanceof Error ? error.message : String(error)}`);
      respond(false, runtimeRpcError(error));
    }
  },
};
