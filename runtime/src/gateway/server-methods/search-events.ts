import { sessionIndexProjectMembershipSet } from "../../chat-catalog/session-index.js";
import { getReindexSchedulerStats } from "../../events/init.js";
/**
 * `orchestration.events.*` and `search.index.*` / `search.query`: the domain
 * event tail and the control + read surface for the FTS5 search indexer.
 *
 * Two small groups that share one backing module. `orchestration.events.since`
 * and `.cursor` page the domain event store for the UI's live activity feed and
 * the `/events` debug surface; `search.index.status`, `.reindexFull` and
 * `search.query` front the indexer client.
 *
 * Moved from the plugin in plugin-migration chunk 20; the bodies are the
 * plugin's, and all five keep the WRITE scope they resolved to as unclassified
 * plugin registrations (`method-scopes.ts`).
 *
 * `search.query` is the operator's own Search page, so it is not filtered for
 * public sandboxed agents' chats the way an agent's search is: finding what
 * visitors said is the page's job. Every chat hit says who said it instead
 * (`speaker`, `public_chat`; `search/chat-hit-access.ts`, audit item A3).
 *
 * `search.query`'s project path is the one with judgement in it: the membership
 * goes INTO the indexer's query so ranking and limiting happen inside the
 * authorised set, and the over-fetch and post-filter below it stay as the
 * safety net for an older indexer that fell back to an unscoped GET.
 */
import { getLatestDomainEventSeq, listDomainEventsSince } from "../../infra/domain-events/store.js";
import type { DomainEventType } from "../../infra/domain-events/types.js";
import { projectMembershipSet } from "../../projects/store.js";
import { describeChatHits } from "../../search/chat-hit-access.js";
import { filterSearchHitsForProject, type ProjectSearchMembership } from "../../search/project-membership.js";
import {
  getSearchIndexerStatus,
  querySearchIndex,
  triggerSearchIndexerFullReindex,
  type SearchQueryParams,
} from "../../search/search-indexer.js";
import { isOwnerOperatorCaller } from "./agent-config-writer.js";
import type { GatewayRequestHandlers } from "./types.js";

export const searchEventsHandlers: GatewayRequestHandlers = {
  "orchestration.events.since": async ({ params, respond }: any) => {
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
      const nextCursor = events.length > 0 ? (events[events.length - 1]?.seq ?? cursor ?? 0) : (cursor ?? 0);
      respond(true, { events, nextCursor });
    } catch (error) {
      respond(false, { error: "events_read_failed", message: error instanceof Error ? error.message : String(error) });
    }
  },

  "orchestration.events.cursor": async ({ respond }: any) => {
    try {
      const cursor = await getLatestDomainEventSeq();
      respond(true, { cursor });
    } catch (error) {
      respond(false, {
        error: "events_cursor_failed",
        message: error instanceof Error ? error.message : String(error),
      });
    }
  },

  "search.index.status": async ({ respond }: any) => {
    try {
      const result = await getSearchIndexerStatus();
      const schedulerStats = getReindexSchedulerStats();
      respond(true, { ...result, watchers: schedulerStats });
    } catch (error) {
      respond(false, {
        error: "search_index_status_failed",
        message: error instanceof Error ? error.message : String(error),
      });
    }
  },

  "search.index.reindexFull": async ({ respond, client }: any) => {
    if (client && !isOwnerOperatorCaller(client)) {
      respond(false, { error: "owner_only", message: "Only an owner connection may trigger a full search reindex." });
      return;
    }
    try {
      const result = await triggerSearchIndexerFullReindex();
      if (!result.ok) {
        respond(false, result);
        return;
      }
      respond(true, result);
    } catch (error) {
      respond(false, {
        error: "search_index_reindex_failed",
        message: error instanceof Error ? error.message : String(error),
      });
    }
  },

  "search.query": async ({ params, respond }: any) => {
    try {
      const { q, type, filter, limit, offset, sort, projectId } = (params ?? {}) as SearchQueryParams;
      const requestedLimit = Math.min(Math.max(1, Math.trunc(limit ?? 20)), 200);
      if (!projectId) {
        // Interactive UI path: shed fast when the shared indexer gate is
        // saturated rather than parking the user's request behind agent traffic.
        const result = await querySearchIndex(
          { q: q || "", type, filter, limit, offset, sort },
          { admitWithinMs: 4_000 },
        );
        respond(true, { ...result, hits: describeChatHits(result.hits) });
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
      const filteredHits = filterSearchHitsForProject(result.hits, membership).slice(0, requestedLimit);
      respond(true, {
        ...result,
        hits: describeChatHits(filteredHits),
        estimatedTotalHits: filteredHits.length,
        limit: requestedLimit,
      });
    } catch (error) {
      respond(false, { error: "search_query_failed", message: error instanceof Error ? error.message : String(error) });
    }
  },
};
