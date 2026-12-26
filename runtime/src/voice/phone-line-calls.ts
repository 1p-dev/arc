/**
 * The replies being made now on a self-hosted phone line's call that was settled on an account pool, the line's own or
 * its project's (`phone-line-pool.ts`), by the caller's chat.
 *
 * The plugin holds one while a reply runs, and what the reply starts is paid by the call's pool
 * (`agents/routing/starter-pool-row.ts`). Only the runtime writes here, so a chat that merely looks like a caller's
 * passes nothing on. The key is the one the plugin runs the reply under, compared as it is. The plugin runs one reply at
 * a time in a chat, so the pool held is that reply's call's, also when two calls share the chat.
 */

import { resolveGlobalSingleton } from "../shared/global-singleton.js";

const running = resolveGlobalSingleton(
  Symbol.for("player-one.phoneLineCalls"),
  () => new Map<string, { poolId: string; holds: number }>(),
);

/** Marks a reply as running on a line that pays from `poolId`; the returned function ends it. */
export function holdPhoneLineCall(sessionKey: string, poolId: string): () => void {
  const held = running.get(sessionKey);
  if (held) {
    held.holds += 1;
  } else {
    running.set(sessionKey, { poolId: poolId.trim().toLowerCase(), holds: 1 });
  }
  let released = false;
  return () => {
    const current = running.get(sessionKey);
    if (released || !current) {
      return;
    }
    released = true;
    current.holds -= 1;
    if (current.holds <= 0) {
      running.delete(sessionKey);
    }
  };
}

/** The pool the line of this running reply pays from, or undefined when `sessionKey` is on no such call. */
export function phoneLineCallPool(sessionKey: string): string | undefined {
  return running.get(sessionKey)?.poolId;
}
