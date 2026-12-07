import type { PlayerOneConfig } from "../../config/config.js";
import {
  isMeteredVirtualAccountCredential,
  resolveVirtualAccountUsageAuthForProfile,
  usageReadSkipOf,
  type ProviderAuth,
} from "../../infra/provider-usage.auth.js";
import { loadProviderUsageSummary } from "../../infra/provider-usage.load.js";
import { resolveUsageProviderId } from "../../infra/provider-usage.shared.js";
import type { UsageProviderId } from "../../infra/provider-usage.types.js";
import { resolveProviderUsageMetadataFromManifests } from "../../plugins/providers.js";
import { resolveApiKeyForProfile } from "../auth-profiles/oauth.js";
import type { AuthProfileStore } from "../auth-profiles/types.js";
import { isVirtualAccountCredential } from "../auth-profiles/virtual-account-fields.js";
import { normalizeProviderId } from "../provider-id.js";
import type { UsageProvider } from "./types.js";

/**
 * The usage provider: a provider's own link to its live usage meter. Built ON
 * the existing usage subsystem -- `getUsageNow` calls the one public live entry
 * point `loadProviderUsageSummary` narrowed to a single provider, which resolves
 * credentials itself (Claude bearer, Codex ChatGPT-Account-Id, ...). We never
 * call the per-provider fetchers directly and never add a second usage code
 * path; this is just the cooldown-facing interface over what already exists.
 *
 * Loop-safety lives in the runtime usage orchestrator. This adapter only scopes
 * the request to the failing account and projects its snapshot, so cooldown
 * confirmation, UI polling and status commands share one cache, request floor
 * and single-flight operation.
 */

/** Matches `loadProviderUsageSummary`; injectable for focused tests. */
export type UsageSummaryLoader = typeof loadProviderUsageSummary;

/**
 * Build the cooldown-facing projection for a usage-meter provider. `load` is
 * injected for tests; production uses the centrally orchestrated loader.
 */
export function createUsageProvider(
  usageId: UsageProviderId,
  load: UsageSummaryLoader,
  profileId?: string,
): UsageProvider {
  const normalizedTarget = resolveUsageProviderId(usageId) ?? normalizeProviderId(usageId);
  return {
    async getUsageNow(now, options) {
      try {
        const summary = await load({ providers: [usageId], now, ...(options?.force ? { force: true } : {}) });
        if (profileId) {
          const exact = summary.providers.find((p) => p.profileId === profileId);
          if (exact) {
            return exact;
          }
        }
        return (
          summary.providers.find(
            (p) => (resolveUsageProviderId(p.provider) ?? normalizeProviderId(p.provider)) === normalizedTarget,
          ) ?? null
        );
      } catch {
        // Fail-open: an unreadable meter must never cool a provider down.
        return null;
      }
    },
  };
}

/** Test seam: override the loader and reset memoised instances. */
let loaderOverride: UsageSummaryLoader | null = null;
const instances = new Map<UsageProviderId, UsageProvider>();
/** Per-account projections, keyed `${usageId}:${profileId}`. */
const accountInstances = new Map<string, UsageProvider>();

function resolveCooldownMeterId(providerType: string, config?: PlayerOneConfig): UsageProviderId | undefined {
  const usageId = resolveUsageProviderId(providerType, config ? { config } : undefined);
  if (!usageId) {
    return undefined;
  }
  const usageMeta = resolveProviderUsageMetadataFromManifests({ provider: usageId, config });
  return usageMeta?.cooldownMeter === false ? undefined : usageId;
}

export function setUsageLoaderForTests(load: UsageSummaryLoader | null): void {
  loaderOverride = load;
  instances.clear();
  accountInstances.clear();
}

/**
 * The provider's link to its usage meter, or null if it has none. `null` is the
 * gate the cooldown path keys on: provider with a usage provider -> meter
 * cooldown; provider without -> generic. Instances are memoised only to avoid
 * rebuilding the projection; request state belongs to the central orchestrator.
 */
export function usageProviderFor(providerType: string): UsageProvider | null {
  const usageId = resolveCooldownMeterId(providerType);
  if (!usageId) {
    return null;
  }
  let instance = instances.get(usageId);
  if (!instance) {
    instance = createUsageProvider(usageId, loaderOverride ?? loadProviderUsageSummary);
    instances.set(usageId, instance);
  }
  return instance;
}

/** What the coordinator passes to resolve the FAILING account's usage meter. */
export interface AccountUsageParams {
  /** Provider type (anthropic / openai-codex / ...). */
  provider: string;
  /** The failing account (auth-profile id), e.g. "anthropic:work". */
  profileId: string;
  store: AuthProfileStore;
  cfg?: PlayerOneConfig;
  agentDir?: string;
}

type AccountUsageResolver = (params: AccountUsageParams) => UsageProvider | null;
let accountResolverOverride: AccountUsageResolver | null = null;

/** Test seam: override the per-account resolver wholesale, so the coordinator's
 *  tests inject a fake usage meter per account without touching credential
 *  resolution or the live usage subsystem. */
export function setAccountUsageProviderForTests(resolver: AccountUsageResolver | null): void {
  accountResolverOverride = resolver;
  accountInstances.clear();
}

