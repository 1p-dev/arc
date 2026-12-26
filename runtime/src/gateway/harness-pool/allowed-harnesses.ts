/**
 * Fail-closed checks of a settled Account Pool's `allowedHarnesses` and
 * `harnessSignInRefs` policies, shared by start-time target selection and live
 * pool/resume enforcement without circular imports.
 */

import { isRoutingStoreAvailable } from "../../agents/routing/pool-fence-seen.js";
import {
  DEFAULT_ACCOUNT_POOL_ID,
  listAccountPools,
  readAccountPool,
  readAgentPoolStrict,
  resolvePoolAllowedHarnessesPolicy,
} from "../../agents/routing/pools-store.js";
import { effectiveAllowedPoolsForProject, normalizePoolRuleRef } from "../../agents/routing/session-pool-rule.js";
import { HARNESS_POOLS_UNREADABLE_REFUSAL } from "../../canon/account-pools-unreadable.js";
import type { ChainEntryHarness } from "../../canon/chain-entry.js";
import {
  harnessDefinition,
  type HarnessId,
  isMachineSignedInHarness,
  ownSignInProviderOf,
} from "../../canon/harnesses/index.js";
import { POOL_HARNESS_NOT_ALLOWED_FIX, poolHarnessNotAllowed } from "../../canon/harnesses/pool-not-allowed.js";
import { machineSignInProfileId, machineSignInTargetOfProfile } from "../../canon/machine-sign-in.js";
import type { HarnessSessionTarget } from "../../config/sessions/types.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import type { MachineRecord } from "../../machines/types.js";
import {
  type AgentProjectIdsReadResult,
  DEFAULT_PROJECT_ID,
  type ProjectPoolPolicyReadResult,
  readAgentProjectIdsStrict,
  readProjectPoolPolicyStrict,
  readSessionProjectId,
} from "../../projects/pool-read.js";
import type { EffectiveHarnessPoolResult } from "./effective-pool.js";
import { type HarnessSettingsFaultWords, harnessSettingsFaultWords } from "./settings-fault.js";

const log = createSubsystemLogger("gateway/harness-pool");

type PoolAllowanceDenyCode =
  | "pool_unreadable"
  | "pool_allowed_harnesses_invalid"
  | "pool_harness_not_allowed"
  | "pool_sign_in_refs_unreadable"
  | "pool_sign_in_revoked";
export type PoolHarnessAllowance =
  | { ok: true }
  | {
      ok: false;
      code: PoolAllowanceDenyCode;
      error: string;
      /** How to lift it, where `error` doesn't say: added where the reason is shown and nothing is being started. */
      fix?: string;
      /** The parts of `error`, for a caller with a sentence of its own, when a harness's stored settings can't be read. */
      settingsFault?: HarnessSettingsFaultWords;
    };

type PoolSignInDenyCode =
  | "pool_unreadable"
  | "pool_sign_in_refs_unreadable"
  | "pool_sign_in_not_listed"
  | "pool_sign_in_computer_missing"
  | "pool_sign_in_not_signed_in"
  | "pool_sign_in_parked"
  | "pool_sign_in_agent_use_off"
  | "pool_sign_in_none_usable"
  | "pool_sign_in_resting"
  | "pool_sign_in_revoked"
  | "harness_settings_unreadable";
/** Why a listed sign-in can't be used at all: the next one in the pool's list is tried. */
export type PoolMachineSignInSkipReason =
  | "computer_missing"
  | "offline"
  | "parked"
  | "removed"
  | "signed_out"
  | "identity_changed"
  | "agent_use_off";
/**
 * `skip`: try the next sign-in in the list. `wait`: this sign-in is the one to use, but it is at its limit or held for
 * quota. A wait ends the search: a new chat never moves to another account because of a limit. `stop`: whether it was
 * taken out of the harness's list can't be told. That ends the search too, since the same goes for every other one.
 */
export type PoolMachineSignInCandidateVerdict =
  | { kind: "usable" }
  | { kind: "skip"; reason: PoolMachineSignInSkipReason }
  /** `detail` is plain words without computer, home or raw ids. */
  | { kind: "wait"; detail: string }
  | { kind: "stop"; words: HarnessSettingsFaultWords };
export type PoolMachineSignInCandidateCheck = (candidate: {
  profileId: string;
  machine: { name: string; nodeId: string };
  home?: string;
}) => PoolMachineSignInCandidateVerdict;
export type PoolMachineSignInResolution =
  | { ok: true; profileId: string; home?: string; passedOverNote?: string }
  | { ok: false; code: PoolSignInDenyCode; error: string };
