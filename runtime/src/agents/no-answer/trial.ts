/**
 * The no-answer card for the free Player One AI trial when it cannot answer and is not used up.
 *
 * Splits strictly into two answers:
 * - `trial_busy`: Arc has a proven transient busy signal (upstream model cooldown with a busy reason, key concurrency
 *   throttle, or router upstream overload). `resetAt` and `untilGiven: true` are emitted only when the router stated
 *   the reset time.
 * - `trial_unknown`: any other non-used-up, non-disabled failure (e.g. `auth_unavailable`, timeout, 5xx, generic
 *   backoff) where Arc cannot prove the trial is merely busy.
 *
 * Returns `undefined` when the trial's own allowance is used up (owned by `playerOnePlanUsedUpCard`), when the owner
 * disabled the trial or its pool, or when the failure belongs to another card. Never exposes the internal route name
 * or sends non-owners to Accounts.
 */

import { ROUTING_STORE_UNAVAILABLE_POOL_REFUSAL } from "../../canon/account-pools-unreadable.js";
import { isOperatorDisableActive } from "../../canon/availability.js";
import {
  isPlayerOneTrialAccount,
  isPlayerOneTrialProvider,
  PLAYER_ONE_PLAN_USED_UP_CODE,
} from "../../canon/player-one-plans.js";
import { getActiveModelCooldown, isNoLimitReason } from "../auth-profiles/model-cooldowns.js";
import { getAuthStoreLoadError } from "../auth-profiles/store.js";
import { isProfileInUsageCooldown } from "../auth-profiles/usage.js";
import { evaluateAvailability } from "../availability/evaluate.js";
import { classifyClientKeyRouterFailure } from "../cooldown/router-model-cooldown.js";
import { isPlayerOnePlanUsedUpRestReason } from "../player-one-plan-resting.js";
import { readAccountPool, UNREADABLE_ACCOUNT_POOL_ID } from "../routing/pools-store.js";
import { REMOVED_ACCOUNT_ERROR_CODE, REMOVED_ROUTE_ACCOUNT_ERROR_CODE } from "../routing/removed-account-refusal.js";
import type { NoAnswer } from "./index.js";
import type { NoAnswerCard, NoAnswerCause } from "./types.js";
import type { Asked } from "./why.js";

/** Maximum horizon for a router-stated reset clock (matches `model-fallback-failure.ts`, filtering sentinel windows). */
const MAX_RESET_DISPLAY_SPAN_MS = 366 * 24 * 60 * 60 * 1_000;

/** Stored model-cooldown reasons that prove an upstream model limit/cooldown rather than a missing-auth or 404 fault. */
const PROVEN_TRIAL_BUSY_COOLDOWN_REASONS: ReadonlySet<string> = new Set([
  "model_cooldown",
  "usage_limit_reached",
  "rate_limit",
]);

function isDisplayableReset(at: number | undefined, now: number): at is number {
  return (
    typeof at === "number" &&
    Number.isFinite(at) &&
    at > now &&
    at - now <= MAX_RESET_DISPLAY_SPAN_MS &&
    !Number.isNaN(new Date(at).getTime())
  );
}

function utcClock(at: number, now: number): string {
  const iso = new Date(at).toISOString();
  const time = `${iso.slice(11, 16)} UTC`;
  return iso.slice(0, 10) === new Date(now).toISOString().slice(0, 10) ? time : `${iso.slice(0, 10)} at ${time}`;
}

function isAuthFailureReason(reason: string | undefined): boolean {
  return reason === "auth" || reason === "auth_permanent" || reason === "session_expired";
}

function readPoolSafe(poolId: string) {
  try {
    return readAccountPool(poolId);
  } catch {
    return undefined;
  }
}

