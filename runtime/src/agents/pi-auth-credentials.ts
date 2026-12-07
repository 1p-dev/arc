import { isOperatorDisableActive } from "../canon/availability.js";
import { coerceSecretRef } from "../config/types.secrets.js";
import type { AuthProfileCredential, AuthProfileStore } from "./auth-profiles.js";
import { accountUseRefusal } from "./auth-profiles/account-use-refusal.js";
import { resolveAuthProfileOrder } from "./auth-profiles/order.js";
import { listProfilesForProvider } from "./auth-profiles/provider-profiles.js";
import { partitionRoutableProfiles } from "./auth-profiles/routability.js";
import { isProfileInCooldown } from "./auth-profiles/usage.js";
import { normalizeProviderId } from "./model-selection.js";

const VAULT_AUTH_MARKER = "player-one-vault-auth"; // pragma: allowlist secret

export type PiApiKeyCredential = { type: "api_key"; key: string };
export type PiOAuthCredential = {
  type: "oauth";
  access: string;
  refresh: string;
  expires: number;
};

export type PiCredential = PiApiKeyCredential | PiOAuthCredential;
export type PiCredentialMap = Record<string, PiCredential>;

export function convertAuthProfileCredentialToPi(cred: AuthProfileCredential): PiCredential | null {
  if (cred.type === "api_key") {
    const key = typeof cred.key === "string" ? cred.key.trim() : "";
    if (!key && !coerceSecretRef(cred.keyRef)) {
      return null;
    }
    return { type: "api_key", key: key || VAULT_AUTH_MARKER };
  }

  if (cred.type === "token") {
    const token = typeof cred.token === "string" ? cred.token.trim() : "";
    if (!token && !coerceSecretRef(cred.tokenRef)) {
      return null;
    }
    if (typeof cred.expires === "number" && Number.isFinite(cred.expires) && Date.now() >= cred.expires) {
      return null;
    }
    return { type: "api_key", key: token || VAULT_AUTH_MARKER };
  }

  if (cred.type === "oauth") {
    const access = typeof cred.access === "string" ? cred.access.trim() : "";
    const refresh = typeof cred.refresh === "string" ? cred.refresh.trim() : "";
    const hasRef = coerceSecretRef(cred.oauthRef) !== null;
    if ((!access || !refresh) && !hasRef) {
      return null;
    }
    if (!Number.isFinite(cred.expires) || cred.expires <= 0) {
      return null;
    }
    return {
      type: "oauth",
      access: access || VAULT_AUTH_MARKER,
      refresh: refresh || VAULT_AUTH_MARKER,
      expires: hasRef ? Number.MAX_SAFE_INTEGER : cred.expires,
    };
  }

  return null;
}

/** Why an account's key is kept out of pi's credentials: the account may not be used now. */
export type PiCredentialLeftOut = "not_used_in_arc" | "turned_off" | "suspended" | "cooling_down" | "not_eligible";

const LEFT_OUT_WORDS: Record<PiCredentialLeftOut, string> = {
  not_used_in_arc: "not used in Arc",
  turned_off: "turned off",
  suspended: "suspended",
  cooling_down: "cooling down",
  not_eligible: "cannot be used",
};

/**
 * Why this account may not lend its key to pi now, or undefined when it may. An account cooling on one model only
 * (`modelCooldowns`) still may: the account-wide verdict (`isProfileInCooldown`) never reads per-model windows, and the
 * call that names its model applies those itself.
 */
export function piCredentialLeftOut(
  store: AuthProfileStore,
  profileId: string,
  now: number = Date.now(),
): Exclude<PiCredentialLeftOut, "not_eligible"> | undefined {
  if (accountUseRefusal(store, profileId) === "not_used_in_arc") {
    return "not_used_in_arc";
  }
  if (isOperatorDisableActive(store.operatorDisabled?.[profileId], now)) {
    return "turned_off";
  }
  const stats = store.usageStats?.[profileId];
  if (
    stats?.disabledReason === "suspended" &&
    typeof stats.disabledUntil === "number" &&
    Number.isFinite(stats.disabledUntil) &&
    now < stats.disabledUntil
  ) {
    return "suspended";
  }
  if (isProfileInCooldown(store, profileId, now)) {
    return "cooling_down";
  }
  return undefined;
}

/**
 * pi's credential for each provider: the key of the first account in the provider's account order that may be used
 * now, never simply the first stored. An account off in Arc, turned off by the operator, suspended or cooling down is
 * left out (T-1206, T-1207: compaction's fallback key came from here and could be such an account's), so a provider
 * with no such account has no credential here at all.
 */
export function resolvePiCredentialMapFromStore(store: AuthProfileStore, now: number = Date.now()): PiCredentialMap {
  const credentials: PiCredentialMap = {};
  const seen = new Set<string>();
  for (const credential of Object.values(store.profiles)) {
    const provider = normalizeProviderId(credential.provider ?? "").trim();
    if (!provider || seen.has(provider)) {
      continue;
    }
    seen.add(provider);
    // A provider's only-when-picked accounts are never the fallback of the one placed for chat (T-1207).
    const order = resolveAuthProfileOrder({ store, provider: credential.provider, now });
    for (const profileId of partitionRoutableProfiles({
      store,
      provider: credential.provider,
      kind: "chat",
      order,
      now,
    }).routable) {
      const candidate = store.profiles[profileId];
      if (!candidate || piCredentialLeftOut(store, profileId, now)) {
        continue;
      }
      const converted = convertAuthProfileCredentialToPi(candidate);
      if (converted) {
        credentials[provider] = converted;
        break;
      }
    }
  }
  return credentials;
}

/**
 * Why `provider` has no credential in pi's map: each of its accounts, and why it was left out ("a (not used in Arc), b
 * (suspended)"), or undefined when it has no account at all.
 */
export function describePiCredentialsLeftOut(
  store: AuthProfileStore,
  provider: string,
  now: number = Date.now(),
): string | undefined {
  const accounts = listProfilesForProvider(store, provider);
  if (accounts.length === 0) {
    return undefined;
  }
  return accounts
    .map((profileId) => {
      // An account with no reason here was left out by the order itself (an expired or unusable credential).
      const why: PiCredentialLeftOut = piCredentialLeftOut(store, profileId, now) ?? "not_eligible";
      return `${profileId} (${LEFT_OUT_WORDS[why]})`;
    })
    .join(", ");
}

export function piCredentialsEqual(a: PiCredential | undefined, b: PiCredential): boolean {
  if (!a || typeof a !== "object") {
    return false;
  }
  if (a.type !== b.type) {
    return false;
  }

  if (a.type === "api_key" && b.type === "api_key") {
    return a.key === b.key;
  }

  if (a.type === "oauth" && b.type === "oauth") {
    return a.access === b.access && a.refresh === b.refresh && a.expires === b.expires;
  }

  return false;
}
