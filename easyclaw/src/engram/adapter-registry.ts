import type { PluginInstanceIdentity } from "../plugins/plugin-instance.js";
import type { PluginRuntimeEngram } from "../plugins/runtime/types.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import { assertTrustedEngramPluginInstance } from "./trusted-plugin.js";
import type {
  EngramActiveTarget,
  EngramCallerContext,
  EngramCoordinatorSnapshot,
  EngramCoordinatorStatusInput,
  EngramMemoryCoordinatorState,
  EngramMemoryDeletion,
  EngramMemorySettings,
  EngramMemorySettingsPatch,
  EngramOperationLease,
  EngramSleepCheckpointInput,
  EngramSleepCheckpointResult,
  EngramSleepCompletionInput,
  EngramSleepCompletionResult,
  EngramSleepTriggerInput,
  EngramSleepTriggerResult,
} from "./types.js";

export type EngramAdapterUnavailableCode = "ENGRAM_CORE_BRIDGE_UNAVAILABLE";

export class EngramAdapterUnavailableError extends Error {
  constructor(public readonly code: EngramAdapterUnavailableCode) {
    super(code.toLowerCase());
    this.name = "EngramAdapterUnavailableError";
  }
}

export type EngramCoreBridge = {
  getEngramCoordinatorStatus: (
    input?: EngramCoordinatorStatusInput,
  ) => EngramCoordinatorSnapshot | Promise<EngramCoordinatorSnapshot>;
  getActiveTarget: (
    caller: EngramCallerContext,
  ) => EngramActiveTarget | null | Promise<EngramActiveTarget | null>;
  beginOperation: (
    caller: EngramCallerContext,
  ) => EngramOperationLease | Promise<EngramOperationLease>;
  assertOperationActive: (leaseId: string) => void | Promise<void>;
  endOperation: (leaseId: string) => void | Promise<void>;
  completeSleep: (input: EngramSleepCompletionInput) => Promise<EngramSleepCompletionResult>;
  checkpointEngramSleep: (
    input: EngramSleepCheckpointInput,
  ) => EngramSleepCheckpointResult | Promise<EngramSleepCheckpointResult>;
  triggerEngramSleep: (
    input: EngramSleepTriggerInput,
  ) => EngramSleepTriggerResult | Promise<EngramSleepTriggerResult>;
  getEngramMemoryStates: (
    slugs: readonly string[],
  ) => EngramMemoryCoordinatorState[] | Promise<EngramMemoryCoordinatorState[]>;
  getEngramMemorySettings: (
    slug: string,
  ) => EngramMemorySettings | null | Promise<EngramMemorySettings | null>;
  updateEngramMemorySettings: (
    slug: string,
    patch: EngramMemorySettingsPatch,
  ) => EngramMemorySettings | Promise<EngramMemorySettings>;
  deleteEngramMemorySpace: (slug: string) => Promise<EngramMemoryDeletion>;
};

export type RegisteredEngramCoreBridge = EngramCoreBridge & {
  /** Gateway-internal acknowledgement that the completion tool result is in the transcript. */
  settlePersistedSleepCompletion?: (
    caller: EngramCallerContext & { toolCallId?: string },
  ) => boolean | Promise<boolean>;
};

type EngramAdapterRegistry = {
  core?: { value: RegisteredEngramCoreBridge };
};

const ENGRAM_ADAPTER_REGISTRY_KEY: unique symbol = Symbol.for(
  "openclaw.engram.adapterRegistry",
) as unknown as typeof ENGRAM_ADAPTER_REGISTRY_KEY;

const registry = resolveGlobalSingleton<EngramAdapterRegistry>(
  ENGRAM_ADAPTER_REGISTRY_KEY,
  () => ({}),
);

export function registerEngramCoreBridge(bridge: RegisteredEngramCoreBridge): () => void {
  if (registry.core) throw new Error("engram_core_bridge_already_registered");
  const registration = { value: bridge };
  registry.core = registration;
  return () => {
    if (registry.core === registration) delete registry.core;
  };
}

/**
 * Drop any core-bridge registration.
 *
 * Registration is process-global and the only release is the closure
 * registerEngramCoreBridge returns, which the coordinator holds privately. A
 * test that dies between start() and stop() therefore leaks it, and every later
 * start() in that file fails with engram_core_bridge_already_registered --
 * burying whatever actually went wrong. One hung coordinator test once turned
 * ten real assertion failures into fifteen, and the cascade was recorded as the
 * file's failure mode.
 *
 * Test-only: production releases through the returned closure.
 */
export function clearEngramCoreBridgeForTest(): void {
  delete registry.core;
}

export function getEngramCoreBridge(): EngramCoreBridge {
  const bridge = registry.core?.value;
  if (!bridge) {
    throw new EngramAdapterUnavailableError("ENGRAM_CORE_BRIDGE_UNAVAILABLE");
  }
  return bridge;
}

export async function settlePersistedEngramSleepCompletion(
  caller: EngramCallerContext & { toolCallId?: string },
): Promise<boolean> {
  const bridge = registry.core?.value;
  if (!bridge) {
    throw new EngramAdapterUnavailableError("ENGRAM_CORE_BRIDGE_UNAVAILABLE");
  }
  return await Promise.resolve(bridge.settlePersistedSleepCompletion?.(caller) ?? false);
}

export function createPluginScopedEngramRuntime(
  pluginInstance: PluginInstanceIdentity | undefined,
): PluginRuntimeEngram {
  const trusted = <T>(operation: () => T): T => {
    assertTrustedEngramPluginInstance(pluginInstance);
    return operation();
  };

  return {
    getMemoryStates: (slugs) =>
      trusted(() => Promise.resolve(getEngramCoreBridge().getEngramMemoryStates(slugs))),
    triggerSleep: (input) =>
      trusted(() => Promise.resolve(getEngramCoreBridge().triggerEngramSleep(input))),
    updateMemorySettings: (slug, patch) =>
      trusted(() => Promise.resolve(getEngramCoreBridge().updateEngramMemorySettings(slug, patch))),
    deleteMemory: (slug) =>
      trusted(() => getEngramCoreBridge().deleteEngramMemorySpace(slug)),
  };
}
