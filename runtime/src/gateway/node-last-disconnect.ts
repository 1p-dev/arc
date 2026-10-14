import { resolveGlobalSingleton } from "../shared/global-singleton.js";

/**
 * When each computer's connection last ended.
 *
 * Nothing else records it. The pairing store keeps a pairing date and each
 * token's last use, and both are stamped when a computer ARRIVES: a machine
 * that connected at 08:00 and dropped ten minutes ago has no stored stamp
 * saying so, so a failure message built from the pairing record alone would
 * tell the user their computer had been gone since this morning. That is worse
 * than saying nothing, which is why this exists.
 *
 * Deliberately in memory and lossy, for the reason `infra/node-usage.ts` is: a
 * gateway restart drops it and the readers fall back to the pairing stamps with
 * the weaker "last seen" wording. Only a live conversation needs the precision.
 *
 * Held on `globalThis` because the plugin loader can evaluate a module twice,
 * and a second copy would leave the teardown path stamping disconnects that
 * `node.list` never reads.
 */
const NODE_DISCONNECT_KEY = Symbol.for("player-one.node.lastDisconnect");

/** Bound, so a long-lived gateway that sees many machines cannot grow this. */
const MAX_NODES = 200;

const lastDisconnectByNode = resolveGlobalSingleton<Map<string, number>>(
  NODE_DISCONNECT_KEY,
  () => new Map<string, number>(),
);

/** Stamp that this computer's connection just ended. */
export function recordNodeDisconnect(nodeId: string, now?: number): void {
  const id = nodeId.trim();
  if (!id) {
    return;
  }
  // Re-inserting keeps the map in least-recently-written order, which is what
  // the cap below evicts by.
  lastDisconnectByNode.delete(id);
  lastDisconnectByNode.set(id, now ?? Date.now());
  while (lastDisconnectByNode.size > MAX_NODES) {
    const oldest = lastDisconnectByNode.keys().next().value;
    if (oldest === undefined) {
      break;
    }
    lastDisconnectByNode.delete(oldest);
  }
}

/** When this computer was last seen going away, if this gateway watched it happen. */
export function lastNodeDisconnectMs(nodeId: string): number | undefined {
  return lastDisconnectByNode.get(nodeId.trim());
}

export function resetNodeDisconnectsForTests(): void {
  lastDisconnectByNode.clear();
}
