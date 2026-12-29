import { MEANING_INDEX_STILL_USES_PROVIDER } from "@/components/routing-list/copy";
import { usesThatBill, type UsedForAnswer, type UsedForRow } from "@/gateway/accountUsedFor";
import { BILLING_LABELS } from "@/lib/billingPhrase";
import { ROUTING_KIND_LABELS, type RoutingKind } from "@/lib/provider-kinds";

/**
 * The words of the Used for panel, the last step of adding a provider and the
 * Accounts page's top line (routing experience, section 05). They say what a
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
  modelsOff: "Not used automatically: its models for this are switched off on the kind's page.",
  held: "Waiting for your OK: not used automatically until you allow it.",
  needsOk: "Needs your OK: it can bill, so switch it on to use it automatically.",
  notUsedInArc: "Not used: this account is switched off in Arc.",
} as const;

const DAY = new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "short", year: "numeric" });

/**
 * When the operator said yes to a use that bills, from the runtime's record: "Allowed by you on 16 Nov 2026.", or,
 * for a use the upgrade found already on, "On before 16 Nov 2026.". Nothing for a use that cannot bill.
 */
export function allowedWords(row: UsedForRow): string | undefined {
  if (!row.canBill || !row.allowed) return undefined;
  const day = DAY.format(new Date(row.allowed.at));
  return row.allowed.by === "upgrade" ? `On before ${day}.` : `Allowed by you on ${day}.`;
}

/** A key on for its plan's models only: what is used, what still waits, and how to allow it. */
export function planInUseWords(planLabel: string, kind: RoutingKind): string {
  return (
    `Used automatically for ${planLabel} models. Other models on this key bill per use and need your OK.` +
    ` To allow them, switch ${ROUTING_KIND_LABELS[kind]} off and on again.`
  );
}

/**
 * What a corrected plan answer switched off besides the uses: the models allowed one by one, each only for a use that
 * is off now. The runtime names a model once for each use it was allowed for; here it counts once.
 */
export function clearedWithPlanAnswer(cleared: readonly string[], providerName: string): string | undefined {
  const count = new Set(cleared).size;
  if (count === 0) return undefined;
  const models = count === 1 ? "the model you allowed on its own" : `the ${count} models you allowed one by one`;
  return `For the uses that are off now, Arc no longer uses ${models} on ${providerName} by itself.`;
}

/** A kind's label inside a sentence: "chat", "reading PDFs". */
export function midSentence(label: string): string {
  return label ? label.charAt(0).toLowerCase() + label.slice(1) : label;
}

/**
 * Under Chat on an account whose plan answer is no: what its Chat switch means for the coding harnesses. Said only
 * where the use can bill, since one that can't is no matter of a yes.
 */
export const HARNESSES_FOLLOW_CHAT =
  "Coding harnesses on an account pool use this account only while Chat is on, unless you allowed it for that harness.";

/** Why a use another plan covers is off, naming those plans' accounts where they can be named. */
export function coveredWords(
  kind: RoutingKind,
  coveredBy: readonly string[],
  nameOf: (profileId: string) => string | undefined,
): string {
  const names = [...new Set(coveredBy.map(nameOf).filter((name): name is string => Boolean(name)))];
  const covers = names.length === 0 ? "A plan you have covers" : `${listSentence(names)} ${names.length === 1 ? "covers" : "cover"}`;
  return `${USED_FOR_WORDS.off} ${covers} ${ROUTING_KIND_LABELS[kind]} automatically.`;
}

/** What a switch that is on means for the bound kinds, where the order chooses once. */
function boundOnWords(kind: RoutingKind, position: number | undefined): string | undefined {
  if (kind === "live-voice") {
    return position === 1
      ? "A call for an agent with no voice of its own starts on it."
      : "An agent with no voice of its own may start a call on it.";
  }
  return undefined;
}

