/**
 * Search index agent tools -- expose full-text search operations as tools the AI agent can call.
 */

import { getReindexSchedulerStats } from "../../events/init.js";
import {
  getSearchIndexerStatus,
  querySearchIndex,
  triggerSearchIndexerFullReindex,
  type SearchQueryParams,
} from "../../search/search-indexer.js";

function ok(data: Record<string, unknown>) {
  return { status: "ok", ...data };
}

function err(code: string, message: string) {
  return { status: "error", error: code, message };
}

// ---------------------------------------------------------------------------
// search_query — full-text search across all indexed content
// ---------------------------------------------------------------------------

export function createSearchQueryTool() {
  return {
    name: "search_query",
    label: "Search",
    description:
      "Full-text search across jobs, tasks, sessions, chat messages, workspace files, agents, skills, and configuration.",
    parameters: {
      type: "object",
      required: ["q"],
      properties: {
        q: { type: "string", description: "Search query string" },
        type: {
          type: "string",
          description:
            'Filter by document type: "job", "task", "session", "session_message", "workspace_file", "agent", "openclaw_skill", "openclaw_config"',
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
        // Bound the queue wait on the shared indexer gate: a saturated
        // backend returns a clean error instead of parking the tool call.
        const result = await querySearchIndex(
          {
            q: q || "",
            type,
            filter,
            limit,
            offset,
          },
          { admitWithinMs: 8_000 },
        );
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
    description: "Check health and statistics of the search index.",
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
    description: "Trigger a full reindex of all searchable content.",
    parameters: { type: "object", properties: {} },
    async execute() {
      try {
        const result = await triggerSearchIndexerFullReindex();
        if (!result.ok) {
          return err("search_reindex_failed", result.error ?? "unknown error");
        }
        // alreadyRunning matters to the caller: it means no new run started and runId
        // names the sweep that was already in flight (drivers polling for "their" run id
        // on 2026-08-17 could not tell they had attached to the startup sweep).
        return ok({
          runId: result.runId,
          accepted: result.accepted,
          alreadyRunning: result.alreadyRunning,
          indexed: result.indexed,
          deleted: result.deleted,
        });
      } catch (error) {
        return err("search_reindex_failed", (error as Error).message);
      }
    },
  };
}
