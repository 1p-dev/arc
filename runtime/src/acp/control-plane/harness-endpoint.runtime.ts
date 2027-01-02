// The heavy half of a harness session's endpoint route, loaded on the first harness that routes: it reaches the
// accounts, the routing table, the key store and the seat listener, which no other session needs.
import { formatProviderSwitchedOffRefusal, readOperatorDisabledProviderIds } from "../../agents/model-selection.js";
import { normalizeProviderIdForAuth } from "../../agents/provider-id.js";
import { type HarnessId, isHarnessId } from "../../canon/harnesses/index.js";
import type { PlayerOneConfig } from "../../config/config.js";
import type { HarnessSessionTarget, SessionEntry } from "../../config/sessions/types.js";
import {
  checkBoundHarnessSessionPoolPolicy,
  type PoolHarnessAllowance,
} from "../../gateway/harness-pool/allowed-harnesses.js";
import type { HarnessPoolScope } from "../../gateway/harness-pool/effective-pool.js";
import type { StartAccountSource } from "../../gateway/harness-pool/no-account-text.js";
import { parseAgentSessionKey } from "../../routing/session-key.js";
import { chatStartedBefore, type OwnSignInAccountFacts, type OwnSignInChat } from "./own-sign-in-account.js";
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
  typeof import("../../gateway/harness-pool/sign-in-identity-recheck.js"),
  typeof import("../../gateway/harness-pool/settings-fault.js"),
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
    import("../../gateway/harness-pool/sign-in-identity-recheck.js"),
    import("../../gateway/harness-pool/settings-fault.js"),
  ]).catch((err: unknown) => {
    ownSignInAccountDepsPromise = null;
    throw err;
  });
  return ownSignInAccountDepsPromise;
}

type SessionPoolParams = {
  harness: HarnessId;
  cfg: PlayerOneConfig;
  sessionKey: string;
  entry?: SessionEntry;
  /** The scope of a start whose chat's row does not carry its pool yet; the session's own when left out. */
  poolScope?: HarnessPoolScope;
};

/** The pool that pays for a session on `harness`, and what its row binds it to. */
async function settleSessionPool(params: SessionPoolParams) {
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
  const scope = params.poolScope ?? resolveHarnessScopeForSession({ sessionKey: params.sessionKey });
  const effectivePool = resolveEffectiveHarnessPool({
    harness: params.harness,
    ...(isOrdinaryHarnessSession ? { poolHarness: "arc" } : {}),
    ...(scope ? { scope } : {}),
    cfg: params.cfg,
  });
  // As the pool settled it (`resolveEffectiveHarnessPool`): the agent's own harness, a fresh start's too.
  const agentHarness = scope?.agentId ? getAgentHarness(scope.agentId)?.harness : undefined;
  return { effectivePool, boundTarget, rowHarness, agentHarness };
}

/** Enforce the settled pool's `allowedHarnesses` (and bound sign-in membership for switched sessions) on start and resume. */
export async function checkHarnessSessionPoolAllowed(
  params: Omit<SessionPoolParams, "harness"> & { harness: string },
): Promise<PoolHarnessAllowance> {
  const { harness } = params;
  if (!isHarnessId(harness)) {
    return { ok: true };
  }
  const { effectivePool, boundTarget, rowHarness } = await settleSessionPool({ ...params, harness });
  return checkBoundHarnessSessionPoolPolicy({
    effectivePool,
    harness,
    ...(boundTarget ? { boundTarget } : {}),
    ...(rowHarness ? { rowHarness } : {}),
  });
}

/** What pays for the session: its account pool, or with none set the list of its agent's own harness. */
export async function harnessSessionPayer(
  params: Omit<SessionPoolParams, "harness"> & { harness: string },
): Promise<StartAccountSource | undefined> {
  const { harness } = params;
  if (!isHarnessId(harness)) {
    return undefined;
  }
  const { effectivePool, agentHarness } = await settleSessionPool({ ...params, harness });
  if (effectivePool.unreadable) {
    return undefined;
  }
  return effectivePool.source === "legacy" ? { listOf: agentHarness ?? harness } : { pool: effectivePool.pool.name };
}

