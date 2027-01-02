/**
 * Search index agent tools -- expose full-text search operations as tools the AI agent can call.
 */

import { getReindexSchedulerStats } from "../../events/init.js";
import { getSessionProjectId } from "../../projects/store.js";
import { admitChatHits, agentFacingIndexHit, readableSessionKeys } from "../../search/chat-hit-access.js";
import { buildContextSearchResourceScope, buildProjectContextSearchScope } from "../../search/context-search-scope.js";
import { filterSearchHitsForProject } from "../../search/project-membership.js";
import {
  getSearchIndexerStatus,
  querySearchIndex,
  triggerSearchIndexerFullReindex,
  type SearchQueryParams,
} from "../../search/search-indexer.js";
import { filterUnprojectedWorkspaceHits, resolveUnprojectedAllowedWorkspaceIds } from "../../search/workspace-scope.js";
import {
  PUBLIC_CHATS_PARAM,
  PUBLIC_CHATS_PARAM_DESCRIPTION,
  UNTRUSTED_CHAT_NOTICE,
} from "../../sessions/public-chat.js";

function ok(data: Record<string, unknown>) {
  return { status: "ok", ...data };
}

function err(code: string, message: string) {
  return { status: "error", error: code, message };
}

const SEARCH_TIMEOUT_RE = /^search_indexer_(?:http_504|timeout):|"search_timeout"/;
const PARTIAL_SEARCH_NOTICE =
  "Partial results: only results with all the words were found because the wider search ran out of time; fewer or rarer words help.";

function formatSearchQueryError(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  const name = error instanceof Error ? error.name : undefined;
  if (name === "TimeoutError" || name === "GateTimeoutError" || SEARCH_TIMEOUT_RE.test(message)) {
    return "Search timed out before finishing — this does not mean nothing matched. Try fewer or rarer words, drop common words, or adjust the filter (for example a narrower time range or an unfiltered search).";
  }
  return message;
}

// ---------------------------------------------------------------------------
// search_query — full-text search across all indexed content
// ---------------------------------------------------------------------------

/**
 * The index is the instance's, every agent's chats included, so the hits pass
 * the same public-chat rule `context_search` applies (`search/chat-hit-access.ts`,
 * audit item A3): a public sandboxed agent's chat is left out unless the caller
 * opts in, and every chat hit names its speaker, its text fenced when a
 * visitor's, an external sender's or a public chat's.
 */
export type SearchQueryToolOptions = {
  sessionKey?: string;
  senderIsOwner?: boolean;
  runId?: string;
};

function readSessionProjectIdSafe(sessionKey: string | undefined): string | undefined {
  if (!sessionKey) {
    return undefined;
  }
  try {
    return getSessionProjectId(sessionKey) ?? undefined;
  } catch {
    return undefined;
  }
}

export function createSearchQueryTool(agentId: string, options: SearchQueryToolOptions = {}) {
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
            'Filter by document type: "job", "task", "session", "session_message", "workspace_file", "agent", "player_one_skill", "player_one_config"',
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
        [PUBLIC_CHATS_PARAM]: {
          type: "boolean",
          description: PUBLIC_CHATS_PARAM_DESCRIPTION,
        },
      },
    },
    async execute(_id: string, params: Record<string, unknown>) {
      const { q, type, filter, limit, offset } = params as SearchQueryParams;
      const publicChats = params[PUBLIC_CHATS_PARAM] === true;
      try {
        const chatReader = { requesterAgentId: agentId, publicChats };
        const projectId = readSessionProjectIdSafe(options.sessionKey);
        const projectScope = projectId ? buildProjectContextSearchScope(projectId, agentId) : undefined;
        const allowedWorkspaceIds = projectScope
          ? undefined
          : resolveUnprojectedAllowedWorkspaceIds({
              agentId,
              resourceScope: buildContextSearchResourceScope(undefined, agentId),
              callerPolicy: {
                kind: "agent",
                ...(options.senderIsOwner !== undefined ? { senderIsOwner: options.senderIsOwner } : {}),
                ...(options.runId !== undefined ? { runId: options.runId } : {}),
              },
            });
        // Bound the queue wait on the shared indexer gate: a saturated
        // backend returns a clean error instead of parking the tool call.
        const result = await querySearchIndex(
          {
            q: q || "",
            type,
            filter,
            limit,
            offset,
            ...(projectScope
              ? {
                  membership: {
                    sessions: readableSessionKeys(projectScope.sessions, chatReader),
                    workspaces: [...projectScope.workspaces],
                    jobs: [...projectScope.jobs],
                    agents: [...projectScope.agents],
                  },
                }
              : allowedWorkspaceIds !== undefined
                ? { workspaceIds: [...allowedWorkspaceIds] }
                : {}),
          },
          { admitWithinMs: 8_000, acceptPartial: true },
        );
        const scopedHits = projectScope
          ? filterSearchHitsForProject(result.hits, projectScope)
          : filterUnprojectedWorkspaceHits(result.hits, allowedWorkspaceIds);
        const hits = admitChatHits(scopedHits, chatReader).map(agentFacingIndexHit);
        const untrusted = hits.some((hit) => typeof hit.untrusted_text === "string") ? UNTRUSTED_CHAT_NOTICE : "";
        const notice = [untrusted, result.partial ? PARTIAL_SEARCH_NOTICE : ""].filter(Boolean).join(" ");
        return ok({
          hits,
          ...(notice ? { notice } : {}),
          query: result.query,
          processingTimeMs: result.processingTimeMs,
          estimatedTotalHits: hits.length,
        });
      } catch (error) {
        return err("search_query_failed", formatSearchQueryError(error));
      }
    },
  };
}

// ---------------------------------------------------------------------------
// search_index_status — check search indexer health and statistics
// ---------------------------------------------------------------------------

/**
 * Operator-only, deliberately.
 *
 * The 0.3.210 shakedown of tenant-1a2b3c4e (abnormality 8) found this tool outside
 * the `coder` and `general` agents' policy -- both worker-grouped -- and asked
 * whether that was an omission. It is not. What comes back is the indexer's own
 * URL, its version, and document and run totals for the WHOLE instance: an
 * infrastructure view of every project at once, with nothing in it scoped to
 * the calling agent. That is the operator's reading, not a worker's, and it is
 * exactly the treatment `fold_status` already gets for the other index
 * (`TOOLS_MANAGEMENT` in agents/tools/policy/agent-tool-groups.ts, spread into
 * `MAIN_EXTRA_TOOLS` alone).
 *
 * The ordinary read, `search_query`, is in `TOOLS_SEARCH` and reaches every
 * active role. So the split is the decision: the search is for everyone, the
 * infrastructure behind it is for the operator's own agent. An agent that asks
 * for the `search-admin` toolset gets a clean `unavailable_for_agent` refusal
 * rather than a silent gap, and an operator who wants a particular worker to
 * have it can add it as a per-agent `alsoAllow` without leaving its group.
 *
 * Pinned by "search index controls" in
 * platform-tests/unit/agent-tool-allowlists.test.ts.
 */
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
