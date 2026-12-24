/**
 * Fail-closed checks of a settled Account Pool's `allowedHarnesses` and
 * `harnessSignInRefs` policies, shared by start-time target selection and live
 * pool/resume enforcement without circular imports.
 */

import { isMachineSignInCredential } from "../../agents/auth-profiles/machine-sign-in-credential.js";
import type { AuthProfileStore } from "../../agents/auth-profiles/types.js";
import { resolvePoolAllowedHarnessesPolicy } from "../../agents/routing/pools-store.js";
import { isOperatorDisableActive } from "../../canon/availability.js";
import type { ChainEntryHarness } from "../../canon/chain-entry.js";
import {
  harnessDefinition,
  type HarnessId,
  isMachineSignedInHarness,
  ownSignInProviderOf,
} from "../../canon/harnesses/index.js";
import { machineSignInProfileId, machineSignInTargetOfProfile } from "../../canon/machine-sign-in.js";
import type { HarnessSessionTarget } from "../../config/sessions/types.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import type { MachineRecord } from "../../machines/types.js";
import type { EffectiveHarnessPoolResult } from "./effective-pool.js";

const log = createSubsystemLogger("gateway/harness-pool");

type PoolAllowanceDenyCode =
  | "pool_unreadable"
  | "pool_allowed_harnesses_invalid"
  | "pool_harness_not_allowed"
  | "pool_sign_in_refs_unreadable"
  | "pool_sign_in_revoked";
export type PoolHarnessAllowance = { ok: true } | { ok: false; code: PoolAllowanceDenyCode; error: string };

type PoolSignInDenyCode =
  | "pool_unreadable"
  | "pool_sign_in_refs_unreadable"
  | "pool_sign_in_not_listed"
  | "pool_sign_in_computer_missing"
  | "pool_sign_in_not_signed_in"
  | "pool_sign_in_parked"
  | "pool_sign_in_agent_use_off"
  | "pool_sign_in_none_usable"
  | "pool_sign_in_revoked";
export type PoolMachineSignInResolution =
  | { ok: true; profileId: string; home?: string }
  | { ok: false; code: PoolSignInDenyCode; error: string };
export type PoolAnyMachineSignInResolution =
  | { ok: true; profileId: string; machine: { name: string; nodeId: string }; home?: string }
  | { ok: false; code: PoolSignInDenyCode; error: string };

type SignInSkipReason = "computer_missing" | "signed_out" | "parked" | "agent_use_off";

type SkippedCandidate = {
  label: string;
  reason: SignInSkipReason;
};

function signInDisplayLabel(machineName: string | undefined, home: string | undefined): string {
  const host = machineName ?? "an unknown computer";
  return home ? `${host} (~/${home})` : `${host} (default home)`;
}

function signInSkipWords(reason: SignInSkipReason): string {
  switch (reason) {
    case "computer_missing":
      return "computer is no longer paired";
    case "signed_out":
      return "not signed in";
    case "parked":
      return "turned off on Accounts";
    case "agent_use_off":
      return "agents not allowed";
  }
}

/**
 * Evaluate whether a sign-in profile is usable by the non-quota rules:
 * not parked by the operator, not expired (`needs-verifying` stays usable, and
 * for a person's own chat a not-yet-recorded sign-in stays usable, matching
 * `own-sign-in-account.ts`), and for agent starts allowed by the sanctioned
 * `isAllowedForAgent` check (`machineSignInAllowedForAgent`, which fails
 * closed on unrecorded sign-ins so pool selection and `readHarnessAgentUseFacts`
 * never disagree). Intentionally ignores quota holds and usage cooldowns so a
 * pool never switches Google accounts automatically when one hits its limit.
 */
