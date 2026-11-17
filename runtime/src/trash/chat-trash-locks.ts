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
import { releaseLocksOfSessions } from "../locks/service.js";
import { createSubsystemLogger } from "../logging/subsystem.js";

const log = createSubsystemLogger("trash");

/** Releases the locks of the chats just moved to the Trash; answers how many claims ended. */
export async function releaseTrashedChatLocks(sessionKeys: readonly string[]): Promise<number> {
  let released = 0;
  try {
    const ended = await releaseLocksOfSessions(sessionKeys);
    released = ended.left.length + ended.released.length;
  } catch (error) {
    log.warn(`evt=trash-locks-release-failed error=${formatErrorMessage(error)}`);
    return released;
  }
  if (released > 0) {
    log.info(`evt=trash-locks-released count=${released}`);
  }
  return released;
}
