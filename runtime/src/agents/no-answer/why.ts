/** Why nothing answered: each account of the chat's pool with its own reason, or the one cause behind them all. */

import { ROUTING_STORE_UNAVAILABLE_POOL_REFUSAL } from "../../canon/account-pools-unreadable.js";
import type { AvailabilityAccountVerdict, AvailabilityContext } from "../../canon/availability-verdict.js";
import type { PlayerOneConfig } from "../../config/config.js";
import { EXTENSION_STATE_UNREADABLE_ERROR_CODE } from "../auth-profiles/extension-ready.js";
import { getActiveModelCooldown } from "../auth-profiles/model-cooldowns.js";
import type { AuthProfileStore } from "../auth-profiles/types.js";
import { evaluateAvailability } from "../availability/evaluate.js";
import { classifyClientKeyRouterFailure, isClientKeyRouterProvider } from "../cooldown/router-model-cooldown.js";
import type { FallbackAttempt } from "../model-fallback.types.js";
import { accountDeclinesModel } from "../providers/model-declined-by-accounts.js";
import { parseVendorSuspension } from "../providers/virtual-account-adapter.js";
import { type AccountPool, readAccountPool, UNREADABLE_ACCOUNT_POOL_ID } from "../routing/pools-store.js";
import {
  REMOVED_ACCOUNT_ERROR_CODE,
  REMOVED_ROUTE_ACCOUNT_ERROR_CODE,
  removedAccountRecordIfSingleStore,
} from "../routing/removed-account-refusal.js";
import { sandboxedAccountRef } from "../tools/sandboxed-profile-ids.js";
import { accountLine, providerNames } from "./accounts.js";
import type { NextStepParams } from "./next-step.js";
import { type NoAnswerAccount, type NoAnswerCause, OWNERS_SETTINGS } from "./types.js";

/** The failure may simply have passed: the same model is worth one more try. */
const MAY_HAVE_PASSED: ReadonlySet<string> = new Set([
  "overloaded",
  "timeout",
  "unknown",
  "router_unreachable",
  "too_many_requests",
]);

export type NoAnswerParams = {
  cfg: PlayerOneConfig | undefined;
  store: AuthProfileStore | null;
  poolId?: string;
  asked: { provider: string; model: string };
  attempts: readonly FallbackAttempt[];
  /** The account the last failure names. */
  failedProfileId?: string;
  /** The account the chat runs on. */
  chatProfileId?: string;
  carries: NextStepParams["carries"];
  context: AvailabilityContext;
  /** The owner's card in a chat somebody outside writes in. Without it an outside turn gets nothing. */
  forOwnerOf?: "outside_turn";
  /** The chat's agent is sandboxed: accounts by id, and no step, since a step names an account. */
  sandboxed: boolean;
  mayHaveActed: boolean;
  ownMessage: boolean;
  now?: number;
};

/** The question with everything the parts need filled in. */
export type Asked = NoAnswerParams & { store: AuthProfileStore; poolId: string; now: number; attempt: FallbackAttempt };

function readPool(poolId: string): AccountPool | undefined {
  try {
    return readAccountPool(poolId);
  } catch {
    return undefined;
  }
}

function causeOfAttempt(params: Asked): NoAnswerCause | undefined {
  const { attempt, poolId, store } = params;
  const names = providerNames(attempt.provider);
  if (attempt.code === REMOVED_ACCOUNT_ERROR_CODE || attempt.code === REMOVED_ROUTE_ACCOUNT_ERROR_CODE) {
    const removed = params.failedProfileId ?? params.chatProfileId;
    const record = removed
      ? removedAccountRecordIfSingleStore(removed, (id) => Boolean(store.profiles[id]))
      : undefined;
    return {
      reason: attempt.code === REMOVED_ACCOUNT_ERROR_CODE ? "picked_account_removed" : "route_account_removed",
      ...names,
      ...(record ? { removedAt: record.removedAt } : {}),
    };
  }
  if (poolId === UNREADABLE_ACCOUNT_POOL_ID || attempt.error.includes(ROUTING_STORE_UNAVAILABLE_POOL_REFUSAL)) {
    return { reason: "pools_unreadable" };
  }
  return attempt.reason === "model_not_found" ? { reason: "model_unknown", ...names } : undefined;
}

/** A router's key that takes no more requests at once. It arrives as an overload, which it isn't. */
function keyTakesNoMore({ attempt, asked, now }: Asked): boolean {
  return (
    attempt.dispatched === true &&
    isClientKeyRouterProvider(asked.provider) &&
    classifyClientKeyRouterFailure({ status: attempt.status, message: attempt.error, now })?.kind ===
      "key_concurrency_throttle"
  );
}

/** The account the turn failed on, as far as anybody can say. */
function askedAccount(params: Asked, members: readonly AvailabilityAccountVerdict[]): string | undefined {
  return params.failedProfileId ?? (members.length === 1 ? members[0].profileId : params.chatProfileId);
}

