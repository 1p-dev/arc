import { resolveGlobalSingleton } from "../shared/global-singleton.js";

/**
 * Which sessions used which computer, and when.
 *
 * A node fact changes (a Sidekick computer switches mode, say) and the
 * sessions that were driving that computer need to hear about it. Nothing else
 * knows which those are: the node registry knows connections, the session store
 * knows chats, and no record joined the two. This is that record and nothing
 * more -- a last-used stamp per computer and session, written by whatever
 * invokes a command on a node, read by whoever has news about it.
 *
 * It is deliberately in-memory and lossy. A gateway restart drops it, which is
 * correct: a chat that used a computer before a restart is not in the middle of
 * anything, and the standing prompt line (`sidekick-node-prompt.ts`) already tells
 * every new turn what mode each computer is in. Only a live conversation needs
 * the interruption, and "live" here means minutes.
 *
 * Held on `globalThis` for the reason `node-shell-runs.ts` is: the plugin
 * loader can evaluate a module twice, and a second copy of this map would leave
 * the writer stamping uses the reader never sees.
 */
const NODE_USAGE_KEY = Symbol.for("player-one.node.usage");

/** How recently a session must have used a computer to count as still caring. */
export const NODE_USE_RECENT_MS = 30 * 60_000;

/** Bounds, so a long-lived gateway cannot grow this without limit. */
const MAX_SESSIONS_PER_NODE = 200;
const MAX_NODES = 100;

type SessionUses = Map<string, number>;

const usesByNode = resolveGlobalSingleton<Map<string, SessionUses>>(
  NODE_USAGE_KEY,
  () => new Map<string, SessionUses>(),
);

function pruneNode(uses: SessionUses, now: number): void {
  const cutoff = now - NODE_USE_RECENT_MS;
  for (const [sessionKey, at] of uses) {
    if (at < cutoff) {
      uses.delete(sessionKey);
    }
  }
  while (uses.size > MAX_SESSIONS_PER_NODE) {
    let oldestKey: string | undefined;
    let oldestAt = Number.POSITIVE_INFINITY;
    for (const [sessionKey, at] of uses) {
      if (at < oldestAt) {
        oldestAt = at;
        oldestKey = sessionKey;
      }
    }
    if (oldestKey === undefined) {
      break;
    }
    uses.delete(oldestKey);
  }
}

function pruneNodes(now: number): void {
  for (const [nodeId, uses] of usesByNode) {
    pruneNode(uses, now);
    if (uses.size === 0) {
      usesByNode.delete(nodeId);
    }
  }
  while (usesByNode.size > MAX_NODES) {
    const oldestKey = usesByNode.keys().next().value;
    if (oldestKey === undefined) {
      break;
    }
    usesByNode.delete(oldestKey);
  }
}

/**
 * Stamp that this session just invoked something on this computer.
 *
 * Call it on the dispatch path of any `node.invoke` that carries a session key:
 * a shell run, a seeing or an acting verb, anything a conversation asked for.
 * A call with no session key (an internal or CLI-driven invoke) is not a chat
 * and is dropped rather than recorded under a synthetic key.
 */
export function recordNodeUse(params: { nodeId: string; sessionKey: string | undefined; now?: number }): void {
  const nodeId = params.nodeId.trim();
  const sessionKey = params.sessionKey?.trim();
  if (!nodeId || !sessionKey) {
    return;
  }
  const now = params.now ?? Date.now();
  const uses = usesByNode.get(nodeId) ?? new Map<string, number>();
  // Re-inserting keeps `usesByNode` in least-recently-used order, which is what
  // the node cap above evicts by.
  usesByNode.delete(nodeId);
  uses.set(sessionKey, now);
  usesByNode.set(nodeId, uses);
  pruneNodes(now);
}

/** The sessions that used this computer inside the window, most recent first. */
export function listRecentNodeSessions(params: { nodeId: string; withinMs?: number; now?: number }): string[] {
  const uses = usesByNode.get(params.nodeId.trim());
  if (!uses) {
    return [];
  }
  const now = params.now ?? Date.now();
  const cutoff = now - Math.max(0, params.withinMs ?? NODE_USE_RECENT_MS);
  return [...uses.entries()]
    .filter(([, at]) => at >= cutoff)
    .toSorted((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .map(([sessionKey]) => sessionKey);
}

export function resetNodeUsageForTests(): void {
  usesByNode.clear();
}
