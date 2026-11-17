/**
 * The moment a manager's stop begins, before its halt is written.
 *
 * A stop cuts a session's turn first and halts the session after: its wakes
 * and queued inputs are swept and `haltedAt` is written a few steps later
 * (`session-branch-halt.ts`). In between, the cut turn lets go of a message
 * that was handed to it (`session-input/service.ts`, a steer lost with its run)
 * and the delivery drain claims it again, so the session being stopped starts a
 * turn on the message it was stopped for. A halt has to mean it runs nothing
 * that was queued before it.
 *
 * So a session whose turn is being cut for a halt is fenced from that moment:
 * the drain claims nothing for it until its halt is done (the halt lifts the
 * fence, and writes `haltedAt`, which the drain then reads) or a short time
 * has gone by with no halt, which is a stop that halts nothing. The fence only
 * holds: what waits is swept or delivered afterwards, never dropped here.
 */
import { resolveGlobalMap } from "../shared/global-singleton.js";

/**
 * A stop that is never followed by its halt stops holding the session after
 * this. Long, since a stop of a big branch cuts its sessions one at a time and
 * its halt only begins after the last; the halt lifts the fence long before.
 */
export const HALT_FENCE_TTL_MS = 120_000;

type Fence = { at: number; until: number };

const fences = resolveGlobalMap<string, Fence>(Symbol.for("player-one.haltFences"));
const lifted = new Set<() => void>();

/** The session's turn is about to be cut for a halt. */
export function fenceSessionForHalt(sessionKey: string, now: number = Date.now()): void {
  fences.set(sessionKey.toLowerCase(), { at: now, until: now + HALT_FENCE_TTL_MS });
}

/**
 * The halt is done with the session: its `haltedAt` stands, or nothing was
 * halted. A fence put up after `notAfter` belongs to another stop, which is
 * still at work on the session, and stays.
 */
export function liftHaltFence(sessionKey: string, notAfter: number = Number.POSITIVE_INFINITY): void {
  const key = sessionKey.toLowerCase();
  const fence = fences.get(key);
  if (!fence || fence.at > notAfter) {
    return;
  }
  fences.delete(key);
  for (const listener of lifted) {
    try {
      listener();
    } catch {
      // A listener that fails costs only its own wake-up.
    }
  }
}

/** Told whenever a fence is lifted: the delivery drain looks for what it held. */
export function onHaltFenceLifted(listener: () => void): () => void {
  lifted.add(listener);
  return () => {
    lifted.delete(listener);
  };
}

/** The sessions fenced now, lower-cased; one whose time has run out is let go. */
export function fencedSessions(now: number = Date.now()): string[] {
  const held: string[] = [];
  for (const [key, fence] of fences) {
    if (fence.until > now) {
      held.push(key);
    } else {
      fences.delete(key);
    }
  }
  return held;
}