/** The pool's accounts of the asked model's provider that can't answer, each with its own reason. */
function linesOf(params: Asked, verdicts: readonly AvailabilityAccountVerdict[]): NoAnswerAccount[] {
  const { store, asked, attempt } = params;
  const askedOf = askedAccount(params, verdicts);
  const appealUrl = params.attempts
    .filter(({ provider }) => provider === asked.provider)
    .map(({ error }) => parseVendorSuspension(error)?.appealUrl)
    .find(Boolean);
  return verdicts.flatMap((verdict) => {
    const { profileId, status } = verdict;
    const nothingHeld = status === "ready" || status.startsWith("only_when_picked") || status === "billing_hold";
    // The walk refused the picked account over the model: that it is kept for a pick is no reason, since it was picked.
    const declined =
      (attempt.code === "model_not_offered" && profileId === params.chatProfileId) ||
      (status === "ready" &&
        accountDeclinesModel({ store, provider: asked.provider, modelId: asked.model, profileId }));
    const wasAsked = profileId === askedOf && attempt.dispatched === true;
    const failedItself = nothingHeld && !declined && wasAsked;
    if (status === "ready" && !declined && !failedItself) {
      // It wasn't asked, or nobody can say that it was: the card claims nothing about it.
      return [];
    }
    return [
      accountLine({
        store,
        verdict: declined
          ? { ...verdict, status: "model_not_served_by_account" }
          : failedItself
            ? { ...verdict, status: "ready" }
            : verdict,
        provider: asked.provider,
        model: asked.model,
        now: params.now,
        ...(wasAsked && attempt.reason ? { failed: attempt.reason } : {}),
        ...(wasAsked && keyTakesNoMore(params) ? { tooManyRequests: true } : {}),
        ...(attempt.code === EXTENSION_STATE_UNREADABLE_ERROR_CODE && profileId === params.chatProfileId
          ? { extensionUnknown: true }
          : {}),
        ...(appealUrl ? { appealUrl } : {}),
        ...(params.sandboxed ? { standIn: sandboxedAccountRef } : {}),
      }),
    ];
  });
}

/** Those with a known time back first, soonest first; what the owner set last. */
function inOrderToShow(lines: NoAnswerAccount[], chatProfileId: string | undefined): NoAnswerAccount[] {
  const rank = (line: NoAnswerAccount): number =>
    line.resetAt !== undefined
      ? 0
      : OWNERS_SETTINGS.has(line.reason)
        ? 3
        : line.profileId && line.profileId === chatProfileId
          ? 1
          : 2;
  return lines.toSorted((a, b) => rank(a) - rank(b) || (a.resetAt ?? 0) - (b.resetAt ?? 0));
}

export type Why = {
  accounts: NoAnswerAccount[];
  cause?: NoAnswerCause;
  /** The account the turn failed on, and whether that failure may simply have passed. */
  failed?: string;
  mayHavePassed?: boolean;
};

export function whyOf(params: Asked): Why {
  const { store, poolId, asked, attempt, context, now } = params;
  const names = providerNames(asked.provider);
  const cause = causeOfAttempt(params);
  if (cause) {
    return { accounts: [], cause };
  }
  if (attempt.code === "not_listed_by_router") {
    return { accounts: [{ ...names, reason: "not_listed_by_router" }] };
  }
  const verdict = evaluateAvailability(
    { kind: "chat", modelRef: asked, poolId, caller: "operator", context, now },
    { store },
  );
  if (verdict.reason === "disabled_provider" || verdict.reason === "disabled_model_for_kind") {
    const reason = verdict.reason === "disabled_provider" ? "provider_off" : "model_off";
    return { accounts: [], cause: { reason, ...names } };
  }
  const pool = readPool(poolId);
  // A sandboxed agent's chat reads no pool's name.
  const poolNames = pool && !params.sandboxed ? { pool: pool.name, poolId } : {};
  if (verdict.reason === "disabled_capability_for_pool") {
    return { accounts: [], cause: { reason: "pool_no_chat_account", ...poolNames, poolState: "chat_off" } };
  }
  // An account's own switches are judged before its pool, so the pool's list decides who is named.
  const members = verdict.accounts.filter(({ profileId, status }) =>
    pool ? pool.accountOrder.includes(profileId) : status !== "not_in_pool",
  );
  const failed = askedAccount(params, members);
  // A router's bare refusal can read as a passing one. Arc rests the account for this model all the same.
  const rests = failed !== undefined && getActiveModelCooldown(store, failed, asked.model, now) !== undefined;
  const passing =
    (attempt.reason === "overloaded" || attempt.reason === "timeout") && !rests && !keyTakesNoMore(params)
      ? attempt.reason
      : undefined;
  // A provider that needs no account has none to name, and its model was asked all the same.
  if (members.length === 0 && pool && !attempt.dispatched) {
    return { accounts: [], cause: { reason: "not_in_pool", ...names, ...poolNames } };
  }
  const lines = linesOf(params, members);
  // A sandboxed agent's lines carry no account, and its card no step.
  const own = lines.find((line) => line.profileId !== undefined && line.profileId === failed);
  return {
    accounts: inOrderToShow(
      lines.filter(({ reason }) => reason !== passing),
      params.chatProfileId,
    ),
    ...(failed ? { failed } : {}),
    mayHavePassed: MAY_HAVE_PASSED.has(passing ?? own?.reason ?? ""),
    ...(passing ? { cause: { reason: passing, ...names } } : {}),
  };
}