function checkStoreSignInUsable(params: {
  profileId: string;
  store?: AuthProfileStore;
  forAgent?: boolean;
  isAllowedForAgent?: (profileId: string) => boolean;
  now?: number;
}): SignInSkipReason | null {
  const { profileId, store, forAgent, isAllowedForAgent } = params;
  if (!store) {
    return null;
  }
  const now = params.now ?? Date.now();
  if (isOperatorDisableActive(store.operatorDisabled?.[profileId], now)) {
    return "parked";
  }
  const cred = store.profiles[profileId];
  if (cred !== undefined && (!isMachineSignInCredential(cred) || cred.status === "expired")) {
    return "signed_out";
  }
  if (forAgent && !isAllowedForAgent?.(profileId)) {
    return "agent_use_off";
  }
  return null;
}

function buildNoUsableSignInRefusal(params: {
  poolId: string;
  poolName: string;
  harness: HarnessId;
  harnessLabel: string;
  skipped: readonly SkippedCandidate[];
  forAgent?: boolean;
}): { ok: false; code: PoolSignInDenyCode; error: string } {
  const { poolId, poolName, harness, harnessLabel, skipped, forAgent } = params;
  const reasons = new Set(skipped.map((entry) => entry.reason));
  if (reasons.size === 1) {
    const [onlyReason] = reasons;
    if (onlyReason === "computer_missing") {
      log.warn(`evt=pool-sign-in-computer-missing pool=${poolId} harness=${harness} count=${skipped.length}`);
      return {
        ok: false,
        code: "pool_sign_in_computer_missing",
        error: forAgent
          ? `Account pool "${poolName}" has no paired computer available for ${harnessLabel}. Ask the operator to update the pool's sign-ins on Accounts. Nothing was started.`
          : `Account pool "${poolName}" lists ${skipped.length === 1 ? `a ${harnessLabel} sign-in whose paired computer is` : `${harnessLabel} sign-ins whose paired computers are`} no longer available. Update the pool's sign-ins first. Nothing was started.`,
      };
    }
    if (onlyReason === "parked") {
      log.info(`evt=pool-sign-in-parked pool=${poolId} harness=${harness} count=${skipped.length}`);
      if (forAgent) {
        return {
          ok: false,
          code: "pool_sign_in_parked",
          error: `No ${harnessLabel} sign-in in account pool "${poolName}" is turned on for use right now. Ask the operator to turn one on in Accounts. Nothing was started.`,
        };
      }
      if (skipped.length === 1) {
        return {
          ok: false,
          code: "pool_sign_in_parked",
          error: `${harnessLabel}'s sign-in on ${skipped[0].label} in account pool "${poolName}" is turned off on Accounts. Turn it back on there to use it. Nothing was started.`,
        };
      }
      return {
        ok: false,
        code: "pool_sign_in_parked",
        error: `All ${harnessLabel} sign-ins in account pool "${poolName}" (${skipped.map((s) => s.label).join(", ")}) are turned off on Accounts. Nothing was started.`,
      };
    }
    if (onlyReason === "agent_use_off") {
      log.info(`evt=pool-sign-in-agent-use-off pool=${poolId} harness=${harness} count=${skipped.length}`);
      if (forAgent) {
        return {
          ok: false,
          code: "pool_sign_in_agent_use_off",
          error: `No ${harnessLabel} sign-in in account pool "${poolName}" allows agents to use it. Ask the operator to allow agents on a sign-in in Accounts. Nothing was started.`,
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
    log.info(`evt=pool-sign-in-not-signed-in pool=${poolId} harness=${harness} count=${skipped.length}`);
    if (forAgent) {
      return {
        ok: false,
        code: "pool_sign_in_not_signed_in",
        error: `No ${harnessLabel} sign-in in account pool "${poolName}" is signed in. Ask the operator to sign one in on Accounts. Nothing was started.`,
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
  if (forAgent) {
    return {
      ok: false,
      code: "pool_sign_in_none_usable",
      error: `No usable ${harnessLabel} sign-in is available for agents in account pool "${poolName}". Ask the operator to check the pool's sign-ins and agent-use settings on Accounts. Nothing was started.`,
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
    return {
      ok: false,
      code: "pool_unreadable",
      error: "Could not read the account pool for this session. Nothing was started.",
    };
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
    const label = harness === "arc" ? "Arc" : harnessDefinition(harness).displayName;
    return {
      ok: false,
      code: "pool_harness_not_allowed",
      error: `Account pool "${effectivePool.pool.name}" does not allow ${label} (allowed harnesses: ${policy.harnesses.join(", ")}). Nothing was started.`,
    };
  }
  return { ok: true };
}

/**
 * Resolve or verify a machine sign-in in `pool.harnessSignInRefs` on `machine`
 * (never leaks raw node/profile ids). When nothing names a sign-in, takes the
 * first usable entry in the pool's own list order; an agent's `explicitHome`
 * or an existing session's `boundProfileId` always stays pinned to that exact
 * sign-in inside the settled pool.
 */
export function resolvePoolMachineSignInForComputer(params: {
  effectivePool: EffectiveHarnessPoolResult;
  harness: HarnessId;
  machine: { name: string; nodeId: string };
  explicitHome?: string | null;
  boundProfileId?: string;
  store?: AuthProfileStore;
  forAgent?: boolean;
  isAllowedForAgent?: (profileId: string) => boolean;
  now?: number;
}): PoolMachineSignInResolution {
  const { effectivePool, harness, machine, explicitHome, boundProfileId, store, forAgent, isAllowedForAgent, now } =
    params;
  const label = harnessDefinition(harness).displayName;
  const provider = ownSignInProviderOf(harness);
  const deny = (code: PoolSignInDenyCode, error: string): PoolMachineSignInResolution => ({ ok: false, code, error });
  if (!provider) {
    return deny("pool_sign_in_not_listed", `${label} has no machine sign-in provider configured. Nothing was started.`);
  }
  if (effectivePool.unreadable) {
    return deny("pool_unreadable", "Could not read the account pool for this session. Nothing was started.");
  }
  if (effectivePool.source === "legacy") {
    return boundProfileId
      ? deny(
          "pool_sign_in_revoked",
          `This chat's account pool no longer holds its ${label} sign-in on ${machine.name}. Start a new chat.`,
        )
      : deny(
          "pool_sign_in_not_listed",
          `No account pool holds a ${label} sign-in on ${machine.name}. Add one to the pool first. Nothing was started.`,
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
  const checkPinned = (wanted: string, home: string | undefined, revoked: boolean): PoolMachineSignInResolution => {
    if (!refs.includes(wanted)) {
      log.info(
        `evt=pool-sign-in-${revoked ? "revoked" : "not-listed"} pool=${pool.id} node=${machine.nodeId} profile=${wanted}`,
      );
      return revoked
        ? deny(
            "pool_sign_in_revoked",
            `Account pool "${pool.name}" no longer holds this chat's ${label} sign-in on ${machine.name}. Start a new chat.`,
          )
        : deny(
            "pool_sign_in_not_listed",
            `Account pool "${pool.name}" does not include ${label}'s sign-in on ${machine.name}${home ? ` (~/${home})` : ""}. Add it to the pool first. Nothing was started.`,
          );
    }
    if (!revoked) {
      const skip = checkStoreSignInUsable({ profileId: wanted, store, forAgent, isAllowedForAgent, now });
      if (skip) {
        return buildNoUsableSignInRefusal({
          poolId: pool.id,
          poolName: pool.name,
          harness,
          harnessLabel: label,
          skipped: [{ label: signInDisplayLabel(machine.name, home), reason: skip }],
          forAgent,
        });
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
  const matches = [...new Set(refs)].flatMap((ref) => {
    const parsed = machineSignInTargetOfProfile(ref, provider);
    return parsed?.nodeId === machine.nodeId ? [{ profileId: ref, ...(parsed.home ? { home: parsed.home } : {}) }] : [];
  });
  if (matches.length === 0) {
    log.info(`evt=pool-sign-in-not-listed pool=${pool.id} node=${machine.nodeId} count=0`);
    return deny(
      "pool_sign_in_not_listed",
      `Account pool "${pool.name}" does not include a ${label} sign-in on ${machine.name}. Add one to the pool first. Nothing was started.`,
    );
  }
  const skipped: SkippedCandidate[] = [];
  for (const candidate of matches) {
    const skip = checkStoreSignInUsable({ profileId: candidate.profileId, store, forAgent, isAllowedForAgent, now });
    if (skip) {
      skipped.push({ label: signInDisplayLabel(machine.name, candidate.home), reason: skip });
      continue;
    }
    log.info(
      `evt=pool-sign-in-selected pool=${pool.id} harness=${harness} machine=${machine.name} node=${machine.nodeId} home=${candidate.home ?? "default"} profile=${candidate.profileId}`,
    );
    return { ok: true, ...candidate };
  }
  return buildNoUsableSignInRefusal({
    poolId: pool.id,
    poolName: pool.name,
    harness,
    harnessLabel: label,
    skipped,
    forAgent,
  });
}

/**
 * Resolve the first usable machine sign-in from `pool.harnessSignInRefs` in
 * pool list order across paired computers (used when an ordinary agent has no
 * configured computer of its own). Usable means the computer is still paired,
 * the sign-in is signed in, and (for agent starts) agents may use it. Never
 * chooses by quota or skips a sign-in at its quota limit, and never leaks raw
 * node or profile ids into user-facing refusal strings.
 */
export function resolvePoolMachineSignInForPool(params: {
  effectivePool: EffectiveHarnessPoolResult;
  harness: HarnessId;
  machines: readonly MachineRecord[];
  store?: AuthProfileStore;
  forAgent?: boolean;
  isAllowedForAgent?: (profileId: string) => boolean;
  now?: number;
}): PoolAnyMachineSignInResolution {
  const { effectivePool, harness, machines, store, forAgent, isAllowedForAgent, now } = params;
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
    return deny("pool_unreadable", "Could not read the account pool for this session. Nothing was started.");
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
    const skip = checkStoreSignInUsable({ profileId: candidate.profileId, store, forAgent, isAllowedForAgent, now });
    if (skip) {
      skipped.push({ label: signInDisplayLabel(machine.name, candidate.home), reason: skip });
      continue;
    }
    log.info(
      `evt=pool-sign-in-selected pool=${pool.id} harness=${harness} machine=${machine.name} node=${machine.nodeId} home=${candidate.home ?? "default"} profile=${candidate.profileId}`,
    );
    return {
      ok: true,
      profileId: candidate.profileId,
      machine,
      ...(candidate.home ? { home: candidate.home } : {}),
    };
  }
  return buildNoUsableSignInRefusal({
    poolId: pool.id,
    poolName: pool.name,
    harness,
    harnessLabel: label,
    skipped,
    forAgent,
  });
}

/** Resume check for a bound harness session: enforces `allowedHarnesses` and switched/ordinary machine sign-in membership. */
export function checkBoundHarnessSessionPoolPolicy(params: {
  effectivePool: EffectiveHarnessPoolResult;
  harness: HarnessId;
  boundTarget?: HarnessSessionTarget;
  rowHarness?: HarnessId;
}): PoolHarnessAllowance {
  const allowance = checkPoolAllowsHarness(params.effectivePool, params.harness);
  const { boundTarget, rowHarness } = params;
  if (
    !allowance.ok ||
    !isMachineSignedInHarness(params.harness) ||
    !boundTarget ||
    (rowHarness !== undefined && boundTarget.harness === rowHarness) ||
    boundTarget.place.kind !== "sidekick" ||
    !boundTarget.signIn?.profileId
  ) {
    return allowance;
  }
  const signIn = resolvePoolMachineSignInForComputer({
    effectivePool: params.effectivePool,
    harness: params.harness,
    machine: boundTarget.place,
    boundProfileId: boundTarget.signIn.profileId,
  });
  return signIn.ok
    ? { ok: true }
    : {
        ok: false,
        code: signIn.code === "pool_sign_in_refs_unreadable" ? "pool_sign_in_refs_unreadable" : "pool_sign_in_revoked",
        error: signIn.error,
      };
}