export type PoolAnyMachineSignInResolution =
  | { ok: true; profileId: string; machine: { name: string; nodeId: string }; home?: string; passedOverNote?: string }
  | { ok: false; code: PoolSignInDenyCode; error: string };

type SkippedCandidate = {
  label: string;
  reason: PoolMachineSignInSkipReason;
};

function signInDisplayLabel(machineName: string | undefined, home: string | undefined): string {
  const host = machineName ?? "an unknown computer";
  return home ? `${host} (~/${home})` : `${host} (default home)`;
}

function signInSkipWords(reason: PoolMachineSignInSkipReason): string {
  switch (reason) {
    case "computer_missing":
      return "computer is no longer paired";
    case "offline":
      return "computer is offline";
    case "parked":
      return "turned off on Accounts & Pools";
    case "removed":
      return "removed from the harness's account list";
    case "signed_out":
      return "not signed in";
    case "identity_changed":
      return "signed-in account changed and needs the operator's confirmation";
    case "agent_use_off":
      return "agents not allowed";
  }
}

/** Which sign-in a start took, and why not an earlier one in the list. Nothing when it took the first. */
function passedOverNoteOf(params: {
  poolName: string;
  harnessLabel: string;
  taken: string;
  skipped: readonly SkippedCandidate[];
  hideLocations: boolean;
}): { passedOverNote?: string } {
  const { poolName, harnessLabel, taken, skipped, hideLocations } = params;
  if (skipped.length === 0) {
    return {};
  }
  const why = skipped
    .map((entry, index) => `${hideLocations ? `number ${index + 1}` : entry.label}: ${signInSkipWords(entry.reason)}`)
    .join("; ");
  const which = hideLocations ? `sign-in number ${skipped.length + 1}` : `the sign-in on ${taken}`;
  return {
    passedOverNote: `${harnessLabel} runs on ${which} in account pool "${poolName}", because ${skipped.length === 1 ? "the one" : "those"} listed before it can't be used now (${why}).`,
  };
}

/** The first sign-in that could run is at its limit: say so and stop, never move on to another account. */
function buildWaitRefusal(params: {
  poolId: string;
  harness: HarnessId;
  harnessLabel: string;
  where: string;
  detail: string;
}): { ok: false; code: PoolSignInDenyCode; error: string } {
  const { poolId, harness, harnessLabel, where, detail } = params;
  log.info(`evt=pool-sign-in-waiting pool=${poolId} harness=${harness}`);
  return {
    ok: false,
    code: "pool_sign_in_resting",
    error: `${harnessLabel}'s sign-in on ${where} is waiting: ${detail}. Nothing was started.`,
  };
}

/** The refusal of a sign-in while its harness's stored settings can't be read. */
export function harnessSettingsRefusal(words: HarnessSettingsFaultWords): {
  ok: false;
  code: PoolSignInDenyCode;
  error: string;
} {
  return {
    ok: false,
    code: "harness_settings_unreadable",
    error: `${words.why}, so Arc can't tell which sign-ins were taken out of its account list. ${words.fix} Nothing was started.`,
  };
}

/** Why no pool could be settled: a harness's stored settings, when they are what can't be read. */
function poolUnreadableRefusal(effectivePool: Extract<EffectiveHarnessPoolResult, { unreadable: true }>): {
  ok: false;
  code: "pool_unreadable";
  error: string;
  settingsFault?: HarnessSettingsFaultWords;
} {
  const { settings } = effectivePool;
  if (!settings) {
    return {
      ok: false,
      code: "pool_unreadable",
      error: HARNESS_POOLS_UNREADABLE_REFUSAL,
    };
  }
  const settingsFault = harnessSettingsFaultWords(settings.harness, settings.fault);
  return {
    ok: false,
    code: "pool_unreadable",
    error: `${settingsFault.why}. ${settingsFault.fix} Nothing was started.`,
    settingsFault,
  };
}

