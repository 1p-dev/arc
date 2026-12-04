/**
 * The accounts behind a router, as its window on Accounts and a trusted agent's providers tool read them (router plan
 * v2, B-6 part 2).
 *
 * Read from core's upstream cache (`getRouterUpstreams`, filled by discovery from B-2's management read), never by a
 * management call of its own: a new reader of the management key would need B-2's single-flight read and shared hold.
 * Each account is the cache's own shape (`ref` is CLIProxyAPI's `auth_index`, `label` an email or "... key N"), plus
 * the turns and tokens it served over the usage event window, joined on the `router_auth_index` B-5c records.
 *
 * Labels are the owner's own account emails: they go to the operator (`routers.panel.status`) and to trusted agents
 * (the providers tool), never to a read-only client or a sandboxed agent.
 */

import { routerAccountNameState } from "../../agents/auth-profiles/adapter-naming.js";
import { ensureAuthProfileStore } from "../../agents/auth-profiles/store.js";
import { isVirtualAccountCredential } from "../../agents/auth-profiles/virtual-account-fields.js";
import { getRouterDerivedAccounts, getRouterManagementView } from "../../agents/providers/router-management-view.js";
import type {
  RouterDerivedAccount,
  RouterManagementView,
  RouterUpstream,
  RouterUpstreamAccount,
} from "../../agents/providers/router-provider.types.js";
import { getRouterUpstreams } from "../../agents/providers/router-upstreams.js";
import { USAGE_EVENT_RETENTION_DAYS } from "../usage-db/schema.js";
import { readRouterAccountUsage, type RouterAccountUsage } from "../usage-db/store.js";

const DAY_MS = 24 * 60 * 60 * 1000;

export type RouterAccountView = RouterUpstreamAccount & {
  /** Billed turns and tokens this account served over the last `usageDays` days; absent when none. */
  usage?: RouterAccountUsage;
  /**
   * The Arc account derived from it (`cliproxy:a1`, full-integration S3), when it has one. Absent: the account is
   * "not named yet" (no prefix in the router), so only the router's pool reaches it.
   */
  profileId?: string;
  /**
   * Without an Arc account: `unnamed` when Arc can name it ("Name accounts", A-1201-12), `unknown` when the router
   * lists no plain models for it, so nothing tells whether it already has a name and Arc leaves it alone.
   */
  nameState?: "unnamed" | "unknown";
};

export type RouterUpstreamAccountsView = Omit<RouterUpstream, "accounts" | "models"> & {
  accounts: RouterAccountView[];
  /** How many of the router's model ids this service serves. */
  modelCount: number;
};

export type RouterAccountsView = {
  /** The window the usage figures cover, in days (the usage event retention). */
  usageDays: number;
  upstreams: RouterUpstreamAccountsView[];
};

export type RouterAccountsDeps = {
  getUpstreams?: (provider: string) => readonly RouterUpstream[] | undefined;
  getDerived?: (provider: string) => readonly RouterDerivedAccount[];
  getView?: (provider: string) => RouterManagementView | undefined;
  readUsage?: typeof readRouterAccountUsage;
  now?: () => number;
};

/**
 * The accounts behind `provider`'s router, by service. Undefined when discovery has declared nothing for it yet (no
 * management key linked, or no read yet). Usage that can't be read leaves the accounts without figures rather than
 * hiding them.
 */
export function readRouterAccounts(provider: string, deps: RouterAccountsDeps = {}): RouterAccountsView | undefined {
  const upstreams = (deps.getUpstreams ?? getRouterUpstreams)(provider);
  if (!upstreams || upstreams.length === 0) {
    return undefined;
  }
  const now = (deps.now ?? Date.now)();
  const refs = upstreams.flatMap((upstream) => upstream.accounts.map((account) => account.ref));
  let usage = new Map<string, RouterAccountUsage>();
  try {
    usage = (deps.readUsage ?? readRouterAccountUsage)({
      provider,
      refs,
      sinceMs: now - USAGE_EVENT_RETENTION_DAYS * DAY_MS,
    });
  } catch {
    // Accounting is best-effort: the accounts still show, without figures.
  }
  let derivedByRef = new Map<string, string>();
  try {
    derivedByRef = new Map(
      (deps.getDerived ?? defaultDerived)(provider).map((account) => [account.ref, account.profileId] as const),
    );
    if (!deps.getDerived) {
      const store = ensureAuthProfileStore(undefined, { allowKeychainPrompt: false });
      const normalizedProvider = provider.trim().toLowerCase();
      for (const [profileId, credential] of Object.entries(store.profiles ?? {})) {
        if (
          isVirtualAccountCredential(credential) &&
          credential.via.adapter.trim().toLowerCase() === normalizedProvider
        ) {
          derivedByRef.set(credential.via.ref, profileId);
        }
      }
    }
  } catch {
    // Without the list, no account reads as named: the panel shows every one as not named yet.
  }
  const nameStates = new Map<string, "named" | "unnamed" | "unknown">(
    ((deps.getView ?? getRouterManagementView)(provider)?.accounts ?? []).map(
      (account) => [account.ref, routerAccountNameState(account)] as const,
    ),
  );
  return {
    usageDays: USAGE_EVENT_RETENTION_DAYS,
    upstreams: upstreams.map(({ accounts, models, ...upstream }) => ({
      ...upstream,
      modelCount: models.length,
      accounts: accounts.map((account) => {
        const served = usage.get(account.ref);
        const profileId = derivedByRef.get(account.ref);
        const state = profileId ? undefined : nameStates.get(account.ref);
        // An account the router shows with a prefix but no Arc account (a clash) can't be named again either.
        const nameState = state === "unnamed" ? "unnamed" : state ? "unknown" : undefined;
        return {
          ...account,
          ...(served ? { usage: served } : {}),
          ...(profileId ? { profileId } : {}),
          ...(nameState ? { nameState } : {}),
        };
      }),
    })),
  };
}

function defaultDerived(provider: string): readonly RouterDerivedAccount[] {
  return getRouterDerivedAccounts(provider, {
    storedProfiles: ensureAuthProfileStore(undefined, { allowKeychainPrompt: false }).profiles as Record<
      string,
      unknown
    >,
  });
}
