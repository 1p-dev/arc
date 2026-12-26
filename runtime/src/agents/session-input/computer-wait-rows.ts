import { COMPUTER_WAIT_TELL_AFTER_MS } from "./computer-wait.js";
import type { SessionInputQueueStore } from "./store.js";
import type { QueuedSessionInput, SessionInputComputerWait } from "./types.js";

/** How often one waiting chat's rows are looked at. */
const LOOK_EVERY_MS = 5_000;
/** Rows looked at behind a waiting one, per chat and pass. */
const MAX_ROWS_BEHIND = 100;

/** One chat whose first row waits for its computer. */
export type WaitingComputerChat = {
  sessionKey: string;
  /** The row that waits; the others are queued behind it. */
  deliveryId: string;
  computer: SessionInputComputerWait;
  since: number;
  /** Rows whose sender this wait has already dealt with. */
  told: Set<string>;
  lookedAt?: number;
};

/**
 * Looks after every row of a chat whose first row waits for its computer, since the ones behind it are asked nothing:
 * a row whose own time is over (a lock's grant) is given up on, and each sender who does not know yet is told once.
 * Returns the work it started.
 */
export function tendComputerWait(
  chat: WaitingComputerChat,
  deps: {
    store: Pick<SessionInputQueueStore, "get" | "listQueuedAfter">;
    now: number;
    giveUp: (item: QueuedSessionInput, error: Error) => Promise<void>;
    tell?: (item: QueuedSessionInput, computerName: string) => Promise<void>;
  },
): Promise<void>[] {
  if (chat.lookedAt !== undefined && deps.now - chat.lookedAt < LOOK_EVERY_MS) {
    return [];
  }
  chat.lookedAt = deps.now;
  const head = deps.store.get(chat.deliveryId);
  if (!head) {
    return [];
  }
  const behind = deps.store.listQueuedAfter({
    sessionKey: chat.sessionKey,
    afterDeliveryId: chat.deliveryId,
    limit: MAX_ROWS_BEHIND,
  });
  const started: Promise<void>[] = [];
  for (const item of behind) {
    const error = item.payload.consumeOnClaim ? undefined : chat.computer.overdue(item);
    if (error) {
      // Not marked as dealt with: a row a steer worker holds right now is tried again at the next look.
      started.push(deps.giveUp(item, error));
    }
  }
  if (!deps.tell || deps.now - chat.since < COMPUTER_WAIT_TELL_AFTER_MS) {
    return started;
  }
  for (const item of [head, ...behind]) {
    if (!chat.told.has(item.deliveryId) && !item.payload.computerWaitTold && !chat.computer.overdue(item)) {
      chat.told.add(item.deliveryId);
      started.push(deps.tell(item, chat.computer.name));
    }
  }
  return started;
}
