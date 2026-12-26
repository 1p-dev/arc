/**
 * The messages that wait for a harness session's turn to take them, and their order.
 *
 * A message sent while a turn is still being set up (a machine seat, the harness's process, its session) finds nothing
 * to join yet. It takes its place on the session's queue, as any prompt does, and is offered to the turn ahead of it as
 * soon as that turn's prompt has gone: the first one sent goes in first, then the next. A message steered into the turn
 * meanwhile (`AcpSessionManager.steerTurn`) follows them. The turn is never closed to it: it waits only until the turn
 * takes messages and the earlier ones are handed over, each at most `HAND_OVER_MAX_MS`. A message the turn does not take keeps its place on the
 * queue and has a turn of its own.
 */
import type { JoinRunningTurn } from "./manager.types.js";

/** How long anything waits for messages that are being handed over; the harness has been asked by then. */
export const HAND_OVER_MAX_MS = 15_000;

type WaitingMessage = {
  message: JoinRunningTurn;
  /** Called when the turn did not take it and still runs. */
  onRefused?: () => void;
  /** Set once it is offered to a turn: whether that turn took it. */
  offered?: Promise<boolean>;
  /** It has a turn of its own: a late answer to its offer counts no more. */
  hasOwnTurn: boolean;
  markJoined: () => void;
};

type Turn = {
  /** Its prompt has gone to the harness. */
  open: boolean;
  /** Settles when the turn opens, or ends without opening. */
  opened: Promise<void>;
  markOpened: () => void;
  /** Runs while waiting messages are handed to it. */
  handOver?: Promise<void>;
};

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve = () => {};
  const promise = new Promise<void>((settle) => {
    resolve = settle;
  });
  return { promise, resolve };
}

/** What `work` gives, or undefined once `HAND_OVER_MAX_MS` have passed. */
async function withinHandOver<T>(work: Promise<T>): Promise<T | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeUp = new Promise<undefined>((resolve) => {
    timer = setTimeout(() => resolve(undefined), HAND_OVER_MAX_MS);
    timer.unref?.();
  });
  try {
    return await Promise.race([work, timeUp]);
  } finally {
    clearTimeout(timer);
  }
}

export class TurnMessages {
  private readonly turns = new Map<string, Turn>();
  private readonly waiting = new Map<string, WaitingMessage[]>();

  /** A turn took the session and is being set up. `open`: its prompt goes now. `end`: it gives the session back. */
  beginTurn(actorKey: string): { open: () => void; end: () => void } {
    const { promise, resolve } = deferred();
    const turn: Turn = { open: false, opened: promise, markOpened: resolve };
    this.turns.set(actorKey, turn);
    return {
      open: () => {
        // A turn that was let go may still say this once the next one has the session.
        if (turn.open || this.turns.get(actorKey) !== turn) {
          return;
        }
        turn.open = true;
        this.handOverWaiting(actorKey, turn);
        turn.markOpened();
      },
      end: () => {
        if (this.turns.get(actorKey) === turn) {
          this.turns.delete(actorKey);
        }
        turn.markOpened();
      },
    };
  }

  /** Does a turn hold the session whose prompt has not gone to the harness yet? */
  isSettingUp(actorKey: string): boolean {
    return this.turns.get(actorKey)?.open === false;
  }

  /**
   * A message takes its place among those waiting. `joined` settles once a running turn took it. `takeTurn` is asked
   * when its own turn comes: false when a turn took it meanwhile. `leave` takes it back, unless it was offered already.
   */
  wait(
    actorKey: string,
    message: JoinRunningTurn,
    onRefused?: () => void,
  ): { joined: Promise<void>; takeTurn: () => Promise<boolean>; leave: () => void } {
    const { promise, resolve } = deferred();
    const entry: WaitingMessage = { message, onRefused, hasOwnTurn: false, markJoined: resolve };
    this.waiting.set(actorKey, [...(this.waiting.get(actorKey) ?? []), entry]);
    const turn = this.turns.get(actorKey);
    if (turn?.open) {
      this.handOverWaiting(actorKey, turn);
    }
    const leave = () => {
      this.remove(actorKey, entry);
      // Taken back, or in its own turn: a refusal that comes now cuts nothing.
      entry.onRefused = undefined;
    };
    return {
      joined: promise,
      leave,
      takeTurn: async () => {
        leave();
        // Offered to a turn that has just ended: its answer decides, so the harness never reads the message twice.
        if (entry.offered && (await withinHandOver(entry.offered)) === true) {
          return false;
        }
        entry.hasOwnTurn = true;
        return true;
      },
    };
  }

  /**
   * Waits until the messages that were waiting before this one have been handed to the session's turn. False when that
   * turn takes no messages yet, so that this one would go in ahead of them.
   */
  async afterWaiting(actorKey: string): Promise<boolean> {
    const turn = this.turns.get(actorKey);
    if (!turn) {
      return true;
    }
    if (!turn.open && this.waiting.has(actorKey)) {
      await withinHandOver(turn.opened);
      if (!turn.open) {
        return false;
      }
    }
    if (turn.handOver) {
      await withinHandOver(turn.handOver);
    }
    return true;
  }

  private handOverWaiting(actorKey: string, turn: Turn): void {
    if (!turn.handOver && this.waiting.has(actorKey)) {
      turn.handOver = this.handOverInOrder(actorKey, turn);
    }
  }

  private async handOverInOrder(actorKey: string, turn: Turn): Promise<void> {
    for (;;) {
      const entry = this.turns.get(actorKey) === turn ? this.waiting.get(actorKey)?.[0] : undefined;
      if (!entry) {
        // Cleared with the check above, so a message that comes next starts a hand-over of its own.
        turn.handOver = undefined;
        return;
      }
      this.remove(actorKey, entry);
      entry.offered = entry.message.join().catch(() => false);
      const taken = await entry.offered;
      if (taken && !entry.hasOwnTurn) {
        entry.message.onJoined();
        entry.markJoined();
      } else if (!taken && this.turns.get(actorKey) === turn) {
        entry.onRefused?.();
      }
    }
  }

  private remove(actorKey: string, entry: WaitingMessage): void {
    const left = (this.waiting.get(actorKey) ?? []).filter((other) => other !== entry);
    if (left.length > 0) {
      this.waiting.set(actorKey, left);
    } else {
      this.waiting.delete(actorKey);
    }
  }
}