/** The note for a kind that is on at the account level while none of its models are in the automatic list. */
export function modelsOffWords(kind: RoutingKind, meaningIndexUsesEmbedding = false): string {
  return kind === "embedding" && meaningIndexUsesEmbedding ? MEANING_INDEX_STILL_USES_PROVIDER : USED_FOR_WORDS.modelsOff;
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
  routerName?: string,
  meaningIndexUsesEmbedding = false,
): string {
  if (row.planInUse && !inStep) {
    return on ? planInUseWords(row.planInUse.label, row.kind) : USED_FOR_WORDS.off;
  }
  if (on) {
    if (row.routable && row.modelsOff && !inStep) return modelsOffWords(row.kind, meaningIndexUsesEmbedding);
    const position = row.routable ? row.position : undefined;
    const lead = boundOnWords(row.kind, position) ?? (position ? choiceWords(position) : USED_FOR_WORDS.on);
    // The record speaks only for the use as the runtime has it: not for a switch the person just moved.
    const yes = row.routable && !inStep ? allowedWords(row) : undefined;
    return yes ? `${lead} ${yes}` : lead;
  }
  if (row.why === "not_used_in_arc") return USED_FOR_WORDS.notUsedInArc;
  if (row.why === "needs_ok" && !inStep) return USED_FOR_WORDS.needsOk;
  if (row.why === "held" && !inStep) return USED_FOR_WORDS.held;
  const trimmedRouter = routerName?.trim();
  if (trimmedRouter && !inStep) {
    return `${trimmedRouter} covers ${ROUTING_KIND_LABELS[row.kind]}.`;
  }
  if (row.why === "plan_covers") return coveredWords(row.kind, row.coveredBy ?? [], nameOf);
  return USED_FOR_WORDS.off;
}

