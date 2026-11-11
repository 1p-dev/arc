/**
 * The wake a lock change owes a session, as the session-input delivery the
 * timer's callbacks use (`gateway/server-cron.ts`, `deliverSessionInput`): a
 * typed system turn into the session's own chat, keyed so a repeat after a
 * restart lands once. `interrupt` joins a running turn at its next safe
 * steering boundary; `wake` takes the next turn, which wakes an idle session.
 * The text is the model's; the chat shows the short `uiMessage`.
 */

import type { DeliverSessionInputParams } from "../agents/session-input/types.js";
import type { LockNotice, LockRow } from "./types.js";

export const LOCK_SYSTEM_ENTRY_TYPE = "lock" as const;

const RELEASE_HINT = (resource: string) => `lock(action:"release", resource:${JSON.stringify(resource)})`;

function until(row: LockRow): string {
  return new Date(row.expiresAt).toISOString();
}

function lines(row: LockRow, notice: LockNotice): { text: string; uiMessage: string } {
  const name = JSON.stringify(row.resource);
  switch (notice) {
    case "granted":
      return {
        uiMessage: `Lock granted: ${row.resource}`,
        text:
          `You now hold the ${row.kind} lock ${name}, which you queued for (${row.reason}), until ${until(row)}. ` +
          `Carry on with the work you were waiting to do, and release it the moment that work is done with ${RELEASE_HINT(row.resource)}.`,
      };
    case "expired":
      return {
        uiMessage: `Lock timed out: ${row.resource}`,
        text:
          `Your lock ${name} (${row.reason}) timed out and is no longer yours; whoever was waiting for it is next. ` +
          `Stop using the resource. If you still need it, take it again with lock(action:"wait") and a longer ttl_minutes, and carry on once it is yours.`,
      };
    case "broken":
      return {
        uiMessage: `Lock broken by the operator: ${row.resource}`,
        text:
          `The operator broke your lock ${name} (${row.reason}): ${row.endNote ?? "no reason given"}. It is no longer yours. ` +
          `Stop using the resource, and take it again only if the operator's reason allows it.`,
      };
    case "wait-expired":
      return {
        uiMessage: `Stopped waiting for lock: ${row.resource}`,
        text:
          `You stopped waiting for the lock ${name} (${row.reason}): it did not come free within your wait_minutes. ` +
          `Check who holds it with lock(action:"status"), then wait again or tell your manager the work is blocked.`,
      };
  }
}

/** The delivery for one owed notice. */
export function lockNoticeDelivery(row: LockRow, notice: LockNotice): DeliverSessionInputParams {
  const { text, uiMessage } = lines(row, notice);
  return {
    sessionKey: row.sessionKey,
    idempotencyKey: `lock:${row.id}:${notice}`,
    input: {
      kind: "system",
      type: LOCK_SYSTEM_ENTRY_TYPE,
      text,
      data: {
        source: "lock",
        event: notice,
        resource: row.resource,
        claimId: row.id,
        kind: row.kind,
        uiMessage,
      },
    },
    ...(row.wakeMode === "interrupt" ? { steerMode: "interrupt" as const } : {}),
  };
}