export function describeTrialNoAnswer(params: Asked): NoAnswer | undefined {
  const { store, asked, attempt, poolId, context, now } = params;
  if (!isPlayerOneTrialProvider(asked.provider)) {
    return undefined;
  }
  if (
    attempt.code === PLAYER_ONE_PLAN_USED_UP_CODE ||
    poolId === UNREADABLE_ACCOUNT_POOL_ID ||
    attempt.error.includes(ROUTING_STORE_UNAVAILABLE_POOL_REFUSAL)
  ) {
    return undefined;
  }

  const verdict = evaluateAvailability(
    { kind: "chat", modelRef: asked, poolId, caller: "operator", context, now },
    { store },
  );
  if (
    verdict.reason === "disabled_provider" ||
    verdict.reason === "disabled_model_for_kind" ||
    verdict.reason === "disabled_capability_for_pool"
  ) {
    return undefined;
  }

  // Only the owner (never outside contacts, sandboxed visitors, scheduled jobs, or teammates) is sent to Accounts.
  const canConnectOwnAi =
    !params.sandboxed && !context.unattended && (params.ownMessage === true || params.forOwnerOf === "outside_turn");
  const actedNote = params.mayHaveActed ? " Check what's already done before you try again." : "";
  if (
    verdict.reason === "not_connected" &&
    !Object.values(store.profiles).some((cred) => isPlayerOneTrialProvider(cred.provider))
  ) {
    if (getAuthStoreLoadError()) {
      return undefined;
    }
    const cause: NoAnswerCause = {
      reason: "trial_ended",
      ...(canConnectOwnAi ? { canConnectOwnAi: true as const } : {}),
    };
    const line = canConnectOwnAi
      ? "It's no longer on this Arc. Choose another model, or connect your own AI."
      : "It's no longer on this Arc. Choose another model.";
    return {
      card: { accounts: [], cause, mayHaveActed: params.mayHaveActed, ownMessage: params.ownMessage },
      words: { title: "The free Player One AI has ended", message: `${line}${actedNote}` },
    };
  }
  if (attempt.code === REMOVED_ACCOUNT_ERROR_CODE || attempt.code === REMOVED_ROUTE_ACCOUNT_ERROR_CODE) {
    return undefined;
  }

  const pool = readPoolSafe(poolId);

  const trialMembers = verdict.accounts.filter(
    ({ profileId, status }) =>
      isPlayerOneTrialAccount(profileId) && (pool ? pool.accountOrder.includes(profileId) : status !== "not_in_pool"),
  );
  if (trialMembers.length === 0) {
    return undefined;
  }

  // If every trial account in the pool is held back by owner settings, it is not busy or unknown.
  const isOwnerSetting = (profileId: string, status: string) =>
    (status === "disabled_account" && isOperatorDisableActive(store.operatorDisabled?.[profileId], now)) ||
    status === "not_used_in_arc" ||
    status === "not_for_unattended" ||
    status === "not_for_others" ||
    status === "only_when_picked_account" ||
    status === "only_when_picked_model";
  if (trialMembers.every(({ profileId, status }) => isOwnerSetting(profileId, status))) {
    return undefined;
  }

  // A trial resting on its used-up plan allowance keeps the dedicated used-up card.
  const anyUsedUp = trialMembers.some(
    ({ profileId }) =>
      isProfileInUsageCooldown(store, profileId, now) &&
      isPlayerOnePlanUsedUpRestReason(store.usageStats?.[profileId]?.usageCooldownReason),
  );
  if (anyUsedUp) {
    return undefined;
  }

  // A refused trial key (401, auth, session expired) keeps main's "Reconnect provider" card, which re-checks the plan
  // instead of offering only the step that ends the free trial for good.
  const isRefusedTrialKey =
    isAuthFailureReason(attempt.reason) ||
    isAuthFailureReason(attempt.namedAccountReason) ||
    attempt.status === 401 ||
    trialMembers.some(({ profileId, status }) => {
      if (status === "auth_expired") {
        return true;
      }
      const stats = store.usageStats?.[profileId];
      const activeDisable =
        stats?.disabledUntil === undefined || (Number.isFinite(stats.disabledUntil) && stats.disabledUntil > now);
      return activeDisable && isAuthFailureReason(stats?.disabledReason);
    });
  if (isRefusedTrialKey) {
    return undefined;
  }

  const liveRouterClass =
    attempt.dispatched === true
      ? classifyClientKeyRouterFailure({
          status: attempt.status,
          code: attempt.code,
          message: attempt.error,
          modelId: asked.model,
          now,
        })
      : undefined;
  if (liveRouterClass?.kind === "key_quota_exhausted") {
    return undefined;
  }

  // Check for proven busy signals: stored busy model cooldown, or live concurrency throttle / upstream overload.
  let provenBusy = false;
  let provenResetAt: number | undefined;

  for (const { profileId } of trialMembers) {
    const stats = store.usageStats?.[profileId];
    const hasAccountDisabledFault =
      stats?.disabledReason !== undefined &&
      (stats.disabledUntil === undefined || (Number.isFinite(stats.disabledUntil) && stats.disabledUntil > now));
    if (hasAccountDisabledFault || isProfileInUsageCooldown(store, profileId, now)) {
      continue;
    }
    const rest = getActiveModelCooldown(store, profileId, asked.model, now);
    if (
      rest &&
      !isNoLimitReason(rest.reason) &&
      PROVEN_TRIAL_BUSY_COOLDOWN_REASONS.has(rest.reason.trim().toLowerCase())
    ) {
      provenBusy = true;
      if (rest.untilGiven === true && isDisplayableReset(rest.until, now)) {
        provenResetAt = provenResetAt === undefined ? rest.until : Math.min(provenResetAt, rest.until);
      }
    }
  }

  if (!provenBusy && liveRouterClass) {
    if (liveRouterClass.kind === "key_concurrency_throttle" || liveRouterClass.kind === "upstream_overloaded") {
      provenBusy = true;
    } else if (
      liveRouterClass.kind === "model_cooldown" &&
      !isNoLimitReason(liveRouterClass.reason) &&
      PROVEN_TRIAL_BUSY_COOLDOWN_REASONS.has(liveRouterClass.reason.trim().toLowerCase())
    ) {
      provenBusy = true;
      if (liveRouterClass.untilGiven === true && isDisplayableReset(liveRouterClass.retryAt, now)) {
        provenResetAt = liveRouterClass.retryAt;
      }
    }
  }

  const cause: NoAnswerCause = provenBusy
    ? {
        reason: "trial_busy",
        ...(provenResetAt !== undefined ? { resetAt: provenResetAt, untilGiven: true as const } : {}),
        ...(canConnectOwnAi ? { canConnectOwnAi: true as const } : {}),
      }
    : {
        reason: "trial_unknown",
        ...(canConnectOwnAi ? { canConnectOwnAi: true as const } : {}),
      };

  const card: NoAnswerCard = {
    accounts: [],
    cause,
    mayHaveActed: params.mayHaveActed,
    ownMessage: params.ownMessage,
  };

  const back = provenResetAt !== undefined ? `by ${utcClock(provenResetAt, now)}` : "later";
  const words = provenBusy
    ? {
        title: "Your free Player One AI is busy right now",
        message:
          `It isn't used up, and it should be back ${back}. ` +
          `You can wait: this costs none of your credit.` +
          (canConnectOwnAi ? " Or connect your own AI, which ends your free Player One AI." : "") +
          actedNote,
      }
    : {
        title: "Your free Player One AI can't answer right now",
        message:
          (canConnectOwnAi
            ? "Try again later, or connect your own AI, which ends your free Player One AI."
            : "Try again later.") + actedNote,
      };

  return { card, words };
}
