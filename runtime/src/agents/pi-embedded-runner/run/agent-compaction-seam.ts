/**
 * An agent starting a compaction of its own session, from inside its running
 * turn (private-repo/1p/tasks/compaction-agent-triggered.md).
 *
 * `oc_subagents` action `compact` offers the request here. The live attempt of
 * that session registered a handler, which asks the attempt's own compaction
 * scheduler for an immediate compaction with the cause `agent_requested`. The
 * attempt then pauses at its next safe seam (before the next model call, with
 * the tool batch already durable), run.ts compacts through the one managed path
 * with request source `agent`, and the turn resumes from the persisted
 * transcript in a fresh attempt. That is the path every Player One compaction
 * takes; nothing here compacts.
 *
 * Built the way the mid-turn model switch is (model-switch-seam.ts): a tool
 * cannot reach the attempt any other way, and a handler registry keyed by
 * session is what that switch already proved.
 */

/** What the compacting tool learns: whether this turn will compact. */
export type AgentCompactionOffer = { accepted: true } | { accepted: false; reason: "no_live_run" | "unavailable" };

type Handler = () => AgentCompactionOffer;

// On globalThis, as the model switch's handlers are: a bundle split must not
// leave the tool and the attempt holding two different maps.
const handlers = ((globalThis as Record<string, unknown>).__g1_runAgentCompactionHandlers ??= new Map()) as Map<
  string,
  Handler
>;

/**
 * Register a live attempt's handler under its session keys. Returns the
 * cleanup, which removes only this handler (a later attempt may own the key).
 */
export function registerRunAgentCompaction(sessionKeys: readonly string[], handler: Handler): () => void {
  const keys = [...new Set(sessionKeys.map((key) => key.trim()).filter((key) => key.length > 0))];
  for (const key of keys) {
    handlers.set(key, handler);
  }
  return () => {
    for (const key of keys) {
      if (handlers.get(key) === handler) {
        handlers.delete(key);
      }
    }
  };
}

/** Ask the session's running turn to compact at its next safe seam. The first key with a live turn answers. */
export function offerRunAgentCompaction(sessionKeys: readonly string[]): AgentCompactionOffer {
  for (const key of sessionKeys) {
    const handler = handlers.get(key.trim());
    if (handler) {
      return handler();
    }
  }
  return { accepted: false, reason: "no_live_run" };
}

/** For tests. */
export function resetRunAgentCompactionHandlersForTests(): void {
  handlers.clear();
}
