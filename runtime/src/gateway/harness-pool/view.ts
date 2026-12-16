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
import { listAgentHarnesses } from "../../agents/agent-harness/store.js";
import { resolvePlayerOneCodingAgentDir } from "../../agents/agent-paths.js";
import { ensureAuthProfileStore, readStoredAccounts } from "../../agents/auth-profiles.js";
import type { AuthProfileStore } from "../../agents/auth-profiles/types.js";
import { isProfileInCooldown } from "../../agents/auth-profiles/usage.js";
import {
  formatVirtualAccountPlanLabel,
  isVirtualAccountCredential,
} from "../../agents/auth-profiles/virtual-account-fields.js";
import { harnessRoutingScope } from "../../agents/harness-scope.js";
import { listHarnessSidekickComputers } from "../../agents/harnesses/machine-sign-in-usage.js";
import { normalizeProviderId, normalizeProviderIdForAuth } from "../../agents/provider-id.js";
import { findHarnessRule } from "../../agents/routing/harness-rule.js";
import { listRefModels } from "../../agents/routing/list-ref.js";
import { readRoutingTable } from "../../agents/routing/store.js";
import { authProfileDisplayName } from "../../canon/account-name.js";
import { hasTerminalOAuthRefreshEvidence, isOperatorDisableActive } from "../../canon/availability.js";
import { harnessDefinitionOf, type HarnessTransportMode } from "../../canon/harnesses/index.js";
import { isMachineSignInCredentialType, type MachineSignInTarget } from "../../canon/machine-sign-in.js";
import type { PlayerOneConfig } from "../../config/config.js";
import type { SessionAcpMeta, SessionAcpWaiting, SessionEntry } from "../../config/sessions/types.js";
import { DEFAULT_ON_LIMIT, type RoutingOnLimit, type RoutingRule } from "../../config/types.model-routing.js";
import { peekProviderUsageSnapshots } from "../../infra/provider-usage.load.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { listMachines } from "../../machines/store.js";
import { parseAgentSessionKey } from "../../routing/session-key.js";
import { harnessAccountsOf } from "../../sessions/session-account.js";
import type { NodeListNode } from "../../shared/node-list-types.js";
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
import { buildHarnessMachinesSummary, type HarnessMachineSummary } from "./machine-sessions.js";
import { resolveHarnessBoundPool } from "./pool-binding.js";
import { chainEntryProviderReader, harnessPoolProviders } from "./providers.js";
import { harnessSettingsView, type HarnessSettingsView } from "./reporting.js";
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

export type HarnessReadyAccountPreview = {
  profileId: string;
  provider: string;
  label?: string;
  planLabel?: string;
  state: "ready" | "cooling" | "parked" | "signed-out";
  via?: string;
  viaLabel?: string;
  viaRef?: string;
};

export type HarnessPoolView = {
  harness: string;
  /** Technical transport mode (`"endpoint-routed"` or `"machine-signed-in"`). */
  transportMode: HarnessTransportMode;
  /** Mode 1 (`endpoint-routed`): bound Account Pool ID and display name. */
  poolId?: string;
  poolName?: string;
  /** Mode 1 (`endpoint-routed`): bound routing profile ID (falls back to built-in profile). */
  routingProfile?: string;
  /** Mode 1 (`endpoint-routed`): preview of ready accounts from the bound Account Pool. */
  readyAccounts?: HarnessReadyAccountPreview[];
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
  /** Strict read used by default so view reads never auto-migrate or overwrite unavailable/malformed rows. */
  readRecordStrict?: (harness: string) => HarnessPoolRecordReadResult;
  /** Paired Sidekick nodes for Mode 2 (`machine-signed-in`) harnesses. */
  nodes?: () => Promise<NodeListNode[]> | NodeListNode[];
  /** Resolves an ACP session key's paired computer `nodeId` when session metadata carries none. */
  sessionNodeIdOf?: (sessionKey: string) => string | MachineSignInTarget | undefined;
  /** The homes of their own that this harness's agents use on their computers (`agent_harness.sign_in_home`). */
  homesInUse?: (harness: string) => MachineSignInTarget[];
};

/** The homes of their own this harness's agents use, by the computer each agent's row names. */
function defaultHomesInUse(harness: string): MachineSignInTarget[] {
  return listHarnessSidekickComputers(harness).flatMap(({ computer }) =>
    computer.home ? [{ nodeId: computer.nodeId, home: computer.home }] : [],
  );
}

