/**
 * When a person last used this install: core's own record and the one listener a hosting operator's extension may
 * register for it (`plugin-sdk/person-activity.ts`).
 *
 * Core notes a person's action at the doors where one arrives (`notePersonActivity`): a message typed in the web chat
 * or the Sidekick app, the chat UI's own `agent` request, a message on an external messaging channel (strangers
 * included), a caller's words on a phone line, and the operator speaking on a live voice call they started. Background
 * work never notes one: scheduled jobs, heartbeats, webhooks, flows, Arc apps, software callers, other sessions and
 * other instances. Only core calls `notePersonActivity`; no plugin can.
 *
 * Only the time is handed over: no text, no sender, no channel. A note never affects the turn that made it: the
 * listener runs synchronously and is expected to return at once (debounce and send on its own timer), and anything it
 * throws or rejects is swallowed here. With no listener registered (a self-hosted install) a note only keeps the time.
 *
 * Leaf module: the state lives on a `Symbol.for` singleton, because the plugin loader can evaluate `src` twice, once per
 * module graph, and the operator extension and the gateway must meet in one registry.
 */
import { resolveGlobalSingleton } from "../shared/global-singleton.js";

/** Told the time of each person's action, in epoch milliseconds, never later than now. */
export type PersonActivityListener = (atMs: number) => void;

type PersonActivityState = {
  entry: { pluginId: string; listener: PersonActivityListener } | undefined;
  lastAtMs: number | undefined;
};

const PERSON_ACTIVITY_STATE = Symbol.for("player-one.personActivityState");

const state = resolveGlobalSingleton<PersonActivityState>(PERSON_ACTIVITY_STATE, () => ({
  entry: undefined,
  lastAtMs: undefined,
}));

function tell(listener: PersonActivityListener, at: number): void {
  try {
    const result: unknown = listener(at);
    if (result && typeof (result as Promise<unknown>).catch === "function") {
      (result as Promise<unknown>).catch(() => undefined);
    }
  } catch {
    // The listener's failure is its own; a person's turn never pays for it.
  }
}

export type PersonActivityRegisterResult =
  | { ok: true; unregister: () => void }
  | { ok: false; code: "invalid_params" | "already_registered" | "operator_only"; message: string };

/**
 * Register the one listener, for the operator extension `pluginId` (the seam resolves it from the caller's `api`). A
 * second registration while one is held is refused, so no plugin can quietly take the signal over.
 */
export function registerPersonActivityListenerFor(
  pluginId: string,
  listener: PersonActivityListener,
): PersonActivityRegisterResult {
  if (typeof listener !== "function") {
    return { ok: false, code: "invalid_params", message: "listener must be a function." };
  }
  if (state.entry) {
    return {
      ok: false,
      code: "already_registered",
      message: `A person activity listener is already registered by "${state.entry.pluginId}".`,
    };
  }
  const entry = { pluginId, listener };
  state.entry = entry;
  return {
    ok: true,
    unregister: () => {
      if (state.entry === entry) {
        state.entry = undefined;
      }
    },
  };
}

/** The newest person's action noted since this process started, in epoch milliseconds; undefined before the first. */
export function getLastPersonActivityMs(): number | undefined {
  return state.lastAtMs;
}

/**
 * Core's note of a person's action at `atMs` (default now; a time ahead of now is taken as now). Never throws, never
 * waits: with no listener it only keeps the time.
 */
export function notePersonActivity(atMs?: number): void {
  try {
    const now = Date.now();
    const at = typeof atMs === "number" && Number.isFinite(atMs) ? Math.min(atMs, now) : now;
    if (state.lastAtMs === undefined || at > state.lastAtMs) {
      state.lastAtMs = at;
    }
    if (state.entry) {
      tell(state.entry.listener, at);
    }
  } catch {
    // Never a person's turn's problem.
  }
}
