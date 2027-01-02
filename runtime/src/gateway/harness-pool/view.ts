/**
 * One harness's pool as the Admin Harnesses page reads it (`harnesses.pool.get`): the routing rule the pool reads, the
 * harness's own list of accounts, the accounts of each provider the harness's models come from with where each stands,
 * the accounts that could be added, and the harness's live sessions with the account each is on.
 *
 * Nothing here is stored by the view: the rule is the routing table's (`limit-option.ts` finds it the way the endpoint
 * does), the list is the harness's own (`list.ts`) or, once it is bound to a pool (`poolId`), that pool's members,
 * where each account stands is the pool's own reading (`standing.ts`), the account a session is on is the pool's
 * sticky memory (`sticky.ts`, by the session's seat keys), and the sessions are the rows with an `acp` block. The page writes the rule through `routing.set` and the list
 * through `harnesses.pool.add`, `.remove` and `.order`.
 */

import { harnessWaitOf } from "../../acp/harness-wait.js";
import { listAgentHarnesses } from "../../agents/agent-harness/store.js";
import { resolvePlayerOneCodingAgentDir } from "../../agents/agent-paths.js";
import { ensureAuthProfileStore } from "../../agents/auth-profiles.js";
import { accountUsableInArc } from "../../agents/auth-profiles/account-use-refusal.js";
import { accountPlanLabel } from "../../agents/auth-profiles/accounts.js";
import { billingPhraseOfStoredProfile } from "../../agents/auth-profiles/routability.js";
import type { AuthProfileStore } from "../../agents/auth-profiles/types.js";
import { isProfileInCooldown, resolveProfileUnusableUntil } from "../../agents/auth-profiles/usage.js";
import { isVirtualAccountCredential } from "../../agents/auth-profiles/virtual-account-fields.js";
import { harnessRoutingScope } from "../../agents/harness-scope.js";
import { listHarnessSidekickComputers } from "../../agents/harnesses/machine-sign-in-usage.js";
import { readOperatorDisabledProviderIds } from "../../agents/model-selection.js";
import { normalizeProviderId, normalizeProviderIdForAuth } from "../../agents/provider-id.js";
import { switchedOffRouterOf } from "../../agents/providers/switched-off.js";
import { findHarnessRule } from "../../agents/routing/harness-rule.js";
import { listRefModels } from "../../agents/routing/list-ref.js";
import { DEFAULT_ACCOUNT_POOL_ID } from "../../agents/routing/pools-store.js";
import { readRoutingTable } from "../../agents/routing/store.js";
import { decodeCursor, encodeCursor } from "../../backup/paging.js";
import { authProfileDisplayName } from "../../canon/account-name.js";
import {
  hasTerminalOAuthRefreshEvidence,
  isOperatorDisableActive,
  isProviderSwitchedOff,
  isUsageCooldownActive,
} from "../../canon/availability.js";
import { type BillingPhrase, phraseCanBill } from "../../canon/billing-phrase.js";
import { harnessDefinitionOf, ownSignInProviderOf, type HarnessTransportMode } from "../../canon/harnesses/index.js";
import {
  GOOGLE_ANTIGRAVITY_PROVIDER,
  isMachineSignInCredentialType,
  machineSignInProfileId,
  machineSignInTargetKey,
  type MachineSignInTarget,
} from "../../canon/machine-sign-in.js";
import type { PlayerOneConfig } from "../../config/config.js";
import type { SessionAcpMeta, SessionAcpWaiting, SessionEntry } from "../../config/sessions/types.js";
import { DEFAULT_ON_LIMIT, type RoutingOnLimit, type RoutingRule } from "../../config/types.model-routing.js";
import { peekProviderUsageSnapshots } from "../../infra/provider-usage.load.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { listMachines } from "../../machines/store.js";
import { parseAgentSessionKey } from "../../routing/session-key.js";
import { harnessAccountsOf } from "../../sessions/session-account.js";
import type { NodeListNode } from "../../shared/node-list-types.js";
import { accountConsentedForHarnessPool, listedAccountsFromPool } from "./effective-pool.js";
import {
  readHarnessPoolList,
  readHarnessPoolRecord,
  readHarnessPoolRecordStrict,
  type HarnessPoolRecordReadResult,
} from "./list-store.js";
import {
  harnessOnMachineSignIn,
  type HarnessListedAccount,
  type HarnessPoolRecord,
  usableListedAccounts,
} from "./list.js";
import { DEFAULT_MACHINE_QUOTA_HOLD_PERCENT } from "./machine-quota-store.js";
import { buildHarnessMachinesSummary, sessionMachineTarget, type HarnessMachineSummary } from "./machine-sessions.js";
import { keptForPick } from "./only-when-picked.js";
import { type BelongsElsewhere, readAccountsOfOtherPools } from "./other-pools.js";
import { resolveHarnessBoundPool } from "./pool-binding.js";
import { chainEntryProviderReader, harnessPoolProviders } from "./providers.js";
import { harnessSettingsView, type HarnessSettingsView } from "./reporting.js";
import { harnessResetKeeps, type HarnessResetKeeps } from "./settings-reset.js";
import { readPoolStanding, type PoolAccount } from "./standing.js";
import { stickyAccountOf } from "./sticky.js";
import { addableAccounts, listEntry, type HarnessPoolAddable, type HarnessPoolListEntry } from "./view-list.js";

