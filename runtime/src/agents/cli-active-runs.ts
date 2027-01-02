import { resolveGlobalSingleton } from "../shared/global-singleton.js";

/**
 * Process-local registry of active and queued command-line backend runs plus
 * pending stopped-turn context.
 *
 * This module holds runner state only; it makes no interrupt, delivery, or
 * ordering decisions. `agents/session-input/service.ts` inspects state here
 * and decides whether to ask a specific run to stop.
 */

export type CliTurnInspectState =
  | { kind: "none" }
  | { kind: "running_resumable"; runId: string; provider: string; sessionId: string }
  | { kind: "running_unresumable"; runId: string; provider: string }
  | { kind: "waiting_behind_other_chat"; blockingSessionKey: string; queueKey: string; ownRunQueued: boolean };

export type ActiveCliRunHandle = {
  runId: string;
  sessionKey: string;
  provider: string;
  backendId: string;
  queueKey: string;
  started: boolean;
  supportsResume: boolean;
  savedSessionId?: string;
  stopForOperator: () => boolean;
};

export type StoppedCliTurnContext = {
  sessionId: string;
  promptSummary: string;
  provider: string;
  stoppedAt: number;
};

type CliActiveRunsState = {
  runs: Map<string, ActiveCliRunHandle>;
  listeners: Set<(sessionKey?: string) => void>;
  stoppedTurns: Map<string, StoppedCliTurnContext>;
};

const CLI_ACTIVE_RUNS_STATE_KEY = Symbol.for("player-one.cliActiveRunsState");
const MAX_STOPPED_TURNS = 1_000;
const STOPPED_TURN_TTL_MS = 30 * 60_000;
const MAX_STOPPED_PROMPT_CHARS = 500;

function state(): CliActiveRunsState {
  return resolveGlobalSingleton(CLI_ACTIVE_RUNS_STATE_KEY, () => ({
    runs: new Map<string, ActiveCliRunHandle>(),
    listeners: new Set<(sessionKey?: string) => void>(),
    stoppedTurns: new Map<string, StoppedCliTurnContext>(),
  }));
}

function normalizeKey(sessionKey: string): string {
  return sessionKey.trim().toLowerCase();
}

function notifyStateChange(sessionKey?: string): void {
  for (const listener of Array.from(state().listeners)) {
    try {
      listener(sessionKey);
    } catch {
      // Listeners are best-effort observers and must never break runner teardown.
    }
  }
}

