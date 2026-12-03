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
import type { AuthProfileStore } from "../../agents/auth-profiles/types.js";
import { harnessRoutingScope } from "../../agents/harness-scope.js";
import { normalizeProviderIdForAuth } from "../../agents/provider-id.js";
import { stripRouterAccountPrefix } from "../../agents/providers/router-account-prefix.js";
import { isRouterDerivedProfile } from "../../agents/providers/router-management-view.js";
import { findHarnessRule } from "../../agents/routing/harness-rule.js";
import { listRefModels } from "../../agents/routing/list-ref.js";
import { readRoutingTable } from "../../agents/routing/store.js";
import { authProfileDisplayName } from "../../canon/account-name.js";
import { harnessDefinitionOf } from "../../canon/harnesses/index.js";
import type { PlayerOneConfig } from "../../config/config.js";
import type { SessionAcpMeta, SessionAcpWaiting, SessionEntry } from "../../config/sessions/types.js";
import { DEFAULT_ON_LIMIT, type RoutingOnLimit, type RoutingRule } from "../../config/types.model-routing.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { harnessAccountsOf } from "../../sessions/session-account.js";
import { readHarnessPoolList, readHarnessPoolRecord } from "./list-store.js";
import { type HarnessListedAccount, type HarnessPoolRecord, usableListedAccounts } from "./list.js";
import { chainEntryProviderReader, harnessPoolProviders } from "./providers.js";
import { harnessSettingsView, type HarnessSettingsView } from "./reporting.js";
import { isRouterConnectionUnreachable } from "./router-connection-health.js";
import { resolveRouterAccountFamily, routerAccountServesProvider } from "./router-family.js";
import { readPoolStanding, type PoolAccount } from "./standing.js";
import { stickyAccountOf } from "./sticky.js";
import { addableAccounts, listEntry, type HarnessPoolAddable, type HarnessPoolListEntry } from "./view-list.js";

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

