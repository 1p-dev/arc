import type { PlayerOneConfig } from "../config/config.js";
import type { SessionEntry } from "../config/sessions.js";
import { ensureAuthProfileStore, resolveAuthProfileDisplayLabel, resolveAuthProfileOrder } from "./auth-profiles.js";
import { normalizeProviderId } from "./model-selection.js";

export function resolveModelAuthLabel(params: {
  provider?: string;
  cfg?: PlayerOneConfig;
  sessionEntry?: SessionEntry;
  agentDir?: string;
  /** Leaves the account's name out and keeps the sign-in type, which the cost line is read from. */
  hideAccount?: boolean;
}): string | undefined {
  const resolvedProvider = params.provider?.trim();
  if (!resolvedProvider) {
    return undefined;
  }

  const providerKey = normalizeProviderId(resolvedProvider);
  const store = ensureAuthProfileStore(params.agentDir, {
    allowKeychainPrompt: false,
  });
  const profileOverride = params.sessionEntry?.authProfileOverride?.trim();
  const order = resolveAuthProfileOrder({
    cfg: params.cfg,
    store,
    provider: providerKey,
    preferredProfile: profileOverride,
  });
  const candidates = [profileOverride, ...order].filter(Boolean) as string[];

  for (const profileId of candidates) {
    const profile = store.profiles[profileId];
    if (!profile || normalizeProviderId(profile.provider) !== providerKey) {
      continue;
    }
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
