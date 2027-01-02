/**
 * The same card for a failure without `noAnswer`: one stored before the runtime sent it, or sent by an older runtime.
 * Those carry a row for each model tried and a text full of advice, never the accounts. The card keeps what is sure,
 * offers nothing that would send the message, and moves the old text into Details.
 */

import type { TerminalModelFailurePresentation } from "@/lib/llm-error-classifier";
import { localizeResetTimeInMessage } from "@/lib/modelAvailability";
import { noAnswerCard, type NoAnswerCard } from "./card";

const ANOTHER = { kind: "pick-model", label: "Choose another model" } as const;

/** Failures with a card of their own: the conversation, or Arc itself, is what stopped the turn. */
const OWN_CARD = new Set(["format", "invalid_config", "gateway_restarting", "own_fault", "context_too_small"]);

/** Whether no account could answer. The Player One AI allowance keeps its card with its two ways on (`links`). */
export function isNoAnswerFailure(failure: TerminalModelFailurePresentation): boolean {
  return (
    !OWN_CARD.has(failure.reason) && !failure.links?.length && (!!failure.noAnswer || failure.action.path !== "/")
  );
}

export function isCalmFreeTrialFailure(f: TerminalModelFailurePresentation | null): boolean {
  if (!f) return false;
  if (isNoAnswerFailure(f) && f.noAnswer?.cause?.reason === "trial_busy") return true;
  if (!f.links?.length) return false;
  return f.attempts.some(
    (a) =>
      a.code === "player_one_plan_used_up" &&
      (a.provider === "player-one-trial" ||
        (a.provider === "player-one-provider" && a.model === "player-one-ai")),
  );
}

/** The runtime's titles for a turn that asked no model. Its reason alone doesn't tell these from an empty pool. */
const NOTHING_ASKED: Readonly<Record<string, string>> = {
  "No model provider is connected": "nothing_connected",
  "No model is selected": "all_only_when_picked",
  "Every chat account is off in Arc": "all_off_in_arc",
};

export function olderNoAnswerCard(
  failure: TerminalModelFailurePresentation,
  nameOf: (ref: string) => string,
  now: number,
): NoAnswerCard {
  const asked = failure.attempts[0];
  // Rows from before `resetAt` carry the time only on the models tried; the text speaks of the soonest.
  const times = failure.attempts.flatMap((a) => (a.reason === "rate_limit" && a.until !== undefined ? [a.until] : []));
  const resetAt = failure.resetAt ?? (times.length > 0 ? Math.min(...times) : undefined);
  const old = { name: failure.title, lines: [localizeResetTimeInMessage(failure.message, resetAt, now)] };
  const accounts =
    failure.action.path === "/admin/accounts" && (failure.reason.startsWith("auth") || !asked)
      ? { main: { kind: "link", to: "/admin/accounts", label: "Open Accounts & Pools" } as const }
      : {};
  if (!asked) {
    const reason = NOTHING_ASKED[failure.title];
    if (!reason) {
      return {
        title: "No account can answer right now",
        lines: [{ text: `${failure.title}.` }],
        ...accounts,
        others: [ANOTHER],
        details: [old],
      };
    }
    // An old row doesn't say whose message failed.
    const card = noAnswerCard(
      { accounts: [], cause: { reason }, mayHaveActed: false, ownMessage: false },
      { canPress: false, now },
    );
    return { ...card, details: [old] };
  }
  return {
    // A picked account its router no longer lists comes without a model.
    title: asked.model
      ? `${nameOf(`${asked.provider}/${asked.model}`)} can't answer right now`
      : "No account can answer right now",
    lines: [{ text: /[.!?]$/.test(failure.title) ? failure.title : `${failure.title}.` }],
    ...accounts,
    others: [ANOTHER],
    details: [old],
  };
}
