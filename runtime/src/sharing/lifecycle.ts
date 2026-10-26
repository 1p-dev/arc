/**
 * Shares end with the things they live in (finding 25): deleting the agent
 * that holds them leaves the member shares it took and ends the owner shares
 * bound to its chats; deleting a chat for good does the same for the shares
 * bound to that chat. A trashed chat pauses instead (`chat-paused.ts`).
 */

import { db, type Row } from "../a2a/store/rows.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { closeOwnedShare, leaveMemberShare } from "./membership.js";
import { rowToShare, type ShareRecord } from "./store-rows.js";

export { isShareChatPaused } from "./chat-paused.js";

const log = createSubsystemLogger("sharing");

async function endOrLeave(shares: readonly ShareRecord[], now: number): Promise<number> {
  let count = 0;
  for (const share of shares) {
    try {
      const result =
        share.role === "owner"
          ? await closeOwnedShare(share, "ended", "system", now)
          : await leaveMemberShare(share, "system", now);
      if (result.ok) {
        count += 1;
      }
    } catch (error) {
      log.warn(`evt=share-lifecycle-failed share=${share.shareId}: ${String(error)}`);
    }
  }
  return count;
}

function liveShares(where: string, value: string): ShareRecord[] {
  return (db().prepare(`SELECT * FROM shares WHERE ${where} = ? AND state IN ('active', 'asked')`).all(value) as Row[])
    .map(rowToShare)
    .filter((share): share is ShareRecord => share !== null);
}

/** The agent was deleted (fold calls this from `agents/registry/delete.ts`). */
export async function onShareAgentDeleted(params: { agentId: string }, now: number = Date.now()): Promise<number> {
  return await endOrLeave(liveShares("agent_id", params.agentId), now);
}

/** A chat was deleted for good (`sessions.delete`, beside the A2A contact release). */
export async function endSharesForDeletedChat(sessionKey: string, now: number = Date.now()): Promise<number> {
  return await endOrLeave(liveShares("local_session_key", sessionKey), now);
}
