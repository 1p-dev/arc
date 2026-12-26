import { billingPhraseFromWire, type BillingPhrase } from "@/lib/billingPhrase";
import { isRoutingKind, type RoutingKind } from "@/lib/provider-kinds";

/**
 * Whether an account is on a plan, as the runtime asks it and answers it: the
 * card in the chat, the account's window and the connect screen all draw it
 * from here. How each answer bills, which uses start on with it and which
 * accounts cover a use are the runtime's facts; the page derives none of them.
 */

/** The question's words: the provider's own from its catalogue entry, or this page's where it has none. */
export interface PlanWords {
  /** The switch: "This account is on a plan". */
  label: string;
  /** Under the switch, on and off: what each answer means for the bill. */
  on: string;
  off: string;
  /** The answer's name beside Yes or No: "On a plan". */
  fact: string;
  /** The answer inside a sentence: "on a plan", "not on a plan". */
  answeredOn: string;
  answeredOff: string;
}

/** The accounts (profile ids) whose plan covers a use, by kind. */
export type PlanCover = Partial<Record<RoutingKind, string[]>>;

/** What either answer means: how the uses bill, and which of them another plan covers when this account has none. */
export interface PlanTerms {
  on: BillingPhrase;
  off: BillingPhrase;
  coveredBy: PlanCover;
  words?: PlanWords;
}

/** The question while nobody has answered it, with the uses that start on with each answer. */
export interface PlanQuestion extends PlanTerms {
  onKinds: RoutingKind[];
  offKinds: RoutingKind[];
}

/** The saved answer, which the operator can correct. */
export interface PlanAnswer extends PlanTerms {
  onPlan: boolean;
  /** False for an account nobody was asked about, which only counts as on a plan. */
  answered: boolean;
}

const WORD_FIELDS = ["label", "on", "off", "fact", "answeredOn", "answeredOff"] as const satisfies ReadonlyArray<
  keyof PlanWords
>;

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

/** A provider's own words, all of them or none: mixed with the page's they would ask two questions at once. */
export function parsePlanWords(value: unknown): PlanWords | undefined {
  if (!isRecord(value)) return undefined;
  const words: Partial<PlanWords> = {};
  for (const field of WORD_FIELDS) {
    const text = value[field];
    if (typeof text !== "string" || !text.trim()) return undefined;
    words[field] = text.trim();
  }
  return words as PlanWords;
}

/** The provider's own words, or the page's for a provider that has none. */
export function planWordsFor(words: PlanWords | undefined, providerName: string): PlanWords {
  if (words) return words;
  const flatFee = `Turn this on if this ${providerName} account is paid by a flat fee rather than per use.`;
  return {
    label: "This account is on a plan",
    on: flatFee,
    off: flatFee,
    fact: "On a plan",
    answeredOn: "on a plan",
    answeredOff: "not on a plan",
  };
}

/** A list of kinds, or nothing when one of them is not a kind this build knows: a dropped one could be a use that bills. */
function parseKinds(value: unknown): RoutingKind[] | undefined {
  return Array.isArray(value) && value.every(isRoutingKind) ? [...value] : undefined;
}

function parseCover(value: unknown): PlanCover {
  if (!isRecord(value)) return {};
  const cover: PlanCover = {};
  for (const [kind, ids] of Object.entries(value)) {
    if (!isRoutingKind(kind) || !Array.isArray(ids)) continue;
    const named = ids.filter((id): id is string => typeof id === "string" && id.length > 0);
    if (named.length > 0) cover[kind] = named;
  }
  return cover;
}

function parseTerms(value: Record<string, unknown>): PlanTerms | undefined {
  const on = billingPhraseFromWire(value.on);
  const off = billingPhraseFromWire(value.off);
  if (!on || !off) return undefined;
  const words = parsePlanWords(value.words);
  return { on, off, coveredBy: parseCover(value.coveredBy), ...(words ? { words } : {}) };
}

/** The open question off the wire, or nothing when this build cannot read all of it. */
export function parsePlanQuestion(value: unknown): PlanQuestion | undefined {
  if (!isRecord(value)) return undefined;
  const terms = parseTerms(value);
  const onKinds = parseKinds(value.onKinds);
  const offKinds = parseKinds(value.offKinds);
  return terms && onKinds && offKinds ? { ...terms, onKinds, offKinds } : undefined;
}

/** The saved answer off the wire, or nothing when this build cannot read it: it is then shown without a way to change it. */
export function parsePlanAnswer(value: unknown): PlanAnswer | undefined {
  if (!isRecord(value) || typeof value.onPlan !== "boolean") return undefined;
  const terms = parseTerms(value);
  return terms ? { ...terms, onPlan: value.onPlan, answered: value.answered !== false } : undefined;
}

/** The saved answer as Billing shows it. */
export function planAnswerValue(answer: Pick<PlanAnswer, "onPlan" | "answered">): string {
  const value = answer.onPlan ? "Yes" : "No";
  return answer.answered ? value : `Not answered, Arc assumes ${value}`;
}

/** What an `onboard.status` row says about its account being on a plan. */
export interface PlanStatusRow {
  /** Also true for an account that only counts as on a plan, where the provider's are on one unless declined. */
  accountPlan?: boolean;
  accountPlanDeclined?: boolean;
  /** The last step of adding the account is still open. */
  placeStepOpen?: boolean;
  catalogueAccount?: { planUnlessDeclined?: boolean };
}

/**
 * The saved answer as far as an `onboard.status` row can tell, for a window whose `providers.usedFor` answer isn't
 * there: nothing where the row reads the same for an account nobody answered for.
 */
export function savedPlanOf(row: PlanStatusRow): boolean | undefined {
  if (row.accountPlanDeclined === true) return false;
  return row.accountPlan === true && row.catalogueAccount?.planUnlessDeclined !== true ? true : undefined;
}

/**
 * Whether the operator has still to say if the account is on a plan, so nothing may say how it bills. Before its Used
 * for answer is in, a step left open where the provider asks that question counts as still asked.
 */
export function planUnanswered(row: PlanStatusRow, answer: { planQuestion?: PlanQuestion } | null | undefined): boolean {
  return answer
    ? answer.planQuestion !== undefined
    : row.placeStepOpen === true && row.catalogueAccount?.planUnlessDeclined === true;
}