export type HarnessPoolView = {
  harness: string;
  /** The routing scope the harness's rule names: `harness:<name>`. */
  scope: string;
  /**
   * The harness's built-in routing profile (`agents/routing/profiles.ts`), which its rule is: the page saves its model
   * and option at a limit through `routing.profiles.set` on it. Absent for a harness Arc does not define.
   */
  profile?: string;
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
  /**
   * Whether its sessions report to its maker and load its maker's connectors (`reporting.ts`); absent for a harness
   * Arc does not define.
   */
  settings?: HarnessSettingsView;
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
  /** The harness's stored record, for its settings (`list-store.ts`); none stored when absent. */
  readRecord?: (harness: string) => HarnessPoolRecord | undefined;
  /** Whether a router connection (`from`, e.g. `cliproxy:default`) is currently in its unreachable backoff window. */
  isRouterDown?: (from: string, now?: number) => boolean;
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
    readRecord: readHarnessPoolRecord,
    isRouterDown: isRouterConnectionUnreachable,
    ...rest,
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
  const ruleModelsByProvider = new Map<string, Set<string>>();
  for (const entry of rule ? readOr("rule-models", harness, [], () => deps.ruleModels(rule)) : []) {
    const ref = entry.replace(/\[[a-z]+\]$/u, "").replace(/@.*$/u, "");
    const slash = ref.indexOf("/");
    if (slash <= 0 || slash >= ref.length - 1) {
      continue;
    }
    const entryProvider = normalizeProviderIdForAuth(ref.slice(0, slash));
    const modelId = ref.slice(slash + 1).trim();
    if (!entryProvider || !modelId) {
      continue;
    }
    let set = ruleModelsByProvider.get(entryProvider);
    if (!set) {
      set = new Set<string>();
      ruleModelsByProvider.set(entryProvider, set);
    }
    set.add(modelId);
  }
  const servedByProvider = (provider: string) =>
    providers.some((one) => normalizeProviderIdForAuth(one) === normalizeProviderIdForAuth(provider));
  const served = (provider: string, profileId: string): boolean => {
    if (!store) {
      return servedByProvider(provider);
    }
    const info = resolveRouterAccountFamily(store, profileId);
    if (!info) {
      // Cold/unresolved router-derived account: not serving until its router management view is read.
      if (isRouterDerivedProfile(store.profiles as Record<string, unknown>, profileId)) {
        return false;
      }
      return servedByProvider(provider);
    }
    if (info.models.length === 0) {
      return false;
    }
    const routerKey = normalizeProviderIdForAuth(info.routerProvider);
    return providers.some((one) => {
      const key = normalizeProviderIdForAuth(one);
      if (key === routerKey) {
        const explicitIds = ruleModelsByProvider.get(routerKey);
        if (!explicitIds || explicitIds.size === 0) {
          return true;
        }
        const route = { profileId: info.profileId, prefix: info.prefix };
        for (const explicitId of explicitIds) {
          if (info.models.includes(stripRouterAccountPrefix(explicitId, route))) {
            return true;
          }
        }
        return false;
      }
      return routerAccountServesProvider(info, one);
    });
  };
  const pools = providers.map((provider) => ({
    provider,
    accounts: store
      ? readOr("accounts", harness, [], () =>
          readPoolStanding({
            store,
            provider,
            cfg: deps.cfg,
            now: deps.now,
            listed: usableListedAccounts(listed, provider, store),
          }).accounts.map((account) => {
            const label = authProfileDisplayName(store.profiles[account.profileId]);
            return label ? { ...account, label } : account;
          }),
        )
      : [],
  }));
  // A listed account not covered by any harness provider pool stands as its own provider's pool would read it.
  const standing = new Map<string, PoolAccount>();
  for (const pool of pools) {
    for (const account of pool.accounts) {
      standing.set(account.profileId, account);
    }
  }
  const missingProviders = new Set(
    listed.filter((account) => !standing.has(account.profileId)).map((account) => account.provider),
  );
  for (const provider of missingProviders) {
    const accounts = store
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
              listed: usableListedAccounts(listed, provider, store),
            }).accounts,
        )
      : [];
    for (const account of accounts) {
      if (!standing.has(account.profileId)) {
        standing.set(account.profileId, account);
      }
    }
  }
  const isRouterDown = deps.isRouterDown ? (from: string) => deps.isRouterDown!(from, deps.now) : undefined;
  const list = store
    ? listed.map((account) =>
        listEntry(account, standing, store, served(account.provider, account.profileId), deps.now, isRouterDown),
      )
    : [];
  const addable = store ? addableAccounts(store, listed, served, isRouterDown) : [];
  const rows = (await deps.sessions()).filter(({ acp }) => acp.agent?.trim().toLowerCase() === harness);
  const sessions = rows
    .map(({ sessionKey, entry, acp }): HarnessPoolSession => {
      const keys = readOr("seat-keys", harness, [], () => deps.seatKeysOf(sessionKey));
      // An account that left the pool is not one the session is on: the pool drops it on the key's next request.
      const pins = harnessAccountsOf(entry);
      const accounts = pools.flatMap(({ provider, accounts: inPool }) => {
        // The key's account in memory, else the one the session's row records (it outlives a restart).
        const profileId = [
          ...keys.map((keyId) => stickyAccountOf(keyId, provider)),
          pins[provider.toLowerCase()]?.profileId,
        ].find((id) => id !== undefined && inPool.some((account) => account.profileId === id));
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
  const definition = harnessDefinitionOf(harness);
  const record = readOr("settings", harness, undefined, () => deps.readRecord?.(harness));
  const settings = definition ? harnessSettingsView(definition, record) : undefined;
  return {
    harness,
    scope: harnessRoutingScope(harness),
    ...(harnessDefinitionOf(harness) ? { profile: harnessDefinitionOf(harness)?.routingProfile } : {}),
    rule: rule ?? null,
    onLimit: rule?.onLimit ?? DEFAULT_ON_LIMIT,
    list,
    addable,
    pools,
    sessions,
    ...(settings ? { settings } : {}),
    now: deps.now,
  };
}