const log = createSubsystemLogger("gateway/harness-pool");

/** How long an idle session that is not stopped, or one whose last turn failed, stays live after it last did anything. */
export const LIVE_SESSION_IDLE_WINDOW_MS = 24 * 60 * 60 * 1000;

/** The older sessions one page carries when the caller names no `limit`, and the most it may ask for. */
export const OLDER_SESSIONS_DEFAULT_LIMIT = 50;
export const OLDER_SESSIONS_MAX_LIMIT = 500;

export type HarnessPoolAccount = PoolAccount & {
  /** The account's own name, as Admin, Accounts shows it. */
  label?: string;
};

export type HarnessPoolProvider = { provider: string; accounts: HarnessPoolAccount[] };

/**
 * Where a session runs. On a machine-signed-in harness: the computer and the sign-in its row or its agent names, with
 * the sign-in's account. On an endpoint-routed harness: its agent's pinned machine, which may be this instance or a
 * server, with no node. Absent when neither names one.
 */
export type HarnessSessionMachine = {
  /** The paired computer's Sidekick node; absent for a machine that is not a paired computer. */
  nodeId?: string;
  /** The sign-in's own home on the computer; absent for the account's own home. */
  home?: string;
  /** The machines list's name; the computer's device name only for one outside the list. Never the home. */
  name: string;
  /** The sign-in's account, when one is stored for that computer and home. */
  profileId?: string;
  /** The account's own name, else the address the person gave for it. */
  account?: string;
};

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
  machine?: HarnessSessionMachine;
};

/**
 * The sessions a view lists without being asked: a turn running now, a turn a restart cut off, or a wait for an
 * account, at any age, since each still holds or needs something; and, within `LIVE_SESSION_IDLE_WINDOW_MS` of what it
 * last did, a session whose last turn ended in an error, or an idle one that is not stopped. Every other session is an
 * older one, counted, and listed a page at a time on request: an error weeks old buries the ones that need someone now.
 */
export function isLiveHarnessSession(
  session: Pick<HarnessPoolSession, "liveTurn" | "waiting" | "state" | "halted" | "lastActivityAt">,
  now: number,
): boolean {
  if (session.liveTurn || session.waiting || session.state === "running") {
    return true;
  }
  const recent = now - session.lastActivityAt <= LIVE_SESSION_IDLE_WINDOW_MS;
  return session.state === "error" ? recent : recent && !session.halted;
}

/** A page of a harness's older sessions: asked for with `older`, or by the last page's `cursor`. */
export type HarnessPoolSessionsRequest = {
  older?: boolean;
  /** The last page's `nextCursor`, unchanged. */
  cursor?: string;
  /** Sessions in the page: `OLDER_SESSIONS_DEFAULT_LIMIT` when absent, at most `OLDER_SESSIONS_MAX_LIMIT`. */
  limit?: number;
};