/** The closed panel's one line: "Used for Chat, Describing images and Reading PDFs. All in your plan." */
export function usedForSummary(rows: readonly UsedForRow[]): string {
  const on = rows.filter((row) => row.routable && !row.modelsOff).map((row) => ROUTING_KIND_LABELS[row.kind]);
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

/** The uses switched on that can bill: how many, and whether every one only "can cost extra". */
function billingUsesOn(rows: readonly UsedForRow[], on: Readonly<Partial<Record<RoutingKind, boolean>>>) {
  const billing = rows.filter((row) => row.canBill && on[row.kind]);
  return { count: billing.length, extra: billing.every((row) => row.phrase === "plan_can_cost_extra") };
}

/** "1 use bills per use.", "2 uses bill per use.", or "1 use can cost extra." where a plan covers the rest. */
export function billingUsesLine(count: number, extra: boolean): string {
  const uses = count === 1 ? "1 use" : `${count} uses`;
  if (extra) return `${uses} can cost extra.`;
  return `${uses} ${count === 1 ? "bills" : "bill"} per use.`;
}

/**
 * The last step's title. Only a key its provider checked, or a sign-in, "is connected"; a key linked without a check
 * "is added", and so is an account the runtime couldn't answer for (null). While the answer is on its way the title is
 * the name alone.
 */
export function lastStepTitle(accountName: string, answer: UsedForAnswer | null | undefined): string {
  if (answer === undefined) return accountName;
  return `${accountName} is ${answer === null || answer.keyUnchecked ? "added" : "connected"}`;
}

/** Under that title, straight after the add. A step opened again later leaves it out: Test may have been pressed since. */
export const LAST_STEP_KEY_UNCHECKED =
  "Arc hasn't confirmed yet that this key works. To check it, press Test in its window on Accounts & Pools.";

/**
 * The last step's primary button, always: beside "Use it only when I pick it" it says what it does, whether or not
 * anything can bill (operator, 17 Nov: "Just write 'Use automatically'"). Only the line above the buttons changes.
 */
export const LAST_STEP_AUTOMATIC = "Use automatically";

/** In place of the billing line when every use is switched off: "Use automatically" would make nothing automatic. */
export const LAST_STEP_SWITCH_ON_FIRST = "Switch on a use first.";

/** True when the account has uses and every one is switched off, so "Use automatically" has nothing to switch on. */
export function lastStepNothingOn(rows: readonly UsedForRow[], on: Readonly<Partial<Record<RoutingKind, boolean>>>): boolean {
  return rows.length > 0 && rows.every((row) => on[row.kind] !== true);
}

/**
 * The line above the last step's buttons that says what pressing "Use automatically" lets bill ("2 uses bill per
 * use."): the count the button's label carried before it said what it does. Nothing when nothing switched on can bill.
 */
export function lastStepBillingLine(rows: readonly UsedForRow[], on: Readonly<Partial<Record<RoutingKind, boolean>>>): string | undefined {
  const { count, extra } = billingUsesOn(rows, on);
  return count === 0 ? undefined : billingUsesLine(count, extra);
}

/** Why a key that bills per use starts where it does in the last step: beside the free trial, it also starts on for Chat. */
export function lastStepPerUseWhy(rows: readonly UsedForRow[]): string {
  return rows.some((row) => row.endsTrial && row.proposed === "routable")
    ? "This key bills per use, so it starts on only for Chat, in place of your free trial, and where nothing in your plans can do the job."
    : "This key bills per use, so it is on only where nothing in your plans can do the job.";
}

/** What “Use automatically” ends while Chat is switched on beside the free trial. */
export const AUTOMATIC_ENDS_TRIAL = `“${LAST_STEP_AUTOMATIC}” with Chat on ends your free Player One AI.`;

/** What the Chat switch itself ends, where a switch saves at once. */
export const CHAT_ON_ENDS_TRIAL = "Switching Chat on ends your free Player One AI.";

/** Said above the last step's buttons while Chat is switched on beside the free trial: confirming it ends the trial. */
export function lastStepEndsTrial(
  rows: readonly UsedForRow[],
  on: Readonly<Partial<Record<RoutingKind, boolean>>>,
): string | undefined {
  return rows.some((row) => row.endsTrial && on[row.kind]) ? AUTOMATIC_ENDS_TRIAL : undefined;
}

/** What one answer says, as a string two answers can be compared by: each kind, whether it is on, and how it bills. */
function usedForSignature(rows: readonly UsedForRow[]): string {
  return [...rows]
    .sort((a, b) => a.kind.localeCompare(b.kind))
    .map((row) => `${row.kind}:${row.routable ? "on" : "off"}:${row.phrase}`)
    .join("|");
}

/**
 * The Used for line of a group of accounts, said once. The accounts of a group
 * share a type, so most often they share an answer too: the rows, once, are the
 * group's line. When one differs (a use switched off on one account only), the
 * line is still the one most of the group shares (the first of them on a tie),
 * and the account that differs gets a short sentence saying how: "Not used for
 * Reading PDFs.". `differences[i]` is account i's, undefined when it matches or
 * has no answer. The panel's switches stay per account; nothing here writes.
 */
export function groupUsedFor(answers: ReadonlyArray<UsedForAnswer | undefined>): {
  shared: UsedForRow[] | undefined;
  differences: Array<string | undefined>;
} {
  const counts = new Map<string, { count: number; rows: UsedForRow[] }>();
  for (const answer of answers) {
    if (!answer || answer.rows.length === 0) continue;
    const signature = usedForSignature(answer.rows);
    const seen = counts.get(signature);
    if (seen) seen.count += 1;
    else counts.set(signature, { count: 1, rows: answer.rows });
  }
  let shared: { count: number; rows: UsedForRow[] } | undefined;
  for (const entry of counts.values()) if (!shared || entry.count > shared.count) shared = entry;
  if (!shared) return { shared: undefined, differences: answers.map(() => undefined) };
  const sharedRows = shared.rows;
  const sharedSignature = usedForSignature(sharedRows);
  const sharedByKind = new Map(sharedRows.map((row) => [row.kind, row]));
  return {
    shared: sharedRows,
    differences: answers.map((answer) => {
      if (!answer || answer.rows.length === 0 || usedForSignature(answer.rows) === sharedSignature) return undefined;
      const here = new Map(answer.rows.map((row) => [row.kind, row]));
      const names = (kinds: RoutingKind[]) => listSentence(kinds.map((kind) => ROUTING_KIND_LABELS[kind]));
      const not = sharedRows.filter((row) => row.routable && !here.get(row.kind)?.routable).map((row) => row.kind);
      const also = answer.rows.filter((row) => row.routable && !sharedByKind.get(row.kind)?.routable).map((row) => row.kind);
      const billed = answer.rows.filter((row) => {
        const other = sharedByKind.get(row.kind);
        return row.routable && other?.routable && other.phrase !== row.phrase;
      });
      const parts = [
        not.length > 0 ? `Not used for ${names(not)}.` : undefined,
        also.length > 0 ? `Also used for ${names(also)}.` : undefined,
        ...billed.map((row) => `${ROUTING_KIND_LABELS[row.kind]} is ${BILLING_LABELS[row.phrase].toLowerCase()}.`),
      ].filter((part): part is string => Boolean(part));
      return parts.join(" ");
    }),
  };
}
