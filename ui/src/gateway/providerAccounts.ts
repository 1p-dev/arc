import type { GatewayClient } from "./client";

/**
 * Account identity parsed by the gateway for an OAuth provider (Claude /
 * ChatGPT subscriptions). The access token never reaches the browser -- only
 * this parsed shape does, sourced from `onboard.status`.
 */
export type ProviderAccount = {
  provider: string;
  /** Stable auth-profile id (`provider:default` / `provider:<slug>`), from
   *  onboard.status. Distinguishes two accounts of the same provider. */
  profileId?: string;
  /** Operator-defined name for this exact provider connection. */
  customName?: string;
  profileSource: "oauth" | "api_key";
  email?: string;
  name?: string;
  plan?: string;
  planLabel?: string;
  orgName?: string;
  rateTier?: string;
  accountId?: string;
  fetchedAt: number;
  /** Raw provider-specific fields (subscription status, billing type, etc.). */
  details?: Record<string, unknown>;
  /** Standing operator disable for this account, from onboard.status.
   *  `until` null = until turned back on; otherwise epoch ms. Read it through
   *  `isDisableStanding` -- never by truthiness. */
  disabled?: OperatorAccountDisable;
};

/** Durable operator intent on one account: not to be used, for a time or
 *  until turned back on. */
export type OperatorAccountDisable = {
  until: number | null;
  setAt: number;
  note?: string;
};

/**
 * Is this disable actually in force?
 *
 * THE one owner of the read-side rule, because more than one surface asks:
 * the provider account row and the header chips. The gateway derives expiry
 * at read time and never sweeps the stored entry, and no event fires at the
 * deadline -- so a lapsed disable keeps arriving on the wire, and any caller
 * testing the field for truthiness would report an account as off hours after
 * it came back.
 */
export function isDisableStanding(
  disabled: OperatorAccountDisable | undefined,
  now: number = Date.now(),
): boolean {
  if (!disabled) return false;
  return disabled.until === null || disabled.until > now;
}

/**
 * Signed-in accounts from onboard.status, in two views:
 *  - `byProvider`: one account per provider id (LAST wins) -- back-compat for
 *    callers that only ever expected one account per provider.
 *  - `byProfile`: one account per auth-profile id -- preserves EVERY connected
 *    account so the header can render one chip per account.
 */
/**
 * Is every account of this provider switched off by the operator?
 *
 * Shared: the header dropdown hides such a provider from the glance, and the
 * admin model selector's group header labels it "Off". One derivation, because
 * a header chip disagreeing with the rows beneath it is the same defect as a
 * chain banner disagreeing with its own list.
 *
 * The header is a glance surface, and the operator asked for their own
 * deliberate offs to stop cluttering it. Only operator intent hides here:
 * cooldowns and failures keep their chips, because those are information the
 * operator did not choose and needs to see. This is not the visible-but-
 * unusable rule being broken -- that rule governs CHOOSING surfaces, where
 * hiding an option produces "where did my model go".
 *
 * Provider-level `enabled=false` deliberately does NOT hide anything here.
 * During the D4 window that bit is not yet enforced for config/auth-connected
 * providers, so a provider marked off may still be serving, and hiding it
 * would leave the operator no way to notice ({9a2}'s fact-owner ruling, in
 * easyclaw/src/agents/availability-annotation.ts). Hiding is strictly stronger
 * than greying, so it waits for the truth to catch up.
 */
export function allAccountsOperatorDisabled(
  accounts: ProviderAccountsMap | null,
  matchesFamily: (provider: string) => boolean,
  now: number,
): boolean {
  if (!accounts) return false;
  const familyAccounts = Object.values(accounts.byProfile).filter((account) =>
    matchesFamily(account.provider),
  );
  if (familyAccounts.length === 0) return false;
  return familyAccounts.every((account) => isDisableStanding(account.disabled, now));
}

export type ProviderAccountsMap = {
  byProvider: Record<string, ProviderAccount>;
  byProfile: Record<string, ProviderAccount>;
  /** Every CONFIGURED provider id from onboard.status (incl. keyless/local ones
   *  like `ollama`/`cloud-ollama` and api-key ones like `xai`), regardless of
   *  whether it has a parsed account. Used to decide which standing indicators
   *  (Ollama/Grok) to show -- they should only appear where the provider is set
   *  up on that instance. */
  providerIds: string[];
  /** Per-provider account failover order from onboard.status, provider id ->
   *  ordered profile ids. The order the operator set by dragging account cards
   *  on the Providers page, and the one the fallback engine tries. Kept so the
   *  header can list several accounts of a provider the same way that page
   *  does; absent on an older gateway. */
  accountOrder?: Record<string, string[]>;
};

