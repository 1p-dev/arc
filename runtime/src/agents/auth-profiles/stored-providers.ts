/**
 * The providers that hold an account in the credential store: what the router's
 * connectivity reads as a connection, from the same store `models.list` reads
 * through `hasStaticProviderAuth`. The store is the truth, not the
 * `auth.profiles` registration in 1p.json: that is metadata the config can
 * lose (a restored older file, a hand edit), and an instance whose only
 * provider is a sign-in must not then have "no provider connected" and no model
 * to route to (a 4.0.25 prod tenant, 2026-11-13).
 *
 * The platform's own voice key is never an operator's connection.
 */
import { isVoiceOnlyProvider } from "../../canon/player-one-voice.js";
import { resolvePlayerOneCodingAgentDir } from "../agent-paths.js";
import { normalizeProviderIdForAuth } from "../provider-id.js";
import { isManagedInfrastructureCredential } from "./credential-state.js";
import { ensureAuthProfileStore } from "./store.js";
import type { AuthProfileStore } from "./types.js";

/** The provider ids with at least one account in a store, normalised, in store order. */
export function providersInStore(store: Pick<AuthProfileStore, "profiles">): string[] {
  const ids = new Set<string>();
  for (const credential of Object.values(store.profiles ?? {})) {
    if (!credential || isManagedInfrastructureCredential(credential)) {
      continue;
    }
    const provider = typeof credential?.provider === "string" ? normalizeProviderIdForAuth(credential.provider) : "";
    if (provider && !isVoiceOnlyProvider(provider)) {
      ids.add(provider);
    }
  }
  return [...ids];
}

/** The same, from the instance's credential store. Fail-open: an unreadable store names none. */
export function providersWithStoredAccounts(): string[] {
  try {
    return providersInStore(ensureAuthProfileStore(resolvePlayerOneCodingAgentDir(), { allowKeychainPrompt: false }));
  } catch {
    return [];
  }
}
