import { usesThatBill, type UsedForAnswer, type UsedForRow } from "@/gateway/accountUsedFor";
import { BILLING_LABELS } from "@/lib/billingPhrase";
import { ROUTING_KIND_LABELS, type RoutingKind } from "@/lib/provider-kinds";

/**
 * The words of the Used for panel, the last step of adding a provider and the
 * Providers page's top line (routing experience, section 05). They say what a
 * switch does and count the runtime's rows; they say nothing the runtime did
 * not answer: why a kind is off (a plan that covers it) and where an account
 * comes in a kind's order are not on the rows it sends.
 */

export function listSentence(names: readonly string[]): string {
  if (names.length <= 1) return names.join("");
  return `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
}

const ORDINALS = ["First", "Second", "Third", "Fourth", "Fifth"];

/** "First choice.", "Second choice.", ... "Choice 7.": where the account's provider comes in the kind's order. */
export function choiceWords(position: number): string {
  const ordinal = ORDINALS[position - 1];
  return ordinal ? `${ordinal} choice.` : `Choice ${position}.`;
}

export const USED_FOR_WORDS = {
  on: "Used automatically.",
  off: "Only when you pick it.",
  held: "Off until you choose what it is used for.",
} as const;

/** What a switch that is on means for the bound kinds, where the order chooses once. */
function boundOnWords(kind: RoutingKind, position: number | undefined): string | undefined {
  if (kind === "embedding") {
    return position === 1 ? "New memory indexes are built on it." : "New memory indexes may be built on it.";
  }
  if (kind === "live-voice") {
    return position === 1
      ? "A call for an agent with no voice of its own starts on it."
      : "An agent with no voice of its own may start a call on it.";
  }
  return undefined;
}

/**
 * The quiet line under a kind, as frames 1 and 2 word it, from the runtime's
 * answer for the row and where its switch stands: where the account comes in
 * the kind's order when it is on, and why it is off when it is ("Off: Claude
 * and ChatGPT cover chat."). `nameOf` names a plan account the runtime says
 * covers the kind. In the last step the switch is the person's, so a use they
 * switched off is only when they pick it, whatever held it before.
 */
export function usedForNote(
  row: UsedForRow,
  on: boolean,
  nameOf: (profileId: string) => string | undefined,
  inStep = false,
): string {
  if (on) {
    const position = row.routable ? row.position : undefined;
    return boundOnWords(row.kind, position) ?? (position ? choiceWords(position) : USED_FOR_WORDS.on);
  }
  if (row.why === "plan_covers") {
    const names = [...new Set((row.coveredBy ?? []).map(nameOf).filter((name): name is string => Boolean(name)))];
    const kind = ROUTING_KIND_LABELS[row.kind].toLowerCase();
    if (names.length > 0) return `Off: ${listSentence(names)} ${names.length === 1 ? "covers" : "cover"} ${kind}.`;
    return `Off: a plan you have covers ${kind}.`;
  }
  if (row.why === "held" && !inStep) return USED_FOR_WORDS.held;
  return inStep ? USED_FOR_WORDS.off : `Off: ${USED_FOR_WORDS.off.charAt(0).toLowerCase()}${USED_FOR_WORDS.off.slice(1)}`;
}

/** The panel opens by itself when a use can bill or a kind is switched off; otherwise it is one line. */
export function usedForOpensByItself(answer: UsedForAnswer | undefined): boolean {
  if (!answer) return false;
  return usesThatBill(answer.rows).length > 0 || answer.rows.some((row) => !row.routable);
}

/** The closed panel's one line: "Used for Chat, Describing images and Reading PDFs. All in your plan." */
export function usedForSummary(rows: readonly UsedForRow[]): string {
  const on = rows.filter((row) => row.routable).map((row) => ROUTING_KIND_LABELS[row.kind]);
  const lead = on.length > 0 ? `Used for ${listSentence(on)}.` : "Used only when you pick it.";
  const phrases = new Set(rows.map((row) => row.phrase));
  const only = phrases.size === 1 ? [...phrases][0] : undefined;
  return only && !rows[0]?.canBill ? `${lead} All ${BILLING_LABELS[only].toLowerCase()}.` : lead;
}

/** The open panel's counts: "2 on, 3 off, 2 can bill". */
export function usedForCounts(rows: readonly UsedForRow[]): string {
  const on = rows.filter((row) => row.routable).length;
  const bill = usesThatBill(rows).length;
  return `${on} on, ${rows.length - on} off${bill > 0 ? `, ${bill} can bill` : ""}`;
}

/** The last step's Done: "Done: 2 uses will bill per use", or "Done" when nothing switched on can bill. */
export function lastStepDoneLabel(rows: readonly UsedForRow[], on: Readonly<Partial<Record<RoutingKind, boolean>>>): string {
  const billing = rows.filter((row) => row.canBill && on[row.kind]);
  if (billing.length === 0) return "Done";
  const uses = billing.length === 1 ? "1 use" : `${billing.length} uses`;
  const extra = billing.every((row) => row.phrase === "plan_can_cost_extra");
  return `Done: ${uses} ${extra ? "can cost extra" : "will bill per use"}`;
}
