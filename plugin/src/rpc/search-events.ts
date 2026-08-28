import type { OpenClawPluginApi } from "openclaw/plugin-sdk";

import { getReindexSchedulerStats } from "../events/init.js";
import {
  getSearchIndexerStatus,
  querySearchIndex,
  triggerSearchIndexerFullReindex,
  type SearchQueryParams,
} from "../events/search-indexer.js";
import {
  getLatestDomainEventSeq,
  listDomainEventsSince,
} from "openclaw/plugin-sdk/easy-domain-events";
import type { DomainEventType } from "openclaw/plugin-sdk/easy-domain-events";
import { projectMembershipSet } from "openclaw/plugin-sdk/projects";
import { sessionIndexProjectMembershipSet } from "../session-index.js";

export type ProjectSearchMembership = {
  agents: Set<string>;
  workspaces: Set<string>;
  jobs: Set<string>;
  sessions: Set<string>;
};

function hitString(hit: Record<string, unknown>, key: string): string {
  return typeof hit[key] === "string" ? hit[key] as string : "";
}

export function filterSearchHitsForProject(
  hits: Array<Record<string, unknown>>,
  membership: ProjectSearchMembership,
): Array<Record<string, unknown>> {
  return hits.filter((hit) => {
    switch (hitString(hit, "type")) {
      case "job":
      case "task":
        return membership.jobs.has(hitString(hit, "job_id"));
      case "workspace_file":
        return membership.workspaces.has(hitString(hit, "workspace_id"));
      case "agent":
        return membership.agents.has(hitString(hit, "agent_id") || hitString(hit, "source_id"));
      case "session":
      case "session_message":
      case "compaction_report":
        return membership.sessions.has(hitString(hit, "session_key"));
      case "skill":
        return true;
      default:
        return false;
    }
  });
}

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
      const { q, type, filter, limit, offset, sort, projectId } = (params ?? {}) as SearchQueryParams;
      const requestedLimit = Math.min(Math.max(1, Math.trunc(limit ?? 20)), 200);
      if (!projectId) {
        // Interactive UI path: shed fast when the shared indexer gate is
        // saturated rather than parking the user's request behind agent traffic.
        respond(true, await querySearchIndex({ q: q || "", type, filter, limit, offset, sort }, { admitWithinMs: 4_000 }));
        return;
      }
      const membership: ProjectSearchMembership = {
        agents: projectMembershipSet(projectId, "agent"),
        workspaces: projectMembershipSet(projectId, "workspace"),
        jobs: projectMembershipSet(projectId, "job"),
        sessions: sessionIndexProjectMembershipSet(projectId),
      };
      // The indexer ranks and limits inside this membership, so the page it returns is
      // already authorised. The over-fetch and the post-filter below stay as the safety
      // net for an older indexer that fell back to an unscoped GET.
      const indexLimit = Math.min(requestedLimit * 3, 200);
      const result = await querySearchIndex(
        {
          q: q || "",
          type,
          filter,
          limit: indexLimit,
          offset,
          sort,
          membership: {
            sessions: [...membership.sessions],
            workspaces: [...membership.workspaces],
            jobs: [...membership.jobs],
            agents: [...membership.agents],
          },
        },
        { admitWithinMs: 4_000 },
      );
      respond(true, {
        ...result,
        hits: filterSearchHitsForProject(result.hits, membership).slice(0, requestedLimit),
        limit: requestedLimit,
      });
    } catch (error) {
      respond(false, { error: "search_query_failed", message: error instanceof Error ? error.message : String(error) });
    }
  });
}
