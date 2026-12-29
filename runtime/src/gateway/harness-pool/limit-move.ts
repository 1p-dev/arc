/**
 * A harness chat with no account named for it, passed on at a limit to an account that can bill: the chat says so once,
 * whether it was running or has just started. A move to an account that can't bill is not told.
 */

import { isAccountResting } from "../../agents/auth-profiles/account-rest.js";
import { readStoredAccounts } from "../../agents/auth-profiles/accounts.js";
import { getActiveModelCooldown, isNoLimitReason } from "../../agents/auth-profiles/model-cooldowns.js";
import { billingPhraseOfStoredProfile } from "../../agents/auth-profiles/routability.js";
import type { AuthProfileStore } from "../../agents/auth-profiles/types.js";
import { usageAccountLabel } from "../../agents/auth-profiles/usage.js";
import { withholdsMemoryNotes, withholdsOperatorFacts } from "../../agents/prompt/operator-section.js";
import { sessionSandboxedOrUnknown } from "../../agents/sandbox/runtime-status.js";
import { sandboxedAccountRef } from "../../agents/tools/sandboxed-profile-ids.js";
import { type BillingPhrase, phraseCanBill } from "../../canon/billing-phrase.js";
import { providerConsumerLabel } from "../../canon/provider-account-subject.js";
import type { PlayerOneConfig } from "../../config/config.js";
import { emitAgentEvent } from "../../infra/agent-events.js";
import { accountAtLimit } from "./entry-account.js";
import type { TurnPick } from "./picked-account.js";
import type { AccountRest } from "./resting.js";
import { forgetUntoldMove, keepUntoldMove, untoldMoveOf } from "./yes-elsewhere.js";

/** How the account bills for this model, as its key is stored or as the model's provider does, whichever can bill. */
function billingOf(store: AuthProfileStore, profileId: string, provider: string, modelId?: string): BillingPhrase {
  const stored = billingPhraseOfStoredProfile(store, profileId, modelId);
  return phraseCanBill(stored) ? stored : billingPhraseOfStoredProfile(store, profileId, modelId, provider);
}

export type LimitMoves = {
  /** An account refused this request, with the rest it got: at a limit, which may rest nothing, or for no limit. */
  met: (profileId: string, rest: AccountRest | undefined) => void;
  /** The conversation was given this account before any has served it. */
  placed: (profileId: string) => void;
  /** This account served: the chat is told when it can bill and another was left at its limit. */
  served: (profileId: string, turn: TurnPick) => void;
};

/** One request's view. A move no turn runs to tell of is kept, and told in the chat's next turn. */
export function limitMovesOf(params: {
  cfg?: PlayerOneConfig;
  store: AuthProfileStore;
  sessionKey: string;
  provider: string;
  modelId?: string;
  /** The conversation's own key, under which an untold move is kept. */
  moveKey: string;
  /** The account the conversation was on as the request came; none for one that starts. */
  startedOn?: string;
  /** The pool's accounts that may serve, in order. */
  listed: readonly string[];
}): LimitMoves {
  const { store, provider, modelId, startedOn, listed } = params;
  const key = `${params.moveKey}\u0000limit`;
  const met = new Set<string>();
  // The account it was on, else the first in the list ahead of the one that serves: one behind it is no reason.
  const leftFor = (served: string): string | undefined =>
    startedOn === served
      ? undefined
      : [...(startedOn ? [startedOn] : []), ...listed.slice(0, Math.max(0, listed.indexOf(served)))].find(
          (profileId) => profileId !== served && (met.has(profileId) || accountAtLimit(store, profileId, modelId)),
        );
  const canBill = (profileId: string) => phraseCanBill(billingOf(store, profileId, provider, modelId));
  return {
    met: (profileId, rest) => {
      // A router says the same way that it rests the account after a provider overload, has no sign-in for it or was
      // told the model isn't there. None of these is a limit.
      const reason = rest?.reason ?? (modelId ? getActiveModelCooldown(store, profileId, modelId)?.reason : undefined);
      if (!isNoLimitReason(reason) && !isAccountResting(profileId, modelId)) {
        met.add(profileId);
      }
    },
    placed: (profileId) => {
      const from = leftFor(profileId);
      if (from && canBill(profileId)) {
        keepUntoldMove(key, from);
      }
    },
    served: (profileId, turn) => {
      const from = untoldMoveOf(key) ?? leftFor(profileId);
      if (!from || from === profileId || !canBill(profileId)) {
        forgetUntoldMove(key);
        return;
      }
      if (!turn.runId) {
        keepUntoldMove(key, from);
        return;
      }
      forgetUntoldMove(key);
      announceLimitMove({ ...params, runId: turn.runId, turn, from, served: profileId });
    },
  };
}

/** A sandboxed session's line names both accounts by their stand-ins, and the operator's sentence rides apart. */
function announceLimitMove(params: {
  cfg?: PlayerOneConfig;
  store: AuthProfileStore;
  sessionKey: string;
  provider: string;
  modelId?: string;
  runId: string;
  turn: TurnPick;
  from: string;
  served: string;
}): void {
  const { store, turn, from, served } = params;
  const told = `limit\u0000${from}\u0000${served}`;
  if (turn.announced.has(told)) {
    return;
  }
  turn.announced.add(told);
  const accounts = readStoredAccounts(store);
  const fromLabel = usageAccountLabel(store, from, accounts);
  const toLabel = usageAccountLabel(store, served, accounts);
  const bills =
    billingOf(store, served, params.provider, params.modelId) === "plan_can_cost_extra"
      ? "which is on a plan that can cost extra"
      : "which bills per use";
  const text = `${fromLabel} is at its limit; this chat now runs on ${toLabel}, ${bills}.`;
  const sandboxed =
    sessionSandboxedOrUnknown({ cfg: params.cfg, sessionKey: params.sessionKey }) ||
    withholdsOperatorFacts({ sessionKey: params.sessionKey }) ||
    withholdsMemoryNotes({ sessionKey: params.sessionKey });
  const fromRef = sandboxedAccountRef(from);
  const toRef = sandboxedAccountRef(served);
  const family = providerConsumerLabel(store.profiles[from]?.provider);
  emitAgentEvent({
    runId: params.runId,
    sessionKey: params.sessionKey,
    stream: "lifecycle",
    data: {
      phase: "account_failover",
      ...(sandboxed
        ? {
            fromProfileId: fromRef,
            toProfileId: toRef,
            fromLabel: fromRef,
            toLabel: toRef,
            text: `This chat's ${family} account (${fromRef}) is at its limit; this chat now runs on another ${family} account (${toRef}), ${bills}.`,
            operatorText: text,
          }
        : { fromProfileId: from, toProfileId: served, fromLabel, toLabel, text }),
    },
  });
}
