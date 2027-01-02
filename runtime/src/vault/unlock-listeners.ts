import { bumpVaultManagedOidcClientSecretRevision } from "../canon/platform-oidc-custody-state.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";

/**
 * Process-wide Vault unlock notification registry.
 *
 * Kept in its own leaf module so runtime subsystems (such as managed sign-in
 * custody and OIDC discovery backoff) can observe Vault unlock events without
 * adding exports to `vault/runtime.ts`.
 */

export type VaultUnlockListener = () => Promise<void> | void;

type VaultUnlockRegistryState = {
  epoch: number;
  listeners: Set<VaultUnlockListener>;
};

const VAULT_UNLOCK_REGISTRY_KEY = Symbol.for("player-one.vault.unlockRegistry");

const registry = resolveGlobalSingleton<VaultUnlockRegistryState>(VAULT_UNLOCK_REGISTRY_KEY, () => ({
  epoch: 0,
  listeners: new Set(),
}));

/** Monotonic counter incremented each time the Vault store unlocks. */
export function getVaultUnlockEpoch(): number {
  return registry.epoch;
}

/** Subscribe to Vault unlock notifications; returns an unsubscribe callback. */
export function registerVaultUnlockListener(listener: VaultUnlockListener): () => void {
  registry.listeners.add(listener);
  return () => {
    registry.listeners.delete(listener);
  };
}

/** Notify registered listeners that the Vault store has unlocked. */
export async function notifyVaultUnlocked(): Promise<void> {
  registry.epoch += 1;
  bumpVaultManagedOidcClientSecretRevision();
  const listeners = [...registry.listeners];
  if (listeners.length === 0) {
    return;
  }
  await Promise.allSettled(listeners.map((listener) => Promise.resolve().then(() => listener())));
}
