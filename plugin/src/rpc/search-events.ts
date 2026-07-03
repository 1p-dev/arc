import type { OpenClawPluginApi } from "openclaw/plugin-sdk";

import { getReindexSchedulerStats } from "../events/init.js";
import {
  getSearchIndexerStatus,
  querySearchIndex,
  triggerSearchIndexerFullReindex,
  type SearchQueryParams,
} from "../events/search-indexer.js";
import { getLatestDomainEventSeq, listDomainEventsSince } from "../events/store.js";
import type { DomainEventType } from "../events/types.js";

/**
 * Register the two small but related RPC groups that share the
 * `src/events/` backing module:
 *   - orchestration.events.since / .cursor — domain event tail (used by
 *     the UI's live activity feed and the `/events` debug surface)
 *   - search.index.status / .reindexFull / .query — control + read for
 *     the workspace search indexer
 *
 * Five handlers, all thin wrappers around `src/events/*` helpers.
 */
export function registerSearchAndEventsRpcs(api: OpenClawPluginApi): void {
  api.registerGatewayMethod("orchestration.events.since", async ({ params, respond }: any) => {
    try {
      const { cursor, limit, types } = (params ?? {}) as {
        cursor?: number;
        limit?: number;
        types?: DomainEventType[];
      };
      const events = await listDomainEventsSince({
        cursor,
        limit,
        types: Array.isArray(types) ? types : undefined,
      });
      const nextCursor = events.length > 0 ? events[events.length - 1]?.seq ?? (cursor ?? 0) : (cursor ?? 0);
      respond(true, { events, nextCursor });
    } catch (error) {
      respond(false, { error: "events_read_failed", message: error instanceof Error ? error.message : String(error) });
    }
  });

  api.registerGatewayMethod("orchestration.events.cursor", async ({ respond }: any) => {
    try {
      const cursor = await getLatestDomainEventSeq();
      respond(true, { cursor });
    } catch (error) {
      respond(false, { error: "events_cursor_failed", message: error instanceof Error ? error.message : String(error) });
    }
  });

  api.registerGatewayMethod("search.index.status", async ({ respond }: any) => {
    try {
      const result = await getSearchIndexerStatus();
      const schedulerStats = getReindexSchedulerStats();
      respond(true, { ...result, watchers: schedulerStats });
    } catch (error) {
      respond(false, { error: "search_index_status_failed", message: error instanceof Error ? error.message : String(error) });
    }
  });

  api.registerGatewayMethod("search.index.reindexFull", async ({ respond }: any) => {
    try {
      const result = await triggerSearchIndexerFullReindex();
      if (!result.ok) {
        respond(false, result);
        return;
      }
      respond(true, result);
    } catch (error) {
      respond(false, { error: "search_index_reindex_failed", message: error instanceof Error ? error.message : String(error) });
    }
  });

  api.registerGatewayMethod("search.query", async ({ params, respond }: any) => {
    try {
      const { q, type, filter, limit, offset, sort } = (params ?? {}) as SearchQueryParams;
      // Interactive UI path: shed fast when the shared indexer gate is
      // saturated rather than parking the user's request behind agent traffic.
      const result = await querySearchIndex(
        { q: q || "", type, filter, limit, offset, sort },
        { admitWithinMs: 4_000 },
      );
      respond(true, result);
    } catch (error) {
      respond(false, { error: "search_query_failed", message: error instanceof Error ? error.message : String(error) });
    }
  });
}
