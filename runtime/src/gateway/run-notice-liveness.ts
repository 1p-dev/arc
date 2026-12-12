/**
 * Checks whether a `session_notice` endpoint's target session can still receive
 * a notice turn: exists (unless `ignoreMissing` is set for live POST dispatch),
 * is not halted (`haltedAt`), and has not been moved to the Trash. Mirrors
 * `isWaitSessionLive` in `gateway/wait-wakes.ts` while distinguishing the
 * drop reason for logs and HTTP responses (T-1212).
 */

import { isChatGenerationTrashed } from "../trash/store.js";
import { loadSessionEntry } from "./session-utils.lookup.js";

export type RunNoticeSessionUnavailableReason = "halted" | "trashed" | "session_missing";

export type RunNoticeSessionState =
  | { live: true }
  | { live: false; reason: RunNoticeSessionUnavailableReason };

export function checkRunNoticeSessionLive(
  sessionKey: string,
  opts: { ignoreMissing?: boolean } = {},
): RunNoticeSessionState {
  try {
    const loaded = loadSessionEntry(sessionKey);
    const entry = loaded.entry;
    if (!entry) {
      return opts.ignoreMissing ? { live: true } : { live: false, reason: "session_missing" };
    }
    if (typeof entry.haltedAt === "number") {
      return { live: false, reason: "halted" };
    }
    if (entry.sessionId && isChatGenerationTrashed(loaded.canonicalKey, entry.sessionId)) {
      return { live: false, reason: "trashed" };
    }
    return { live: true };
  } catch {
    // A store read failure never permanently drops a notice; downstream delivery handles retry/missing.
    return { live: true };
  }
}