type OnboardProvider = {
  id: string;
  provider: string;
  source?: string;
  type?: string;
  account?: ProviderAccount;
  customName?: string;
  disabled?: OperatorAccountDisable;
};

// onboard.status reads from disk (plus a cooldown-guarded backfill), so it's
// cheap; a short client cache just coalesces the three header dropdowns that
// each want the same map.
const ACCOUNTS_CACHE_TTL_MS = 60_000;

let cache: { data: ProviderAccountsMap; fetchedAt: number } | null = null;
let inflight: Promise<ProviderAccountsMap | null> | null = null;
let cacheEpoch = 0;

const refreshListeners = new Set<() => void>();

/** Subscribe to forced-refresh signals (a provider was added or removed).
 *  Returns an unsubscribe function. The accounts hook subscribes so the header
 *  "signed in as ..." line updates as soon as a credential changes. */
export function subscribeProviderAccountsRefresh(fn: () => void): () => void {
  refreshListeners.add(fn);
  return () => {
    refreshListeners.delete(fn);
  };
}

/** Drop the cache and notify subscribers to refetch now. Call after a provider
 *  is added, removed, or re-authenticated. */
export function invalidateProviderAccounts(): void {
  cacheEpoch += 1;
  cache = null;
  inflight = null;
  for (const fn of refreshListeners) fn();
}

export function getCachedProviderAccounts(): ProviderAccountsMap | null {
  return cache?.data ?? null;
}

const EMPTY_ACCOUNTS: ProviderAccountsMap = { byProvider: {}, byProfile: {}, providerIds: [], accountOrder: {} };

/** Fetch onboard.status and reduce it to per-provider AND per-profile account
 *  maps. Returns the last good cache on failure so the header never flickers an
 *  empty state. */
export async function loadProviderAccounts(
  gw: GatewayClient,
  opts: { force?: boolean } = {},
): Promise<ProviderAccountsMap | null> {
  if (gw.status !== "connected") return null;

  if (!opts.force && cache && Date.now() - cache.fetchedAt < ACCOUNTS_CACHE_TTL_MS) {
    return cache.data;
  }

  if (!inflight) {
    const requestEpoch = cacheEpoch;
    inflight = gw.request("onboard.status", {}).then(
      (res) => {
        if (requestEpoch !== cacheEpoch) return null;
        inflight = null;
        if (!res || !("ok" in res) || !res.ok || !res.payload) return cache?.data ?? EMPTY_ACCOUNTS;
        const payload = res.payload as {
          providers?: OnboardProvider[];
          accountOrder?: Record<string, string[]>;
        };
        const providers = payload.providers ?? [];
        const accountOrder = payload.accountOrder ?? {};
        const byProvider: Record<string, ProviderAccount> = {};
        const byProfile: Record<string, ProviderAccount> = {};
        const providerIds: string[] = [];
        for (const p of providers) {
          // Record EVERY configured provider id (even keyless/account-less ones),
          // so the header can decide whether a standing indicator is set up here.
          if (p.provider && !providerIds.includes(p.provider)) providerIds.push(p.provider);
          if (!p.account && !p.customName) continue;
          // Tag the account with its profile id (onboard's per-profile entry id)
          // and provider so a chip can be matched back to it.
          const account: ProviderAccount = {
            ...(p.account ?? {
              profileSource: p.type === "oauth" ? "oauth" : "api_key",
              fetchedAt: 0,
            }),
            provider: p.provider,
            profileId: p.id,
            customName: p.customName,
            disabled: p.disabled,
          };
          // byProfile keeps EVERY account (the per-chip join source).
          byProfile[p.id] = account;
          // byProvider keeps the labelled compat view (last account wins).
          if (account.customName || account.email || account.planLabel) {
            byProvider[p.provider] = account;
          }
        }
        const data: ProviderAccountsMap = { byProvider, byProfile, providerIds, accountOrder };
        cache = { data, fetchedAt: Date.now() };
        return data;
      },
      () => {
        if (requestEpoch !== cacheEpoch) return null;
        inflight = null;
        return cache?.data ?? EMPTY_ACCOUNTS;
      },
    );
  }

  return inflight;
}
