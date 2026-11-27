import { randomUUID } from "node:crypto";
import { requestExecApprovalDecision } from "../../bash-tools.exec-approval-request.js";
import { DEFAULT_APPROVAL_TIMEOUT_MS } from "../../bash-tools.exec-runtime.js";
import { resolveExecApprovalLeadChat } from "../../exec-approval-lead.js";
import type { OperatorDeviceTurn } from "./operator-devices.js";

/**
 * The operator's own yes for one piece of work taken on from outside that can change things (D-1127-take-on, rule 2;
 * Frank, 27 Nov 2026 12:15, "1 yes / 2 exactly"): a harness send to a harness agent that may change things
 * (`team-chat/runtime.ts`, A-1127-14 (b)) and a changing call on the operator's paired computer or browser
 * (`device-take-over.ts`, A-1127-14 (c)). Built by 7f1f312c for (c) and shared here so both ask the same card.
 *
 * The card is the exec approval card, with Always off (`alwaysAllowPersists: false`) and its command open from the
 * start (`openCommand`): the text is the sentence the operator answers, every outside value in it shown whole and with
 * nothing hidden (`visibleOnCard`). It is raised in the asking chat, or for a helper the operator's lead chat it works
 * for (`exec-approval-lead.ts`). One card waits per session at a time, so no session floods the operator.
 */

export { CARD_QUOTE_MAX_CHARS, CardQuotes, rawOf, visibleOnCard } from "./card-text.js";

/** What the card asks: its sentence, for which turn, by which agent. */
export type TakeOnCardAsk = { id: string; line: string; turn: OperatorDeviceTurn; agentId?: string };

export type TakeOnCardDeps = {
  /** The operator's answer on the card: true for yes, false for no, null for no answer in time. The exec card by default. */
  askOperator?: (ask: TakeOnCardAsk) => Promise<boolean | null>;
};

/** The sessions with a take-on card waiting for the operator: one at a time each. */
const cardsWaiting = new Set<string>();

/** The refusal a second card from the same session meets while one waits. */
export const TAKE_ON_CARD_BUSY =
  "Refused: a card from this session is already waiting for the operator's answer. Wait for it, then ask again. Nothing was done.";

/** Whether a take-on card from this session is waiting for the operator now. */
export function takeOnCardWaiting(sessionKey: string): boolean {
  return cardsWaiting.has(sessionKey.trim());
}

/** The exec approval card, Always off and open: the decision for this one ask, waited on. */
async function askOnExecApprovalCard(ask: TakeOnCardAsk): Promise<boolean | null> {
  const askSessionKey = resolveExecApprovalLeadChat(ask.turn);
  const decision = await requestExecApprovalDecision({
    id: ask.id,
    command: ask.line,
    cwd: "",
    host: "gateway",
    security: "allowlist",
    ask: "always",
    alwaysAllowPersists: false,
    openCommand: true,
    timeoutMs: DEFAULT_APPROVAL_TIMEOUT_MS,
    ...(ask.agentId ? { agentId: ask.agentId } : {}),
    ...(ask.turn.sessionKey ? { sessionKey: ask.turn.sessionKey } : {}),
    ...(askSessionKey ? { askSessionKey } : {}),
  });
  if (decision === null) {
    return null;
  }
  return decision === "allow-once" || decision === "allow-always";
}

/** The operator's answer to one take-on card. */
export type TakeOnCardAnswer = "yes" | "no" | "expired" | "busy";

/**
 * Raise one take-on card and wait for the operator: "yes", "no" (a no, or a card that could not be raised), "expired"
 * (no answer in time), or "busy" when a card from this session is already waiting. The session's place is taken before the first
 * wait, so a caller that does not await still holds it.
 */
export async function raiseTakeOnApprovalCard(
  ask: { id?: string; line: string; turn: OperatorDeviceTurn; agentId?: string },
  deps: TakeOnCardDeps = {},
): Promise<TakeOnCardAnswer> {
  const sessionKey = ask.turn.sessionKey?.trim();
  if (!sessionKey) {
    return "no";
  }
  if (cardsWaiting.has(sessionKey)) {
    return "busy";
  }
  cardsWaiting.add(sessionKey);
  try {
    const yes = await (deps.askOperator ?? askOnExecApprovalCard)({
      id: ask.id ?? randomUUID(),
      line: ask.line,
      turn: ask.turn,
      ...(ask.agentId ? { agentId: ask.agentId } : {}),
    });
    return yes === null ? "expired" : yes ? "yes" : "no";
  } catch {
    return "no";
  } finally {
    cardsWaiting.delete(sessionKey);
  }
}

/** Test-only: forget every waiting card. */
export function clearTakeOnCardsForTest(): void {
  cardsWaiting.clear();
}
