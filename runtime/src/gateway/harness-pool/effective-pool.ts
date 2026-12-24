/**
 * Effective Account Pool resolution for endpoint-routed coding harnesses.
 *
 * Delegates Rules 1-4 to the shared `resolveSessionPoolChoice` (`session-pool-rule.ts`)
 * so ordinary chats and harness sessions always follow one rule:
 *   1. Operator-picked session pool (or server-verified operator-covering child)
 *   2. Other session pool when inside the project's allowed pools
 *   3. Agent's own pool when inside the project's allowed pools (or project has no pool settings)
 *   4. Project's default pool, or first entry in its allowed pools when no default is set
 *   5. Install-wide harness binding (`harnessPool:<harness>`) or legacy harness list
 *
 * Fail-closed invariant: when Rules 1-4 select a pool ID that is missing, deleted,
 * disabled for chat, or unreadable, this NEVER falls through to lower tiers,
 * `harnessPool:<name>`, Default Pool, or ambient/env credentials.
 */

import { getAgentHarness } from "../../agents/agent-harness/store.js";
import { accountUseRefusal } from "../../agents/auth-profiles/account-use-refusal.js";
import {
  billingPhraseOfStoredProfile,
  isPlaceStepOpen,
  readAccountPlace,
} from "../../agents/auth-profiles/routability.js";
import type { AuthProfileStore } from "../../agents/auth-profiles/types.js";
import { harnessProviderOf } from "../../agents/harness-model.js";
import {
  emptyFailClosedPool,
  isChildCoveredByParentOperatorPool,
  resolveInheritedPoolIdForChild,
} from "../../agents/routing/active-pool.js";
import { isPoolFenceSeen, isRoutingStoreAvailable } from "../../agents/routing/pool-fence-seen.js";
import {
  type AccountPool,
  type AgentPoolReadResult,
  DEFAULT_ACCOUNT_POOL_ID,
  readAccountPool,
  readAgentPoolStrict,
} from "../../agents/routing/pools-store.js";
import { normalizePoolRuleRef, resolveSessionPoolChoice } from "../../agents/routing/session-pool-rule.js";
import { phraseCanBill } from "../../canon/billing-phrase.js";
import { harnessDefinitionOf, isEndpointRoutedHarness, isHarnessId } from "../../canon/harnesses/index.js";
import type { PlayerOneConfig } from "../../config/config.js";
import type { SessionPoolAssignedBy } from "../../config/sessions/types.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import {
  DEFAULT_PROJECT_ID,
  type ProjectPoolPolicyReadResult,
  type ProjectPoolReadResult,
  readProjectPoolPolicyStrict,
  readSessionProjectId,
  readSessionProjectIdStrict,
} from "../../projects/pool-read.js";
import { resolveAgentIdFromSessionKey } from "../../routing/session-key.js";
import { loadSessionEntry } from "../session-utils.lookup.js";
import { checkPoolAllowsHarness } from "./allowed-harnesses.js";
import { credentialIdentity } from "./credential-identity.js";
import { readHarnessPoolList, readHarnessPoolRecordStrict } from "./list-store.js";
import type { HarnessFamilyReader, HarnessListedAccount, HarnessPoolRecord } from "./list.js";
import { legacyListOnDefaultSide } from "./other-pools.js";
import { isLegacyHarnessListCustomized, resolveHarnessBoundPool } from "./pool-binding.js";

const log = createSubsystemLogger("gateway/harness-pool");

export type HarnessPoolScope = {
  sessionPoolId?: string;
  sessionPoolAssignedBy?: SessionPoolAssignedBy;
  sessionPoolInheritedFromOperator?: true;
  projectId?: string;
  agentId?: string;
};

export type EffectiveHarnessPoolSource = "session" | "project" | "agent" | "harness" | "legacy";

