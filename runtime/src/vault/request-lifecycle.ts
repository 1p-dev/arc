/**
 * Notification seam for Vault access and capability request lifecycle changes.
 *
 * `vault/service.ts` sits under `provider-auth` in the module graph, so it must
 * not import `channels/operator/registry.ts` (which would pull the operator
 * inbox and session-input stacks into every provider fork). Instead, the
 * gateway registers a handler at boot and the Vault side calls through this
 * lightweight global singleton, matching `registerVaultApprovalEmitters`.
 */

import { createSubsystemLogger } from "../logging/subsystem.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import type { VaultAccessRequestStatus } from "./types.js";

const log = createSubsystemLogger("vault");

export type VaultRequestEndedStatus = VaultAccessRequestStatus | "deleted";

export type VaultRequestEndedEvent = {
  kind: "access" | "capability";
  requestId: string;
  status: VaultRequestEndedStatus;
};

export type VaultRequestLifecycleHandler = {
  onRequestEnded: (event: VaultRequestEndedEvent) => void | Promise<void>;
  onVaultOpened?: () => void;
  onItemChanged?: (itemId: string) => void;
};

const VAULT_REQUEST_LIFECYCLE_KEY = Symbol.for("player-one.vault.requestLifecycle");

const registry = resolveGlobalSingleton<{ current?: VaultRequestLifecycleHandler }>(
  VAULT_REQUEST_LIFECYCLE_KEY,
  () => ({}),
);

/** Install the runtime-side Vault request lifecycle handler. Returns an unregister function. */
export function registerVaultRequestLifecycleHandler(next: VaultRequestLifecycleHandler): () => void {
  registry.current = next;
  return () => {
    if (registry.current === next) {
      registry.current = undefined;
    }
  };
}

/**
 * Notify the registered lifecycle handler that a Vault request ended.
 *
 * Always swallows and logs handler errors so a secondary notification failure
 * never rolls back or fails a committed Vault write.
 */
export async function notifyVaultRequestEnded(event: VaultRequestEndedEvent): Promise<void> {
  const handler = registry.current;
  if (!handler) {
    return;
  }
  try {
    await handler.onRequestEnded(event);
  } catch (error) {
    log.warn(`vault request lifecycle handler failed: ${String(error)}`, {
      kind: event.kind,
      requestId: event.requestId,
      status: event.status,
    });
  }
}

/** Notify the registered lifecycle handler that the Vault service has opened. */
export function notifyVaultOpened(): void {
  const handler = registry.current?.onVaultOpened;
  if (!handler) {
    return;
  }
  try {
    handler();
  } catch (error) {
    log.warn(`vault open lifecycle handler failed: ${String(error)}`);
  }
}

/** Notify the registered lifecycle handler that a Vault item changed. */
export function notifyVaultItemChanged(itemId: string): void {
  const handler = registry.current?.onItemChanged;
  if (!handler) {
    return;
  }
  try {
    handler(itemId);
  } catch (error) {
    log.warn(`vault item change lifecycle handler failed: ${String(error)}`, { itemId });
  }
}
