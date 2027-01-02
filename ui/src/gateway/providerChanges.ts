import { invalidateProviderAccounts } from "./providerAccounts";
import { invalidateProviderUsage } from "./providerUsage";

type ConfigChangedEvent = {
  changedPaths?: unknown;
  reasons?: unknown;
};

const CREDENTIAL_CHANGE_REASONS = new Set([
  "auth:providers.changed",
  "catalog:providers.connect",
  "catalog:providers.delete",
  "catalog:router.signInCleared",
]);

const ACCOUNT_CHANGE_REASONS = new Set([
  "catalog:providers.set",
  "catalog:providers.setAccountName",
  "catalog:providers.setEnabled",
  "catalog:router.statusChanged",
]);

export type ProviderChangeKind = "credentials" | "accounts" | null;

/** Classify only authoritative provider mutations. Generic catalogue flushes
 * also cover unrelated config edits, so using them here would turn ordinary
 * settings changes into calls to rate-limit-sensitive provider usage APIs. */
export function providerChangeKind(event: unknown): ProviderChangeKind {
  const payload = event as ConfigChangedEvent | null;
  const reasons = payload?.reasons;

  let accountsChanged = false;
  if (Array.isArray(reasons)) {
    for (const reason of reasons) {
      if (typeof reason !== "string") continue;
      if (CREDENTIAL_CHANGE_REASONS.has(reason)) return "credentials";
      if (ACCOUNT_CHANGE_REASONS.has(reason)) accountsChanged = true;
    }
  }

  // Config-only and legacy providers may change through config.patch rather
  // than the provider store. Re-read only the cheap account topology for those
  // paths; an unrelated config patch must not call provider usage endpoints.
  if (Array.isArray(payload?.changedPaths)) {
    accountsChanged ||= payload.changedPaths.some(
      (path) =>
        typeof path === "string" &&
        (path === "models.providers" ||
          path.startsWith("models.providers.") ||
          path === "auth.profiles" ||
          path.startsWith("auth.profiles.") ||
          path === "env.vars" ||
          path.startsWith("env.vars.")),
    );
  }
  return accountsChanged ? "accounts" : null;
}

/** Refresh the shared provider projections after a server-confirmed mutation.
 * Credential changes get one forced usage refresh; metadata-only changes stay
 * on the cheap onboard.status path. */
export function refreshProvidersAfterConfigChange(event: unknown): void {
  const kind = providerChangeKind(event);
  if (!kind) return;
  invalidateProviderAccounts();
  if (kind === "credentials") invalidateProviderUsage();
}
