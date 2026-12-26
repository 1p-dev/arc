/**
 * The one process timer for coalesced Always wakes (private-repo/1p/plans/shared-documents/
 * D9): arrivals inside a chat's minute, or during a running turn, are taken in
 * by one wake when the minute ends or the turn has ended. The due time lives
 * on the chat's budget row, so a restart inside the minute still wakes once
 * (`sweepShareWakes` at boot).
 */

import { createSubsystemLogger } from "../../logging/subsystem.js";
import { getShareRosterMember } from "../store-roster.js";
import {
  clearShareWakeDue,
  listDueShareWakes,
  nextShareWakeDue,
  reserveShareRemoteTurn,
  setShareWakeDue,
} from "./budget-store.js";
import { shareFilesDeps } from "./deps.js";
import { deliverShareRemoteWake } from "./wake-delivery.js";
import { liveSharesOfChat, readShareChatWakeState } from "./wake-state.js";

const log = createSubsystemLogger("sharing/files");

/** How long a wake waits behind a running turn before it asks again. */
const RUNNING_TURN_RETRY_MS = 60_000;

let timer: ReturnType<typeof setTimeout> | null = null;
let timerAt: number | null = null;

/** Make sure the timer fires no later than `at`. */
export function armShareWakeTimer(at: number): void {
  if (timer && timerAt !== null && timerAt <= at) {
    return;
  }
  stopShareWakeTimer();
  timerAt = at;
  timer = setTimeout(
    () => {
      timer = null;
      timerAt = null;
      void fireDueShareWakes().catch((error: unknown) => log.warn(`evt=share-wake-timer-failed: ${String(error)}`));
    },
    Math.max(0, at - shareFilesDeps().now()),
  );
  timer.unref?.();
}

export function stopShareWakeTimer(): void {
  if (timer) {
    clearTimeout(timer);
  }
  timer = null;
  timerAt = null;
}

/** One chat's due wake: started now when the chat is idle and an Always sender still waits. */
export async function deliverDueShareWake(sessionKey: string, now: number): Promise<"woke" | "held" | "nothing"> {
  await clearShareWakeDue(sessionKey, now);
  if (shareFilesDeps().isChatPaused(sessionKey) || shareFilesDeps().isHarnessChat(sessionKey)) {
    return "nothing";
  }
  if (shareFilesDeps().isRunActive(sessionKey)) {
    await setShareWakeDue(sessionKey, now + RUNNING_TURN_RETRY_MS, now);
    return "held";
  }
  const card = readShareChatWakeState(sessionKey, now)?.cards.find(
    (candidate) => candidate.always && candidate.held?.by !== "day",
  );
  if (!card) {
    return "nothing";
  }
  const share = liveSharesOfChat(sessionKey).find((candidate) =>
    card.sender.participantIds.some((participantId) => getShareRosterMember(candidate.localId, participantId)),
  );
  const participantId = card.sender.participantIds.find((id) => share && getShareRosterMember(share.localId, id));
  if (!share || !participantId) {
    return "nothing";
  }
  const reserved = await reserveShareRemoteTurn(sessionKey, now);
  if (reserved.verdict !== "start") {
    return "held";
  }
  return (await deliverShareRemoteWake({
    sessionKey,
    shareLocalId: share.localId,
    senderParticipantId: participantId,
    now,
  }))
    ? "woke"
    : "nothing";
}

async function fireDueShareWakes(): Promise<void> {
  const now = shareFilesDeps().now();
  for (const due of listDueShareWakes(now)) {
    await deliverDueShareWake(due.sessionKey, now);
  }
  const next = nextShareWakeDue();
  if (next !== null) {
    armShareWakeTimer(next);
  }
}

/** At boot: a wake that was due when the process stopped fires once. */
export function sweepShareWakes(): void {
  const next = nextShareWakeDue();
  if (next !== null) {
    armShareWakeTimer(next);
  }
}