export type HarnessReadyAccountPreview = {
  profileId: string;
  provider: string;
  /** Whether the account's provider is one of this harness's own (`providers` / `servedByProvider`). */
  served?: boolean;
  label?: string;
  planLabel?: string;
  phrase?: BillingPhrase;
  canBill?: boolean;
  state: "ready" | "cooling" | "parked" | "signed-out" | "needs-ok" | "only-when-picked" | "provider-switched-off";
  restingUntil?: number;
  reason?: string;
  /** The switched-off provider (the account's own, or the router it is reached through) when `state` is `provider-switched-off`. */
  switchedOffProvider?: string;
  via?: string;
  viaLabel?: string;
  viaRef?: string;
};

/**
 * Whether the harness's stored settings (its pool, list and choices) can be read. `damaged`: they were read and are
 * broken, so reading again changes nothing and the operator resets them (`settings-reset.ts`), which keeps the rest of
 * them or nothing. `unavailable`: the store could not be read just now. In both, the view names no pool.
 */
export type HarnessStoredSettingsState =
  | { state: "ok" }
  | { state: "damaged"; resetKeeps: HarnessResetKeeps }
  | { state: "unavailable" };

function storedSettingsState(read: HarnessPoolRecordReadResult | undefined): HarnessStoredSettingsState {
  if (read?.status === "malformed") {
    return { state: "damaged", resetKeeps: harnessResetKeeps(read) };
  }
  return { state: read?.status === "unavailable" ? "unavailable" : "ok" };
}

export type HarnessPoolView = {
  harness: string;
  storedSettings: HarnessStoredSettingsState;
  /** Technical transport mode (`"endpoint-routed"` or `"machine-signed-in"`). */
  transportMode: HarnessTransportMode;
  /** Mode 1 (`endpoint-routed`): bound Account Pool ID and display name. */
  poolId?: string;
  poolName?: string;
  /** Mode 1 (`endpoint-routed`): settings read fine, but looking up the bound pool failed; `poolId` and `poolName` are omitted. */
  poolUnreadable?: true;
  /** Mode 1 (`endpoint-routed`): bound routing profile ID (falls back to built-in profile). */
  routingProfile?: string;
  /** Mode 1 (`endpoint-routed`): the bound Account Pool's accounts (ready, resting, kept, switched off). */
  readyAccounts?: HarnessReadyAccountPreview[];
  /** Mode 1 (`endpoint-routed`): true when the bound pool holds any account of this harness's own providers (cooling included). */
  poolHasOwnAccounts?: boolean;
  /** Mode 2 (`machine-signed-in`): paired Sidekick machines with sign-in/quota/session freshness. */
  machines?: HarnessMachineSummary[];
  /** Mode 2 (`machine-signed-in`): explicit default Sidekick machine `nodeId` for new sessions. */
  defaultMachineId?: string;
  /**
   * Mode 2 (`machine-signed-in`): operator-configurable low-quota hold threshold (%) for new starts (0 = off), the
   * runtime's default, and `chosen` when the operator set one (absent means it follows the default).
   */
  quotaHold?: { thresholdPercent: number; defaultPercent: number; chosen?: true };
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
  /** The live sessions (`isLiveHarnessSession`), newest activity first. */
  sessions: HarnessPoolSession[];
  /**
   * The sessions not in `sessions`: how many, and, when the call asked for them, one page of them, newest activity
   * first, with the cursor of the next page while there is one.
   */
  olderSessions: { total: number; sessions?: HarnessPoolSession[]; nextCursor?: string };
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
  /** The accounts of another pool than Default and the one `poolId` names (`other-pools.ts`); read from the pools when absent. */
  belongsElsewhere?: (poolId: string | undefined) => BelongsElsewhere;
  /** The harness's stored record, for its settings (`list-store.ts`); none stored when absent. */
  readRecord?: (harness: string) => HarnessPoolRecord | undefined;
  /** Strict read used by default so view reads never auto-migrate or overwrite unavailable/malformed rows. */
  readRecordStrict?: (harness: string) => HarnessPoolRecordReadResult;
  /** Paired Sidekick nodes for Mode 2 (`machine-signed-in`) harnesses. */
  nodes?: () => Promise<NodeListNode[]> | NodeListNode[];
  /** Resolves an ACP session key's paired computer `nodeId` when session metadata carries none. */
  sessionNodeIdOf?: (sessionKey: string) => string | MachineSignInTarget | undefined;
  /** The machines list's name for a paired computer, by its `nodeId`. */
  machineNameOf?: (nodeId: string) => string | undefined;
  /** The machine a session's agent is pinned to (`agent_harness.machine`), as the machines list has it. */
  agentMachineOf?: (sessionKey: string) => { name: string; nodeId?: string } | undefined;
  /** The homes of their own that this harness's agents use on their computers (`agent_harness.sign_in_home`). */
  homesInUse?: (harness: string) => MachineSignInTarget[];
  /** Operator-switched-off provider ids; defaults to `readOperatorDisabledProviderIds()`. */
  disabledProviders?: () => ReadonlySet<string>;
};

