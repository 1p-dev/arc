/**
 * Shares end with the things they live in (finding 25): deleting the agent
 * that holds them leaves the member shares it took and ends the owner shares
 * bound to its chats; deleting a chat for good does the same for the shares
 * bound to that chat. A trashed chat pauses instead (`chat-paused.ts`).
 */

import { db, type Row } from "../a2a/store/rows.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { emitSharesChanged } from "./events.js";
import { clearShareWakeDue, shareWakeDueFor } from "./files/budget-store.js";
import { clearShareAlwaysForChat } from "./files/wake-cards.js";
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

/**
 * A chat was deleted for good (`sessions.delete`, beside the A2A contact
 * release). An ask made from that chat goes with it (security code review S4):
 * it has no bound chat until approval, so a later welcome would otherwise build
 * a new chat and arm the join wake for an ask the person abandoned. Only asks
 * whose `asked_from_session_key` is this chat: asks from the Sharing page carry none.
 */
export async function endSharesForDeletedChat(sessionKey: string, now: number = Date.now()): Promise<number> {
  const bound = liveShares("local_session_key", sessionKey);
  const boundIds = new Set(bound.map((share) => share.localId));
  const asked = liveShares("asked_from_session_key", sessionKey).filter(
    (share) => share.state === "asked" && !boundIds.has(share.localId),
  );
  return await endOrLeave([...bound, ...asked], now);
}

/**
 * A share chat moved to Trash keeps its shares live (so a restore resumes them
 * without re-inviting), clears every Always row at once so a restore never
 * turns Always back on by itself, and cancels any pending coalesced wake
 * (finding 25). Best effort, after `trash.move` commits: a storage failure is
 * logged and never fails the move.
 */
export async function pauseSharesForTrashedChats(
  sessionKeys: readonly string[],
  now: number = Date.now(),
): Promise<{ clearedAlways: number; clearedWakes: number }> {
  let clearedAlways = 0;
  let clearedWakes = 0;
  for (const rawKey of sessionKeys) {
    const sessionKey = rawKey.trim();
    if (!sessionKey) {
      continue;
    }
    try {
      const alwaysCount = await clearShareAlwaysForChat(sessionKey, now);
      const hadDueWake = shareWakeDueFor(sessionKey) !== null;
      if (hadDueWake) {
        await clearShareWakeDue(sessionKey, now);
      }
      clearedAlways += alwaysCount;
      clearedWakes += hadDueWake ? 1 : 0;
      if (alwaysCount > 0 || hadDueWake) {
        emitSharesChanged({ sessionKey });
      }
    } catch (error) {
      log.warn(`evt=share-trash-pause-failed session=${sessionKey} error=${String(error)}`);
    }
  }
  return { clearedAlways, clearedWakes };
}
