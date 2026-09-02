import { getSessionProjectId } from "../projects/store.js";
import { DEFAULT_PROJECT_ID } from "../projects/types.js";
import { resolveAgentIdFromSessionKey } from "../routing/session-key.js";
import type { ChatAbortControllerEntry } from "./chat-abort.js";

export type ActiveSessionRun = {
  sessionKey: string;
  sessionId: string;
  runId: string;
  agentId: string;
  projectId: string;
  startedAt: number;
  origin: "chat" | "agent";
};

export function countActiveAgents(
  controllers: ReadonlyMap<string, ChatAbortControllerEntry>,
): number {
  return new Set(
    [...controllers.values()].map((entry) => resolveAgentIdFromSessionKey(entry.sessionKey)),
  ).size;
}

/**
 * Return only runs owned by this gateway process. The abort-controller map is
 * the same authority used by sessions.abort, so every row represents a run
 * that is genuinely active and stoppable rather than a persisted status that
 * may have survived a restart.
 */
export function listActiveSessionRuns(
  controllers: ReadonlyMap<string, ChatAbortControllerEntry>,
  resolveProjectId: (sessionKey: string) => string = getSessionProjectId,
): ActiveSessionRun[] {
  return [...controllers.entries()]
    .map(([runId, entry]) => {
      let projectId = DEFAULT_PROJECT_ID;
      try {
        projectId = resolveProjectId(entry.sessionKey);
      } catch {
        // Project metadata must not make the operational run list unavailable.
      }
      return {
        sessionKey: entry.sessionKey,
        sessionId: entry.sessionId,
        runId,
        agentId: resolveAgentIdFromSessionKey(entry.sessionKey),
        projectId,
        startedAt: entry.startedAtMs,
        origin: entry.origin ?? "chat",
      };
    })
    .sort((a, b) => b.startedAt - a.startedAt);
}