/** The homes of their own this harness's agents use, by the computer each agent's row names. */
function defaultHomesInUse(harness: string): MachineSignInTarget[] {
  return listHarnessSidekickComputers(harness).flatMap(({ computer }) =>
    computer.home ? [{ nodeId: computer.nodeId, home: computer.home }] : [],
  );
}

type RegisteredMachine = { name: string; nodeId?: string };

/**
 * The machines list and the agents pinned to its machines, read once per view and only when asked: a session's
 * paired computer and home by its agent, a paired computer's name, and an agent's pinned machine.
 */
export function defaultMachineRegistry(): Required<
  Pick<HarnessPoolViewDeps, "sessionNodeIdOf" | "machineNameOf" | "agentMachineOf">
> {
  let read:
    | { nameByNode: Map<string, string>; byAgent: Map<string, RegisteredMachine & { home?: string }> }
    | undefined;
  const load = () => {
    if (read) {
      return read;
    }
    read = { nameByNode: new Map(), byAgent: new Map() };
    try {
      const byName = new Map<string, RegisteredMachine>();
      for (const machine of listMachines()) {
        if (machine.kind === "damaged") {
          continue;
        }
        const nodeId = machine.kind === "sidekick" ? machine.nodeId : undefined;
        byName.set(machine.name.trim().toLowerCase(), { name: machine.name, ...(nodeId ? { nodeId } : {}) });
        if (nodeId) {
          read.nameByNode.set(nodeId, machine.name);
        }
      }
      for (const row of listAgentHarnesses()) {
        const machine = row.machine ? byName.get(row.machine.trim().toLowerCase()) : undefined;
        if (machine) {
          read.byAgent.set(row.agentId.trim().toLowerCase(), {
            ...machine,
            ...(row.signInHome ? { home: row.signInHome } : {}),
          });
        }
      }
    } catch {
      // Leave empty when 1p.db is unavailable in lightweight tests.
    }
    return read;
  };
  const agentMachine = (sessionKey: string) => {
    const agentId = parseAgentSessionKey(sessionKey)?.agentId?.trim().toLowerCase();
    return agentId ? load().byAgent.get(agentId) : undefined;
  };
  return {
    sessionNodeIdOf: (sessionKey) => {
      const machine = agentMachine(sessionKey);
      return machine?.nodeId ? { nodeId: machine.nodeId, ...(machine.home ? { home: machine.home } : {}) } : undefined;
    },
    machineNameOf: (nodeId) => load().nameByNode.get(nodeId),
    agentMachineOf: (sessionKey) => {
      const machine = agentMachine(sessionKey);
      return machine ? { name: machine.name, ...(machine.nodeId ? { nodeId: machine.nodeId } : {}) } : undefined;
    },
  };
}