function buildNoUsableSignInRefusal(params: {
  poolId: string;
  poolName: string;
  harness: HarnessId;
  harnessLabel: string;
  skipped: readonly SkippedCandidate[];
  /** An agent, an outside or a sandboxed caller: no computer or home names. */
  hideLocations: boolean;
}): { ok: false; code: PoolSignInDenyCode; error: string } {
  const { poolId, poolName, harness, harnessLabel, skipped, hideLocations } = params;
  const reasons = new Set(skipped.map((entry) => entry.reason));
  if (reasons.size === 1) {
    const [onlyReason] = reasons;
    if (onlyReason === "computer_missing") {
      log.warn(`evt=pool-sign-in-computer-missing pool=${poolId} harness=${harness} count=${skipped.length}`);
      return {
        ok: false,
        code: "pool_sign_in_computer_missing",
        error: hideLocations
          ? `Account pool "${poolName}" has no paired computer available for ${harnessLabel}. Ask the operator to update the pool's sign-ins on Accounts & Pools. Nothing was started.`
          : `Account pool "${poolName}" lists ${skipped.length === 1 ? `a ${harnessLabel} sign-in whose paired computer is` : `${harnessLabel} sign-ins whose paired computers are`} no longer available. Update the pool's sign-ins first. Nothing was started.`,
      };
    }
    if (onlyReason === "parked") {
      log.info(`evt=pool-sign-in-parked pool=${poolId} harness=${harness} count=${skipped.length}`);
      if (hideLocations) {
        return {
          ok: false,
          code: "pool_sign_in_parked",
          error: `No ${harnessLabel} sign-in in account pool "${poolName}" is turned on for use right now. Ask the operator to turn on one of them on Accounts & Pools. Nothing was started.`,
        };
      }
      if (skipped.length === 1) {
        return {
          ok: false,
          code: "pool_sign_in_parked",
          error: `${harnessLabel}'s sign-in on ${skipped[0].label} in account pool "${poolName}" is turned off on Accounts & Pools. Turn it back on there to use it. Nothing was started.`,
        };
      }
      return {
        ok: false,
        code: "pool_sign_in_parked",
        error: `All ${harnessLabel} sign-ins in account pool "${poolName}" (${skipped.map((s) => s.label).join(", ")}) are turned off on Accounts & Pools. Nothing was started.`,
      };
    }
    if (onlyReason === "agent_use_off") {
      log.info(`evt=pool-sign-in-agent-use-off pool=${poolId} harness=${harness} count=${skipped.length}`);
      if (hideLocations) {
        return {
          ok: false,
          code: "pool_sign_in_agent_use_off",
          error: `No ${harnessLabel} sign-in in account pool "${poolName}" allows agents to use it. Ask the operator to allow agents on a sign-in on Accounts & Pools. Nothing was started.`,
        };
      }
      if (skipped.length === 1) {
        return {
          ok: false,
          code: "pool_sign_in_agent_use_off",
          error: `${harnessLabel}'s sign-in on ${skipped[0].label} does not allow agents to use it. Nothing was started.`,
        };
      }
      return {
        ok: false,
        code: "pool_sign_in_agent_use_off",
        error: `None of ${harnessLabel}'s sign-ins in account pool "${poolName}" (${skipped.map((s) => s.label).join(", ")}) allows agents to use it. Nothing was started.`,
      };
    }
  }
  if (reasons.size === 1 && reasons.has("signed_out")) {
    log.info(`evt=pool-sign-in-not-signed-in pool=${poolId} harness=${harness} count=${skipped.length}`);
    if (hideLocations) {
      return {
        ok: false,
        code: "pool_sign_in_not_signed_in",
        error: `No ${harnessLabel} sign-in in account pool "${poolName}" is signed in. Ask the operator to sign one in on Accounts & Pools. Nothing was started.`,
      };
    }
    if (skipped.length === 1) {
      return {
        ok: false,
        code: "pool_sign_in_not_signed_in",
        error: `${harnessLabel}'s sign-in on ${skipped[0].label} in account pool "${poolName}" is not signed in. Nothing was started.`,
      };
    }
    return {
      ok: false,
      code: "pool_sign_in_not_signed_in",
      error: `None of ${harnessLabel}'s sign-ins in account pool "${poolName}" (${skipped.map((s) => s.label).join(", ")}) is signed in. Nothing was started.`,
    };
  }
  log.info(`evt=pool-sign-in-none-usable pool=${poolId} harness=${harness} count=${skipped.length}`);
  if (hideLocations) {
    return {
      ok: false,
      code: "pool_sign_in_none_usable",
      error: `No usable ${harnessLabel} sign-in is available in account pool "${poolName}" (${[...reasons].map(signInSkipWords).join("; ")}). Ask the operator to check the pool's sign-ins and agent-use settings on Accounts & Pools. Nothing was started.`,
    };
  }
  const detail = skipped.map((entry) => `${entry.label}: ${signInSkipWords(entry.reason)}`).join("; ");
  return {
    ok: false,
    code: "pool_sign_in_none_usable",
    error: `No usable ${harnessLabel} sign-in in account pool "${poolName}" (${detail}). Nothing was started.`,
  };
}

