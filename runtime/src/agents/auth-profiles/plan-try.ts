/**
 * Whether a plan whose reset time nobody states can serve again. Arc asks it with one tiny request of its own
 * (`providers/account-probe.ts`), as the Test button on an account does: on that account alone, with no retry and
 * nothing of the chat in it. So a plan that is still full costs the chat no reload of its history.
 *
 * Asked at most every five hours per account and model, whatever number of chats wait for it, and beside a turn, never
 * before one: the chat's next turn uses the answer. In memory: after a restart the five hours count from when the chat
 * left the plan.
 */

import type { PlayerOneConfig } from "../../config/config.js";
import { pruneMapToMaxSize } from "../../infra/map-size.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { resolveGlobalSingleton } from "../../shared/global-singleton.js";
import { normalizeModelCooldownKey } from "./model-cooldowns.js";

const log = createSubsystemLogger("auth/plan-try");

export const PLAN_TRY_INTERVAL_MS = 5 * 60 * 60 * 1000;
const TRY_TIMEOUT_MS = 15_000;
const MAX_TRIES = 512;

type PlanTry = { at: number; passedAt?: number };
export type PlanTryDeps = {
  /** One tiny request to the account; true when it answered. */
  ask: (params: { cfg: PlayerOneConfig; provider: string; modelId: string; profileId: string }) => Promise<boolean>;
};

const TRIES = resolveGlobalSingleton(Symbol.for("player-one.planTries"), () => new Map<string, PlanTry>());

const liveDeps: PlanTryDeps = {
  ask: async ({ cfg, provider, modelId, profileId }) => {
    const { MIN_PROVIDER_PROBE_OUTPUT_TOKENS, probeProviderAccount } = await import("./plan-try.runtime.js");
    const answer = await probeProviderAccount({
      config: cfg,
      provider,
      model: modelId,
      profileId,
      timeoutMs: TRY_TIMEOUT_MS,
      maxTokens: MIN_PROVIDER_PROBE_OUTPUT_TOKENS, // secret-scan-ok -- numeric output budget
    });
    return answer.status === "ok";
  },
};
let deps = liveDeps;

function tryKey(profileId: string, modelId: string): string {
  return `${profileId}\0${normalizeModelCooldownKey(modelId)}`;
}

/** Whether the plan answered a try made since the chat left it, and no later one has failed. */
export function planPassedTry(params: { profileId: string; modelId?: string; leftAt: number }): boolean {
  const last = params.modelId ? TRIES.get(tryKey(params.profileId, params.modelId)) : undefined;
  return last?.passedAt !== undefined && last.passedAt > params.leftAt;
}

/** Starts a try in the background when one is due. Never throws and is never waited for. */
export function tryPlanWhenDue(params: {
  cfg?: PlayerOneConfig;
  provider: string;
  modelId?: string;
  profileId: string;
  leftAt: number;
  now: number;
}): void {
  const { cfg, provider, modelId, profileId, leftAt, now } = params;
  if (!cfg || !modelId) {
    return;
  }
  const key = tryKey(profileId, modelId);
  const last = TRIES.get(key);
  if (now - Math.max(leftAt, last?.at ?? 0) < PLAN_TRY_INTERVAL_MS) {
    return;
  }
  const started: PlanTry = { at: now, ...(last?.passedAt !== undefined ? { passedAt: last.passedAt } : {}) };
  TRIES.delete(key);
  TRIES.set(key, started);
  pruneMapToMaxSize(TRIES, MAX_TRIES);
  void deps
    .ask({ cfg, provider, modelId, profileId })
    .then((passed) => {
      started.passedAt = passed ? now : undefined;
      log.info(`evt=plan_try provider=${provider} profile=${profileId} passed=${passed}`);
    })
    .catch((error: unknown) => {
      started.passedAt = undefined;
      log.warn(`evt=plan_try_failed provider=${provider} error=${error instanceof Error ? error.name : typeof error}`);
    });
}

export function setPlanTryDepsForTests(next: PlanTryDeps | undefined): void {
  deps = next ?? liveDeps;
  TRIES.clear();
}
