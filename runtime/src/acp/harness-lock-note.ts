/**
 * The locks passed on while a harness could not be reached (`locks/undelivered-grant.ts`), said in its next prompt.
 *
 * An embedded agent reads the line in its own chat's history. A harness reads only the prompts it is sent, so without
 * this it would go on believing that it still waits for the lock.
 */

import { passedOnLockText } from "../locks/notice.js";
import { listUntoldPassedOnGrants, markPassedOnGrantsTold } from "../locks/store.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { buildHarnessSystemNoticeMarker } from "./harness-system-notice.js";

const log = createSubsystemLogger("acp");

export type HarnessLockNote = {
  /** The prompt, with the note after it when there is one. */
  withNote: (prompt: string) => string;
  /** The prompt is on its way to the harness: the note is not said again. */
  sent: () => Promise<void>;
};

/** Never throws: a note that cannot be read is logged and left for the next prompt. */
export function readHarnessLockNote(sessionKey: string): HarnessLockNote {
  try {
    const claims = listUntoldPassedOnGrants(sessionKey);
    if (claims.length > 0) {
      const text = passedOnLockText([...new Set(claims.map((claim) => claim.resource))]);
      return {
        withNote: (prompt) => `${prompt}\n\n${buildHarnessSystemNoticeMarker("lock")}\n\n${text}`,
        sent: () => markPassedOnGrantsTold(claims.map((claim) => claim.id)),
      };
    }
  } catch (error) {
    log.warn(
      `evt=harness-lock-note-unread session=${sessionKey} error=${error instanceof Error ? error.message : String(error)}`,
    );
  }
  return { withNote: (prompt) => prompt, sent: async () => {} };
}
