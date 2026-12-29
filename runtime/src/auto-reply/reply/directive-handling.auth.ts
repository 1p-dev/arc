import { formatRemainingShort } from "../../agents/auth-health.js";
import {
  isProfileInCooldown,
  resolveAuthProfileDisplayLabel,
  resolveAuthStorePathForDisplay,
} from "../../agents/auth-profiles.js";
import { ensureAuthProfileStore, hasStaticProviderAuth, resolveAuthProfileOrder } from "../../agents/model-auth.js";
import { findNormalizedProviderValue, normalizeProviderId } from "../../agents/model-selection.js";
import type { PlayerOneConfig } from "../../config/config.js";
import { coerceSecretRef } from "../../config/types.secrets.js";
import { shortenHomePath } from "../../utils.js";
import { maskApiKey } from "../../utils/mask-api-key.js";

export type ModelAuthDetailMode = "compact" | "verbose";

function resolveStoredCredentialLabel(params: {
  value: unknown;
  refValue: unknown;
  mode: ModelAuthDetailMode;
}): string {
  const masked = maskApiKey(typeof params.value === "string" ? params.value : "");
  if (masked !== "missing") {
    return masked;
  }
  if (coerceSecretRef(params.refValue)) {
    return params.mode === "compact" ? "(ref)" : "ref";
  }
  return "missing";
}

function formatExpirationLabel(
  expires: unknown,
  now: number,
  formatUntil: (timestampMs: number) => string,
  compactExpiredPrefix = " expired",
) {
  if (typeof expires !== "number" || !Number.isFinite(expires) || expires <= 0) {
    return "";
  }
  return expires <= now ? compactExpiredPrefix : ` exp ${formatUntil(expires)}`;
}

function formatFlagsSuffix(flags: string[]) {
  return flags.length > 0 ? ` (${flags.join(", ")})` : "";
}

const HIDDEN_AUTH_TYPE_ORDER = ["OAuth", "token", "api-key", "sign-in on a computer", "missing"] as const;

function isProfileMissingOrMismatched(params: {
  profile: ReturnType<typeof ensureAuthProfileStore>["profiles"][string] | undefined;
  configProfile: NonNullable<PlayerOneConfig["auth"]>["profiles"] extends Record<string, infer T> | undefined
    ? T | undefined
    : undefined;
}): boolean {
  const { profile, configProfile } = params;
  return (
    !profile ||
    Boolean(configProfile?.provider && configProfile.provider !== profile.provider) ||
    Boolean(
      configProfile?.mode &&
      configProfile.mode !== profile.type &&
      !(configProfile.mode === "oauth" && profile.type === "token"),
    )
  );
}

function summarizeHiddenAuthLabel(params: {
  order: string[];
  store: ReturnType<typeof ensureAuthProfileStore>;
  cfg: PlayerOneConfig;
}): { label: string; source: string; hasStoredAccounts: true } {
  const types = new Set<(typeof HIDDEN_AUTH_TYPE_ORDER)[number]>();
  for (const profileId of params.order) {
    const profile = params.store.profiles[profileId];
    const configProfile = params.cfg.auth?.profiles?.[profileId];
    if (isProfileMissingOrMismatched({ profile, configProfile }) || !profile) {
      types.add("missing");
      continue;
    }
    if (profile.type === "api_key") {
      types.add("api-key");
    } else if (profile.type === "token") {
      types.add("token");
    } else if (profile.type === "machine") {
      types.add("sign-in on a computer");
    } else {
      types.add("OAuth");
    }
  }
  if (types.size > 1) {
    types.delete("missing");
  }
  const ordered = HIDDEN_AUTH_TYPE_ORDER.filter((kind) => types.has(kind));
  return {
    label: ordered.length > 0 ? ordered.join(", ") : "missing",
    source: "",
    hasStoredAccounts: true,
  };
}

