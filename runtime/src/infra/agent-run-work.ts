/**
 * In-process progress signals for queued turn retry safety: records when a run
 * has entered an execution phase where retrying could repeat side effects
 * (a tool call, visible answer output, or an unobservable external run such as
 * a spawned CLI subprocess or an ACP prompt already sent over the wire).
 *
 * Kept in its own module so live WebSocket event broadcasts and existing
 * `infra/agent-events.js` test mocks stay untouched.
 */

import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import { notifyListeners, registerListener } from "../shared/listeners.js";

export type AgentRunWorkKind = "tool" | "answer" | "unobservable";

export type AgentRunWorkEvent = {
  runId: string;
  kind: AgentRunWorkKind;
};

type AgentRunRefusal = { reason: string; held: boolean };
type AgentRunWorkState = {
  listeners: Set<(event: AgentRunWorkEvent) => void>;
  watchedCounts: Map<string, number>;
  refusals?: Map<string, AgentRunRefusal | "poisoned">;
};

const AGENT_RUN_WORK_STATE_KEY = Symbol.for("player-one.agentRunWork.state");

const state = resolveGlobalSingleton<AgentRunWorkState>(AGENT_RUN_WORK_STATE_KEY, () => ({
  listeners: new Set(),
  watchedCounts: new Map(),
}));

function watchedCountsMap(): Map<string, number> {
  // Guard against pre-existing singleton shape in hot-reloaded test contexts.
  if (!state.watchedCounts) {
    state.watchedCounts = new Map();
  }
  return state.watchedCounts;
}

/** Mark `runId` as watched by a queued `session-input` turn while it runs. */
export function markAgentRunWorkWatched(runId: string | undefined): () => void {
  const normalized = runId?.trim();
  if (!normalized) {
    return () => {};
  }
  const counts = watchedCountsMap();
  counts.set(normalized, (counts.get(normalized) ?? 0) + 1);
  let released = false;
  return () => {
    if (released) {
      return;
    }
    released = true;
    const next = (counts.get(normalized) ?? 0) - 1;
    if (next <= 0) {
      counts.delete(normalized);
      state.refusals?.delete(normalized);
    } else {
      counts.set(normalized, next);
    }
  };
}

/** Whether `runId` currently belongs to a watched queued `session-input` turn. */
export function isAgentRunWorkWatched(runId: string | undefined): boolean {
  const normalized = runId?.trim();
  return Boolean(normalized && (watchedCountsMap().get(normalized) ?? 0) > 0);
}

/** Record that `runId` started work that must not be repeated automatically on failure. */
export function noteAgentRunWorkStarted(runId: string | undefined, kind: AgentRunWorkKind): void {
  const normalized = runId?.trim();
  if (!normalized) {
    return;
  }
  notifyListeners(state.listeners, { runId: normalized, kind });
}

/** Subscribe to run work-started notifications. Returns an unsubscribe callback. */
export function onAgentRunWorkStarted(listener: (event: AgentRunWorkEvent) => void): () => void {
  return registerListener(state.listeners, listener);
}

export function noteAgentRunRefusedBeforeWork(runId: string | undefined, reason: string | null, held = false): boolean {
  const id = runId?.trim();
  if (!id || !isAgentRunWorkWatched(id)) {
    return false;
  }
  const map = (state.refusals ??= new Map());
  if (reason === null || map.get(id) !== "poisoned") {
    map.set(id, reason === null ? "poisoned" : { reason, held });
  }
  return map.get(id) !== "poisoned";
}

export function readAgentRunRefusedBeforeWork(runId: string | undefined): AgentRunRefusal | undefined {
  const entry = runId?.trim() ? state.refusals?.get(runId.trim()) : undefined;
  return entry && entry !== "poisoned" ? entry : undefined;
}

export function resetAgentRunWorkListenersForTest(): void {
  state.listeners.clear();
  watchedCountsMap().clear();
  state.refusals?.clear();
}
