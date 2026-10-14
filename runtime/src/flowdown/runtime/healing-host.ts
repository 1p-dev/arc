/**
 * The capabilities a healing pass needs from the plugin, held on a
 * process-wide slot instead of threaded through every caller.
 *
 * Healing spawns a subagent and can tell the operator a run stopped for good;
 * both are plugin capabilities reached through `PlayerOnePluginApi`. Threading
 * that api meant `requestFlowRunHealing` took it, so `fireCompiledTrigger`
 * took it to pass it on, so `emitProviderEvent` took it to pass it on again --
 * three functions api-bound for one dependency none of them used themselves,
 * and none of them able to leave the plugin because of it.
 *
 * So the plugin registers the host once at boot and the callers read the slot.
 * The slot is `resolveGlobalSingleton(Symbol.for(...))` because the plugin
 * loader evaluates runtime modules a SECOND time through jiti: a
 * module-scoped variable here would leave the plugin registering into one copy
 * while runtime-side callers read another, and healing would look
 * unregistered on a system that had registered it.
 *
 * First call wins, and a later call in the same process is a NO-OP.
 *
 * It refused a second registration until 2026-08-30, on the reasoning that two
 * plugins claiming the capability should not silently replace one another.
 * That reasoning was wrong about the shape of a boot: the plugin's `register()`
 * runs more than once per process -- once per distinct loader cache key, plus
 * the provider-snapshot pass -- so the second call is the SAME plugin
 * registering again, 400 ms later. Throwing there failed `register()`, and a
 * critical plugin that fails to register exits the runtime by design; deploy 63
 * took mai down for eight minutes.
 *
 * There is no version of this that can tell the two situations apart. Every
 * pass builds a fresh closure over its own `api`, so "the same host" cannot be
 * object identity, and nothing else distinguishes a re-register from a rival.
 * Between silently keeping the first host and refusing a boot, keeping the
 * first host is plainly right: the hosts are equivalent, and the first one is
 * already the one every caller has been reading.
 */

import type { createPluginSubagentBackend } from "../../gateway/loopback/subagent-backend.js";
import { resolveGlobalSingleton } from "../../shared/global-singleton.js";

/** The backend shape, named through its factory so it need not be exported. */
export type FlowRuntimeHealingSubagentBackend = ReturnType<typeof createPluginSubagentBackend>;

/** What healing needs that only the plugin can provide. */
export interface FlowRuntimeHealingHost {
  /**
   * Create the subagent backend a healing pass runs on. Called per pass; the
   * caller owns closing it, or hands it to the outcome observer.
   */
  createSubagentBackend: () => FlowRuntimeHealingSubagentBackend;
  /**
   * Tell the operator something about a run. Healing decides WHAT is said;
   * whether a person hears it is not the flow's decision (#599).
   */
  notifyOperator: (message: string) => Promise<void>;
  /** Best-effort diagnostic for when the trail itself could not be written. */
  warn: (message: string) => void;
}

/**
 * The last-resort subagent backend, for when the registered host's own backend
 * cannot run the pass. Production's is the loopback runtime: a WebSocket client
 * dialling 127.0.0.1 and driving `agent` as an operator, which works precisely
 * where the in-process one does not, because healing runs detached from the
 * request that failed and so holds no runtime request scope.
 *
 * It is a SECOND FIELD on the slot rather than a rival host, and that is the
 * whole design decision. The fallback is chosen per pass, on an error the
 * host's backend threw, never on the host's absence: a run with no host at all
 * still records `healing_unavailable`, because nothing can tell the operator
 * about it either. A rival host on a first-call-wins slot could not express
 * that. It would win or lose the whole process on boot order alone -- the
 * plugin registers from `register()`, the runtime from its own boot, and which
 * runs first is not a fact either side owns -- so it would either be shadowed
 * for ever or displace the in-process backend the moment the order changed.
 * Two fields cannot displace one another at all.
 */
export interface FlowRuntimeHealingFallbackBackend {
  /** True when the error from the host's backend is one this fallback answers. */
  handles: (error: unknown) => boolean;
  /** Open the fallback backend. Called per pass; the caller owns closing it. */
  create: () => Promise<FlowRuntimeHealingSubagentBackend>;
}

const HOST_KEY = Symbol.for("player-one.flowdown.runtime.healing-host");

interface HostSlot {
  host?: FlowRuntimeHealingHost;
  fallback?: FlowRuntimeHealingFallbackBackend;
}

function slot(): HostSlot {
  return resolveGlobalSingleton<HostSlot>(HOST_KEY, () => ({}));
}

/**
 * Register the healing host, from plugin boot, with the plugin api closed over.
 * Safe to call on every `register()` pass: the first host wins and later calls
 * in the same process do nothing.
 */
export function registerFlowRuntimeHealingHost(host: FlowRuntimeHealingHost): void {
  const current = slot();
  // Idempotent within a process: `register()` runs several times per boot and
  // each pass calls this. Keeping the first host is not merely tolerable, it is
  // what the callers have already been reading.
  if (current.host) {
    return;
  }
  current.host = host;
}

/** The registered host, or undefined when nothing has registered one. */
export function getFlowRuntimeHealingHost(): FlowRuntimeHealingHost | undefined {
  return slot().host;
}

/**
 * Register the last-resort backend, from the runtime's own boot. Idempotent the
 * same way the host is: the first registration stays and a later one returns.
 * Registering a fallback never touches the host, and registering a host never
 * touches the fallback.
 */
export function registerFlowRuntimeHealingFallbackBackend(fallback: FlowRuntimeHealingFallbackBackend): void {
  const current = slot();
  if (current.fallback) {
    return;
  }
  current.fallback = fallback;
}

/** The registered fallback, or undefined when nothing has registered one. */
export function getFlowRuntimeHealingFallbackBackend(): FlowRuntimeHealingFallbackBackend | undefined {
  return slot().fallback;
}

/**
 * Test-only. Deliberately NOT on the seam: production has exactly one
 * registration, at boot, and an exported clear is a way to lose it.
 */
export function clearFlowRuntimeHealingHostForTests(): void {
  delete slot().host;
}

/** Test-only, and off the seam for the same reason. */
export function clearFlowRuntimeHealingFallbackForTests(): void {
  delete slot().fallback;
}
