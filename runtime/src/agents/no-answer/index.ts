/**
 * The one entry of the no-answer card: what the owner reads when no account could answer. It decides nothing about who
 * answers. It reads the verdict every other part of Arc asks, and says it per account.
 *
 * Never for a turn from outside: its caller keeps the neutral words (`canon/contact-failure.ts`). The owner's own card
 * in such a chat asks with `forOwnerOf: "outside_turn"`.
 */

import { isPlayerOnePlanProvider, isPlayerOneTrialProvider } from "../../canon/player-one-plans.js";
import type { FailoverReason } from "../../canon/reason-policy.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import {
  EXTENSION_NOT_INSTALLED_ERROR_CODE,
  EXTENSION_STATE_UNREADABLE_ERROR_CODE,
} from "../auth-profiles/extension-ready.js";
import { storedProfileBill } from "../auth-profiles/may-bill.js";
import { attemptReason, endsOnProviderOff } from "../model-fallback-failure.js";
import { resolveKeysThatCouldServe } from "../model-fallback-routable.js";
import {
  CLI_BACKEND_WITH_POOLS_CODE,
  PROVIDER_SWITCHED_OFF_CODE,
  ROUTER_MODEL_NOT_PICKED_CODE,
} from "../model-fallback.types.js";
import { modelKey } from "../model-key.js";
import { isLikelyContextOverflowError } from "../pi-embedded-helpers/errors.js";
import { DEFAULT_ACCOUNT_POOL_ID } from "../routing/pools-store.js";
import { REMOVED_ACCOUNT_ERROR_CODE, REMOVED_ROUTE_ACCOUNT_ERROR_CODE } from "../routing/removed-account-refusal.js";
import { answersFirst, modelName, type NextStepParams, resolveAgain, resolvePaid, resolveUse } from "./next-step.js";
import { describeTrialNoAnswer } from "./trial.js";
import type { NoAnswerCard } from "./types.js";
import { type Asked, type NoAnswerParams, type Why, whyOf } from "./why.js";
import { noAnswerMessage, noAnswerTitle } from "./words.js";

export type { NoAnswerCard } from "./types.js";

const log = createSubsystemLogger("agent/no-answer");

/** The card, and the same in plain text. Without words, the failure's own sentence already says it. */
export type NoAnswer = {
  card: NoAnswerCard;
  words?: { title: string; message: string };
  /** The words name accounts by an id, for a sandboxed agent's chat: the card explains the ids. */
  idsShown?: true;
};

/** Failures no account and no model can help with. They have cards of their own. */
const NOT_ABOUT_ACCOUNTS: ReadonlySet<FailoverReason> = new Set([
  "format",
  "context_too_small",
  "gateway_restarting",
  "invalid_config",
  "own_fault",
]);
/** Refusals about the way a model runs, whose own sentence says what to do. */
const OWN_WORDS_ONLY: ReadonlySet<string> = new Set([CLI_BACKEND_WITH_POOLS_CODE, ROUTER_MODEL_NOT_PICKED_CODE]);
/** Refusals whose own sentence names the account and the way on: the card gets the codes, a channel that sentence. */
const KEEPS_ITS_SENTENCE: ReadonlySet<string> = new Set([
  REMOVED_ACCOUNT_ERROR_CODE,
  REMOVED_ROUTE_ACCOUNT_ERROR_CODE,
  EXTENSION_NOT_INSTALLED_ERROR_CODE,
  EXTENSION_STATE_UNREADABLE_ERROR_CODE,
]);

