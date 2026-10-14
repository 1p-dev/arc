import { registerFlowRuntimeHealingFallbackBackend } from "../../flowdown/runtime/healing-host.js";
import { createLoopbackGatewaySubagentBackend, shouldFallbackToLoopbackSubagent } from "./subagent-backend.js";

/**
 * The healing pass's last-resort subagent backend: the loopback runtime.
 *
 * REGISTRY INVERSION, like the core commands and the core tools. Nothing in
 * `flowdown/runtime/` names this module; the gateway boot imports it for its
 * side effect (`server.impl.ts`) and healing reads the slot. `healing.ts` used
 * to import the loopback backend directly, and that one import put the
 * WebSocket client and its whole third-party tail -- 302 modules, 268 of them
 * node_modules -- on `player-one/plugin-sdk/player-one-flowdown`, a seam whose consumers
 * are the plugin's flow UI and trigger runtime and which needs none of it. The
 * edge only ever existed for a fallback that fires on a scope error.
 *
 * The direction matters: this module imports the slot, never the reverse, so
 * the seam's graph stops at `healing-host.ts`.
 *
 * `handles` is the same predicate `healing.ts` called inline, unwrapped: the
 * in-process backend has no runtime request scope, which is exactly the
 * situation the loopback client exists for.
 */
export function installFlowRuntimeHealingLoopbackFallback(): void {
  registerFlowRuntimeHealingFallbackBackend({
    handles: shouldFallbackToLoopbackSubagent,
    create: () => createLoopbackGatewaySubagentBackend(),
  });
}

// Registered at module evaluation, so a run that fails before any boot step has
// completed still finds the fallback. Repeat calls are a no-op on the slot.
installFlowRuntimeHealingLoopbackFallback();
