import { resolveGlobalSingleton } from "../shared/global-singleton.js";

type VaultUnlockedHook = () => Promise<void> | void;

const VAULT_UNLOCK_HOOKS_KEY = Symbol.for("player-one.vault.unlockHooks");

function getUnlockHooks(): Set<VaultUnlockedHook> {
  return resolveGlobalSingleton<Set<VaultUnlockedHook>>(VAULT_UNLOCK_HOOKS_KEY, () => new Set());
}

/**
 * Register a callback that runs and is awaited before Vault finishes
 * transitioning to unlocked, used to complete deferred Vault boot migrations
 * before post-unlock callers check grants.
 */
export function registerVaultUnlockedHook(hook: VaultUnlockedHook): () => void {
  const hooks = getUnlockHooks();
  hooks.add(hook);
  return () => {
    hooks.delete(hook);
  };
}
