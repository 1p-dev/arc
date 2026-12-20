/**
 * Fail-closed checks of a settled Account Pool's `allowedHarnesses` and
 * `harnessSignInRefs` policies, shared by start-time target selection and live
 * pool/resume enforcement without circular imports.
 */

import { resolvePoolAllowedHarnessesPolicy } from "../../agents/routing/pools-store.js";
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
  | "pool_sign_in_ambiguous"
  | "pool_sign_in_revoked";
export type PoolMachineSignInResolution =
  | { ok: true; profileId: string; home?: string }
  | { ok: false; code: PoolSignInDenyCode; error: string };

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

/** Resolve or verify a machine sign-in in `pool.harnessSignInRefs` (never leaks raw node/profile ids). */
export function resolvePoolMachineSignInForComputer(params: {
  effectivePool: EffectiveHarnessPoolResult;
  harness: HarnessId;
  machine: { name: string; nodeId: string };
  explicitHome?: string | null;
  boundProfileId?: string;
}): PoolMachineSignInResolution {
  const { effectivePool, harness, machine, explicitHome, boundProfileId } = params;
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
  const check = (wanted: string, home: string | undefined, revoked: boolean): PoolMachineSignInResolution => {
    if (refs.includes(wanted)) {
      return { ok: true, profileId: wanted, ...(home ? { home } : {}) };
    }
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
  };
  if (boundProfileId) {
    return check(boundProfileId, machineSignInTargetOfProfile(boundProfileId, provider)?.home, true);
  }
  const trimmedHome = explicitHome?.trim() || undefined;
  if (trimmedHome) {
    return check(machineSignInProfileId(machine.nodeId, provider, trimmedHome), trimmedHome, false);
  }
  const matches = [...new Set(refs)].flatMap((ref) => {
    const parsed = machineSignInTargetOfProfile(ref, provider);
    return parsed?.nodeId === machine.nodeId ? [{ profileId: ref, ...(parsed.home ? { home: parsed.home } : {}) }] : [];
  });
  if (matches.length === 1) {
    return { ok: true, ...matches[0] };
  }
  log.info(
    `evt=pool-sign-in-${matches.length === 0 ? "not-listed" : "ambiguous"} pool=${pool.id} node=${machine.nodeId} count=${matches.length}`,
  );
  if (matches.length === 0) {
    return deny(
      "pool_sign_in_not_listed",
      `Account pool "${pool.name}" does not include a ${label} sign-in on ${machine.name}. Add one to the pool first. Nothing was started.`,
    );
  }
  const labels = matches.map((m) => (m.home ? `${machine.name} (~/${m.home})` : `${machine.name} (default home)`));
  return deny(
    "pool_sign_in_ambiguous",
    `Account pool "${pool.name}" lists multiple ${label} sign-ins on ${machine.name}: ${labels.join(", ")}. Leave only one on ${machine.name} in the pool, or set a sign-in home on the agent. Nothing was started.`,
  );
}

/** Resume check for a bound harness session: enforces `allowedHarnesses` and switched machine sign-in membership. */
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
    !rowHarness ||
    boundTarget.harness === rowHarness ||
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