export function checkPoolAllowsHarness(
  effectivePool: EffectiveHarnessPoolResult,
  harness: ChainEntryHarness,
): PoolHarnessAllowance {
  if (effectivePool.unreadable) {
    return poolUnreadableRefusal(effectivePool);
  }
  if (effectivePool.source === "legacy") {
    return { ok: true };
  }
  const policy = resolvePoolAllowedHarnessesPolicy(effectivePool.pool);
  if (policy.mode === "invalid") {
    log.warn(`evt=pool-allowed-harnesses-invalid pool=${effectivePool.pool.id} reason=${policy.reason}`);
    return {
      ok: false,
      code: "pool_allowed_harnesses_invalid",
      error: `Account pool "${effectivePool.pool.name}" has an invalid allowed harnesses setting. Nothing was started.`,
    };
  }
  if (policy.mode === "restricted" && !policy.harnesses.includes(harness)) {
    return {
      ok: false,
      code: "pool_harness_not_allowed",
      error: `${poolHarnessNotAllowed(effectivePool.pool.name, harness, policy.harnesses)} Nothing was started.`,
      fix: POOL_HARNESS_NOT_ALLOWED_FIX,
    };
  }
  return { ok: true };
}

export type ScopedLegacyMachineSignInDeps = {
  readAgentProjectIdsStrict?: (agentId: string) => AgentProjectIdsReadResult;
  readProjectPoolPolicyStrict?: (projectId: string) => ProjectPoolPolicyReadResult;
  readAgentPoolStrict?: typeof readAgentPoolStrict;
  readAccountPool?: typeof readAccountPool;
  listAccountPools?: typeof listAccountPools;
};

/**
 * The pool that judges an agent's own fixed sign-in. When no chat, agent or project pool applies, the harness's
 * account list (`source: "legacy"`) says nothing about machine sign-ins, so Default Pool's list decides.
 * Only for the agent's own harness: a switched session keeps the pool it settled on.
 */
export function poolForOwnFixedSignIn(
  effectivePool: EffectiveHarnessPoolResult,
  deps: Pick<ScopedLegacyMachineSignInDeps, "readAccountPool"> = {},
): EffectiveHarnessPoolResult {
  if (effectivePool.unreadable || effectivePool.source !== "legacy") {
    return effectivePool;
  }
  try {
    const pool = (deps.readAccountPool ?? readAccountPool)(DEFAULT_ACCOUNT_POOL_ID);
    if (pool) {
      return { unreadable: false, source: "harness", poolId: pool.id, pool };
    }
    // No row is "not seeded yet" only while the store can be trusted, not after it was recreated empty.
    return isRoutingStoreAvailable()
      ? effectivePool
      : { unreadable: true, source: "harness", poolId: DEFAULT_ACCOUNT_POOL_ID };
  } catch (error) {
    log.warn(`evt=own-sign-in-default-pool-unread error=${String(error)}`);
    return { unreadable: true, source: "harness", poolId: DEFAULT_ACCOUNT_POOL_ID };
  }
}

/**
 * Scoped legacy access for an existing unswitched machine-signed-in agent:
 * holds ONLY when ALL are true:
 * 1. The settled pool exists and has never explicitly listed `harnessSignInRefs` (`undefined`/NULL, not `[]` or corrupt).
 * 2. The session runs inside one of the agent's own projects AND the settled pool belongs to that project.
 * 3. The agent's sign-in is not explicitly listed in any pool the session's project allows (an explicit
 *    assignment anywhere in the project takes precedence over unconfigured-pool default access).
 * Any explicit `harnessSignInRefs` list (including `[]`), corrupt refs, explicit assignment in another
 * project-allowed pool, another project, or another project's pool enforces strict membership (fail-closed).
 */
