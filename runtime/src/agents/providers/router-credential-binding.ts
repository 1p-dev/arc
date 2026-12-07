/**
 * Which resolved keys are a router's, and where they may go (T-1206).
 *
 * A router account (`<provider>:via:<adapter>:<prefix>`, its credential carrying `via`) holds the router's client key,
 * and so does the router connection it names (`via.connectionProfileId`, such as `cliproxy:default`). Both go to the
 * connection's own address alone. Each key resolved for one of them is bound here to that address, through the guard
 * every request leaves by (`infra/net/bound-credential-guard.ts`). A key the gateway made for the router is bound more
 * strictly still by the Vault, to the `boundEndpoint` it was made for (`vault/service.ts`); this binding never replaces
 * that one.
 */

import type { PlayerOneConfig } from "../../config/config.js";
import { bindCredential } from "../../infra/net/bound-credential-guard.js";
import type { AuthProfileCredential, AuthProfileStore } from "../auth-profiles/types.js";
import { isVirtualAccountCredential } from "../auth-profiles/virtual-account-fields.js";
import { getKnownProvider } from "./known-providers.js";
import { getProvider } from "./store.js";

/** The address a router connection's provider row calls: its stored row, its known entry, then the config. */
export function resolveConnectionBaseUrl(providerId: string, cfg?: PlayerOneConfig): string | undefined {
  const normalized = providerId.trim().toLowerCase();
  try {
    const rowUrl = getProvider(normalized)?.baseUrl?.trim();
    if (rowUrl) {
      return rowUrl;
    }
  } catch {
    // Providers store may be absent in embedded/test contexts.
  }
  const known = getKnownProvider(normalized)?.baseUrl?.trim();
  if (known) {
    return known;
  }
  const configured = cfg?.models?.providers?.[normalized]?.baseUrl;
  return typeof configured === "string" && configured.trim() ? configured.trim() : undefined;
}

function plainKey(credential: AuthProfileCredential | undefined): string | undefined {
  if (credential?.type === "api_key") {
    return typeof credential.key === "string" ? credential.key.trim() || undefined : undefined;
  }
  if (credential?.type === "token") {
    return typeof credential.token === "string" ? credential.token.trim() || undefined : undefined;
  }
  return undefined;
}

/** The router connection `profileId` is, or belongs to: its connection id, or undefined for any other account. */
export function routerConnectionOf(store: AuthProfileStore, profileId: string): string | undefined {
  const credential = store.profiles[profileId];
  if (isVirtualAccountCredential(credential)) {
    return credential.via.connectionProfileId;
  }
  for (const other of Object.values(store.profiles)) {
    if (isVirtualAccountCredential(other) && other.via.connectionProfileId === profileId) {
      return profileId;
    }
  }
  return undefined;
}

function connectionOrigins(store: AuthProfileStore, connectionProfileId: string, cfg?: PlayerOneConfig) {
  return () => {
    const parent = store.profiles[connectionProfileId];
    const providerId = parent?.provider ?? connectionProfileId.split(":")[0] ?? connectionProfileId;
    return [resolveConnectionBaseUrl(providerId, cfg)];
  };
}

/** Bind `value`, resolved for `profileId`, when that profile is a router account or a router connection. */
export function bindRouterCredentialOfProfile(params: {
  store: AuthProfileStore;
  profileId: string;
  value: string | undefined;
  cfg?: PlayerOneConfig;
}): void {
  if (!params.value) {
    return;
  }
  const connectionProfileId = routerConnectionOf(params.store, params.profileId);
  if (!connectionProfileId) {
    return;
  }
  bindCredential({
    value: params.value,
    label: params.profileId,
    source: "connection",
    scope: connectionProfileId,
    origins: connectionOrigins(params.store, connectionProfileId, params.cfg),
  });
}

/** Bind every resolved router key a runtime store holds (its router accounts and their connections). */
export function bindRouterCredentialsOfStore(store: AuthProfileStore, cfg?: PlayerOneConfig): void {
  for (const [profileId, credential] of Object.entries(store.profiles)) {
    if (!isVirtualAccountCredential(credential)) {
      continue;
    }
    const connectionProfileId = credential.via.connectionProfileId;
    const origins = connectionOrigins(store, connectionProfileId, cfg);
    bindCredential({
      value: plainKey(store.profiles[connectionProfileId]),
      label: connectionProfileId,
      source: "connection",
      scope: connectionProfileId,
      origins,
    });
    // After the connection's, so a key the two share is named by the account (the refusal is read by a person).
    bindCredential({
      value: plainKey(credential),
      label: profileId,
      source: "connection",
      scope: connectionProfileId,
      origins,
    });
  }
}