function stepsOf(params: Asked, why: Why): Pick<NoAnswerCard, "use" | "again" | "paid"> {
  const { store, asked, now } = params;
  if (params.sandboxed || why.cause?.reason === "picked_account_removed" || why.cause?.reason === "pools_unreadable") {
    return {};
  }
  const next: NextStepParams = {
    cfg: params.cfg,
    store,
    poolId: params.poolId,
    asked,
    tried: new Set(params.attempts.map((attempt) => modelKey(attempt.provider, attempt.model))),
    carries: params.carries,
    keys: resolveKeysThatCouldServe({
      store,
      attempts: params.attempts.filter((attempt) => attempt.code !== PROVIDER_SWITCHED_OFF_CODE),
      now,
    }),
    context: params.context,
    now,
  };
  if (why.mayHavePassed) {
    const again = resolveAgain(next, why.failed);
    // A way that bills isn't offered while another one can answer.
    const instead = again?.bill === "bills" ? resolveUse(next) : undefined;
    return instead ? { use: instead } : again ? { again } : {};
  }
  const use = resolveUse(next);
  if (use) {
    return { use };
  }
  const paid = resolvePaid(next);
  return paid ? { paid } : {};
}

/**
 * Undefined where the failure is about no account, or Arc can't say which: the caller keeps the words it has. The turn
 * has failed already, so nothing that goes wrong here may take the place of its own error.
 */
export function describeNoAnswer(params: NoAnswerParams): NoAnswer | undefined {
  try {
    return describe(params);
  } catch (error) {
    log.warn(`evt=no_answer_card_failed error=${error instanceof Error ? error.name : typeof error}`);
    return undefined;
  }
}

function describe(params: NoAnswerParams): NoAnswer | undefined {
  const { store, asked, attempts } = params;
  const found = attempts.find(({ provider, model }) => provider === asked.provider && model === asked.model);
  // The reason every card gives: a passing throttle is no limit of the account's.
  const attempt = found && { ...found, reason: attemptReason(found) };
  if (
    !store ||
    !attempt ||
    // A paid Player One plan has its own card and real model names; the free trial uses `describeTrialNoAnswer` below.
    (isPlayerOnePlanProvider(asked.provider) && !isPlayerOneTrialProvider(asked.provider)) ||
    (params.context.outside === true && params.forOwnerOf !== "outside_turn") ||
    attempts.some(
      ({ reason, code, error }) =>
        (reason && NOT_ABOUT_ACCOUNTS.has(reason)) ||
        (code && OWN_WORDS_ONLY.has(code)) ||
        isLikelyContextOverflowError(error),
    )
  ) {
    return undefined;
  }
  const now = params.now ?? Date.now();
  const poolId = params.poolId?.trim().toLowerCase() || DEFAULT_ACCOUNT_POOL_ID;
  const about: Asked = { ...params, store, poolId, now, attempt };
  if (isPlayerOneTrialProvider(asked.provider)) {
    return describeTrialNoAnswer(about);
  }
  const why = whyOf(about);
  if (why.accounts.length === 0 && !why.cause) {
    return undefined;
  }
  const steps = stepsOf(about, why);
  const anotherMayAnswer = steps.use !== undefined && !answersFirst(about, steps.use);
  const notKnownToBill = new Set(
    why.accounts.flatMap(({ profileId }) =>
      profileId && storedProfileBill(store, profileId, asked.model, asked.provider) !== "bills" ? [profileId] : [],
    ),
  );
  const card: NoAnswerCard = {
    model: { ref: modelKey(asked.provider, asked.model), name: modelName(asked) },
    accounts: why.accounts,
    ...(why.cause ? { cause: why.cause } : {}),
    ...steps,
    mayHaveActed: params.mayHaveActed,
    ownMessage: params.ownMessage,
  };
  const keeps =
    (attempt.code && KEEPS_ITS_SENTENCE.has(attempt.code)) ||
    why.cause?.reason === "pools_unreadable" ||
    endsOnProviderOff(attempts);
  if (keeps) {
    return { card };
  }
  return {
    card,
    words: { title: noAnswerTitle(card), message: noAnswerMessage(card, now, { anotherMayAnswer, notKnownToBill }) },
    ...(params.sandboxed && card.accounts.some(({ name }) => name !== undefined) ? { idsShown: true } : {}),
  };
}
