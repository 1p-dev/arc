/**
 * Search index agent tools -- expose full-text search operations as tools the AI agent can call.
 */

import {
  getSearchIndexerStatus,
  querySearchIndex,
  triggerSearchIndexerFullReindex,
  type SearchQueryParams,
} from "../events/search-indexer.js";
import { getReindexSchedulerStats } from "../events/init.js";

function ok(data: Record<string, unknown>) {
  return { status: "ok", ...data };
}

function err(code: string, message: string) {
  return { status: "error", error: code, message };
}

// ---------------------------------------------------------------------------
// search_query — full-text search across jobs, tasks, and workspace files
// ---------------------------------------------------------------------------

export function createSearchQueryTool() {
  return {
    name: "search_query",
    label: "Search",
    description:
      "Full-text search across all indexed content: jobs, tasks, workspace files, and configuration. " +
      "Returns ranked results with highlighted matches.",
    parameters: {
      type: "object",
      required: ["q"],
      properties: {
        q: { type: "string", description: "Search query string" },
        type: {
          type: "string",
          description:
            'Filter by document type: "job", "task", "workspace_file", "openclaw_config", "openclaw_skill"',
        },
        filter: {
          type: "string",
          description: "Meilisearch filter expression (e.g. 'scope_key = \"job:abc\"')",
        },
        limit: {
          type: "number",
          description: "Max results to return (1-100, default 25)",
        },
        offset: {
          type: "number",
          description: "Offset for pagination (default 0)",
        },
      },
    },
    async execute(_id: string, params: Record<string, unknown>) {
      const { q, type, filter, limit, offset } = params as SearchQueryParams;
      try {
        const result = await querySearchIndex({
          q: q || "",
          type,
          filter,
          limit,
          offset,
        });
        return ok({
          hits: result.hits,
          query: result.query,
          processingTimeMs: result.processingTimeMs,
          estimatedTotalHits: result.estimatedTotalHits,
        });
      } catch (error) {
        return err("search_query_failed", (error as Error).message);
      }
    },
  };
}

// ---------------------------------------------------------------------------
// search_index_status — check search indexer health and statistics
// ---------------------------------------------------------------------------

export function createSearchIndexStatusTool() {
  return {
    name: "search_index_status",
    label: "Search Index Status",
    description:
      "Check the health and statistics of the full-text search index. " +
      "Returns document counts by type, recent sync runs, watcher status, and any errors.",
    parameters: { type: "object", properties: {} },
    async execute() {
      try {
        const result = await getSearchIndexerStatus();
        const watchers = getReindexSchedulerStats();
        return ok({ ...result, watchers });
      } catch (error) {
        return err("search_index_status_failed", (error as Error).message);
      }
    },
  };
}

// ---------------------------------------------------------------------------
// search_reindex — trigger a full reindex of all content
// ---------------------------------------------------------------------------

export function createSearchReindexTool() {
  return {
    name: "search_reindex",
    label: "Search Reindex",
    description:
      "Trigger a full reindex of all searchable content (jobs, tasks, workspace files, OpenClaw config). " +
      "The reindex runs synchronously and returns counts of indexed and deleted documents.",
    parameters: { type: "object", properties: {} },
    async execute() {
      try {
        const result = await triggerSearchIndexerFullReindex();
        if (!result.ok) {
          return err("search_reindex_failed", result.error ?? "unknown error");
        }
        return ok({
          runId: result.runId,
          indexed: result.indexed,
          deleted: result.deleted,
        });
      } catch (error) {
        return err("search_reindex_failed", (error as Error).message);
      }
    },
  };
}