export function isScopedLegacyMachineSignInAllowed(
  params: {
    effectivePool: EffectiveHarnessPoolResult;
    agentId: string;
    sessionProjectId?: string;
    signInProfileId?: string;
  },
  deps: ScopedLegacyMachineSignInDeps = {},
): boolean {
  const { effectivePool, agentId, signInProfileId } = params;
  if (effectivePool.unreadable) {
    return false;
  }
  if (effectivePool.source !== "legacy") {
    if (effectivePool.poolMissing || effectivePool.pool.harnessSignInRefsError) {
      return false;
    }
    if (effectivePool.pool.harnessSignInRefs !== undefined) {
      return false;
    }
  }
  const projectRead = (deps.readAgentProjectIdsStrict ?? readAgentProjectIdsStrict)(agentId);
  if (projectRead.status === "unavailable") {
    log.warn(`evt=legacy-sign-in-projects-unread agent=${agentId} error=${projectRead.error ?? "unavailable"}`);
    return false;
  }
  const ownProjectIds = projectRead.projectIds.length > 0 ? projectRead.projectIds : [DEFAULT_PROJECT_ID];
  const targetProjectId = params.sessionProjectId?.trim() || DEFAULT_PROJECT_ID;
  if (!ownProjectIds.includes(targetProjectId)) {
    return false;
  }
  const policy = (deps.readProjectPoolPolicyStrict ?? readProjectPoolPolicyStrict)(targetProjectId);
  if (policy.status === "unavailable") {
    log.warn(
      `evt=legacy-sign-in-project-policy-unread agent=${agentId} project=${targetProjectId} error=${policy.error ?? "unavailable"}`,
    );
    return false;
  }
  const projectHasPoolSettings =
    policy.status === "present" && (Boolean(policy.defaultPoolId?.trim()) || (policy.allowedPools?.length ?? 0) > 0);
  const allowedProjectPools = projectHasPoolSettings ? effectiveAllowedPoolsForProject(policy) : undefined;

  if (effectivePool.source !== "legacy") {
    const settledId = normalizePoolRuleRef(effectivePool.poolId) ?? effectivePool.poolId;
    if (allowedProjectPools) {
      if (!allowedProjectPools.includes(settledId)) {
        return false;
      }
    } else if (effectivePool.source === "session" && settledId !== DEFAULT_ACCOUNT_POOL_ID) {
      const agentPoolRead = (deps.readAgentPoolStrict ?? readAgentPoolStrict)(agentId);
      if (agentPoolRead.status !== "present") {
        return false;
      }
      if ((normalizePoolRuleRef(agentPoolRead.poolId) ?? agentPoolRead.poolId) !== settledId) {
        return false;
      }
    }
  }

  // An explicit sign-in assignment in any pool the session's project allows takes precedence over unconfigured-pool default access.
  if (signInProfileId) {
    try {
      const candidatePools = allowedProjectPools
        ? allowedProjectPools
            .map((poolId) => (deps.readAccountPool ?? readAccountPool)(poolId))
            .filter((pool): pool is NonNullable<typeof pool> => pool !== undefined)
        : (deps.listAccountPools ?? listAccountPools)();
      if (candidatePools.some((pool) => pool.harnessSignInRefs?.includes(signInProfileId))) {
        return false;
      }
    } catch (error) {
      log.warn(
        `evt=legacy-sign-in-project-pools-unread agent=${agentId} project=${targetProjectId} error=${String(error)}`,
      );
      return false;
    }
  }

  return true;
}

/**
 * Resolve or verify a machine sign-in in `pool.harnessSignInRefs` on `machine`,
 * omitting raw node and profile ids from refusals. When nothing names a sign-in, takes the
 * first usable entry in the pool's own list order; an agent's `explicitHome`
 * or an existing session's `boundProfileId` always stays pinned to that exact
 * sign-in inside the settled pool.
 */