export const resolveAuthLabel = async (
  provider: string,
  cfg: PlayerOneConfig,
  _modelsPath: string,
  agentDir?: string,
  mode: ModelAuthDetailMode = "compact",
  /** When true, return deduplicated coarse sign-in types only, with no host store path, slot count, order, or expiry. */
  hideAccounts = false,
  /** The account pool the chat pays from: only its accounts are listed. Unset: Default. */
  poolId?: string,
): Promise<{ label: string; source: string; hasStoredAccounts?: boolean }> => {
  const formatPath = (value: string) => shortenHomePath(value);
  const store = ensureAuthProfileStore(agentDir, {
    allowKeychainPrompt: false,
  });
  const order = resolveAuthProfileOrder({ cfg, store, provider, ...(poolId ? { poolId } : {}) });
  const providerKey = normalizeProviderId(provider);
  const lastGood = findNormalizedProviderValue(store.lastGood, providerKey);
  const nextProfileId = order[0];
  const now = Date.now();
  const formatUntil = (timestampMs: number) => formatRemainingShort(timestampMs - now, { underMinuteLabel: "soon" });

  if (order.length > 0) {
    if (hideAccounts) {
      return summarizeHiddenAuthLabel({ order, store, cfg });
    }
    if (mode === "compact") {
      const profileId = nextProfileId;
      if (!profileId) {
        return { label: "missing", source: "missing" };
      }
      const profile = store.profiles[profileId];
      const configProfile = cfg.auth?.profiles?.[profileId];
      const missing =
        !profile ||
        (configProfile?.provider && configProfile.provider !== profile.provider) ||
        (configProfile?.mode &&
          configProfile.mode !== profile.type &&
          !(configProfile.mode === "oauth" && profile.type === "token"));

      const more = order.length > 1 ? ` (+${order.length - 1})` : "";
      if (missing) {
        return { label: `${profileId} missing${more}`, source: "" };
      }

      if (profile.type === "api_key") {
        const keyLabel = resolveStoredCredentialLabel({
          value: profile.key,
          refValue: profile.keyRef,
          mode,
        });
        return {
          label: `${profileId} api-key ${keyLabel}${more}`,
          source: "",
        };
      }
      if (profile.type === "token") {
        const tokenLabel = resolveStoredCredentialLabel({
          value: profile.token,
          refValue: profile.tokenRef,
          mode,
        });
        const exp = formatExpirationLabel(profile.expires, now, formatUntil);
        return {
          label: `${profileId} token ${tokenLabel}${exp}${more}`,
          source: "",
        };
      }
      if (profile.type === "machine") {
        return { label: `${profileId} sign-in on a computer (${profile.status})${more}`, source: "" };
      }
      const display = resolveAuthProfileDisplayLabel({ cfg, store, profileId });
      const label = display === profileId ? profileId : display;
      const exp = formatExpirationLabel(profile.expires, now, formatUntil);
      return { label: `${label} oauth${exp}${more}`, source: "" };
    }

    const labels = order.map((profileId) => {
      const name = hideAccounts ? "" : `${profileId}=`;
      const profile = store.profiles[profileId];
      const configProfile = cfg.auth?.profiles?.[profileId];
      const flags: string[] = [];
      if (profileId === nextProfileId) {
        flags.push("next");
      }
      if (lastGood && profileId === lastGood) {
        flags.push("lastGood");
      }
      if (!hideAccounts && isProfileInCooldown(store, profileId)) {
        const until = store.usageStats?.[profileId]?.cooldownUntil;
        if (typeof until === "number" && Number.isFinite(until) && until > now) {
          flags.push(`cooldown ${formatUntil(until)}`);
        } else {
          flags.push("cooldown");
        }
      }
      if (
        !profile ||
        (configProfile?.provider && configProfile.provider !== profile.provider) ||
        (configProfile?.mode &&
          configProfile.mode !== profile.type &&
          !(configProfile.mode === "oauth" && profile.type === "token"))
      ) {
        const suffix = formatFlagsSuffix(flags);
        return `${name}missing${suffix}`;
      }
      if (profile.type === "api_key") {
        const keyLabel = resolveStoredCredentialLabel({
          value: profile.key,
          refValue: profile.keyRef,
          mode,
        });
        const suffix = formatFlagsSuffix(flags);
        if (hideAccounts) {
          return `api-key${suffix}`;
        }
        return `${profileId}=${keyLabel}${suffix}`;
      }
      if (profile.type === "token") {
        const tokenLabel = resolveStoredCredentialLabel({
          value: profile.token,
          refValue: profile.tokenRef,
          mode,
        });
        const expirationFlag = formatExpirationLabel(profile.expires, now, formatUntil, "expired");
        if (expirationFlag) {
          flags.push(expirationFlag);
        }
        const suffix = formatFlagsSuffix(flags);
        if (hideAccounts) {
          return `token${suffix}`;
        }
        return `${profileId}=token:${tokenLabel}${suffix}`;
      }
      if (profile.type === "machine") {
        return `${name}machine:${profile.status}${formatFlagsSuffix(flags)}`;
      }
      const display = resolveAuthProfileDisplayLabel({
        cfg,
        store,
        profileId,
      });
      const suffix =
        hideAccounts || display === profileId
          ? ""
          : display.startsWith(profileId)
            ? display.slice(profileId.length).trim()
            : `(${display})`;
      const expirationFlag = formatExpirationLabel(profile.expires, now, formatUntil, "expired");
      if (expirationFlag) {
        flags.push(expirationFlag);
      }
      const suffixLabel = suffix ? ` ${suffix}` : "";
      const suffixFlags = formatFlagsSuffix(flags);
      return `${name}OAuth${suffixLabel}${suffixFlags}`;
    });
    return {
      label: labels.join(", "),
      source: `auth-profiles.json: ${formatPath(resolveAuthStorePathForDisplay(agentDir))}`,
      hasStoredAccounts: true,
    };
  }

  // A connection serves chat, or a keyless source (a local server, the host's
  // cloud identity); an environment or inline config key is never used to call
  // a provider (plan one-provider-connection, phase 7).
  if (hasStaticProviderAuth({ provider, cfg })) {
    return {
      label: "no key needed",
      source: mode === "verbose" && !hideAccounts ? "local server or host credentials" : "",
    };
  }
  return { label: "missing", source: "missing" };
};

export const formatAuthLabel = (auth: { label: string; source: string }) => {
  if (!auth.source || auth.source === auth.label || auth.source === "missing") {
    return auth.label;
  }
  return `${auth.label} (${auth.source})`;
};

export { resolveProfileOverride } from "./directive-handling.auth-profile.js";