export type EffectiveHarnessPoolResult =
  | {
      unreadable: true;
      source: Exclude<EffectiveHarnessPoolSource, "legacy">;
      poolId?: string;
    }
  | {
      unreadable: false;
      source: "session" | "project" | "agent" | "harness";
      poolId: string;
      pool: AccountPool;
      record?: HarnessPoolRecord;
      /**
       * The pool store can't be opened, so this empty named pool is not known to be deleted. Only what a screen reads
       * tells the two apart (`overview.ts`); what a session may start or be served on is the same for both.
       */
      storeUnavailable?: true;
    }
  | {
      unreadable: false;
      source: "legacy";
      record?: HarnessPoolRecord;
    };

export type EffectiveHarnessPoolDeps = {
  readPool?: typeof readAccountPool;
  readAgentPoolStrict?: (agentId: string) => AgentPoolReadResult;
  readProjectDefaultPoolStrict?: (projectId: string) => ProjectPoolReadResult;
  readProjectPoolPolicyStrict?: (projectId: string) => ProjectPoolPolicyReadResult;
  readHarnessRecordStrict?: typeof readHarnessPoolRecordStrict;
  readHarnessRecord?: (harness: string) => HarnessPoolRecord | undefined;
  isPoolFenceSeen?: typeof isPoolFenceSeen;
  isRoutingStoreAvailable?: typeof isRoutingStoreAvailable;
};

/**
 * Whether an account in a harness's bound Account Pool has operator consent to bill.
 * Plan/free accounts that cannot bill always pass; billable accounts require either
 * an explicit chat-routable placement (`readAccountPlace` + not awaiting step finish)
 * or a still-valid harness-list `yes` matching the current billing phrase and credential fingerprint.
 */
export function accountConsentedForHarnessPool(params: {
  store: AuthProfileStore;
  profileId: string;
  record: HarnessPoolRecord | undefined;
}): boolean {
  const { store, profileId, record } = params;
  const phrase = billingPhraseOfStoredProfile(store, profileId);
  if (!phraseCanBill(phrase)) {
    return true;
  }
  const chatPlace = readAccountPlace(store, profileId, "chat");
  if (!isPlaceStepOpen(store, profileId) && chatPlace === "routable") {
    return true;
  }
  const entry = record?.accounts.find((item) => item.profileId === profileId);
  if (entry?.yes) {
    const fingerprint = credentialIdentity(store, profileId);
    if (entry.yes.phrase === phrase && entry.yes.fingerprint === fingerprint) {
      return true;
    }
  }
  return false;
}