/** The refusal when the provider of a harness's own sign-in is switched off on Accounts, else undefined. */
export async function ownSignInProviderOffRefusal(harness: string): Promise<string | undefined> {
  const deps = await loadOwnSignInAccountDeps();
  const provider = deps[7].harnessSignIn(harness)?.provider;
  return provider && readOperatorDisabledProviderIds().has(normalizeProviderIdForAuth(provider))
    ? formatProviderSwitchedOffRefusal(provider)
    : undefined;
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
  /** That computer's node, when the caller holds it: the name is then not looked up. */
  nodeId?: string;
  /** The sign-in's own home on that computer; none for the account's own home. */
  home?: string;
  now: number;
  pinnedModel?: string;
  /** A chat that has run there before (`checkOwnSignInRestart`). */
  chat?: OwnSignInChat;
  /** The sign-in changed since the chat's process started: who it is now is read whatever is stored. */
  signInChanged?: true;
  /** The identity read on the computer; the gateway's bound probe when absent (tests give their own). */
  recheckIdentity?: (target: {
    harness: string;
    machineName: string;
    nodeId: string;
    home?: string;
  }) => Promise<"checked" | "unreachable">;
}): Promise<OwnSignInAccountFacts | undefined> {
  const [
    { readMachine },
    { loadAuthProfileStore },
    { isMachineSignInCredential, sameAccountSignIns, signInNameAmongSeveral },
    { readHarnessQuotaHoldPercent, readHarnessTakenOut },
    { harnessDefinitionOf },
    { MACHINE_SIGN_IN_METADATA, machineSignInProfileId },
    { isOperatorDisableActive, isUsageCooldownActive },
    { harnessSignIn },
    { evaluateMachineQuotaStartHold },
    { recheckBoundSignInIdentity },
    { harnessSettingsFaultWords },
  ] = await loadOwnSignInAccountDeps();
  const signIn = harnessSignIn(params.harness);
  const definition = harnessDefinitionOf(params.harness);
  const machine = params.nodeId
    ? { kind: "sidekick" as const, name: params.machine, nodeId: params.nodeId }
    : readMachine(params.machine);
  if (!signIn || !definition || machine?.kind !== "sidekick") {
    return undefined;
  }
  const profileId = machineSignInProfileId(machine.nodeId, signIn.provider, params.home);
  // A sign-in in a home of its own is named with it, so two on one computer read apart.
  const where = params.home ? `${machine.name} (~/${params.home})` : machine.name;
  const named = {
    profileId,
    accountWords: signIn.accountWords,
    ...(signIn.expiredRefusalPrefix ? { expiredRefusalPrefix: signIn.expiredRefusalPrefix } : {}),
    computerName: where,
  };
  // Before the accounts are read: these refuse whatever that read finds, or when it finds none or fails.
  const takenOut = readHarnessTakenOut(definition.id);
  if (takenOut.fault) {
    return { ...named, settingsFault: harnessSettingsFaultWords(definition.id, takenOut.fault) };
  }
  if (takenOut.ids.has(profileId)) {
    return { ...named, takenOut: true };
  }
  const store = loadAuthProfileStore();
  // The same account signed in elsewhere (the same email a probe saw): its quota and its rest are this one's too.
  const sameAccount = sameAccountSignIns(store, profileId);
  const name = signInNameAmongSeveral(store, profileId);
  const namedSignIn = name ? `"${name}" on ${machine.name}` : undefined;
  const hold = evaluateMachineQuotaStartHold({
    harness: definition.id,
    displayName: definition.displayName,
    nodeId: machine.nodeId,
    ...(params.home ? { home: params.home } : {}),
    computerName: where,
    ...(namedSignIn ? { namedSignIn } : {}),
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
    ...named,
    ...(namedSignIn ? { namedSignIn } : {}),
    ...(hold.held
      ? { quotaHold: { message: hold.message, ...(hold.namedMessage ? { namedMessage: hold.namedMessage } : {}) } }
      : {}),
  };
  let account = store.profiles[profileId];
  const harness = definition.id;
  const readIdentity = async (): Promise<boolean> => {
    const recheck = await (params.recheckIdentity ?? recheckBoundSignInIdentity)({
      harness,
      machineName: machine.name,
      nodeId: machine.nodeId,
      ...(params.home ? { home: params.home } : {}),
    });
    const reread = loadAuthProfileStore().profiles[profileId];
    if (!isMachineSignInCredential(reread)) {
      return false;
    }
    account = reread;
    // A read that began before the sign-in was made again answered for the one before it: the mark is still there.
    return recheck === "checked" && reread.metadata?.[MACHINE_SIGN_IN_METADATA.signInUnreadSince] === undefined;
  };
  if (!isMachineSignInCredential(account)) {
    return params.signInChanged ? { ...facts, signInUnread: true } : facts;
  }
  // A chat under way whose sign-in was made again: the computer says who it is now, or the chat waits.
  const madeAgainAt = Number(account.metadata?.[MACHINE_SIGN_IN_METADATA.signInUnreadSince]);
  if (params.signInChanged || (params.chat && madeAgainAt > 0 && chatStartedBefore(params.chat, madeAgainAt))) {
    if (!(await readIdentity())) {
      return { ...facts, signInUnread: true };
    }
  }
  // Restored here and not yet read: the start reads it itself, once, bounded by the probe's own timeout. A match clears
  // the mark and the start goes on; another account is a drift; no answer refuses, to be tried again.
  // The same for a new chat once the sign-in was made again, where a status read has seen an account before: there the
  // CLI answers one, and it says whether this is still that account.
  let identityRecheckFailed = false;
  const madeAgainUnread =
    account.metadata?.[MACHINE_SIGN_IN_METADATA.signInUnreadSince] !== undefined &&
    account.metadata[MACHINE_SIGN_IN_METADATA.seenEmail] !== undefined;
  if (account.metadata?.[MACHINE_SIGN_IN_METADATA.identityRecheckDue] === "1" || (!params.chat && madeAgainUnread)) {
    const answered = await readIdentity();
    identityRecheckFailed = !answered || account.metadata?.[MACHINE_SIGN_IN_METADATA.identityRecheckDue] === "1";
  }
  const movedAt = Number(account.metadata?.[MACHINE_SIGN_IN_METADATA.accountMovedAt]);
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
      ...(restingUntil !== undefined ? { restingUntil } : {}),
      ...(account.email ? { expectedEmail: account.email } : {}),
      ...(account.metadata?.[MACHINE_SIGN_IN_METADATA.identityDriftAt]
        ? { identityDrift: { seen: account.metadata[MACHINE_SIGN_IN_METADATA.seenEmail] ?? "another account" } }
        : {}),
      ...(identityRecheckFailed ? { identityRecheckFailed: true } : {}),
      ...(movedAt > 0 ? { movedAt } : {}),
    },
  };
}
