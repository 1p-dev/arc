/**
 * Whether the one account a card names may answer now. The card can be hours old, so the press asks again, before
 * anything is switched or sent. A no names no other account: the person chooses the next step.
 */

import { isPausedByArcAlone } from "../../agents/auth-profiles/held-account.js";
import type { AuthProfileStore } from "../../agents/auth-profiles/types.js";
import { evaluateAvailability } from "../../agents/availability/evaluate.js";
import { splitTrailingAuthProfile } from "../../agents/model-ref-profile.js";
import { isCliProvider } from "../../agents/model-selection.js";
import { billOf } from "../../agents/no-answer/next-step.js";
import { accountDeclinesModel } from "../../agents/providers/model-declined-by-accounts.js";
import { namedUserAccountPinOf } from "../../agents/routing/removed-account-refusal.js";
import { payingPoolIdOf } from "../../agents/routing/session-pool-rule.js";
import type { AvailabilityContext, AvailabilityReasonCode } from "../../canon/availability-verdict.js";
import { curatedSuccessor } from "../../catalog/curated-models.js";
import type { PlayerOneConfig } from "../../config/config.js";
import type { SessionEntry } from "../../config/sessions/types.js";
import { resolvePoolOfSessionRow } from "../../sessions/model-pool-refusal.js";
import { isCronSessionKey } from "../../sessions/session-key-utils.js";
import { originOfSessionRow } from "../../sessions/session-origin.js";
import { turnUseContext } from "../../sessions/turn-use-context.js";
import { type AnswerChoice, type CardBill, type CardStep, costsMoreThanSaid } from "./stored-card.js";

export type AccountCheck =
  | { ok: true }
  | { ok: false; reason: "account_unavailable" | "bill_changed"; message: string };

/** The step's model and account as one reference, as a chat's pick is written (`model@account`). */
export function stepModelRef(step: CardStep): string {
  return `${step.provider}/${step.model}@${step.profileId}`;
}

/** Whether the reference reads back as the same model and account. */
function readsBackWhole(step: CardStep): boolean {
  const read = splitTrailingAuthProfile(stepModelRef(step));
  return read.profile === step.profileId && read.model === `${step.provider}/${step.model}`;
}

export type AccountFacts = {
  choice: AnswerChoice;
  step: CardStep;
  status: AvailabilityReasonCode | undefined;
  /** The account is the one the person picked for this chat. */
  picked: boolean;
  /** `isPausedByArcAlone`. */
  pausedByArc: boolean;
  bill: CardBill;
};

function mayAnswer({ choice, status, picked, pausedByArc }: AccountFacts): boolean {
  switch (status) {
    case "ready":
      return true;
    // The card said that this account bills, and pressing that button is the person's pick of it.
    case "only_when_picked_account":
    case "only_when_picked_model":
      return choice === "paid" || (choice === "again" && picked);
    case "billing_hold":
      return choice === "paid";
    case "cooldown_account":
      return choice === "again" && pausedByArc;
    case "connection_unreachable":
      return choice === "again";
    default:
      return false;
  }
}

const NOTHING_CHANGED = "Nothing was sent, and this chat wasn't switched. Choose another model.";

/** Pure: the answer from the facts read at the press. */
export function judgeAccount(facts: AccountFacts): AccountCheck {
  const { choice, step, bill } = facts;
  if (!mayAnswer(facts)) {
    return {
      ok: false,
      reason: "account_unavailable",
      message: `${step.account} can't answer with ${step.name} now. ${NOTHING_CHANGED}`,
    };
  }
  if (costsMoreThanSaid(bill, step.bill) || (choice === "use" && bill === "bills")) {
    return {
      ok: false,
      reason: "bill_changed",
      message: `${step.account} can cost more now than this card said. ${NOTHING_CHANGED}`,
    };
  }
  return { ok: true };
}

/** Availability context for a chat whose turns are not the owner's own: unattended for scheduled chats, outside otherwise. */
export function availabilityContextForNonOwnerChat(sessionKey: string, entry: SessionEntry): AvailabilityContext {
  const origin = originOfSessionRow(sessionKey, entry);
  const scheduled = Boolean(entry.scheduledJobs?.length) || isCronSessionKey(sessionKey);
  if (origin === "cron" || (scheduled && (origin === undefined || origin === "operator"))) {
    return { unattended: true };
  }
  const ctx = turnUseContext({
    passedOn: false,
    ...(origin ? { origin } : {}),
    ...(entry.scheduledJobs ? { scheduledJobs: entry.scheduledJobs } : {}),
  });
  return {
    ...(ctx.outside ? { outside: true } : {}),
    ...(ctx.unattended ? { unattended: true } : {}),
    ...(!ctx.outside && !ctx.unattended ? { outside: true } : {}),
  };
}

/** Reads the account as it is now, inside this chat's own pool, and judges it. */
export function checkAccountAtPress(params: {
  cfg: PlayerOneConfig;
  store: AuthProfileStore;
  entry: SessionEntry;
  sessionKey: string;
  agentId: string;
  choice: AnswerChoice;
  step: CardStep;
  /** The chat's messages come from other people or scheduled runs, so the account has to be on for that work. */
  forOthers: boolean;
  now: number;
}): AccountCheck {
  const { cfg, store, entry, step, choice, now } = params;
  const { provider, model, profileId } = step;
  const unusable =
    !store.profiles[profileId] ||
    !readsBackWhole(step) ||
    accountDeclinesModel({ store, provider, modelId: model, profileId }) ||
    isCliProvider(provider, cfg) ||
    // The model would run as its successor, which the card didn't name.
    curatedSuccessor(provider, model) !== undefined;
  const pool = resolvePoolOfSessionRow({ entry, sessionKey: params.sessionKey, agentId: params.agentId });
  const verdict = unusable
    ? undefined
    : evaluateAvailability(
        {
          kind: "chat",
          modelRef: { provider, model },
          profileId,
          poolId: payingPoolIdOf(pool),
          caller: "operator",
          ...(params.forOthers ? { context: availabilityContextForNonOwnerChat(params.sessionKey, entry) } : {}),
          now,
        },
        { store },
      );
  return judgeAccount({
    choice,
    step,
    status: verdict?.accounts.find((account) => account.profileId === profileId)?.status,
    picked: namedUserAccountPinOf(entry) === profileId,
    pausedByArc: isPausedByArcAlone(store, profileId, now),
    bill: billOf(store, { provider, model }, profileId),
  });
}
