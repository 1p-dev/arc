// Long synchronous work in the gateway, given back to the event loop in turns.
//
// The gateway answers every connection on one thread, so a loop that does
// synchronous work item after item (reading the stores, listing folders,
// parsing files) holds every request and timer until it ends. Such a loop calls
// `yieldTurnIfDue` between items: once `TURN_BUDGET_MS` has passed since the
// last turn it gave, it gives another, and the loop carries on afterwards.
//
// A count of items per turn is not enough, because what an item costs depends
// on the instance: the Backup tab's estimate gave a turn every 25 items, and on
// an instance where each item cost 70 ms the gateway stopped for 2 s at a time
// (2026-10-02, mai). Time is what the loop is waiting for, so time decides.

/** How long a loop may work before it gives the event loop a turn. */
export const TURN_BUDGET_MS = 20;

/** The event loop's next turn: timers and I/O that are due run first. */
export function nextTurn(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

let lastTurnAt = performance.now();

/**
 * Gives the event loop a turn when `TURN_BUDGET_MS` has passed since the last
 * one any loop gave, and stops the loop (throws its reason) once `signal` has
 * aborted. Cheap when nothing is due: call it between items, however small.
 */
export async function yieldTurnIfDue(signal?: AbortSignal): Promise<void> {
  signal?.throwIfAborted();
  if (performance.now() - lastTurnAt < TURN_BUDGET_MS) {
    return;
  }
  await nextTurn();
  lastTurnAt = performance.now();
  signal?.throwIfAborted();
}
