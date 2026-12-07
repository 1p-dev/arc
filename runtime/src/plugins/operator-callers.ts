/**
 * Call-time check for operator-only seams (router for hosted customers, T-992c9b4b8aec).
 *
 * The plugin registry marks the `api` object it builds for an operator extension (`record.operatorExtension`), and the
 * gateway side of an operator-only bridge asks `isOperatorExtensionCaller(api)` before it acts. An ordinary plugin's
 * `api`, or any object built by hand, is not marked, so its call is refused. Keeping operator-only subpaths out of
 * ordinary plugins' alias map (`sdk-alias.ts`) stays as a second layer.
 *
 * Plugins share the gateway's process: code that deliberately reaches into this process's globals could still forge
 * its way in, and no in-process layer can stop that. The boundary for that is which packages are loaded at all.
 *
 * Leaf module: the set lives on a `Symbol.for` singleton so every bundled chunk sees the same one.
 */

import { resolveGlobalSingleton } from "../shared/global-singleton.js";

const OPERATOR_CALLERS_KEY = Symbol.for("player-one.plugins.operator-callers");

type OperatorCallerEntry = { pluginId: string };

const callers = resolveGlobalSingleton<WeakMap<object, OperatorCallerEntry>>(
  OPERATOR_CALLERS_KEY,
  () => new WeakMap(),
);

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
