import type { PlayerOneConfig } from "../config/config.js";
import type { SessionEntry } from "../config/sessions.js";
import { ensureAuthProfileStore, resolveAuthProfileDisplayLabel, resolveAuthProfileOrder } from "./auth-profiles.js";
import { isOverrideInActivePool } from "./auth-profiles/named-account-off.js";
import { normalizeProviderId } from "./model-selection.js";

type ModelAuthParams = {
  provider?: string;
  cfg?: PlayerOneConfig;
  sessionEntry?: SessionEntry;
  agentDir?: string;
  /** The account pool the chat pays from (`resolvePoolOfSessionRow`): only its accounts are named. Unset: not known. */
  poolId?: string;
};

/** The account a chat's card names for a provider: the chat's own while its pool holds it, else the pool's first. */
export function resolveModelAuthProfileId(params: ModelAuthParams): string | undefined {
  const provider = params.provider?.trim();
  if (!provider) {
    return undefined;
  }
  const providerKey = normalizeProviderId(provider);
  const store = ensureAuthProfileStore(params.agentDir, { allowKeychainPrompt: false });
  const stored = params.sessionEntry?.authProfileOverride?.trim();
  const own = stored && (!params.poolId || isOverrideInActivePool(stored, params.poolId)) ? stored : undefined;
  const order = resolveAuthProfileOrder({
    cfg: params.cfg,
    store,
    provider: providerKey,
    preferredProfile: own,
    ...(params.poolId ? { poolId: params.poolId } : {}),
  });
  return [own, ...order].find((id) => {
    const profile = id ? store.profiles[id] : undefined;
    return profile !== undefined && normalizeProviderId(profile.provider) === providerKey;
  });
}

export function resolveModelAuthLabel(
  params: ModelAuthParams & {
    /** Leaves the account's name out and keeps the sign-in type, which the cost line is read from. */
    hideAccount?: boolean;
  },
): string | undefined {
  if (!params.provider?.trim()) {
    return undefined;
  }

  const profileId = resolveModelAuthProfileId(params);
  const store = ensureAuthProfileStore(params.agentDir, { allowKeychainPrompt: false });
  const profile = profileId ? store.profiles[profileId] : undefined;
  if (profileId && profile) {
    const label = params.hideAccount
      ? undefined
      : resolveAuthProfileDisplayLabel({
          cfg: params.cfg,
          store,
          profileId,
        });
    if (profile.type === "oauth") {
      return `oauth${label ? ` (${label})` : ""}`;
    }
    if (profile.type === "token") {
      return `token${label ? ` (${label})` : ""}`;
    }
    // A sign-in held on a computer authenticates nothing of Arc's: it is not an API key.
    if (profile.type === "machine") {
      return `sign-in on a computer${label ? ` (${label})` : ""}`;
    }
    return `api-key${label ? ` (${label})` : ""}`;
  }

  // Only a connection serves chat: an environment or inline config key is never
  // used to call a provider (plan one-provider-connection, phase 7).
  return "unknown";
}
