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

/** What a switch that is on means for the bound kinds, where the order chooses once. */
const ON_MEANS: Partial<Record<RoutingKind, string>> = {
  embedding: "New memory indexes may be built on it.",
  "live-voice": "An agent with no voice of its own may start a call on it.",
};

export const USED_FOR_WORDS = {
  on: "Used automatically.",
  off: "Only when you pick it.",
  held: "Off until you choose what it is used for.",
} as const;

/** The quiet line under a kind: what its switch, as it stands, means. */
export function usedForNote(kind: RoutingKind, on: boolean, held = false): string {
  if (on) return ON_MEANS[kind] ?? USED_FOR_WORDS.on;
  return held ? USED_FOR_WORDS.held : USED_FOR_WORDS.off;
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
