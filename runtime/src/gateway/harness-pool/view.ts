/**
 * One harness's pool as the Admin Harnesses page reads it (`harnesses.pool.get`): the routing rule the pool reads, the
 * harness's own list of accounts, the accounts of each provider the harness's models come from with where each stands,
 * the accounts that could be added, and the harness's live sessions with the account each is on.
 *
 * Nothing here is stored by the view: the rule is the routing table's (`limit-option.ts` finds it the way the endpoint
 * does), the list is the harness's own (`list.ts`), where each account stands is the pool's own reading
 * (`standing.ts`), the account a session is on is the pool's sticky memory (`sticky.ts`, by the session's seat keys),
 * and the sessions are the rows with an `acp` block. The page writes the rule through `routing.set` and the list
 * through `harnesses.pool.add`, `.remove` and `.order`.
 */

import { harnessWaitOf } from "../../acp/harness-wait.js";
import { resolvePlayerOneCodingAgentDir } from "../../agents/agent-paths.js";
import { ensureAuthProfileStore } from "../../agents/auth-profiles.js";
import { billingPhraseOfStoredProfile } from "../../agents/auth-profiles/routability.js";
import type { AuthProfileStore } from "../../agents/auth-profiles/types.js";
import { harnessRoutingScope } from "../../agents/harness-scope.js";
import { normalizeProviderId, normalizeProviderIdForAuth } from "../../agents/provider-id.js";
import { listRefModels } from "../../agents/routing/list-ref.js";
import { readRoutingTable } from "../../agents/routing/store.js";
import { authProfileDisplayName } from "../../canon/account-name.js";
import { isOperatorDisableActive } from "../../canon/availability.js";
import { type BillingPhrase, phraseCanBill } from "../../canon/billing-phrase.js";
import type { PlayerOneConfig } from "../../config/config.js";
import type { SessionAcpMeta, SessionAcpWaiting, SessionEntry } from "../../config/sessions/types.js";
import { DEFAULT_ON_LIMIT, type RoutingOnLimit, type RoutingRule } from "../../config/types.model-routing.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { findHarnessRule } from "./limit-option.js";
import { readHarnessPoolList } from "./list-store.js";
import { type HarnessListedAccount, usableListedAccounts } from "./list.js";
import { chainEntryProviderReader, harnessPoolProviders } from "./providers.js";
import { readPoolStanding, type PoolAccount } from "./standing.js";
import { stickyAccountOf } from "./sticky.js";

const log = createSubsystemLogger("gateway/harness-pool");

export type HarnessPoolAccount = PoolAccount & {
  /** The account's own name, as Admin, Accounts shows it. */
  label?: string;
};

export type HarnessPoolProvider = { provider: string; accounts: HarnessPoolAccount[] };

export type HarnessPoolSession = {
  sessionKey: string;
  label?: string;
  state: SessionAcpMeta["state"];
  mode: SessionAcpMeta["mode"];
  /** A turn is running in this gateway now; `running` without one is a turn that was cut off. */
  liveTurn: boolean;
  halted?: true;
  lastActivityAt: number;
  /** The account each provider's pool has the session on; empty until its key is served (and after a restart). */
  accounts: Array<{ provider: string; profileId: string }>;
  /** Set while the session waits for an account to return (`acp.waiting`). */
  waiting?: SessionAcpWaiting;
};

/** One account of the harness's list, as the page lists it. */
export type HarnessPoolListEntry = HarnessListedAccount & {
  label?: string;
  /** The harness's models come from this account's provider; false: it serves nothing until a model of it is chosen. */
  served: boolean;
  /** Where it stands now: `ready`, `cooling` (with `restingUntil` and, for a usage limit, `reason`), `parked` (switched off on Accounts), `signed-out` (its sign-in or key no longer serves), `needs-ok` (it can bill and has no yes). */
  state: "ready" | "cooling" | "parked" | "signed-out" | "needs-ok";
  restingUntil?: number;
  reason?: string;
};

