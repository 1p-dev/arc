// The heavy half of a harness session's endpoint route, loaded on the first harness that routes: it reaches the
// accounts, the routing table, the key store and the seat listener, which no other session needs.
import { type HarnessId, isHarnessId } from "../../canon/harnesses/index.js";
import type { PlayerOneConfig } from "../../config/config.js";
import type { HarnessSessionTarget, SessionEntry } from "../../config/sessions/types.js";
import {
  checkBoundHarnessSessionPoolPolicy,
  type PoolHarnessAllowance,
} from "../../gateway/harness-pool/allowed-harnesses.js";
import { parseAgentSessionKey } from "../../routing/session-key.js";
import type { OwnSignInAccountFacts } from "./own-sign-in-account.js";
export { harnessPoolRoutingAccount } from "../../gateway/harness-pool/plan-account.js";
export { readHarnessEndpointModels } from "../../gateway/harness-pool/served-models.js";
export {
  endTakenHarnessSessionKey,
  ensureHarnessSessionKey,
  harnessSessionWasRouted,
} from "../../seat-keys/harness-session.js";

type PoolAllowedDeps = readonly [
  typeof import("../../sessions/session-target.js"),
  typeof import("../runtime/session-meta.js"),
  typeof import("../../agents/agent-harness/store.js"),
  typeof import("../../gateway/harness-pool/effective-pool.js"),
];

let poolAllowedDepsPromise: Promise<PoolAllowedDeps> | null = null;

function loadPoolAllowedDeps(): Promise<PoolAllowedDeps> {
  poolAllowedDepsPromise ??= Promise.all([
    import("../../sessions/session-target.js"),
    import("../runtime/session-meta.js"),
    import("../../agents/agent-harness/store.js"),
    import("../../gateway/harness-pool/effective-pool.js"),
  ]).catch((err: unknown) => {
    poolAllowedDepsPromise = null;
    throw err;
  });
  return poolAllowedDepsPromise;
}

type SessionStopDeps = readonly [
  typeof import("../../gateway/session-utils.lookup.js"),
  typeof import("../../sessions/session-stopped.js"),
];

let sessionStopDepsPromise: Promise<SessionStopDeps> | null = null;

function loadSessionStopDeps(): Promise<SessionStopDeps> {
  sessionStopDepsPromise ??= Promise.all([
    import("../../gateway/session-utils.lookup.js"),
    import("../../sessions/session-stopped.js"),
  ]).catch((err: unknown) => {
    sessionStopDepsPromise = null;
    throw err;
  });
  return sessionStopDepsPromise;
}

type OwnSignInAccountDeps = readonly [
  typeof import("../../machines/store.js"),
  typeof import("../../agents/auth-profiles/store.js"),
  typeof import("../../agents/auth-profiles/machine-sign-in-credential.js"),
  typeof import("../../gateway/harness-pool/list-store.js"),
  typeof import("../../canon/harnesses/index.js"),
  typeof import("../../canon/machine-sign-in.js"),
  typeof import("../../canon/availability.js"),
  typeof import("../../agents/harnesses/sign-in.js"),
  typeof import("../../gateway/harness-pool/machine-quota-store.js"),
];

let ownSignInAccountDepsPromise: Promise<OwnSignInAccountDeps> | null = null;

function loadOwnSignInAccountDeps(): Promise<OwnSignInAccountDeps> {
  ownSignInAccountDepsPromise ??= Promise.all([
    import("../../machines/store.js"),
    import("../../agents/auth-profiles/store.js"),
    import("../../agents/auth-profiles/machine-sign-in-credential.js"),
    import("../../gateway/harness-pool/list-store.js"),
    import("../../canon/harnesses/index.js"),
    import("../../canon/machine-sign-in.js"),
    import("../../canon/availability.js"),
    import("../../agents/harnesses/sign-in.js"),
    import("../../gateway/harness-pool/machine-quota-store.js"),
  ]).catch((err: unknown) => {
    ownSignInAccountDepsPromise = null;
    throw err;
  });
  return ownSignInAccountDepsPromise;
}

/** Enforce the settled pool's `allowedHarnesses` (and bound sign-in membership for switched sessions) on start and resume. */
export async function checkHarnessSessionPoolAllowed(params: {
  harness: string;
  cfg: PlayerOneConfig;
  sessionKey: string;
  entry?: SessionEntry;
}): Promise<PoolHarnessAllowance> {
  if (!isHarnessId(params.harness)) {
    return { ok: true };
  }
  const [
    { readSessionTarget },
    { readAcpSessionEntry },
    { getAgentHarness },
    { resolveEffectiveHarnessPool, resolveHarnessScopeForSession },
  ] = await loadPoolAllowedDeps();
  const entry = params.entry ?? readAcpSessionEntry({ sessionKey: params.sessionKey, cfg: params.cfg })?.entry;
  const state = readSessionTarget({ sessionKey: params.sessionKey, entry });
  let boundTarget: HarnessSessionTarget | undefined;
  let rowHarness: HarnessId | undefined;
  let isOrdinaryHarnessSession = false;
  if (state.status === "valid" && state.target.kind === "harness") {
    boundTarget = state.target;
    rowHarness = getAgentHarness(state.target.agentId)?.harness;
    isOrdinaryHarnessSession = rowHarness === undefined && !isHarnessId(state.target.agentId);
  } else if (state.status === "absent") {
    // Fresh start before `sessionTarget` is persisted: an ordinary agent (no `agent_harness` row)
    // must settle its pool under `poolHarness: "arc"`, matching its target decision and later resumes.
    const sessionAgentId = parseAgentSessionKey(params.sessionKey)?.agentId;
    if (sessionAgentId && !isHarnessId(sessionAgentId) && getAgentHarness(sessionAgentId) === undefined) {
      isOrdinaryHarnessSession = true;
    }
  }
  const scope = resolveHarnessScopeForSession({ sessionKey: params.sessionKey });
  const effective = resolveEffectiveHarnessPool({
    harness: params.harness,
    ...(isOrdinaryHarnessSession ? { poolHarness: "arc" } : {}),
    ...(scope ? { scope } : {}),
    cfg: params.cfg,
  });
  return checkBoundHarnessSessionPoolPolicy({
    effectivePool: effective,
    harness: params.harness,
    ...(boundTarget ? { boundTarget } : {}),
    ...(rowHarness ? { rowHarness } : {}),
  });
}