/** Best-effort read of the harness's own record for legacy billing `yes` entries when an explicit pool applies. */
function bestEffortHarnessRecord(harness: string, deps: EffectiveHarnessPoolDeps): HarnessPoolRecord | undefined {
  try {
    if (deps.readHarnessRecord) {
      return deps.readHarnessRecord(harness);
    }
    const res = (deps.readHarnessRecordStrict ?? readHarnessPoolRecordStrict)(harness);
    return res.status === "present" ? res.record : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Look up a specific pool ID strictly for tier 1/2/3.
 * Never falls through to lower tiers or Default Pool on a missing/unreadable pool (review-956 P1-3).
 */
function resolveExplicitPoolById(params: {
  harness: string;
  poolId: string;
  source: "session" | "project" | "agent";
  store?: AuthProfileStore;
  cfg?: PlayerOneConfig;
  deps: EffectiveHarnessPoolDeps;
}): EffectiveHarnessPoolResult {
  const { harness, poolId, source, deps } = params;
  const readPool = deps.readPool ?? readAccountPool;
  let existing: AccountPool | undefined;
  try {
    existing = readPool(poolId);
  } catch (error) {
    log.warn(
      `evt=harness-pool-binding-unread harness=${harness} source=${source} pool=${poolId} error=${String(error)}`,
    );
    return { unreadable: true, source, poolId };
  }
  const record = bestEffortHarnessRecord(harness, deps);
  if (existing) {
    return { unreadable: false, source, poolId: existing.id, pool: existing, ...(record ? { record } : {}) };
  }
  if (poolId === DEFAULT_ACCOUNT_POOL_ID) {
    const storeAvailable = deps.isRoutingStoreAvailable ? deps.isRoutingStoreAvailable() : isRoutingStoreAvailable();
    if (!storeAvailable && (deps.isPoolFenceSeen ?? isPoolFenceSeen)()) {
      return { unreadable: true, source, poolId };
    }
    // Unseeded Default Pool: delegate to `resolveHarnessBoundPool` with an explicit `"default"` record
    // so it uses the exact same fallbackDefaultPool logic without mutating SQLite.
    const bound = resolveHarnessBoundPool(
      { harness, store: params.store, cfg: params.cfg, migrate: false },
      {
        readRecord: () => ({ ...(record ?? { accounts: [] }), poolId: DEFAULT_ACCOUNT_POOL_ID }),
        readPool,
      },
    );
    return {
      unreadable: false,
      source,
      poolId: bound.poolId,
      pool: bound.pool,
      ...(record ? { record } : {}),
    };
  }
  // Bound non-default pool was deleted, does not exist, or can't be looked up: fail closed with empty non-default pool.
  const storeUnavailable = deps.isRoutingStoreAvailable
    ? !deps.isRoutingStoreAvailable()
    : readPool === readAccountPool && !isRoutingStoreAvailable();
  return {
    unreadable: false,
    source,
    poolId,
    pool: emptyFailClosedPool(poolId),
    ...(record ? { record } : {}),
    ...(storeUnavailable ? { storeUnavailable: true as const } : {}),
  };
}

/** Best-effort read of the agent's own configured harness for Rule 5 settlement (never drifts when switched). */
function agentRowHarnessOf(agentId: string | undefined): string | undefined {
  const trimmed = agentId?.trim();
  if (!trimmed) {
    return undefined;
  }
  try {
    return getAgentHarness(trimmed)?.harness;
  } catch {
    return undefined;
  }
}

/**
 * Resolve the effective Account Pool for a harness request/session via the shared
 * 5-step rule (`resolveSessionPoolChoice`), falling back at Rule 5 to the
 * install-wide harness binding or legacy harness list.
 *
 * A sessionless read (`scope` omitted or empty) skips project lookup so startup
 * and Admin views stay on the install-wide harness binding. Any scope that names
 * a session or an agent with no explicit `projectId` resolves against Default
 * Project, matching ordinary chats.
 */
export function resolveEffectiveHarnessPool(
  params: {
    harness: string;
    /** Harness used to settle Rule 5 when a session runs on another harness; defaults to the agent row's harness or `harness`. */
    poolHarness?: string;
    scope?: HarnessPoolScope;
    store?: AuthProfileStore;
    cfg?: PlayerOneConfig;
  },
  deps: EffectiveHarnessPoolDeps = {},
): EffectiveHarnessPoolResult {
  const { harness, scope, store, cfg } = params;
  const rule5Harness = params.poolHarness?.trim() || agentRowHarnessOf(scope?.agentId) || harness;
  const switchedHarness = rule5Harness.toLowerCase() !== harness.trim().toLowerCase();

  const hasScope = Boolean(scope && (scope.sessionPoolId?.trim() || scope.projectId?.trim() || scope.agentId?.trim()));
  const projectId = scope?.projectId?.trim() || (hasScope ? DEFAULT_PROJECT_ID : undefined);

  const readProjectPolicy = (id: string): ProjectPoolPolicyReadResult => {
    if (deps.readProjectPoolPolicyStrict) {
      return deps.readProjectPoolPolicyStrict(id);
    }
    if (deps.readProjectDefaultPoolStrict) {
      const legacy = deps.readProjectDefaultPoolStrict(id);
      return legacy.status === "present"
        ? { status: "present", defaultPoolId: legacy.poolId }
        : legacy.status === "unavailable"
          ? { status: "unavailable", error: legacy.error }
          : { status: "absent" };
    }
    return readProjectPoolPolicyStrict(id);
  };

  if (hasScope) {
    const choice = resolveSessionPoolChoice(
      {
        ...(scope?.sessionPoolId ? { sessionPoolId: scope.sessionPoolId } : {}),
        ...(scope?.sessionPoolAssignedBy ? { sessionPoolAssignedBy: scope.sessionPoolAssignedBy } : {}),
        ...(scope?.sessionPoolInheritedFromOperator ? { sessionPoolInheritedFromOperator: true as const } : {}),
        ...(scope?.agentId ? { agentId: scope.agentId } : {}),
        ...(projectId ? { projectId } : {}),
      },
      {
        readProjectPoolPolicyStrict: readProjectPolicy,
        readAgentPoolStrict: deps.readAgentPoolStrict ?? readAgentPoolStrict,
        isPoolFenceSeen: deps.isPoolFenceSeen ?? isPoolFenceSeen,
        onPoolIgnored: (event) => {
          log.warn(
            `evt=harness-pool-${event.tier}-pool-outside-project harness=${harness} project=${event.projectId} pool=${event.poolId}${event.assignedBy ? ` assignedBy=${event.assignedBy}` : ""} allowed=${event.allowedPools.join(",")}`,
          );
        },
      },
    );

    if (choice.kind === "unreadable") {
      if (choice.source === "project") {
        log.warn(
          `evt=harness-pool-project-unread harness=${harness} project=${projectId ?? ""}${choice.error ? ` error=${choice.error}` : ""}`,
        );
      } else {
        log.warn(
          `evt=harness-pool-agent-unread harness=${harness} agent=${scope?.agentId?.trim() ?? ""}${choice.error ? ` error=${choice.error}` : ""}`,
        );
      }
      return { unreadable: true, source: choice.source };
    }

    if (choice.kind === "selected") {
      const mappedSource: "session" | "project" | "agent" =
        choice.source === "session_explicit" || choice.source === "session_inherited" ? "session" : choice.source;
      const resolved = resolveExplicitPoolById({
        harness,
        poolId: choice.poolId,
        source: mappedSource,
        store,
        cfg,
        deps,
      });
      // Never carry a legacy per-harness `yes` recorded on a different harness.
      if (switchedHarness && !resolved.unreadable && resolved.source !== "legacy" && resolved.record) {
        const { record: _ignored, ...withoutRecord } = resolved;
        return withoutRecord;
      }
      return resolved;
    }
  }

  // When settled for an ordinary Arc agent (`poolHarness === "arc"`), never fall through to
  // a target harness's Rule 5 binding: settle to Default Pool, matching native Arc turns.
  if (rule5Harness.toLowerCase() === "arc") {
    const fallback = resolveExplicitPoolById({
      harness,
      poolId: DEFAULT_ACCOUNT_POOL_ID,
      source: "agent",
      store,
      cfg,
      deps,
    });
    if (!fallback.unreadable && fallback.source !== "legacy" && fallback.record) {
      const { record: _ignored, ...withoutRecord } = fallback;
      return withoutRecord;
    }
    return fallback;
  }

  // Rule 5: install-wide harness binding (`harnessPool:<harness>`) or legacy harness list,
  // settled from the agent's own configured harness so target choice never changes which pool pays.
  const recordRead = (deps.readHarnessRecordStrict ?? readHarnessPoolRecordStrict)(rule5Harness);
  if (recordRead.status === "unavailable" || recordRead.status === "malformed") {
    log.warn(
      `evt=harness-pool-binding-unread harness=${rule5Harness} status=${recordRead.status}${recordRead.error ? ` error=${recordRead.error}` : ""}`,
    );
    return { unreadable: true, source: "harness" };
  }
  const record = recordRead.status === "present" ? recordRead.record : undefined;
  const carryRecord = switchedHarness ? undefined : record;
  const rawBoundId = record?.poolId?.trim().toLowerCase() || undefined;
  if (rawBoundId) {
    try {
      const bound = resolveHarnessBoundPool(
        { harness: rule5Harness, store, cfg, migrate: false },
        {
          readRecord: () => record,
          ...(deps.readPool ? { readPool: deps.readPool } : {}),
        },
      );
      return {
        unreadable: false,
        source: "harness",
        poolId: bound.poolId,
        pool: bound.pool,
        ...(carryRecord ? { record: carryRecord } : {}),
      };
    } catch (error) {
      log.warn(`evt=harness-pool-binding-unread harness=${rule5Harness} pool=${rawBoundId} error=${String(error)}`);
      return { unreadable: true, source: "harness", poolId: rawBoundId };
    }
  }
  if (isEndpointRoutedHarness(rule5Harness)) {
    const readPool = deps.readPool ?? readAccountPool;
    let defaultPool: AccountPool | undefined;
    try {
      defaultPool = readPool(DEFAULT_ACCOUNT_POOL_ID);
    } catch {
      defaultPool = undefined;
    }
    if (defaultPool && !isLegacyHarnessListCustomized({ harness: rule5Harness, record, store, cfg })) {
      return {
        unreadable: false,
        source: "harness",
        poolId: defaultPool.id,
        pool: defaultPool,
        ...(carryRecord ? { record: carryRecord } : {}),
      };
    }
  }
  return { unreadable: false, source: "legacy", ...(record ? { record } : {}) };
}

/** Derive `HarnessPoolScope` from a session key (and optional explicit overrides). */
export function resolveHarnessScopeForSession(params: {
  sessionKey?: string;
  agentId?: string;
  projectId?: string;
  sessionPoolId?: string;
  sessionPoolAssignedBy?: SessionPoolAssignedBy;
  sessionPoolInheritedFromOperator?: true;
}): HarnessPoolScope | undefined {
  const sessionKey = params.sessionKey?.trim();
  let sessionPoolId = params.sessionPoolId?.trim() || undefined;
  let sessionPoolAssignedBy = params.sessionPoolAssignedBy;
  let sessionPoolInheritedFromOperator = params.sessionPoolInheritedFromOperator;
  let projectId = params.projectId?.trim() || undefined;
  let agentId = params.agentId?.trim() || undefined;

  if (sessionKey) {
    if (!agentId) {
      agentId = resolveAgentIdFromSessionKey(sessionKey);
    }
    if (!sessionPoolId) {
      try {
        const entry = loadSessionEntry(sessionKey).entry;
        if (entry?.poolId?.trim()) {
          sessionPoolId = entry.poolId.trim();
          sessionPoolAssignedBy = entry.poolAssignedBy;
          sessionPoolInheritedFromOperator = entry.poolInheritedFromOperator === true ? true : undefined;
        }
      } catch {
        // Leave unset; session may not be persisted yet at initial route check.
      }
    }
    if (!projectId) {
      projectId = readSessionProjectId(sessionKey);
    }
  }

  if (!sessionPoolId && !projectId && !agentId) {
    return undefined;
  }
  return {
    ...(sessionPoolId ? { sessionPoolId } : {}),
    ...(sessionPoolAssignedBy ? { sessionPoolAssignedBy } : {}),
    ...(sessionPoolInheritedFromOperator ? { sessionPoolInheritedFromOperator: true as const } : {}),
    ...(projectId ? { projectId } : {}),
    ...(agentId ? { agentId } : {}),
  };
}

/**
 * Derive `HarnessPoolScope` for a harness teammate start before the child
 * session exists, mirroring the pool inheritance applied at spawn time
 * (`resolveInheritedPoolIdForChild`) and the server-side operator-covering mark
 * stamped by `sessions.patch`.
 */
export function resolveHarnessScopeForStart(
  params: {
    starterSessionKey: string;
    agentId: string;
    projectId?: string;
  },
  deps: {
    loadSessionEntry?: typeof loadSessionEntry;
  } = {},
): HarnessPoolScope {
  const rawStarterKey = params.starterSessionKey.trim();
  const agentId = params.agentId.trim();
  let canonicalStarterKey = rawStarterKey;
  let starterEntry:
    | {
        poolId?: string;
        poolAssignedBy?: SessionPoolAssignedBy;
        poolInheritedFromOperator?: true;
        poolCoversChildren?: boolean;
      }
    | undefined;
  if (rawStarterKey) {
    const loaded = (deps.loadSessionEntry ?? loadSessionEntry)(rawStarterKey);
    starterEntry = loaded.entry;
    if (loaded.canonicalKey?.trim()) {
      canonicalStarterKey = loaded.canonicalKey.trim();
    }
  }
  const explicitProjectId = params.projectId?.trim() || undefined;
  const starterProjectId =
    (canonicalStarterKey ? readSessionProjectIdStrict(canonicalStarterKey) : undefined) ?? DEFAULT_PROJECT_ID;
  const startProjectId = explicitProjectId ?? starterProjectId;
  const parentAgentId = canonicalStarterKey ? resolveAgentIdFromSessionKey(canonicalStarterKey) : undefined;
  const inheritedPoolId = resolveInheritedPoolIdForChild({
    parentSessionPoolId: starterEntry?.poolId,
    parentSessionPoolAssignedBy: starterEntry?.poolAssignedBy,
    parentSessionPoolInheritedFromOperator: starterEntry?.poolInheritedFromOperator,
    parentSessionPoolCoversChildren: starterEntry?.poolCoversChildren,
    parentAgentId,
    parentProjectId: starterProjectId,
    childProjectId: startProjectId,
  });
  const normalizedInherited = normalizePoolRuleRef(inheritedPoolId);
  const inheritedFromOperator = isChildCoveredByParentOperatorPool({
    poolId: normalizedInherited,
    parentSessionPoolId: starterEntry?.poolId,
    parentSessionPoolAssignedBy: starterEntry?.poolAssignedBy,
    parentSessionPoolInheritedFromOperator: starterEntry?.poolInheritedFromOperator,
    parentSessionPoolCoversChildren: starterEntry?.poolCoversChildren,
    parentProjectId: starterProjectId,
    childProjectId: startProjectId,
  });
  return {
    ...(normalizedInherited
      ? {
          sessionPoolId: normalizedInherited,
          sessionPoolAssignedBy: "inherited" as const,
          ...(inheritedFromOperator ? { sessionPoolInheritedFromOperator: true as const } : {}),
        }
      : {}),
    projectId: startProjectId,
    ...(agentId ? { agentId } : {}),
  };
}

/**
 * Project a resolved `AccountPool` into `HarnessListedAccount[]` for model-list and readiness
 * helpers (`plan-account.ts`, `served-models.ts`, `default-model.ts`). Respects `disabledKinds.chat`,
 * skips machine credentials, and marks unconsented billable accounts `needsOk: true`.
 */
export function listedAccountsFromPool(params: {
  pool: AccountPool;
  harness: string;
  store: AuthProfileStore;
  cfg?: PlayerOneConfig;
  record?: HarnessPoolRecord;
  familyHarnessesOf?: HarnessFamilyReader;
  /** Keep a member that is off in Arc (the page lists it, as off); readiness reads leave it out. */
  keepOffInArc?: boolean;
}): HarnessListedAccount[] {
  const { pool, harness, store, record } = params;
  if (pool.disabledKinds?.chat === true) {
    return [];
  }
  const familyOf: HarnessFamilyReader = params.familyHarnessesOf ?? (() => []);
  const keepsOwnLogin = harnessDefinitionOf(harness)?.login.kind !== "none";
  const seen = new Set<string>();
  const listed: HarnessListedAccount[] = [];
  for (const profileId of pool.accountOrder) {
    if (seen.has(profileId)) {
      continue;
    }
    seen.add(profileId);
    const cred = store.profiles[profileId];
    if (!cred || cred.type === "machine") {
      continue;
    }
    if (!params.keepOffInArc && accountUseRefusal(store, profileId)) {
      continue;
    }
    const phrase = billingPhraseOfStoredProfile(store, profileId);
    const canBill = phraseCanBill(phrase);
    const consented = accountConsentedForHarnessPool({ store, profileId, record });
    const family =
      !canBill &&
      keepsOwnLogin &&
      (harnessProviderOf(harness) === cred.provider || familyOf(cred.provider).includes(harness));
    const entry = record?.accounts.find((item) => item.profileId === profileId);
    listed.push({
      profileId,
      provider: cred.provider,
      phrase,
      canBill,
      family,
      ...(entry?.yes ? { yes: entry.yes } : {}),
      ...(!consented ? { needsOk: true as const } : {}),
      ...(canBill ? { fingerprint: credentialIdentity(store, profileId) } : {}),
    });
  }
  return listed;
}

/**
 * Read the effective `HarnessListedAccount[]` for a harness under `scope` (`session -> project -> agent -> harness`),
 * throwing when the pool/binding store is unreadable so callers fail closed.
 */
export function readEffectiveHarnessListedAccounts(
  params: {
    harness: string;
    poolHarness?: string;
    scope?: HarnessPoolScope;
    store: AuthProfileStore;
    cfg?: PlayerOneConfig;
    familyHarnessesOf?: HarnessFamilyReader;
  },
  deps?: EffectiveHarnessPoolDeps,
): HarnessListedAccount[] {
  const effective = resolveEffectiveHarnessPool(
    {
      harness: params.harness,
      ...(params.poolHarness ? { poolHarness: params.poolHarness } : {}),
      ...(params.scope ? { scope: params.scope } : {}),
      store: params.store,
      ...(params.cfg ? { cfg: params.cfg } : {}),
    },
    deps,
  );
  if (effective.unreadable) {
    throw new Error(
      `Harness pool binding unreadable (harness=${params.harness}, source=${effective.source}${effective.poolId ? `, pool=${effective.poolId}` : ""})`,
    );
  }
  if (isHarnessId(params.harness)) {
    const allowance = checkPoolAllowsHarness(effective, params.harness);
    if (!allowance.ok) {
      if (allowance.code === "pool_harness_not_allowed") {
        return [];
      }
      throw new Error(allowance.error);
    }
  }
  if (effective.source === "legacy") {
    const rule5Harness = agentRowHarnessOf(params.scope?.agentId) || params.harness;
    const switched = rule5Harness.toLowerCase() !== params.harness.trim().toLowerCase();
    // The walk's own bound (`pool.ts`): an account it would never walk is never read as one that routes.
    const bounded = legacyListOnDefaultSide(
      readHarnessPoolList({
        harness: rule5Harness,
        store: params.store,
        ...(params.cfg ? { cfg: params.cfg } : {}),
        ...(params.familyHarnessesOf ? { familyHarnessesOf: params.familyHarnessesOf } : {}),
        record: effective.record ?? null,
      }),
      effective.record,
    );
    return switched
      ? bounded.map((entry) =>
          entry.canBill &&
          !accountConsentedForHarnessPool({ store: params.store, profileId: entry.profileId, record: undefined })
            ? { ...entry, yes: undefined, needsOk: true as const }
            : entry,
        )
      : bounded;
  }
  return listedAccountsFromPool({
    pool: effective.pool,
    harness: params.harness,
    store: params.store,
    ...(params.cfg ? { cfg: params.cfg } : {}),
    ...(effective.record ? { record: effective.record } : {}),
    ...(params.familyHarnessesOf ? { familyHarnessesOf: params.familyHarnessesOf } : {}),
  });
}
