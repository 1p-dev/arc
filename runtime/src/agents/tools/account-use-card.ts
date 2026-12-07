/**
 * The one way an agent turns an account's use switch ON (Use in Arc, T-1207, Mai's ruling 7 Dec 2026 04:56): the
 * operator's own yes on an approval card. Before this, `account_use` and `agent_use` took the agent's own
 * `confirm_required` token, which the agent could hand back itself. Turning a switch OFF stays the agent's and takes
 * effect at once (`account_use`), or keeps its own confirm step (`agent_use`).
 *
 * The card is the take-on card (`policy/take-on-card.ts`), as the shared-router cooldown clear raises it: one card
 * waits per session, and no answer, a no, an expired card or a busy session all write nothing.
 */

import { visibleOnCard } from "./policy/card-text.js";
import type { OperatorDeviceTurn } from "./policy/operator-devices.js";
import { raiseTakeOnApprovalCard, TAKE_ON_CARD_BUSY, type TakeOnCardDeps } from "./policy/take-on-card.js";

/** What `by` records for a switch the operator turned on from an agent's card: the asking session, then why. */
export const APPROVED_ON_CARD = "approved by the operator on the card";

export type TurnOnAsk = {
  /** The switch's label as Accounts shows it ("Use in Arc", "Let my agents use it"). */
  label: string;
  /** The account as the operator knows it. */
  accountName: string;
  /** The provider's warning, with its "Last checked" date when it has one. */
  warning?: string;
  sessionKey: string;
  agentId: string;
  operatorDeviceTurn?: OperatorDeviceTurn;
};

export type TurnOnVerdict = { ok: true; by: string } | { ok: false; error: string; message: string };

/** The card's one sentence: `Turn on "<switch>" for <account>? <warning> (Last checked: <month>)`. */
export function turnOnCardLine(ask: Pick<TurnOnAsk, "label" | "accountName" | "warning">): string {
  const warning = ask.warning?.trim();
  return `Turn on "${ask.label}" for ${visibleOnCard(ask.accountName)}?${warning ? ` ${visibleOnCard(warning)}` : ""}`;
}

/** Raise the card and wait: the `by` to write on the operator's yes, else the plain refusal naming what happened. */
export async function askOperatorToTurnOn(ask: TurnOnAsk, deps: TakeOnCardDeps = {}): Promise<TurnOnVerdict> {
  const sessionKey = ask.sessionKey.trim();
  if (!sessionKey) {
    return {
      ok: false,
      error: "operator_unavailable",
      message: `"${ask.label}" was not turned on: this call has no chat to ask the operator in. Nothing was changed.`,
    };
  }
  const answer = await raiseTakeOnApprovalCard(
    {
      line: turnOnCardLine(ask),
      turn: ask.operatorDeviceTurn ?? { sessionKey, agentId: ask.agentId },
      agentId: ask.agentId,
    },
    deps,
  );
  if (answer === "yes") {
    return { ok: true, by: `${sessionKey}: ${APPROVED_ON_CARD}` };
  }
  if (answer === "busy") {
    return { ok: false, error: "operator_busy", message: TAKE_ON_CARD_BUSY };
  }
  return {
    ok: false,
    error: answer === "expired" ? "operator_no_answer" : "operator_declined",
    message:
      answer === "expired"
        ? `The operator did not answer the card in time, so "${ask.label}" stays off for ${ask.accountName}. Nothing was changed.`
        : `The operator said no on the card, so "${ask.label}" stays off for ${ask.accountName}. Nothing was changed.`,
  };
}
