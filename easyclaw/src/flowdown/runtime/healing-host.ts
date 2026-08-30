/**
 * The capabilities a healing pass needs from the plugin, held on a
 * process-wide slot instead of threaded through every caller.
 *
 * Healing spawns a subagent and can tell the operator a run stopped for good;
 * both are plugin capabilities reached through `OpenClawPluginApi`. Threading
 * that api meant `requestFlowRunHealing` took it, so `fireCompiledTrigger`
 * took it to pass it on, so `emitProviderEvent` took it to pass it on again --
 * three functions api-bound for one dependency none of them used themselves,
 * and none of them able to leave the plugin because of it.
 *
 * So the plugin registers the host once at boot and the callers read the slot.
 * The slot is `resolveGlobalSingleton(Symbol.for(...))` because the plugin
 * loader evaluates gateway modules a SECOND time through jiti: a
 * module-scoped variable here would leave the plugin registering into one copy
 * while gateway-side callers read another, and healing would look
 * unregistered on a system that had registered it.
 *
 * First call wins. Registration happens once at boot, and a second registration
 * would mean two plugins claiming the same capability -- silently replacing the
 * first is the harder failure to see, so it is refused instead.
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

const HOST_KEY = Symbol.for("easy.flowdown.runtime.healing-host");

interface HostSlot {
  host?: FlowRuntimeHealingHost;
}

function slot(): HostSlot {
  return resolveGlobalSingleton<HostSlot>(HOST_KEY, () => ({}));
}

/**
 * Register the healing host. Called once, from plugin boot, with the plugin
 * api closed over. First call wins: a second registration is refused by name
 * rather than silently replacing the first.
 */
export function registerFlowRuntimeHealingHost(host: FlowRuntimeHealingHost): void {
  const current = slot();
  if (current.host) {
    throw new Error(
      "flow runtime healing host is already registered; a second registration would " +
        "replace the first silently, so it is refused",
    );
  }
  current.host = host;
}

/** The registered host, or undefined when nothing has registered one. */
export function getFlowRuntimeHealingHost(): FlowRuntimeHealingHost | undefined {
  return slot().host;
}

/**
 * Test-only. Deliberately NOT on the seam: production has exactly one
 * registration, at boot, and an exported clear is a way to lose it.
 */
export function clearFlowRuntimeHealingHostForTests(): void {
  delete slot().host;
}
