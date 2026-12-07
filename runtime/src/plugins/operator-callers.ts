/**
 * Call-time guard for operator-only seams (router for hosted customers, T-992c9b4b8aec).
 *
 * The plugin registry marks the `api` object it builds for an operator extension (`record.operatorExtension`), and the
 * gateway side of an operator-only bridge asks `isOperatorExtensionCaller(api)` before it acts. A call made with an
 * ordinary plugin's `api`, or with anything else, is answered `operator_only`. Keeping operator-only subpaths out of
 * ordinary plugins' alias map (`sdk-alias.ts`) is the other half of the same guard.
 *
 * This is a guard against mistakes (a plugin reaching for a call that isn't meant for it), not a security boundary.
 * Every plugin runs in the gateway's process, which already holds the live Vault and every other store on shared
 * globals (`vault/runtime.ts`), so it does not keep out a plugin that sets out to get round it (Arc lead, 7 Dec 2026).
 *
 * Leaf module: the set lives on a `Symbol.for` singleton so every bundled chunk sees the same one.
 */

import { resolveGlobalSingleton } from "../shared/global-singleton.js";

const OPERATOR_CALLERS_KEY = Symbol.for("player-one.plugins.operator-callers");

type OperatorCallerEntry = { pluginId: string };

const callers = resolveGlobalSingleton<WeakMap<object, OperatorCallerEntry>>(OPERATOR_CALLERS_KEY, () => new WeakMap());

/** Mark the `api` the registry built for an operator extension. Called only by the plugin registry. */
export function markOperatorExtensionCaller(api: object, pluginId: string): void {
  callers.set(api, { pluginId });
}

/** The operator extension's plugin id when `caller` is an `api` the registry marked, else undefined. */
export function operatorExtensionCallerId(caller: unknown): string | undefined {
  if (caller === null || (typeof caller !== "object" && typeof caller !== "function")) {
    return undefined;
  }
  return callers.get(caller)?.pluginId;
}

/** True when `caller` is an `api` the registry built for an operator extension. */
export function isOperatorExtensionCaller(caller: unknown): boolean {
  return operatorExtensionCallerId(caller) !== undefined;
}
