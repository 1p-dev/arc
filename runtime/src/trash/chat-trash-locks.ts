/**
 * A chat moved to the Trash gives up its locks: what it holds is released and
 * the queues it waits in are left, as a halt leaves its queues, so nobody
 * waits behind a chat that will not run again. On roll 55 a trashed coding
 * harness held its lock until the claim timed out, and the time-out's notice
 * then tried three times to run a turn in the trashed chat.
 *
 * Best effort, after `trash.move` commits: a lock store that cannot be read or
 * written is logged and leaves the claims to their time-outs, never fails the
 * move. A restore gives nothing back; a restored chat claims again.
 */

import { formatErrorMessage } from "../infra/errors.js";
import { leaveLockQueues, releaseSessionLocks } from "../locks/service.js";
import { listActiveLockRows } from "../locks/store.js";
import { createSubsystemLogger } from "../logging/subsystem.js";

const log = createSubsystemLogger("trash");

/** Releases the locks of the chats just moved to the Trash; answers how many claims ended. */
export async function releaseTrashedChatLocks(sessionKeys: readonly string[]): Promise<number> {
  let released = 0;
  try {
    const trashed = new Set(sessionKeys.map((key) => key.trim().toLowerCase()).filter(Boolean));
    // A lock names its holder by the session's canonical key; the Trash names
    // the chats as its index does. The same chat either way, in any case.
    const holders = new Set(
      listActiveLockRows()
        .map((row) => row.sessionKey)
        .filter((key) => trashed.has(key.toLowerCase())),
    );
    // Every wait first: a release served one at a time would grant a lock to
    // the next chat in its queue, and wake it, though it is in the Trash too.
    for (const holder of holders) {
      released += (await leaveLockQueues(holder)).length;
    }
    for (const holder of holders) {
      released += (await releaseSessionLocks(holder)).length;
    }
  } catch (error) {
    log.warn(`evt=trash-locks-release-failed error=${formatErrorMessage(error)}`);
    return released;
  }
  if (released > 0) {
    log.info(`evt=trash-locks-released count=${released}`);
  }
  return released;
}
