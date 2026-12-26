/**
 * The one way an agent turns an account's use switch ON (Use in Arc, T-1207, Mai's ruling 7 Dec 2026 04:56): the
 * operator's own yes on an approval card. The agent's own `confirm_required` token never turns one on. Turning a switch
 * OFF stays the agent's and takes effect at once (`account_use`), or keeps its own confirm step (`agent_use`).
 *
 * The card does not hold the agent's turn (T-1207, Frank 7 Dec 2026 15:26, "Yes, don't block"): the tool is answered
 * at once that it asked, and the switch is written on the operator's yes, by this module alone, only if it is still as
 * the card showed it (`asAsked`, checked under the store's lock). Then the asking chat is told: turned on, said no, no
 * answer in time, or changed since. The card is the pending take-on card (`policy/take-on-card.ts`): one waits per
 * chat, as before.
 */

import type { AccountUseSetting } from "../../canon/account-use.js";
import type { TurnOnAsAsked, TurnOnChange } from "../auth-profiles/turn-on-as-asked.js";
import { visibleOnCard } from "./policy/card-text.js";
import type { OperatorDeviceTurn } from "./policy/operator-devices.js";
import {
  raiseTakeOnCardPending,
  type TakeOnCardAnswerNote,
  type TakeOnCardPendingDeps,
} from "./policy/take-on-card.js";

/** What `by` records for a switch the operator turned on from an agent's card: the asking session, then why. */
export const APPROVED_ON_CARD = "approved by the operator on the card";

/** What a switch writer answers: the setting written, or why nothing was. */
export type TurnOnWrite =
  | { ok: true; setting: AccountUseSetting }
  | { ok: false; error: "changed"; what: TurnOnChange }
  | { ok: false; error: string };

export type TurnOnAsk<Target extends { profileId: string }> = {
  /** The switch's label as Accounts shows it ("Use in Arc", "Let my agents use it"). */
  label: string;
  /** The account as the operator knows it: what the card shows. */
  accountName: string;
  /**
   * The account as the asking agent may read it, in the tool's answer and the note sent to its chat after the
   * operator answers: a sandboxed caller's stand-in (`sandboxed-profile-ids.ts`). `accountName` when left out.
   */
  agentAccountName?: string;
  /** The provider's warning, with its "Last checked" date when it has one, as the card quotes it. */
  warning?: string;
  sessionKey: string;
  agentId: string;
  /** The asking run: its origin, held for the run, is the one the note to the chat carries (T-1207). */
  runId?: string;
  operatorDeviceTurn?: OperatorDeviceTurn;
  /** Which switch the writer sets, passed to it as is. */
  target: Target;
  /** The switch as the card shows it now: written only if still so. */
  asAsked: TurnOnAsAsked;
  /** The switch's writer, called only on the operator's yes. */
  write: (params: Target & { allowed: true; by: string; asAsked: TurnOnAsAsked }) => Promise<TurnOnWrite>;
  /** Run once the switch is written (the caller's log line). */
  onWritten?: (setting: AccountUseSetting) => void;
};

export type TurnOnAsked =
  | { ok: true; approvalId: string; message: string }
  | { ok: false; error: string; message: string };

/** The card's one sentence: `Turn on "<switch>" for <account>? <warning> (Last checked: <month>)`. */
export function turnOnCardLine(ask: { label: string; accountName: string; warning?: string }): string {
  const warning = ask.warning?.trim();
  return `Turn on "${ask.label}" for ${visibleOnCard(ask.accountName)}?${warning ? ` ${visibleOnCard(warning)}` : ""}`;
}

const CHANGED_WORDS: Record<TurnOnChange, string> = {
  already_on: "it was turned on by someone else meanwhile",
  switch: "somebody set it again meanwhile",
  terms: "the provider's warning or its date moved meanwhile",
};

/**
 * Raise the card and return at once. The switch is written only in the operator's yes branch below, with the card's
 * `by` and the state the card showed.
 */
export async function askOperatorToTurnOn<Target extends { profileId: string }>(
  ask: TurnOnAsk<Target>,
  card: TakeOnCardPendingDeps = {},
): Promise<TurnOnAsked> {
  const sessionKey = ask.sessionKey.trim();
  if (!sessionKey) {
    return {
      ok: false,
      error: "operator_unavailable",
      message: `"${ask.label}" was not turned on: this call has no chat to ask the operator in. Nothing was changed.`,
    };
  }
  // What the agent reads (the answer, the note after the card): never more about the account than it may know.
  const what = `"${ask.label}" for ${ask.agentAccountName ?? ask.accountName}`;
  const onAnswer = async (answer: "yes" | "no" | "expired"): Promise<TakeOnCardAnswerNote> => {
    if (answer === "yes") {
      const written = await ask.write({
        ...ask.target,
        allowed: true,
        by: `${sessionKey}: ${APPROVED_ON_CARD}`,
        asAsked: ask.asAsked,
      });
      if (written.ok) {
        ask.onWritten?.(written.setting);
        return {
          event: "completed",
          text: `The operator said yes on the card, and ${what} is turned on. Continue the task.`,
        };
      }
      return {
        event: "failed",
        text:
          written.error === "changed" && "what" in written
            ? `The operator said yes on the card, but ${what} changed since you asked (${CHANGED_WORDS[written.what]}), so it was not written. Nothing was changed. Check it with action=list before asking again.`
            : `The operator said yes on the card, but ${what} could not be turned on (${written.error}). Nothing was changed.`,
      };
    }
    return answer === "expired"
      ? {
          event: "expired",
          text: `The operator did not answer the card in time, so ${what} stays off. Nothing was changed.`,
        }
      : { event: "denied", text: `The operator said no on the card, so ${what} stays off. Nothing was changed.` };
  };
  const raised = await raiseTakeOnCardPending(
    {
      line: turnOnCardLine(ask),
      ...(ask.agentAccountName !== undefined
        ? { agentLine: turnOnCardLine({ ...ask, accountName: ask.agentAccountName }) }
        : {}),
      turn: ask.operatorDeviceTurn ?? { sessionKey, agentId: ask.agentId, ...(ask.runId ? { runId: ask.runId } : {}) },
      agentId: ask.agentId,
      operatorOnly: true,
    },
    onAnswer,
    card,
  );
  if (!raised.ok) {
    return {
      ok: false,
      error: raised.error === "busy" ? "operator_busy" : "operator_unavailable",
      message: raised.message,
    };
  }
  return {
    ok: true,
    approvalId: raised.approvalId,
    message:
      `I asked the operator on a card to turn on ${what}; nothing is changed until they say yes. ` +
      "Carry on with the rest of your work: you will be told in this chat when they answer. Do not ask again " +
      "meanwhile. If you are not told within about 5 minutes, check the switch with action=list before asking again.",
  };
}