/** The halt standing on a harness session's row, with its lead; none when it is not stopped or will not read. */
export async function harnessSessionStop(sessionKey: string): Promise<{ haltedAt: number; lead?: string } | undefined> {
  const [{ loadSessionEntry }, { sessionStopOf }] = await loadSessionStopDeps();
  try {
    return sessionStopOf(loadSessionEntry(sessionKey).entry);
  } catch {
    return undefined;
  }
}

/**
 * The account Arc keeps for a harness's own sign-in on the computer an agent's row names (`own-sign-in-account.ts`);
 * none when that computer is no paired one, or the harness keeps no such account.
 */
export async function readOwnSignInAccountFacts(params: {
  harness: string;
  machine: string;
  /** The sign-in's own home on that computer; none for the account's own home. */
  home?: string;
  now: number;
  pinnedModel?: string;
}): Promise<OwnSignInAccountFacts | undefined> {
  const [
    { readMachine },
    { loadAuthProfileStore },
    { isMachineSignInCredential, sameAccountSignIns },
    { readHarnessPoolRecord, readHarnessQuotaHoldPercent },
    { harnessDefinitionOf },
    { machineSignInProfileId },
    { isOperatorDisableActive, isUsageCooldownActive },
    { harnessSignIn },
    { evaluateMachineQuotaStartHold },
  ] = await loadOwnSignInAccountDeps();
  const signIn = harnessSignIn(params.harness);
  const definition = harnessDefinitionOf(params.harness);
  const machine = readMachine(params.machine);
  if (!signIn || !definition || machine?.kind !== "sidekick") {
    return undefined;
  }
  const profileId = machineSignInProfileId(machine.nodeId, signIn.provider, params.home);
  // A sign-in in a home of its own is named with it, so two on one computer read apart.
  const where = params.home ? `${machine.name} (~/${params.home})` : machine.name;
  const store = loadAuthProfileStore();
  // The same account signed in elsewhere (the same email a probe saw): its quota and its rest are this one's too.
  const sameAccount = sameAccountSignIns(store, profileId);
  const hold = evaluateMachineQuotaStartHold({
    harness: definition.id,
    displayName: definition.displayName,
    nodeId: machine.nodeId,
    ...(params.home ? { home: params.home } : {}),
    computerName: where,
    ...(params.pinnedModel ? { pinnedModel: params.pinnedModel } : {}),
    thresholdPercent: readHarnessQuotaHoldPercent(definition.id),
    now: params.now,
    ...(signIn.quotaGroupForModel ? { selectGroup: signIn.quotaGroupForModel } : {}),
    ...(sameAccount.length > 0
      ? {
          sharedWith: sameAccount.map(({ account: other }) => ({
            nodeId: other.nodeId,
            ...(other.home ? { home: other.home } : {}),
          })),
        }
      : {}),
  });
  const facts: OwnSignInAccountFacts = {
    profileId,
    accountWords: signIn.accountWords,
    ...(signIn.expiredRefusalPrefix ? { expiredRefusalPrefix: signIn.expiredRefusalPrefix } : {}),
    setupSkill: definition.setupSkill,
    computerName: where,
    ...(hold.held ? { quotaHold: { message: hold.message } } : {}),
  };
  const account = store.profiles[profileId];
  if (!isMachineSignInCredential(account)) {
    return facts;
  }
  const harness = definition.id;
  // Resting until the latest rest of this sign-in or any other of the same account.
  let restingUntil: number | undefined;
  for (const id of [profileId, ...sameAccount.map((other) => other.profileId)]) {
    const stats = store.usageStats?.[id];
    if (isUsageCooldownActive(stats, params.now) && typeof stats?.usageCooldownUntil === "number") {
      restingUntil = Math.max(restingUntil ?? 0, stats.usageCooldownUntil);
    }
  }
  return {
    ...facts,
    account: {
      status: account.status,
      parked: isOperatorDisableActive(store.operatorDisabled?.[profileId], params.now),
      removed: readHarnessPoolRecord(harness)?.out?.includes(profileId) === true,
      ...(restingUntil !== undefined ? { restingUntil } : {}),
    },
  };
}
