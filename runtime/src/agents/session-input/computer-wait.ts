/**
 * A queued input whose session runs on a paired computer that is not connected.
 *
 * The input stays on the queue, unclaimed, until the computer connects (`SessionInputStreamGate`), so it costs no
 * attempt and survives a gateway restart. This module has the limits of that wait and what is said about it:
 *
 * - An input waits up to `COMPUTER_WAIT_MAX_MS` from when it was queued, not from when the wait began, so a restart
 *   does not start the time again. After that it is given up on and its sender is told, as for any failed delivery.
 * - A lock's grant waits `COMPUTER_WAIT_LOCK_GRANT_MS` only: whoever is next for the lock waits behind it.
 * - After a gateway start every input gets at least the time a computer has to reconnect (`acpComputerStartupWaitMs`).
 *
 * A `teammate` send to a computer that is away says so in its own answer. When the computer goes away later, or the
 * input is a restart's continuation, `computerWaitNoticeFor` is the one notice, after `COMPUTER_WAIT_TELL_AFTER_MS`, so
 * that a short reconnect tells nobody anything. The row carries a mark once its sender knows (`computerWaitTold`).
 */

import { acpComputerStartupWaitMs } from "../../acp/runtime/backend-startup.js";
import { lockGrantClaimId } from "../../locks/notice.js";
import { getPlayerOneDb } from "../../player-one-db/database.js";
import { cleanTagLabel } from "../../sessions/session-label.js";
import { resolveGlobalSingleton } from "../../shared/global-singleton.js";
import { markComputerWaitTold } from "./store.js";
import type { DeliverSessionInputParams, QueuedSessionInput } from "./types.js";

export const COMPUTER_WAIT_MAX_MS = 24 * 60 * 60_000;
export const COMPUTER_WAIT_LOCK_GRANT_MS = 60_000;
export const COMPUTER_WAIT_TELL_AFTER_MS = 60_000;

/** The longest wait, as a sender reads it. */
export const COMPUTER_WAIT_MAX_TEXT = "24 hours";

/** Sessions whose first queued input waits for their computer now. */
export const waitingSessions = resolveGlobalSingleton<Set<string>>(
  Symbol.for("player-one.sessionInput.waitingForComputer"),
  () => new Set(),
);

export function setSessionWaitingForComputer(sessionKey: string, waiting: boolean): void {
  if (waiting) {
    waitingSessions.add(sessionKey);
  } else {
    waitingSessions.delete(sessionKey);
  }
}

/** Whether the session's queue stands still until its computer connects: nothing of it is running or about to. */
export function isSessionWaitingForComputer(sessionKey: string): boolean {
  return waitingSessions.has(sessionKey);
}

/** The sender of `deliveryId` knows that it waits. Best effort: without the mark it is told once more. */
export function noteComputerWaitTold(deliveryId: string): void {
  try {
    markComputerWaitTold(getPlayerOneDb(), deliveryId);
  } catch {
    // The notice's own key still keeps it to one.
  }
}

/** Until when `item` may wait for its session's computer, in epoch ms. */
export function computerWaitDeadline(item: Pick<QueuedSessionInput, "createdAt" | "payload">, now: number): number {
  const limitMs = lockGrantClaimId(item.payload.input) ? COMPUTER_WAIT_LOCK_GRANT_MS : COMPUTER_WAIT_MAX_MS;
  return Math.max(item.createdAt + limitMs, now + acpComputerStartupWaitMs({ now }));
}

/** Why an input that waited for its computer to the end was given up on. */
export function computerWaitEndedText(
  item: Pick<QueuedSessionInput, "createdAt" | "payload">,
  computerName: string,
): string {
  const limit = lockGrantClaimId(item.payload.input) ? "a minute" : COMPUTER_WAIT_MAX_TEXT;
  return `${computerName} was not connected, and did not connect again within ${limit}. Open Sidekick on it.`;
}

/**
 * The notice that an input waits for its computer, or null when there is nobody to tell: a teammate's message tells
 * its sender, and a restart's continuation tells the session's lead, whose work has stopped meanwhile.
 *
 * It carries no team-chat record, so it can never lead to another notice.
 */
export function computerWaitNoticeFor(params: {
  item: QueuedSessionInput;
  computerName: string;
  leadSessionKey?: string | null;
  sessionLabel?: string;
}): DeliverSessionInputParams | null {
  const { item, computerName } = params;
  const input = item.payload.input;
  const name = cleanTagLabel(params.sessionLabel) || item.sessionKey;
  const record = input.kind === "user" ? input.teamChat?.record : undefined;
  const restart = input.kind === "system" && input.type === "gateway-restart";
  const target = (record?.fromSessionKey ?? (restart ? params.leadSessionKey : undefined))?.trim();
  if (!target || target.toLowerCase() === item.sessionKey.trim().toLowerCase()) {
    return null;
  }
  const away = `${computerName}, the computer it runs on, is not connected`;
  const which = record?.headline ? `Your message "${record.headline}" to ${name}` : `Your message to ${name}`;
  const text = restart
    ? `${name} was cut off and has not carried on yet: ${away}. It carries on by itself if the computer connects ` +
      `within ${COMPUTER_WAIT_MAX_TEXT} of that.`
    : `${which} is waiting: ${away}. It is delivered when the computer connects, up to ${COMPUTER_WAIT_MAX_TEXT} ` +
      "after you sent it; you are told if it is not. Do not send it again.";
  return {
    sessionKey: target,
    idempotencyKey: `${item.deliveryId}:waits-for-computer`,
    input: {
      kind: "system",
      type: "acp-progress",
      text,
      data: { event: "waiting", childSessionKey: item.sessionKey, deliveryId: item.deliveryId },
    },
  };
}