export function resolvePoolMachineSignInForComputer(params: {
  effectivePool: EffectiveHarnessPoolResult;
  harness: HarnessId;
  machine: { name: string; nodeId: string };
  explicitHome?: string | null;
  /** When true, require the exact `(machine, explicitHome ?? default)` ref rather than matching another named home on the computer. */
  matchExactHome?: boolean;
  boundProfileId?: string;
  checkCandidate?: PoolMachineSignInCandidateCheck;
  /** An agent asks for this start: refusals about the sign-ins themselves name no computer or home. */
  forAgent?: boolean;
  /** When true (outside/sandboxed callers), omit computer and home names from refusal wording. */
  redactLocations?: boolean;
}): PoolMachineSignInResolution {
  const {
    effectivePool,
    harness,
    machine,
    explicitHome,
    matchExactHome,
    boundProfileId,
    checkCandidate,
    forAgent,
    redactLocations,
  } = params;
  const label = harnessDefinition(harness).displayName;
  const provider = ownSignInProviderOf(harness);
  const deny = (code: PoolSignInDenyCode, error: string): PoolMachineSignInResolution => ({ ok: false, code, error });
  if (!provider) {
    return deny("pool_sign_in_not_listed", `${label} has no machine sign-in provider configured. Nothing was started.`);
  }
  if (effectivePool.unreadable) {
    const { code, error } = poolUnreadableRefusal(effectivePool);
    return deny(code, error);
  }
  const whereText = redactLocations ? "on this computer" : `on ${machine.name}`;
  if (effectivePool.source === "legacy") {
    return boundProfileId
      ? deny(
          "pool_sign_in_revoked",
          `This chat's account pool no longer holds its ${label} sign-in ${whereText}. Start a new chat.`,
        )
      : deny(
          "pool_sign_in_not_listed",
          `No account pool holds a ${label} sign-in ${whereText}. Add one to the pool first. Nothing was started.`,
        );
  }
  const { pool } = effectivePool;
  if (pool.harnessSignInRefsError) {
    log.warn(`evt=pool-sign-in-refs-unreadable pool=${pool.id} error=${pool.harnessSignInRefsError}`);
    return deny(
      "pool_sign_in_refs_unreadable",
      `Account pool "${pool.name}" has an unreadable harness sign-in list. Nothing was started.`,
    );
  }
  const refs = pool.harnessSignInRefs ?? [];
  const hideLocations = forAgent === true || redactLocations === true;
  const refuseWaiting = (home: string | undefined, detail: string) =>
    buildWaitRefusal({
      poolId: pool.id,
      harness,
      harnessLabel: label,
      where: hideLocations ? "this computer" : signInDisplayLabel(machine.name, home),
      detail,
    });
  const refuseUnusable = (skipped: readonly SkippedCandidate[]) =>
    buildNoUsableSignInRefusal({
      poolId: pool.id,
      poolName: pool.name,
      harness,
      harnessLabel: label,
      skipped,
      hideLocations,
    });
  const checkPinned = (wanted: string, home: string | undefined, revoked: boolean): PoolMachineSignInResolution => {
    if (!refs.includes(wanted)) {
      log.info(
        `evt=pool-sign-in-${revoked ? "revoked" : "not-listed"} pool=${pool.id} node=${machine.nodeId} profile=${wanted}`,
      );
      const whereWithHome = redactLocations
        ? "a sign-in on this computer"
        : `${label}'s sign-in on ${machine.name}${home ? ` (~/${home})` : ""}`;
      return revoked
        ? deny(
            "pool_sign_in_revoked",
            `Account pool "${pool.name}" no longer holds this chat's ${label} sign-in ${whereText}. Start a new chat.`,
          )
        : deny(
            "pool_sign_in_not_listed",
            `Account pool "${pool.name}" does not include ${whereWithHome}. Add it to the pool first. Nothing was started.`,
          );
    }
    if (!revoked) {
      const verdict = checkCandidate?.({ profileId: wanted, machine, ...(home ? { home } : {}) });
      if (verdict?.kind === "stop") {
        return harnessSettingsRefusal(verdict.words);
      }
      if (verdict?.kind === "wait") {
        return refuseWaiting(home, verdict.detail);
      }
      if (verdict?.kind === "skip") {
        return refuseUnusable([{ label: signInDisplayLabel(machine.name, home), reason: verdict.reason }]);
      }
      log.info(
        `evt=pool-sign-in-selected pool=${pool.id} harness=${harness} machine=${machine.name} node=${machine.nodeId} home=${home ?? "default"} profile=${wanted} explicit=true`,
      );
    }
    return { ok: true, profileId: wanted, ...(home ? { home } : {}) };
  };
  if (boundProfileId) {
    return checkPinned(boundProfileId, machineSignInTargetOfProfile(boundProfileId, provider)?.home, true);
  }
  const trimmedHome = explicitHome?.trim() || undefined;
  if (trimmedHome) {
    return checkPinned(machineSignInProfileId(machine.nodeId, provider, trimmedHome), trimmedHome, false);
  }
  if (matchExactHome) {
    return checkPinned(machineSignInProfileId(machine.nodeId, provider), undefined, false);
  }
  const matches = [...new Set(refs)].flatMap((ref) => {
    const parsed = machineSignInTargetOfProfile(ref, provider);
    return parsed?.nodeId === machine.nodeId ? [{ profileId: ref, ...(parsed.home ? { home: parsed.home } : {}) }] : [];
  });
  if (matches.length === 0) {
    log.info(`evt=pool-sign-in-not-listed pool=${pool.id} node=${machine.nodeId} count=0`);
    return deny(
      "pool_sign_in_not_listed",
      `Account pool "${pool.name}" does not include a ${label} sign-in ${whereText}. Add one to the pool first. Nothing was started.`,
    );
  }
  const skipped: SkippedCandidate[] = [];
  for (const candidate of matches) {
    const verdict = checkCandidate?.({ ...candidate, machine });
    if (verdict?.kind === "stop") {
      return harnessSettingsRefusal(verdict.words);
    }
    if (verdict?.kind === "wait") {
      return refuseWaiting(candidate.home, verdict.detail);
    }
    if (verdict?.kind === "skip") {
      skipped.push({ label: signInDisplayLabel(machine.name, candidate.home), reason: verdict.reason });
      continue;
    }
    log.info(
      `evt=pool-sign-in-selected pool=${pool.id} harness=${harness} machine=${machine.name} node=${machine.nodeId} home=${candidate.home ?? "default"} profile=${candidate.profileId}`,
    );
    return {
      ok: true,
      ...candidate,
      ...passedOverNoteOf({
        poolName: pool.name,
        harnessLabel: label,
        taken: signInDisplayLabel(machine.name, candidate.home),
        skipped,
        hideLocations,
      }),
    };
  }
  return refuseUnusable(skipped);
}

