import { AsyncLocalStorage } from "node:async_hooks";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";

/**
 * One turn's claim on its session's lane, from its first attempt to its last.
 *
 * A turn can take several lane tasks: a model switch in the middle of it, or a
 * fallback to the next model, ends one task and enqueues another that goes on
 * from the transcript. The lane starts its next waiting task before the ended
 * one's caller hears of it, so a waiting message would run in between, and the
 * turn would come back to a transcript that has moved on. While a hold is open,
 * the lane starts only the holder's own tasks (`command-queue.ts`).
 *
 * The hold travels in the async context of the turn's model walk, so whatever
 * the walk itself puts in the lane between two attempts (a compaction for a
 * smaller model) runs too, and never waits for the hold it is under.
 */
export type LaneHold = {
  /** The session lane it holds, set by the turn's first attempt. */
  lane?: string;
  open: boolean;
  /** Set by the queue once the lane is held: lets the waiting tasks go on. */
  release?: () => void;
};

/**
 * How long a held lane waits for its turn's next attempt. Past it the lane goes
 * on without the turn, so a walk that hangs cannot keep a chat silent.
 */
export const LANE_HOLD_IDLE_MS = 60_000;

const holdScope = resolveGlobalSingleton(
  Symbol.for("player-one.laneHold"),
  () => new AsyncLocalStorage<LaneHold | undefined>(),
);

/** Run one turn's attempts with its session lane kept for them. */
export async function holdLaneForTurn<T>(turn: () => Promise<T>): Promise<T> {
  const hold: LaneHold = { open: true };
  try {
    return await holdScope.run(hold, turn);
  } finally {
    hold.open = false;
    hold.release?.();
  }
}

/** Start a lane task under its own hold, or none: a lane starts its tasks from whatever context drained it. */
export function startUnderLaneHold<T>(hold: LaneHold | undefined, task: () => T): T {
  return holdScope.run(hold, task);
}

/** The hold a task enqueued here belongs to. `claims`: this task is the turn's own attempt, which names the lane. */
export function laneHoldForTask(lane: string, claims: boolean): LaneHold | undefined {
  const hold = holdScope.getStore();
  if (!hold?.open) {
    return undefined;
  }
  if (claims) {
    hold.lane ??= lane;
  }
  return hold.lane === lane ? hold : undefined;
}