/** An account that could be added to the list. */
export type HarnessPoolAddable = {
  profileId: string;
  provider: string;
  label?: string;
  phrase: BillingPhrase;
  canBill: boolean;
  /** The harness's models come from its provider. */
  served: boolean;
};

export type HarnessPoolView = {
  harness: string;
  /** The routing scope the harness's rule names: `harness:<name>`. */
  scope: string;
  /** The rule the pool reads, as stored (`use`, `onLimit`, `enabled`, ...); null when the harness has none. */
  rule: RoutingRule | null;
  /** What the harness does at a limit: the rule's `onLimit`, or the default. */
  onLimit: RoutingOnLimit;
  /** The harness's own list, in try order (a cooling account is tried last while it cools). */
  list: HarnessPoolListEntry[];
  /** The accounts not in the list, any provider's, that the page or the tool can add. */
  addable: HarnessPoolAddable[];
  /** Per provider the harness's models come from, the listed accounts the endpoint walks now, in the order it tries them. */
  pools: HarnessPoolProvider[];
  sessions: HarnessPoolSession[];
  now: number;
};

export type HarnessPoolViewDeps = {
  cfg?: PlayerOneConfig;
  now: number;
  store: () => AuthProfileStore;
  findRule: (harness: string) => RoutingRule | undefined;
  /** The chain entries a rule's `use` names (`listRefModels`: inline models, or a named list's). */
  ruleModels: (rule: RoutingRule) => string[];
  /** The provider a chain entry's model is served by, read as the router reads it; undefined when it reads as none. */
  providerOfEntry: (entry: string) => string | undefined;
  /** Every session row with an `acp` block, trashed chats left out. */
  sessions: () => Promise<Array<{ sessionKey: string; entry: SessionEntry; acp: SessionAcpMeta }>>;
  seatKeysOf: (sessionKey: string) => string[];
  hasLiveTurn: (sessionKey: string) => boolean;
  /** The harness's own list as it reads now (`list.ts`). */
  readList: (harness: string, store: AuthProfileStore) => HarnessListedAccount[];
};

export function defaultHarnessPoolViewDeps(
  cfg: PlayerOneConfig,
  rest: Pick<HarnessPoolViewDeps, "sessions" | "seatKeysOf" | "hasLiveTurn">,
): HarnessPoolViewDeps {
  return {
    cfg,
    now: Date.now(),
    store: () => ensureAuthProfileStore(resolvePlayerOneCodingAgentDir()),
    findRule: (harness) => findHarnessRule(harness, cfg),
    ruleModels: (rule) => listRefModels(readRoutingTable(), rule.use),
    providerOfEntry: chainEntryProviderReader(cfg),
    readList: (harness, store) => readHarnessPoolList({ harness, store, cfg }),
    ...rest,
  };
}

/** Where a listed account stands now, from the pool's own reading of its provider. */
function listEntry(
  account: HarnessListedAccount,
  standing: ReadonlyMap<string, PoolAccount>,
  store: AuthProfileStore,
  served: boolean,
  now: number,
): HarnessPoolListEntry {
  const label = authProfileDisplayName(store.profiles[account.profileId]);
  const stands = standing.get(account.profileId);
  const state: HarnessPoolListEntry["state"] = account.needsOk
    ? "needs-ok"
    : stands
      ? stands.restingUntil
        ? "cooling"
        : "ready"
      : isOperatorDisableActive(store.operatorDisabled?.[account.profileId], now)
        ? "parked"
        : "signed-out";
  return {
    ...account,
    ...(label ? { label } : {}),
    served,
    state,
    ...(stands?.restingUntil ? { restingUntil: stands.restingUntil } : {}),
    ...(stands?.reason ? { reason: stands.reason } : {}),
  };
}

/** Read one part of the view; a part that cannot be read is left empty, and the rest of the page still shows. */
function readOr<T>(part: string, harness: string, fallback: T, read: () => T): T {
  try {
    return read();
  } catch (error) {
    log.warn(`evt=harness-pool-view-part-unread harness=${harness} part=${part} error=${String(error)}`);
    return fallback;
  }
}

