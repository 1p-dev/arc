/**
 * The locks passed on while a harness could not be reached (`locks/undelivered-grant.ts`), said in its next prompt.
 *
 * An embedded agent reads the line in its own chat's history. A harness reads only the prompts it is sent, so without
 * this it would go on believing that it still waits for the lock.
 */

import { resumedInputsOf } from "../agents/halted-inputs.js";
import { RESUMED_INPUT_KEY_PREFIX as RESUMED } from "../agents/session-input/resumed-inputs.js";
import { isResumeGated } from "../gateway/session-lifecycle-state.js";
import { loadSessionEntry } from "../gateway/session-utils.js";
import { passedOnLockText } from "../locks/notice.js";
import { listUntoldPassedOnGrants, markPassedOnGrantsTold } from "../locks/store.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { getPlayerOneDb } from "../player-one-db/database.js";
import { buildHarnessSystemNoticeMarker } from "./harness-system-notice.js";

const log = createSubsystemLogger("acp");

export type HarnessLockNote = {
  /** The prompt, with the note after it when there is one. */
  withNote: (prompt: string) => string;
  /** The prompt is on its way to the harness: the note is not said again. */
  sent: () => Promise<void>;
};

/** Never throws: a note that cannot be read is logged and left for the next prompt. */
export function readHarnessLockNote(sessionKey: string, includeResumed: boolean | string = false): HarnessLockNote {
  let resumedLine: string | undefined;
  try {
    if (includeResumed !== false && !(typeof includeResumed === "string" && includeResumed.startsWith(RESUMED))) {
      const { canonicalKey: key, entry } = loadSessionEntry(sessionKey);
      if (entry && (typeof entry.haltedAt !== "number" || isResumeGated(key))) {
        const rows = getPlayerOneDb()
          .prepare(
            "SELECT idempotency_key FROM session_input_queue WHERE session_key = ? AND substr(idempotency_key, 1, ?) = ? AND COALESCE(delivery_issue, '') = '' AND (lease_owner IS NULL OR lease_expires_at <= ?) AND (cooldown_until IS NULL OR available_at <= ?)",
          )
          .all(key, RESUMED.length, RESUMED, Date.now(), Date.now()) as Array<{ idempotency_key: string }>;
        const rowKeys = resumedInputsOf(entry.haltedInputs).map((item) => `${RESUMED}${key}:${item.idempotencyKey}`);
        const n = new Set([...rows.map((r) => r.idempotency_key), ...rowKeys]).size;
        if (n > 0) {
          const [noun, verb, pron] = n === 1 ? ["message", "It follows", "it"] : ["messages", "They follow", "them"];
          resumedLine = `${buildHarnessSystemNoticeMarker("held-messages")} ${n} ${noun} came in while you were stopped. ${verb} right after this turn, so don't report ${pron} as missing.`;
        }
      }
    }
  } catch (error) {
    log.warn(
      `evt=harness-resumed-note-unread session=${sessionKey} error=${error instanceof Error ? error.message : String(error)}`,
    );
  }
  const prepend = (prompt: string) => (resumedLine ? `${resumedLine}\n\n${prompt}` : prompt);
  try {
    const claims = listUntoldPassedOnGrants(sessionKey);
    if (claims.length > 0) {
      const text = passedOnLockText([...new Set(claims.map((claim) => claim.resource))]);
      return {
        withNote: (prompt) => `${prepend(prompt)}\n\n${buildHarnessSystemNoticeMarker("lock")}\n\n${text}`,
        sent: () => markPassedOnGrantsTold(claims.map((claim) => claim.id)),
      };
    }
  } catch (error) {
    log.warn(
      `evt=harness-lock-note-unread session=${sessionKey} error=${error instanceof Error ? error.message : String(error)}`,
    );
  }
  return { withNote: prepend, sent: async () => {} };
}
