/**
 * A chat that is no longer a place to work ends what it has running: it was
 * moved to the Trash, or its agent was removed. On roll 118 (mai) a coding
 * harness moved to the Trash kept its Vault key file, and the launcher holding
 * it, until a restart, a stop or a revoke: the Trash told the harness's manager
 * that it had closed, and ended nothing, and idle eviction is off there.
 *
 * Each such chat now ends as a stop ends it: its harness turn and every process
 * the turn started, a turn waiting behind it, its key files and its Player One
 * MCP credential (the ACP manager's `endSessionWork`, which logs
 * `evt=acp-session-ended` with the `why`), and the seat keys made for it.
 * A chat restored from the Trash gets none of it back: its next message resumes
 * its harness the normal way. A chat deleted for good is ended by the delete's
 * own cleanup, which also closes the harness's record
 * (`session-reset-service.ts`), and `sessions.delete` ends its seat keys. A
 * project's delete moves its chats to the Default Project, so nothing of theirs
 * stops.
 *
 * Called by `trash.move`, and for an agent's removal by the teardown every
 * removal shares (`agents/registry/delete.ts`: `agent.delete`, the CLI and the
 * `agent_delete` tool) and by the gateway's `agents.delete`. Best effort: a
 * failure is logged, and never fails the move or the removal it came from.
 */

import { getAcpSessionManager } from "../acp/control-plane/manager.js";
import { releaseHeldOperatorRequestsForSession } from "../channels/operator/registry.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { resolveAgentIdFromSessionKey } from "../routing/session-key.js";
import { cancelSessionRunNotices } from "../run-notice/cancel.js";
import { endSeatKeysOfAgent, endSeatKeysOfSession } from "../seat-keys/end.js";
import { leadKeyOf, MAX_LINEAGE_DEPTH } from "../sessions/session-lineage.js";
import { loadSessionEntry } from "./session-utils.js";

const log = createSubsystemLogger("gateway/chat-work-end");

export type ChatWorkEndWhy = "trashed" | "agent-removed";

/** Ends what the named chats have running. Never throws. */
export async function endWorkOfGoneChats(sessionKeys: readonly string[], why: ChatWorkEndWhy): Promise<void> {
  const keys = new Set(sessionKeys.map((key) => key.trim()).filter(Boolean));
  if (keys.size === 0) {
    return;
  }
  const manager = getAcpSessionManager();
  for (const sessionKey of keys) {
    try {
      manager.endSessionWork(sessionKey, why);
    } catch (error) {
      log.warn(`evt=chat-work-end-failed session=${sessionKey} why=${why} error=${String(error)}`);
    }
    // Never throws (`seat-keys/end.ts`). Before the Trash releases the chat's
    // claims, so the key's row says the chat went, not that a seat was
    // given back; and it holds when that release cannot run.
    await endSeatKeysOfSession(sessionKey, "session-gone");
    // Pending run-notice URLs end with the chat too so neither a live POST nor
    // a later lapse wakes a trashed or removed-agent session (T-1212).
    cancelSessionRunNotices(sessionKey, "run_terminated");
    // Held live questions in a trashed or removed-agent chat can no longer be
    // answered there; release them into the inbox immediately.
    await releaseHeldOperatorRequestsForSession(sessionKey, undefined, { onlyIfStoreOpen: true }).catch((error) => {
      log.warn(`evt=chat-work-end-held-release-failed session=${sessionKey} why=${why} error=${String(error)}`);
    });
  }
}

/**
 * An agent was removed: its chats are gone, and the harnesses they started have
 * nobody left to report to. Ends what this process holds for the agent's own
 * sessions and for every session below one of them, and the seat keys made for
 * the agent's sessions. Answers the sessions it ended.
 */
export async function endWorkOfRemovedAgent(
  agentId: string,
  readLead: (sessionKey: string) => string | undefined = readLeadKey,
): Promise<string[]> {
  let ended: string[] = [];
  try {
    ended = getAcpSessionManager()
      .liveSessionKeys()
      .filter((key) => leadsToAgent(key, agentId, readLead));
  } catch (error) {
    log.warn(`evt=chat-work-end-failed agent=${agentId} why=agent-removed error=${String(error)}`);
  }
  await endWorkOfGoneChats(ended, "agent-removed");
  await endSeatKeysOfAgent(agentId, "agent-not-local");
  await import("../vault/runtime.js")
    .then((m) => m.getOpenVaultServiceForMasking?.()?.invalidateAgentSessions(agentId))
    .catch((error) => log.warn(`evt=chat-work-end-vault-failed agent=${agentId} error=${String(error)}`));
  return ended;
}

/**
 * Whether the session, or a session above it, is the agent's. Read upwards
 * through each lead, at most as deep as a lineage goes; a cycle stops the walk.
 */
export function leadsToAgent(
  sessionKey: string,
  agentId: string,
  readLead: (sessionKey: string) => string | undefined,
): boolean {
  const seen = new Set<string>();
  let cursor: string | undefined = sessionKey.trim();
  while (cursor && !seen.has(cursor) && seen.size <= MAX_LINEAGE_DEPTH) {
    if (resolveAgentIdFromSessionKey(cursor) === agentId) {
      return true;
    }
    seen.add(cursor);
    cursor = readLead(cursor)?.trim().toLowerCase();
  }
  return false;
}

function readLeadKey(sessionKey: string): string | undefined {
  try {
    return leadKeyOf(loadSessionEntry(sessionKey).entry) ?? undefined;
  } catch {
    return undefined;
  }
}