/**
 * Resolve the first usable machine sign-in from `pool.harnessSignInRefs` in
 * pool list order across paired computers (used when an ordinary agent has no
 * configured computer of its own). A sign-in that can't be used is passed over;
 * one that is at its limit or held for quota is waited for, never
 * swapped for another account. Omits raw node and profile ids from
 * user-facing refusal strings.
 */
export function resolvePoolMachineSignInForPool(params: {
  effectivePool: EffectiveHarnessPoolResult;
  harness: HarnessId;
  machines: readonly MachineRecord[];
  checkCandidate?: PoolMachineSignInCandidateCheck;
  /** An agent asks for this start: refusals about the sign-ins themselves name no computer or home. */
  forAgent?: boolean;
  /** When true (outside/sandboxed callers), omit computer and home names from refusal wording. */
  redactLocations?: boolean;
}): PoolAnyMachineSignInResolution {
  const { effectivePool, harness, machines, checkCandidate, forAgent, redactLocations } = params;
  const hideLocations = forAgent === true || redactLocations === true;
  const label = harnessDefinition(harness).displayName;
  const provider = ownSignInProviderOf(harness);
  const deny = (code: PoolSignInDenyCode, error: string): PoolAnyMachineSignInResolution => ({
    ok: false,
    code,
    error,
  });
  if (!provider) {
    return deny("pool_sign_in_not_listed", `${label} has no machine sign-in provider configured. Nothing was started.`);
  }
  if (effectivePool.unreadable) {
    const { code, error } = poolUnreadableRefusal(effectivePool);
    return deny(code, error);
  }
  if (effectivePool.source === "legacy") {
    return deny(
      "pool_sign_in_not_listed",
      `No account pool holds a ${label} sign-in. Add one to the pool first. Nothing was started.`,
    );
  }
  const { pool } = effectivePool;
  if (pool.harnessSignInRefsError) {
    log.warn(`evt=pool-sign-in-refs-unreadable pool=${pool.id} error=${pool.harnessSignInRefsError}`);
    return deny(
      "pool_sign_in_refs_unreadable",
      `Account pool "${pool.name}" has an unreadable harness sign-in list. Nothing was started.`,
    );
  }
  const byNodeId = new Map<string, { name: string; nodeId: string }>();
  for (const m of machines) {
    if (m.kind === "sidekick") {
      byNodeId.set(m.nodeId, { name: m.name, nodeId: m.nodeId });
    }
  }
  const matches = [...new Set(pool.harnessSignInRefs ?? [])].flatMap((ref) => {
    const parsed = machineSignInTargetOfProfile(ref, provider);
    return parsed ? [{ profileId: ref, nodeId: parsed.nodeId, ...(parsed.home ? { home: parsed.home } : {}) }] : [];
  });
  if (matches.length === 0) {
    log.info(`evt=pool-sign-in-not-listed pool=${pool.id} harness=${harness}`);
    return deny(
      "pool_sign_in_not_listed",
      `Account pool "${pool.name}" does not include a ${label} sign-in. Add one to the pool first. Nothing was started.`,
    );
  }
  const skipped: SkippedCandidate[] = [];
  for (const candidate of matches) {
    const machine = byNodeId.get(candidate.nodeId);
    if (!machine) {
      skipped.push({ label: signInDisplayLabel(undefined, candidate.home), reason: "computer_missing" });
      continue;
    }
    const home = candidate.home ? { home: candidate.home } : {};
    const verdict = checkCandidate?.({ profileId: candidate.profileId, machine, ...home });
    if (verdict?.kind === "stop") {
      return harnessSettingsRefusal(verdict.words);
    }
    if (verdict?.kind === "wait") {
      return buildWaitRefusal({
        poolId: pool.id,
        harness,
        harnessLabel: label,
        where: hideLocations ? "an available computer" : signInDisplayLabel(machine.name, candidate.home),
        detail: verdict.detail,
      });
    }
    if (verdict?.kind === "skip") {
      skipped.push({ label: signInDisplayLabel(machine.name, candidate.home), reason: verdict.reason });
      continue;
    }
    log.info(
      `evt=pool-sign-in-selected pool=${pool.id} harness=${harness} machine=${machine.name} node=${machine.nodeId} home=${candidate.home ?? "default"} profile=${candidate.profileId}`,
    );
    return {
      ok: true,
      profileId: candidate.profileId,
      machine,
      ...home,
      ...passedOverNoteOf({
        poolName: pool.name,
        harnessLabel: label,
        taken: signInDisplayLabel(machine.name, candidate.home),
        skipped,
        hideLocations,
      }),
    };
  }
  return buildNoUsableSignInRefusal({
    poolId: pool.id,
    poolName: pool.name,
    harness,
    harnessLabel: label,
    skipped,
    hideLocations,
  });
}