export function defaultHarnessPoolViewDeps(
  cfg: PlayerOneConfig,
  rest: Pick<HarnessPoolViewDeps, "sessions" | "seatKeysOf" | "hasLiveTurn" | "nodes">,
): HarnessPoolViewDeps {
  return {
    cfg,
    now: Date.now(),
    store: () => ensureAuthProfileStore(resolvePlayerOneCodingAgentDir()),
    findRule: (harness) => findHarnessRule(harness, cfg),
    ruleModels: (rule) => listRefModels(readRoutingTable(), rule.use),
    providerOfEntry: chainEntryProviderReader(cfg),
    readList: (harness, store) => readHarnessPoolList({ harness, store, cfg }),
    belongsElsewhere: readAccountsOfOtherPools,
    readRecord: readHarnessPoolRecord,
    readRecordStrict: readHarnessPoolRecordStrict,
    ...defaultMachineRegistry(),
    homesInUse: defaultHomesInUse,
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

function olderSessionsLimit(limit: number | undefined): number {
  if (typeof limit !== "number" || !Number.isFinite(limit)) {
    return OLDER_SESSIONS_DEFAULT_LIMIT;
  }
  return Math.min(OLDER_SESSIONS_MAX_LIMIT, Math.max(1, Math.floor(limit)));
}

/** Newest activity first, and the key, descending, between sessions last active at the same moment. */
function newestFirst(a: HarnessPoolSession, b: HarnessPoolSession): number {
  return (
    b.lastActivityAt - a.lastActivityAt || (a.sessionKey < b.sessionKey ? 1 : a.sessionKey > b.sessionKey ? -1 : 0)
  );
}

/**
 * One page of the older sessions, in `newestFirst` order, from after the cursor's session. The cursor is a keyset
 * position, so a session that turns up or goes while a caller pages neither repeats nor shifts a page. A cursor this
 * view did not issue throws `InvalidCursorError`.
 */
function olderSessionsPage<T extends { session: HarnessPoolSession }>(
  older: readonly T[],
  request: HarnessPoolSessionsRequest,
): { rows: T[]; nextCursor?: string } {
  const limit = olderSessionsLimit(request.limit);
  let start = 0;
  if (request.cursor !== undefined) {
    const after = decodeCursor(request.cursor, { key: "number", id: "string" });
    const index = older.findIndex(
      ({ session }) =>
        session.lastActivityAt < after.key || (session.lastActivityAt === after.key && session.sessionKey < after.id),
    );
    start = index < 0 ? older.length : index;
  }
  const rows = older.slice(start, start + limit);
  const last = rows.at(-1);
  return start + limit < older.length && last
    ? { rows, nextCursor: encodeCursor({ key: last.session.lastActivityAt, id: last.session.sessionKey }) }
    : { rows };
}

export async function readHarnessPoolView(
  harness: string,
  deps: HarnessPoolViewDeps,
  request: HarnessPoolSessionsRequest = {},
): Promise<HarnessPoolView> {
  const rule = readOr("rule", harness, undefined, () => deps.findRule(harness));
  const providers = harnessPoolProviders(harness, rule, deps);
  const store = readOr("accounts", harness, undefined, () => deps.store());
  const definition = harnessDefinitionOf(harness);
  const transportMode: HarnessTransportMode = definition?.transportMode ?? "endpoint-routed";
  let record: HarnessPoolRecord | undefined;
  let recordRead: HarnessPoolRecordReadResult | undefined;
  if (deps.readRecordStrict) {
    recordRead = readOr("settings", harness, { status: "unavailable" as const }, () => deps.readRecordStrict!(harness));
    record = recordRead.status === "present" ? recordRead.record : undefined;
  } else {
    record = readOr("settings", harness, undefined, () => deps.readRecord?.(harness));
  }
  const recordUnreadable = recordRead?.status === "unavailable" || recordRead?.status === "malformed";
  const bound =
    transportMode === "machine-signed-in" || recordUnreadable
      ? undefined
      : readOr("pool-binding", harness, undefined, () =>
          resolveHarnessBoundPool(
            { harness, store, cfg: deps.cfg },
            recordRead
              ? { readRecordStrict: () => recordRead }
              : deps.readRecord
                ? { readRecord: deps.readRecord }
                : undefined,
          ),
        );
  const poolUnreadable = transportMode !== "machine-signed-in" && !recordUnreadable && !bound;
  // Bound to a named pool (`poolId`), the harness serves that pool's accounts, so its list is that pool's members, not
  // its own stored list (D-1214). Bound to Default, or not bound yet (the first read binds Default), it lists its own
  // list as before: Default holds every provider's accounts, which the list never named, and its own list is already
  // kept to Default's side (`other-pools.ts`).
  const namedPoolId = record?.poolId && record.poolId !== DEFAULT_ACCOUNT_POOL_ID ? record.poolId : undefined;
  // A binding whose pool cannot be read lists nothing: never the stored list it may no longer serve.
  const listed =
    !store || poolUnreadable
      ? []
      : namedPoolId
        ? bound
          ? readOr("list", harness, [], () =>
              listedAccountsFromPool({
                pool: bound.pool,
                harness,
                store,
                ...(deps.cfg ? { cfg: deps.cfg } : {}),
                ...(record ? { record } : {}),
                keepOffInArc: true,
              }),
            )
          : []
        : readOr("list", harness, [], () => deps.readList(harness, store));
  // An account off in Arc stays in the list, shown as off (parked), and is never one the pool walks.
  const walkable = store ? listed.filter((account) => accountUsableInArc(store, account.profileId)) : listed;
  const machineOnly = harnessOnMachineSignIn(harness);
  const servedByProvider = (provider: string) =>
    providers.some((one) => normalizeProviderIdForAuth(one) === normalizeProviderIdForAuth(provider));
  const served = (provider: string, profileId: string): boolean => {
    if (!store) {
      return servedByProvider(provider);
    }
    const cred = store.profiles[profileId];
    if (isVirtualAccountCredential(cred) && cred.display?.status === "not_serving") {
      return false;
    }
    // A harness on a computer's own sign-in is served by those sign-ins alone, never a router copy of its provider.
    if (machineOnly && !isMachineSignInCredentialType(cred)) {
      return false;
    }
    return servedByProvider(provider);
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
            listed: usableListedAccounts(walkable, provider, store),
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
              // Every account named, so one used only when picked has its own standing: signed out reads as that.
              listed: usableListedAccounts(
                walkable,
                provider,
                store,
                walkable.map((account) => account.profileId),
              ),
            }).accounts,
        )
      : [];
    for (const account of accounts) {
      if (!standing.has(account.profileId)) {
        standing.set(account.profileId, account);
      }
    }
  }
  const list = store
    ? listed.map((account) => {
        const entry = listEntry(account, standing, store, served(account.provider, account.profileId), deps.now);
        return accountUsableInArc(store, account.profileId) ? entry : { ...entry, state: "parked" as const };
      })
    : [];
  const belongsElsewhere =
    recordUnreadable || poolUnreadable || Boolean(namedPoolId && !bound)
      ? () => true
      : (deps.belongsElsewhere ?? readAccountsOfOtherPools)(record?.poolId);
  const addable = store ? addableAccounts(store, listed, served, belongsElsewhere) : [];
  const rows = (await deps.sessions()).filter(({ acp }) => acp.agent?.trim().toLowerCase() === harness);
  // Where each session stands is cheap to read; the account it is on is read only for the sessions this answer carries.
  const standings = rows
    .map((row) => {
      const { sessionKey, entry, acp } = row;
      const waiting = harnessWaitOf(sessionKey, acp);
      const session: HarnessPoolSession = {
        sessionKey,
        ...(entry.label ? { label: entry.label } : {}),
        state: acp.state,
        mode: acp.mode,
        liveTurn: deps.hasLiveTurn(sessionKey),
        ...(typeof entry.haltedAt === "number" ? { halted: true as const } : {}),
        lastActivityAt: acp.lastActivityAt,
        accounts: [],
        ...(waiting ? { waiting: { until: waiting.until, since: waiting.since, reason: waiting.reason } } : {}),
      };
      return { entry, session };
    })
    .toSorted((a, b) => newestFirst(a.session, b.session));
  const live = standings.filter(({ session }) => isLiveHarnessSession(session, deps.now));
  const older = standings.filter(({ session }) => !isLiveHarnessSession(session, deps.now));
  const olderPage =
    request.older === true || request.cursor !== undefined ? olderSessionsPage(older, request) : undefined;
  const withAccounts = ({
    entry,
    session,
  }: {
    entry: SessionEntry;
    session: HarnessPoolSession;
  }): HarnessPoolSession => {
    const { sessionKey } = session;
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
    return { ...session, accounts };
  };
  const settings = definition ? harnessSettingsView(definition, record) : undefined;

  let modeFields: Partial<HarnessPoolView>;
  const machineOfSession = new Map<string, HarnessSessionMachine>();
  if (transportMode === "machine-signed-in") {
    const nodes = deps.nodes ? await Promise.resolve(deps.nodes()).catch((): NodeListNode[] => []) : [];
    const thresholdPercent = record?.quotaHoldPercent ?? DEFAULT_MACHINE_QUOTA_HOLD_PERCENT;
    const machines = buildHarnessMachinesSummary({
      harness,
      store,
      nodes,
      sessions: rows,
      hasLiveTurn: deps.hasLiveTurn,
      now: deps.now,
      quotaHoldPercent: thresholdPercent,
      sessionNodeIdResolver: deps.sessionNodeIdOf,
      homesInUse: readOr("homes", harness, [], () => deps.homesInUse?.(harness) ?? []),
      machineNameOf: deps.machineNameOf,
    });
    const provider = ownSignInProviderOf(harness) ?? GOOGLE_ANTIGRAVITY_PROVIDER;
    const rowOf = new Map(machines.map((row) => [machineSignInTargetKey(row), row]));
    for (const { sessionKey, entry, acp } of rows) {
      const target = sessionMachineTarget({ sessionKey, entry, acp, resolver: deps.sessionNodeIdOf });
      if (!target) {
        continue;
      }
      const name =
        (rowOf.get(machineSignInTargetKey(target)) ?? rowOf.get(machineSignInTargetKey({ nodeId: target.nodeId })))
          ?.name ??
        deps.machineNameOf?.(target.nodeId) ??
        target.nodeId;
      const profileId = machineSignInProfileId(target.nodeId, provider, target.home);
      const cred = store?.profiles[profileId];
      const signIn = cred?.type === "machine" ? cred : undefined;
      const account = signIn ? (authProfileDisplayName(signIn) ?? signIn.email?.trim()) : undefined;
      machineOfSession.set(sessionKey, {
        nodeId: target.nodeId,
        ...(target.home ? { home: target.home } : {}),
        name,
        ...(signIn ? { profileId } : {}),
        ...(account ? { account } : {}),
      });
    }
    modeFields = {
      machines,
      ...(record?.defaultMachineId ? { defaultMachineId: record.defaultMachineId } : {}),
      quotaHold: {
        thresholdPercent,
        defaultPercent: DEFAULT_MACHINE_QUOTA_HOLD_PERCENT,
        ...(record?.quotaHoldPercent !== undefined ? { chosen: true as const } : {}),
      },
    };
  } else {
    const readyAccounts: HarnessReadyAccountPreview[] = [];
    let poolHasOwnAccounts = false;
    if (bound && store) {
      const switchedOff = readOr("disabled-providers", harness, new Set<string>(), () =>
        deps.disabledProviders ? deps.disabledProviders() : readOperatorDisabledProviderIds(),
      );
      const usagePlanByProfile = new Map<string, { plan: string; viaRef: string }>();
      for (const snap of peekProviderUsageSnapshots(deps.now)) {
        if (snap.profileId && snap.plan && snap.viaRef && !snap.stale && !snap.error) {
          usagePlanByProfile.set(snap.profileId, { plan: snap.plan, viaRef: snap.viaRef });
        }
      }
      for (const profileId of bound.pool.accountOrder) {
        const cred = store.profiles[profileId];
        if (!cred || cred.type === "machine") {
          continue;
        }
        const provider = normalizeProviderId(cred.provider);
        const rowServed = servedByProvider(cred.provider);
        if (rowServed) {
          poolHasOwnAccounts = true;
        }
        const label = authProfileDisplayName(cred);
        const isVirtual = isVirtualAccountCredential(cred);
        const observedUsage = isVirtual ? usagePlanByProfile.get(profileId) : undefined;
        const matchedUsagePlan =
          isVirtual && observedUsage && observedUsage.viaRef === cred.via.ref ? observedUsage.plan : undefined;
        const planLabel = accountPlanLabel(store, profileId, matchedUsagePlan);
        const phrase = billingPhraseOfStoredProfile(store, profileId);
        const canBill = phraseCanBill(phrase);
        const stats = store.usageStats?.[profileId];
        const parked = isOperatorDisableActive(store.operatorDisabled?.[profileId], deps.now);
        const dead = hasTerminalOAuthRefreshEvidence(stats?.oauthRefreshFailure);
        const cooling = isProfileInCooldown(store, profileId, deps.now);
        const unusableUntil = stats && cooling ? resolveProfileUnusableUntil(stats) : null;
        const restingUntil = unusableUntil && unusableUntil > deps.now ? unusableUntil : undefined;
        const reason =
          restingUntil && stats?.usageCooldownReason && isUsageCooldownActive(stats, deps.now)
            ? stats.usageCooldownReason
            : undefined;
        const notServing = isVirtual && cred.display?.status === "not_serving";
        const offRouter = switchedOffRouterOf(store, profileId, switchedOff);
        const switchedOffProvider = isProviderSwitchedOff(cred.provider, switchedOff, normalizeProviderIdForAuth)
          ? provider
          : offRouter
            ? normalizeProviderId(offRouter)
            : undefined;
        const baseState: "ready" | "cooling" | "parked" | "signed-out" = parked
          ? "parked"
          : dead || notServing
            ? "signed-out"
            : cooling
              ? "cooling"
              : "ready";
        // Provider switch refuses every request on that provider or router (`protocol-proxy-provider-off.ts`).
        const providerOff = (baseState === "ready" || baseState === "cooling") && switchedOffProvider !== undefined;
        const kept =
          !providerOff && (baseState === "ready" || baseState === "cooling") && keptForPick(store, profileId);
        const needsOk =
          !providerOff &&
          !kept &&
          (baseState === "ready" || baseState === "cooling") &&
          !accountConsentedForHarnessPool({ store, profileId, record });
        if (baseState === "ready" || baseState === "cooling" || providerOff || kept) {
          const previewState: HarnessReadyAccountPreview["state"] = providerOff
            ? "provider-switched-off"
            : kept
              ? "only-when-picked"
              : needsOk
                ? "needs-ok"
                : baseState === "cooling"
                  ? "cooling"
                  : "ready";
          readyAccounts.push({
            profileId,
            provider,
            served: rowServed,
            ...(label ? { label } : {}),
            ...(planLabel ? { planLabel } : {}),
            phrase,
            canBill,
            state: previewState,
            ...(previewState === "cooling" && restingUntil ? { restingUntil } : {}),
            ...(previewState === "cooling" && reason ? { reason } : {}),
            ...(providerOff && switchedOffProvider ? { switchedOffProvider } : {}),
            ...(isVirtual ? { via: cred.via.adapter, viaLabel: cred.via.label, viaRef: cred.via.ref } : {}),
          });
        }
      }
    }
    for (const { sessionKey } of rows) {
      const machine = readOr("machine", harness, undefined, () => deps.agentMachineOf?.(sessionKey));
      if (machine) {
        machineOfSession.set(sessionKey, machine);
      }
    }
    const routingProfile = record?.routingProfile ?? definition?.routingProfile;
    modeFields = {
      ...(bound
        ? { poolId: bound.poolId, poolName: bound.poolName }
        : recordUnreadable
          ? {}
          : { poolUnreadable: true as const }),
      ...(routingProfile ? { routingProfile } : {}),
      readyAccounts,
      ...(poolHasOwnAccounts ? { poolHasOwnAccounts: true as const } : {}),
    };
  }

  const withMachine = (session: HarnessPoolSession): HarnessPoolSession => {
    const machine = machineOfSession.get(session.sessionKey);
    return machine ? { ...session, machine } : session;
  };

  return {
    harness,
    storedSettings: storedSettingsState(recordRead),
    transportMode,
    ...modeFields,
    scope: harnessRoutingScope(harness),
    ...(definition ? { profile: definition.routingProfile } : {}),
    rule: rule ?? null,
    onLimit: rule?.onLimit ?? DEFAULT_ON_LIMIT,
    list,
    addable,
    pools,
    sessions: live.map(withAccounts).map(withMachine),
    olderSessions: {
      total: older.length,
      ...(olderPage
        ? {
            sessions: olderPage.rows.map(withAccounts).map(withMachine),
            ...(olderPage.nextCursor ? { nextCursor: olderPage.nextCursor } : {}),
          }
        : {}),
    },
    ...(settings ? { settings } : {}),
    now: deps.now,
  };
}
