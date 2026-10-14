/**
 * Global Plugin Hook Runner
 *
 * Singleton hook runner that's initialized when plugins are loaded
 * and can be called from anywhere in the codebase.
 */

import { createSubsystemLogger } from "../logging/subsystem.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import { coreTypedHooks, installCoreInternalHooks } from "./core-registrations.js";
import { createHookRunner, type HookRunner } from "./hooks.js";
import type { PluginRegistry } from "./registry.js";
import { getGatewayPluginToolRegistry } from "./runtime.js";
import type { PluginHookGatewayContext, PluginHookGatewayStopEvent } from "./types.js";

const log = createSubsystemLogger("plugins");

type HookRunnerGlobalState = {
  hookRunner: HookRunner | null;
  registry: PluginRegistry | null;
  gatewayHookRunner: HookRunner | null;
  gatewayHookRegistry: PluginRegistry | null;
};

const hookRunnerGlobalStateKey = Symbol.for("player-one.plugins.hook-runner-global-state");
const state = resolveGlobalSingleton<HookRunnerGlobalState>(hookRunnerGlobalStateKey, () => ({
  hookRunner: null,
  registry: null,
  gatewayHookRunner: null,
  gatewayHookRegistry: null,
}));

function createLoggedHookRunner(
  registry: PluginRegistry,
  options: { coreHooks?: () => ReturnType<typeof coreTypedHooks> } = {},
): HookRunner {
  return createHookRunner(registry, {
    logger: {
      debug: (msg) => log.debug(msg),
      warn: (msg) => log.warn(msg),
      error: (msg) => log.error(msg),
    },
    catchErrors: true,
    ...(options.coreHooks ? { coreHooks: options.coreHooks } : {}),
  });
}

/**
 * Initialize the global hook runner with a plugin registry.
 * Called when plugins are loaded during runtime startup and for per-agent
 * registry activations. Per-agent registries may load workspace plugins in
 * non-"full" registration mode, which silently drops typed hooks (api.on).
 * To avoid losing the gateway-level typed hooks, skip re-initialisation when
 * the existing registry has more typed hooks than the incoming one.
 */
export function initializeGlobalHookRunner(
  registry: PluginRegistry,
  config?: Parameters<typeof installCoreInternalHooks>[0],
): void {
  const existingTypedHooks = state.registry?.typedHooks?.length ?? 0;
  const incomingTypedHooks = registry.typedHooks?.length ?? 0;
  if (existingTypedHooks > 0 && incomingTypedHooks < existingTypedHooks) {
    return;
  }

  // The runtime's own hooks (plugin-migration chunk 22): the typed ones ride
  // the global runner, appended after every plugin's; the legacy internal one
  // registers once, under the config's own gate.
  installCoreInternalHooks(config);
  state.registry = registry;
  state.hookRunner = createLoggedHookRunner(registry, { coreHooks: coreTypedHooks });

  const hookCount = registry.hooks.length;
  const typedHookCount = registry.typedHooks?.length ?? 0;
  const coreTypedHookCount = coreTypedHooks().length;
  if (hookCount > 0 || typedHookCount > 0 || coreTypedHookCount > 0) {
    log.info(
      `hook runner initialized with ${hookCount} registered hooks, ${typedHookCount} typed hooks, ${coreTypedHookCount} core typed hooks`,
    );
  }
}

/**
 * Get the global hook runner.
 * Returns null if plugins haven't been loaded yet.
 */
export function getGlobalHookRunner(): HookRunner | null {
  return state.hookRunner;
}

/** Resolve security-sensitive Engram hooks from the frozen runtime registry. */
export function getGatewayPluginHookRunner(): HookRunner | null {
  const registry = getGatewayPluginToolRegistry();
  if (!registry) {
    return null;
  }
  if (state.gatewayHookRegistry !== registry || !state.gatewayHookRunner) {
    state.gatewayHookRegistry = registry;
    state.gatewayHookRunner = createLoggedHookRunner(registry);
  }
  return state.gatewayHookRunner;
}

/**
 * Get the global plugin registry.
 * Returns null if plugins haven't been loaded yet.
 */
export function getGlobalPluginRegistry(): PluginRegistry | null {
  return state.registry;
}

/**
 * Check if any hooks are registered for a given hook name.
 */
export function hasGlobalHooks(hookName: Parameters<HookRunner["hasHooks"]>[0]): boolean {
  return state.hookRunner?.hasHooks(hookName) ?? false;
}

export async function runGlobalGatewayStopSafely(params: {
  event: PluginHookGatewayStopEvent;
  ctx: PluginHookGatewayContext;
  onError?: (err: unknown) => void;
}): Promise<void> {
  const hookRunner = getGlobalHookRunner();
  if (!hookRunner?.hasHooks("gateway_stop")) {
    return;
  }
  try {
    await hookRunner.runGatewayStop(params.event, params.ctx);
  } catch (err) {
    if (params.onError) {
      params.onError(err);
      return;
    }
    log.warn(`gateway_stop hook failed: ${String(err)}`);
  }
}

/**
 * Reset the global hook runner (for testing).
 */
export function resetGlobalHookRunner(): void {
  state.hookRunner = null;
  state.registry = null;
  state.gatewayHookRunner = null;
  state.gatewayHookRegistry = null;
}