/** Resume check for a bound harness session: enforces `allowedHarnesses` and machine sign-in membership (with scoped legacy access). */
export function checkBoundHarnessSessionPoolPolicy(
  params: {
    effectivePool: EffectiveHarnessPoolResult;
    harness: HarnessId;
    boundTarget?: HarnessSessionTarget;
    rowHarness?: HarnessId;
    sessionProjectId?: string;
    redactLocations?: boolean;
  },
  deps?: ScopedLegacyMachineSignInDeps,
): PoolHarnessAllowance {
  const allowance = checkPoolAllowsHarness(params.effectivePool, params.harness);
  const { boundTarget, rowHarness } = params;
  if (
    !allowance.ok ||
    !isMachineSignedInHarness(params.harness) ||
    !boundTarget ||
    boundTarget.place.kind !== "sidekick" ||
    !boundTarget.signIn?.profileId
  ) {
    return allowance;
  }
  const ownSignIn = rowHarness !== undefined && boundTarget.harness === rowHarness;
  const effectivePool = ownSignIn ? poolForOwnFixedSignIn(params.effectivePool, deps) : params.effectivePool;
  // An unreadable pool is refused by the membership check below.
  const signInPoolAllowance = effectivePool.unreadable
    ? allowance
    : checkPoolAllowsHarness(effectivePool, params.harness);
  if (!signInPoolAllowance.ok) {
    return signInPoolAllowance;
  }
  if (ownSignIn) {
    const sessionProjectId = params.sessionProjectId ?? readSessionProjectId(boundTarget.sessionKey);
    if (
      isScopedLegacyMachineSignInAllowed(
        {
          effectivePool,
          agentId: boundTarget.agentId,
          sessionProjectId,
          signInProfileId: boundTarget.signIn.profileId,
        },
        deps,
      )
    ) {
      return allowance;
    }
  }
  const signIn = resolvePoolMachineSignInForComputer({
    effectivePool,
    harness: params.harness,
    machine: boundTarget.place,
    boundProfileId: boundTarget.signIn.profileId,
    ...(params.redactLocations ? { redactLocations: true } : {}),
  });
  return signIn.ok
    ? { ok: true }
    : {
        ok: false,
        code: signIn.code === "pool_sign_in_refs_unreadable" ? "pool_sign_in_refs_unreadable" : "pool_sign_in_revoked",
        error: signIn.error,
      };
}