/**
 * Build a usage loader for ONE account: resolve that account's own token and
 * pass it as `auth`, so loadProviderUsageSummary reads only the FAILING account
 * -- resolveProviderAuths short-circuits on a supplied `auth`, skipping the
 * default fan-out across every account, so a maxed `:work` never touches
 * `:default`'s usage endpoint. The shared orchestrator then keys the result by
 * this profile. Mirrors resolveOAuthTokens (provider-usage.auth.ts)
 * for a single profileId: token via resolveApiKeyForProfile and the OAuth
 * header account id.
 *
 * A signed-out / unresolvable token yields an empty-token auth -> the load layer
 * returns a no-network signed-out snapshot -> evaluate finds no bounded window
 * and falls through to the generic burst path (fail-open: it never wrongly cools).
 */
function accountUsageLoader(usageId: UsageProviderId, params: AccountUsageParams): UsageSummaryLoader {
  return async (opts) => {
    const cred = params.store.profiles[params.profileId];
    const load = loaderOverride ?? loadProviderUsageSummary;
    if (isVirtualAccountCredential(cred)) {
      const virtualAuth = await resolveVirtualAccountUsageAuthForProfile({
        store: params.store,
        profileId: params.profileId,
      });
      if (!virtualAuth) {
        return { updatedAt: opts?.now ?? Date.now(), providers: [] };
      }
      return load({
        providers: [usageId],
        now: opts?.now,
        ...(opts?.force ? { force: true } : {}),
        auth: [virtualAuth],
        config: params.cfg,
        agentDir: params.agentDir,
      });
    }
    const accountId =
      cred?.type === "oauth" && "accountId" in cred ? (cred as { accountId?: string }).accountId : undefined;
    // An account Arc may not read (turned off): its token is not even resolved, and the orchestrator makes no read.
    const readSkip = usageReadSkipOf(params.store, params.profileId, opts?.now);
    if (readSkip) {
      return load({
        providers: [usageId],
        now: opts?.now,
        auth: [{ provider: usageId, token: "", profileId: params.profileId, readSkip }],
        config: params.cfg,
        agentDir: params.agentDir,
      });
    }
    let token = "";
    try {
      const resolved = await resolveApiKeyForProfile({
        // Usage reads should work even if config profile metadata is stale.
        cfg: params.cfg,
        store: params.store,
        profileId: params.profileId,
        agentDir: params.agentDir,
      });
      token = resolved?.apiKey ?? "";
    } catch {
      token = "";
    }
    // A stored key of an `authMode: "api-key"` provider is the same account the usage reads stamp as `"api_key"`
    // (B-5b), under the same orchestrator key: say so, so a failed read here reads as a key's problem there too.
    const keyAccount =
      (cred?.type === "api_key" || cred?.type === "token") &&
      resolveProviderUsageMetadataFromManifests({ provider: usageId, config: params.cfg })?.authMode === "api-key";
    const auth: ProviderAuth = {
      provider: usageId,
      token,
      accountId,
      profileId: params.profileId,
      ...(keyAccount ? { credentialType: "api_key" as const } : {}),
    };
    return load({
      providers: [usageId],
      now: opts?.now,
      ...(opts?.force ? { force: true } : {}),
      auth: [auth],
      config: params.cfg,
      agentDir: params.agentDir,
    });
  };
}

/**
 * The FAILING ACCOUNT's link to its live usage meter, or null if the provider
 * has no usage meter (-> generic burst path). Per-account: the meter is read for
 * the account that failed, with its own token (or parent router management key
 * for a virtual account) and the orchestrator's provider-specific policy, so a
 * maxed `:work` never reads `:default`'s usage.
 */
export function resolveAccountUsageProvider(params: AccountUsageParams): UsageProvider | null {
  if (accountResolverOverride) {
    return accountResolverOverride(params);
  }
  const cred = params.store.profiles[params.profileId];
  if (isVirtualAccountCredential(cred)) {
    // API-key virtual accounts carry no OAuth quota meter; keep them on the generic burst path.
    if (cred.accountKind === "api") {
      return null;
    }
    if (!isMeteredVirtualAccountCredential(cred, params.cfg ? { config: params.cfg } : undefined)) {
      return null;
    }
    const virtualUsageId =
      normalizeProviderId(cred.provider) || normalizeProviderId(params.provider) || params.provider;
    const key = `via:${cred.via.adapter}:${virtualUsageId}:${params.profileId}`;
    let instance = accountInstances.get(key);
    if (!instance) {
      instance = createUsageProvider(virtualUsageId, accountUsageLoader(virtualUsageId, params), params.profileId);
      accountInstances.set(key, instance);
    }
    return instance;
  }
  const usageId = resolveCooldownMeterId(params.provider, params.cfg);
  if (!usageId) {
    return null;
  }
  const usageMeta = resolveProviderUsageMetadataFromManifests({ provider: usageId, config: params.cfg });
  if (usageMeta?.signInOnlyMeter === true && cred?.type === "api_key") {
    return null;
  }
  const key = `${usageId}:${params.profileId}`;
  let instance = accountInstances.get(key);
  if (!instance) {
    instance = createUsageProvider(usageId, accountUsageLoader(usageId, params), params.profileId);
    accountInstances.set(key, instance);
  }
  return instance;
}