export function onCliRunStateChange(listener: (sessionKey?: string) => void): () => void {
  const listeners = state().listeners;
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function registerPendingCliRun(handle: ActiveCliRunHandle): void {
  const key = normalizeKey(handle.sessionKey);
  if (!key || !handle.runId.trim()) {
    return;
  }
  state().runs.set(handle.runId, {
    ...handle,
    sessionKey: key,
  });
  notifyStateChange(key);
}

export function markCliRunStarted(runId: string): void {
  const existing = state().runs.get(runId);
  if (!existing || existing.started) {
    return;
  }
  existing.started = true;
  notifyStateChange(existing.sessionKey);
}

export function markCliRunSessionSaved(runId: string, sessionId: string): void {
  const trimmed = sessionId.trim();
  if (!trimmed) {
    return;
  }
  const existing = state().runs.get(runId);
  if (!existing || existing.savedSessionId === trimmed) {
    return;
  }
  existing.savedSessionId = trimmed;
  notifyStateChange(existing.sessionKey);
}

export function clearCliRunSessionSaved(runId: string): void {
  const existing = state().runs.get(runId);
  if (!existing || existing.savedSessionId === undefined) {
    return;
  }
  existing.savedSessionId = undefined;
  notifyStateChange(existing.sessionKey);
}

export function updateCliRunStopHandler(runId: string, stopForOperator: () => boolean): void {
  const existing = state().runs.get(runId);
  if (!existing) {
    return;
  }
  existing.stopForOperator = stopForOperator;
}

export function hasActiveCliRunForSession(sessionKey: string): boolean {
  const key = normalizeKey(sessionKey);
  if (!key) {
    return false;
  }
  for (const run of state().runs.values()) {
    if (run.sessionKey === key) {
      return true;
    }
  }
  return false;
}

export function unregisterCliRun(runId: string): void {
  const existing = state().runs.get(runId);
  if (!existing) {
    return;
  }
  state().runs.delete(runId);
  notifyStateChange(existing.sessionKey);
}

/**
 * Inspect the current CLI runner state for `sessionKey`.
 *
 * When `sessionKey` itself has no registered CLI run yet, `sessionBackendQueueKey`
 * (the chat's serialized CLI backend queue key, if it uses one) lets callers see
 * whether another chat currently holds that shared queue.
 */
export function inspectCliTurnForSession(sessionKey: string, sessionBackendQueueKey?: string): CliTurnInspectState {
  const key = normalizeKey(sessionKey);
  if (!key) {
    return { kind: "none" };
  }
  const runs = Array.from(state().runs.values());
  const ownRun = runs.find((run) => run.sessionKey === key);
  if (ownRun) {
    if (ownRun.started) {
      if (ownRun.supportsResume && ownRun.savedSessionId) {
        return {
          kind: "running_resumable",
          runId: ownRun.runId,
          provider: ownRun.provider,
          sessionId: ownRun.savedSessionId,
        };
      }
      return {
        kind: "running_unresumable",
        runId: ownRun.runId,
        provider: ownRun.provider,
      };
    }
    const blocking = runs.find((run) => run.queueKey === ownRun.queueKey && run.sessionKey !== key);
    if (blocking) {
      return {
        kind: "waiting_behind_other_chat",
        blockingSessionKey: blocking.sessionKey,
        queueKey: ownRun.queueKey,
        ownRunQueued: true,
      };
    }
    return { kind: "none" };
  }
  const queueKey = sessionBackendQueueKey?.trim();
  if (queueKey) {
    const blocking = runs.find((run) => run.queueKey === queueKey && run.sessionKey !== key);
    if (blocking) {
      return {
        kind: "waiting_behind_other_chat",
        blockingSessionKey: blocking.sessionKey,
        queueKey,
        ownRunQueued: false,
      };
    }
  }
  return { kind: "none" };
}

/**
 * Ask the CLI runner to stop a specific running turn belonging to `sessionKey`.
 * Never touches another chat's turn or a turn that has not started running.
 */
export function stopCliRunForSession(sessionKey: string, runId: string): boolean {
  const key = normalizeKey(sessionKey);
  const run = state().runs.get(runId);
  if (!run || run.sessionKey !== key || !run.started) {
    return false;
  }
  return run.stopForOperator();
}

export function summarizeStoppedCliPrompt(rawPrompt: string): string {
  const collapsed = rawPrompt.replaceAll(/\s+/g, " ").trim();
  if (!collapsed) {
    return "";
  }
  if (collapsed.length <= MAX_STOPPED_PROMPT_CHARS) {
    return collapsed;
  }
  return `${collapsed.slice(0, MAX_STOPPED_PROMPT_CHARS - 3).trimEnd()}...`;
}

function pruneStoppedTurns(nowMs: number): void {
  const map = state().stoppedTurns;
  for (const [key, entry] of map) {
    if (nowMs - entry.stoppedAt > STOPPED_TURN_TTL_MS) {
      map.delete(key);
    }
  }
  while (map.size > MAX_STOPPED_TURNS) {
    const oldestKey = map.keys().next().value;
    if (!oldestKey) {
      break;
    }
    map.delete(oldestKey);
  }
}

export function recordStoppedCliTurn(sessionKey: string, info: StoppedCliTurnContext): void {
  const key = normalizeKey(sessionKey);
  if (!key) {
    return;
  }
  const map = state().stoppedTurns;
  pruneStoppedTurns(info.stoppedAt);
  map.set(key, info);
}

export function peekStoppedCliTurn(
  sessionKey: string,
  options?: { expectedSessionId?: string; nowMs?: number },
): StoppedCliTurnContext | undefined {
  const key = normalizeKey(sessionKey);
  if (!key) {
    return undefined;
  }
  const map = state().stoppedTurns;
  const entry = map.get(key);
  if (!entry) {
    return undefined;
  }
  const nowMs = options?.nowMs ?? Date.now();
  if (nowMs - entry.stoppedAt > STOPPED_TURN_TTL_MS) {
    map.delete(key);
    return undefined;
  }
  const expectedSessionId = options?.expectedSessionId?.trim();
  if (expectedSessionId && entry.sessionId !== expectedSessionId) {
    map.delete(key);
    return undefined;
  }
  return entry;
}

export function clearStoppedCliTurn(sessionKey: string, expectedStoppedAt?: number): void {
  const key = normalizeKey(sessionKey);
  if (!key) {
    return;
  }
  const map = state().stoppedTurns;
  if (expectedStoppedAt !== undefined) {
    const current = map.get(key);
    if (!current || current.stoppedAt !== expectedStoppedAt) {
      return;
    }
  }
  map.delete(key);
}

export function consumeStoppedCliTurn(
  sessionKey: string,
  options?: { expectedSessionId?: string; nowMs?: number },
): StoppedCliTurnContext | undefined {
  const entry = peekStoppedCliTurn(sessionKey, options);
  if (!entry) {
    return undefined;
  }
  clearStoppedCliTurn(sessionKey, entry.stoppedAt);
  return entry;
}

export function formatStoppedCliTurnContext(stopped: StoppedCliTurnContext): string {
  const excerpt = stopped.promptSummary.trim();
  const requestLine = excerpt ? `Stopped request: "${excerpt}"\n` : "";
  return (
    "[Previous turn stopped by the operator's new message]\n" +
    "Your previous turn was stopped before it finished answering. " +
    "Any reply text written during that turn was lost; any files or tool side effects already made before it stopped remain.\n" +
    requestLine +
    "Answer the operator's new message, and either finish what was stopped or tell the operator clearly what remains unfinished."
  );
}

export const __testing = {
  reset(): void {
    const current = state();
    current.runs.clear();
    current.listeners.clear();
    current.stoppedTurns.clear();
  },
  listActiveRuns(): ActiveCliRunHandle[] {
    return Array.from(state().runs.values());
  },
};
