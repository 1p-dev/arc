import type { PluginRuntime } from "easy/plugin-sdk/core";

// EasyClaw evaluates each plugin's default export multiple times per gateway
// start (hooks context, gateway context, per-agent contexts, ...). Each
// evaluation gets its OWN closure scope, so module-level `let` variables are
// NOT shared across evaluations. Without `globalThis`, every evaluation
// re-runs bootstrap and spins up a new IMAP monitor.
//
// See engram/concepts/problems/openclaw-plugin-double-evaluation.md for the
// canonical fix pattern: stash shared state on `globalThis` under a
// stable key and treat hook effects as idempotent.

const KEY = "__openclawEmailRuntime__";

type Holder = { runtime: PluginRuntime | null };

function holder(): Holder {
  const g = globalThis as unknown as Record<string, Holder | undefined>;
  if (!g[KEY]) g[KEY] = { runtime: null };
  return g[KEY] as Holder;
}

export function setEmailRuntime(r: PluginRuntime): void {
  holder().runtime = r;
}

export function getEmailRuntime(): PluginRuntime {
  const r = holder().runtime;
  if (!r) {
    throw new Error(
      "email channel runtime not yet initialised — setEmailRuntime() was not called by the host",
    );
  }
  return r;
}

/** True when setEmailRuntime has been called. Used by host-wiring to gate dispatch. */
export function hasEmailRuntime(): boolean {
  return holder().runtime !== null;
}