function defaultSessionNodeIdResolver(): (sessionKey: string) => MachineSignInTarget | undefined {
  let nodeIdByAgent: Map<string, MachineSignInTarget> | undefined;
  return (sessionKey: string): MachineSignInTarget | undefined => {
    if (!nodeIdByAgent) {
      nodeIdByAgent = new Map<string, MachineSignInTarget>();
      try {
        const nodeIdByMachine = new Map<string, string>();
        for (const machine of listMachines()) {
          if (machine.kind === "sidekick") {
            nodeIdByMachine.set(machine.name.trim().toLowerCase(), machine.nodeId);
          }
        }
        for (const row of listAgentHarnesses()) {
          const machineName = row.machine?.trim().toLowerCase();
          const nodeId = machineName ? nodeIdByMachine.get(machineName) : undefined;
          if (nodeId) {
            nodeIdByAgent.set(row.agentId.trim().toLowerCase(), {
              nodeId,
              ...(row.signInHome ? { home: row.signInHome } : {}),
            });
          }
        }
      } catch {
        // Leave empty when 1p.db is unavailable in lightweight tests.
      }
    }
    const agentId = parseAgentSessionKey(sessionKey)?.agentId?.trim().toLowerCase();
    return agentId ? nodeIdByAgent.get(agentId) : undefined;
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
    readRecord: readHarnessPoolRecord,
    readRecordStrict: readHarnessPoolRecordStrict,
    sessionNodeIdOf: defaultSessionNodeIdResolver(),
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

export async function readHarnessPoolView(harness: string, deps: HarnessPoolViewDeps): Promise<HarnessPoolView> {
  const rule = readOr("rule", harness, undefined, () => deps.findRule(harness));
  const providers = harnessPoolProviders(harness, rule, deps);
  const store = readOr("accounts", harness, undefined, () => deps.store());
  const listed = store ? readOr("list", harness, [], () => deps.readList(harness, store)) : [];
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
  const list = store
    ? listed.map((account) =>
        listEntry(account, standing, store, served(account.provider, account.profileId), deps.now),
      )
    : [];
  const addable = store ? addableAccounts(store, listed, served) : [];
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
  const settings = definition ? harnessSettingsView(definition, record) : undefined;

  let modeFields: Partial<HarnessPoolView>;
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
    });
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
    const bound = recordUnreadable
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
    const readyAccounts: HarnessReadyAccountPreview[] = [];
    if (bound && store) {
      const storedAccounts = readStoredAccounts(store);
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
        const label = authProfileDisplayName(cred);
        const isVirtual = isVirtualAccountCredential(cred);
        const rawStoredAccount = storedAccounts[profileId];
        const storedViaRef =
          typeof rawStoredAccount?.details?.viaRef === "string" ? rawStoredAccount.details.viaRef.trim() : undefined;
        const validStoredAccount = isVirtual
          ? storedViaRef === cred.via.ref
            ? rawStoredAccount
            : undefined
          : rawStoredAccount;
        const observedUsage = isVirtual ? usagePlanByProfile.get(profileId) : undefined;
        const matchedUsagePlan =
          isVirtual && cred.accountKind !== "api" && observedUsage && observedUsage.viaRef === cred.via.ref
            ? observedUsage.plan
            : undefined;
        const planLabel = isVirtual
          ? cred.accountKind === "api"
            ? undefined
            : formatVirtualAccountPlanLabel(
                provider,
                cred.display?.plan ?? validStoredAccount?.planLabel ?? validStoredAccount?.plan ?? matchedUsagePlan,
              )
          : validStoredAccount?.planLabel;
        const parked = isOperatorDisableActive(store.operatorDisabled?.[profileId], deps.now);
        const dead = hasTerminalOAuthRefreshEvidence(store.usageStats?.[profileId]?.oauthRefreshFailure);
        const cooling = isProfileInCooldown(store, profileId, deps.now);
        const notServing = isVirtual && cred.display?.status === "not_serving";
        const state: HarnessReadyAccountPreview["state"] = parked
          ? "parked"
          : dead || notServing
            ? "signed-out"
            : cooling
              ? "cooling"
              : "ready";
        if (state === "ready") {
          readyAccounts.push({
            profileId,
            provider,
            ...(label ? { label } : {}),
            ...(planLabel ? { planLabel } : {}),
            state,
            ...(isVirtual ? { via: cred.via.adapter, viaLabel: cred.via.label, viaRef: cred.via.ref } : {}),
          });
        }
      }
    }
    const routingProfile = record?.routingProfile ?? definition?.routingProfile;
    modeFields = {
      ...(bound
        ? { poolId: bound.poolId, poolName: bound.poolName }
        : recordUnreadable
          ? {}
          : { poolId: "default", poolName: "Default Pool" }),
      ...(routingProfile ? { routingProfile } : {}),
      readyAccounts,
    };
  }

  return {
    harness,
    transportMode,
    ...modeFields,
    scope: harnessRoutingScope(harness),
    ...(definition ? { profile: definition.routingProfile } : {}),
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
