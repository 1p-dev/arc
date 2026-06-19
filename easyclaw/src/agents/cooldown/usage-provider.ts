import { loadProviderUsageSummary } from "../../infra/provider-usage.load.js";
import { resolveUsageProviderId } from "../../infra/provider-usage.shared.js";
import type { UsageProviderId } from "../../infra/provider-usage.types.js";
import type { OpenClawConfig } from "../../config/config.js";
import type { AuthProfileStore } from "../auth-profiles/types.js";
import { resolveApiKeyForProfile } from "../auth-profiles/oauth.js";
import type { ProviderAuth } from "../../infra/provider-usage.auth.js";
import type { UsageProvider } from "./types.js";

/**
 * The usage provider: a provider's own link to its live usage meter. Built ON
 * the existing usage subsystem -- `getUsageNow` calls the one public live entry
 * point `loadProviderUsageSummary` narrowed to a single provider, which resolves
 * credentials itself (Claude bearer, Codex ChatGPT-Account-Id, ...). We never
 * call the per-provider fetchers directly and never add a second usage code
 * path; this is just the cooldown-facing interface over what already exists.
 *
 * Loop-safety lives HERE, not in the caller: every instance caps real calls to
 * one per minute per provider (single-flight + a 60s cache), so any number of
 * failures -- or a runaway loop -- makes at most one outbound usage request a
 * minute and otherwise returns the freshest snapshot it already has.
 */

/** Matches `loadProviderUsageSummary`; injectable so the throttle is unit-tested. */
export type UsageSummaryLoader = typeof loadProviderUsageSummary;

/** At most one live usage call per provider per this window. */
export const USAGE_MIN_INTERVAL_MS = 60_000;

/**
 * Build a usage provider for a known usage-meter provider id. `load` is injected
 * for tests; production uses the real loader via `usageProviderFor`. State is
 * held in the closure, so a single instance per provider carries the throttle
 * across calls.
 */
export function createUsageProvider(
  usageId: UsageProviderId,
  load: UsageSummaryLoader,
): UsageProvider {
  let lastSnapshot: Awaited<ReturnType<UsageProvider["getUsageNow"]>> = null;
  let lastAttemptAt = Number.NEGATIVE_INFINITY;
  let inFlight: ReturnType<UsageProvider["getUsageNow"]> | null = null;

  return {
    async getUsageNow(now) {
      // Coalesce concurrent callers onto one in-flight request.
      if (inFlight) {
        return inFlight;
      }
      // Within the throttle window, serve the freshest snapshot we have (which
      // may be null if the last read failed) without a new outbound call.
      if (now - lastAttemptAt < USAGE_MIN_INTERVAL_MS) {
        return lastSnapshot;
      }
      lastAttemptAt = now;
      inFlight = (async () => {
        try {
          const summary = await load({ providers: [usageId], now });
          const snapshot =
            summary.providers.find((p) => resolveUsageProviderId(p.provider) === usageId) ?? null;
          lastSnapshot = snapshot;
          return snapshot;
        } catch {
          // Fail-open: an unreadable meter must never cool a provider down.
          lastSnapshot = null;
          return null;
        } finally {
          inFlight = null;
        }
      })();
      return inFlight;
    },
  };
}

/** Test seam: override the loader and reset memoised instances. */
let loaderOverride: UsageSummaryLoader | null = null;
const instances = new Map<UsageProviderId, UsageProvider>();
/** Per-ACCOUNT usage instances, keyed `${usageId}:${profileId}`. Separate from
 *  the provider-keyed `instances` so two accounts of one provider get
 *  INDEPENDENT throttles + snapshots (a maxed `:work` must never read
 *  `:default`'s cached usage). */
const accountInstances = new Map<string, UsageProvider>();

export function setUsageLoaderForTests(load: UsageSummaryLoader | null): void {
  loaderOverride = load;
  instances.clear();
  accountInstances.clear();
}

/**
 * The provider's link to its usage meter, or null if it has none. `null` is the
 * gate the cooldown path keys on: provider with a usage provider -> meter
 * cooldown; provider without -> generic. Instances are memoised per provider so
 * the throttle state persists across separate failures.
 */
export function usageProviderFor(providerType: string): UsageProvider | null {
  const usageId = resolveUsageProviderId(providerType);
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
  cfg?: OpenClawConfig;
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
 * `:default`'s usage endpoint. Mirrors resolveOAuthTokens (provider-usage.auth.ts)
 * for a single profileId: token via resolveApiKeyForProfile, the OAuth header
 * account id, the gemini token unwrap.
 *
 * A signed-out / unresolvable token yields an empty-token auth -> the load layer
 * returns a no-network signed-out snapshot -> evaluate finds no bounded window
 * and falls through to the generic burst path (fail-open: it never wrongly cools).
 */
function accountUsageLoader(
  usageId: UsageProviderId,
  params: AccountUsageParams,
): UsageSummaryLoader {
  return async (opts) => {
    const cred = params.store.profiles[params.profileId];
    const accountId =
      cred?.type === "oauth" && "accountId" in cred
        ? (cred as { accountId?: string }).accountId
        : undefined;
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
    if (usageId === "google-gemini-cli" && token) {
      // Mirror parseGoogleUsageToken: the stored gemini credential is a JSON
      // blob carrying the usable token under `.token`.
      try {
        const parsed = JSON.parse(token) as { token?: unknown };
        if (typeof parsed?.token === "string") {
          token = parsed.token;
        }
      } catch {
        // not JSON -> use the token as-is
      }
    }
    const auth: ProviderAuth = {
      provider: usageId,
      token,
      accountId,
      profileId: params.profileId,
    };
    const load = loaderOverride ?? loadProviderUsageSummary;
    return load({
      providers: [usageId],
      now: opts?.now,
      auth: [auth],
      config: params.cfg,
      agentDir: params.agentDir,
    });
  };
}

/**
 * The FAILING ACCOUNT's link to its live usage meter, or null if the provider
 * has no usage meter (-> generic burst path). Per-account: the meter is read for
 * the account that failed, with its own token and its own throttle (at most one
 * live call per minute per account), so a maxed `:work` never reads `:default`'s
 * usage.
 */
export function resolveAccountUsageProvider(params: AccountUsageParams): UsageProvider | null {
  if (accountResolverOverride) {
    return accountResolverOverride(params);
  }
  const usageId = resolveUsageProviderId(params.provider);
  if (!usageId) {
    return null;
  }
  const key = `${usageId}:${params.profileId}`;
  let instance = accountInstances.get(key);
  if (!instance) {
    instance = createUsageProvider(usageId, accountUsageLoader(usageId, params));
    accountInstances.set(key, instance);
  }
  return instance;
}