export async function readHarnessPoolView(harness: string, deps: HarnessPoolViewDeps): Promise<HarnessPoolView> {
  const rule = readOr("rule", harness, undefined, () => deps.findRule(harness));
  const providers = harnessPoolProviders(harness, rule, deps);
  const store = readOr("accounts", harness, undefined, () => deps.store());
  const listed = store ? readOr("list", harness, [], () => deps.readList(harness, store)) : [];
  const served = (provider: string) =>
    providers.some((one) => normalizeProviderIdForAuth(one) === normalizeProviderIdForAuth(provider));
  const pools = providers.map((provider) => ({
    provider,
    accounts: store
      ? readOr("accounts", harness, [], () =>
          readPoolStanding({
            store,
            provider,
            cfg: deps.cfg,
            now: deps.now,
            listed: usableListedAccounts(listed, provider),
          }).accounts.map((account) => {
            const label = authProfileDisplayName(store.profiles[account.profileId]);
            return label ? { ...account, label } : account;
          }),
        )
      : [],
  }));
  // A listed account of a provider no model of the harness names stands as its provider's pool would read it.
  const standing = new Map<string, PoolAccount>();
  for (const provider of [...new Set(listed.map((account) => account.provider))]) {
    const pool = pools.find((one) => normalizeProviderIdForAuth(one.provider) === normalizeProviderIdForAuth(provider));
    const accounts =
      pool?.accounts ??
      (store
        ? readOr(
            "accounts",
            harness,
            [],
            () =>
              readPoolStanding({
                store,
                provider,
                cfg: deps.cfg,
                now: deps.now,
                listed: usableListedAccounts(listed, provider),
              }).accounts,
          )
        : []);
    for (const account of accounts) {
      standing.set(account.profileId, account);
    }
  }
  const list = store
    ? listed.map((account) => listEntry(account, standing, store, served(account.provider), deps.now))
    : [];
  const addable: HarnessPoolAddable[] = store
    ? Object.keys(store.profiles)
        .filter((profileId) => !listed.some((account) => account.profileId === profileId))
        .map((profileId) => {
          const provider = normalizeProviderId(store.profiles[profileId]?.provider ?? "");
          const phrase = billingPhraseOfStoredProfile(store, profileId);
          const label = authProfileDisplayName(store.profiles[profileId]);
          return {
            profileId,
            provider,
            ...(label ? { label } : {}),
            phrase,
            canBill: phraseCanBill(phrase),
            served: served(provider),
          };
        })
    : [];
  const rows = (await deps.sessions()).filter(({ acp }) => acp.agent?.trim().toLowerCase() === harness);
  const sessions = rows
    .map(({ sessionKey, entry, acp }): HarnessPoolSession => {
      const keys = readOr("seat-keys", harness, [], () => deps.seatKeysOf(sessionKey));
      // An account that left the pool is not one the session is on: the pool drops it on the key's next request.
      const accounts = pools.flatMap(({ provider, accounts: inPool }) => {
        const profileId = keys
          .map((keyId) => stickyAccountOf(keyId, provider))
          .find((id) => id !== undefined && inPool.some((account) => account.profileId === id));
        return profileId ? [{ provider, profileId }] : [];
      });
      const waiting = harnessWaitOf(sessionKey, acp);
      return {
        sessionKey,
        ...(entry.label ? { label: entry.label } : {}),
        state: acp.state,
        mode: acp.mode,
        liveTurn: deps.hasLiveTurn(sessionKey),
        ...(typeof entry.haltedAt === "number" ? { halted: true as const } : {}),
        lastActivityAt: acp.lastActivityAt,
        accounts,
        ...(waiting ? { waiting: { until: waiting.until, since: waiting.since, reason: waiting.reason } } : {}),
      };
    })
    .toSorted((a, b) => b.lastActivityAt - a.lastActivityAt);
  return {
    harness,
    scope: harnessRoutingScope(harness),
    rule: rule ?? null,
    onLimit: rule?.onLimit ?? DEFAULT_ON_LIMIT,
    list,
    addable,
    pools,
    sessions,
    now: deps.now,
  };
}
