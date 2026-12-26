/**
 * The line in a harness chat that says a model change made without a typed command (the composer's picker, an agent's
 * `models` switch) ended the account named for it. The chat page draws it by its source (`account-pools`).
 */

import { randomUUID } from "node:crypto";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { appendSystemEntry } from "./system-entry.js";

const log = createSubsystemLogger("gateway/pick-end-notice");

/** Call after the row is stored, with what `applySessionsPatchToStore` gave. A failed write changes nothing else. */
export function writePickEndNotice(
  sessionKey: string,
  pickEnd: string | undefined,
  append: typeof appendSystemEntry = appendSystemEntry,
): void {
  if (!pickEnd) {
    return;
  }
  try {
    const written = append({
      sessionKey,
      type: "system-notice",
      severity: "info",
      text: pickEnd,
      idempotencyKey: `pick-ended:${randomUUID()}`,
      data: { source: "account-pools", event: "pick-ended" },
    });
    if (!written.ok) {
      log.warn(`evt=pick-end-notice-failed session=${sessionKey} error=${written.error ?? "unknown"}`);
    }
  } catch (error) {
    log.warn(`evt=pick-end-notice-failed session=${sessionKey} error=${String(error)}`);
  }
}
