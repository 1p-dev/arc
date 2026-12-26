import { billingPhraseFromWire, type BillingPhrase } from "@/lib/billingPhrase";
import { parsePlanAnswer, parsePlanQuestion, type PlanAnswer, type PlanQuestion } from "@/lib/planQuestion";
import { isRoutingKind, type RoutingKind } from "@/lib/provider-kinds";

/**
 * What one account is used for, kind by kind (routing experience, section 05):
 * the runtime's Used for answer (`providers.usedFor`), the write a switch
 * makes (`providers.setAccountPlace` with its kind), and the last step of
 * adding an account (`providers.confirmPlaces`).
 *
 * The page draws these rows and derives none of them: which kinds an account
 * serves, where it is placed, how each use bills and whether it can add to a
 * bill are the runtime's facts. This module only reads them off the wire and
 * says what the person's switches write.
 */

export type AccountPlace = "routable" | "not_routable";

/** One row of an account's Used for answer: a kind it serves, where it is placed, and how the use bills. */
export interface UsedForRow {
  kind: RoutingKind;
  place: AccountPlace;
  /** Used automatically for the kind. */
  routable: boolean;
  phrase: BillingPhrase;
  /** The phrase can add to a bill: switching it on asks once. */
  canBill: boolean;
  /** What the default proposes, while the last step of adding the account is open. */
  proposed?: AccountPlace;
  /** The use can bill and is held off until the last step confirms it. */
  held?: true;
  /** The last step is open beside the free trial, which ends once this account is on for chat. */
  endsTrial?: true;
  /** The level of the rule that decided the row: the account's place, or nothing above it. */
  decidedBy?: "account" | "nothing";
  /** Why a use is off: the last step holds it, a plan covers the kind (`coveredBy` names which), or it was placed off. */
  why?: UsedForWhy;
  /** The plan accounts (profile ids) that cover the kind, when `why` is `plan_covers`. */
  coveredBy?: string[];
  /** Where the account's provider comes in the kind's order, 1 first, while the use is on. */
  position?: number;
  /** The use is on, but the operator's switches leave none of the provider's models used automatically for the kind. */
  modelsOff?: true;
  /** The use itself can't bill, but these models of the account, set to Pay per use, are used automatically for it. */
  billingModels?: string[];
  /** On chat's row, whatever its place: a coding harness uses the account in a way that can add to a bill. */
  harnessBills?: true;
  /** On chat's row: a coding harness may pay with the account, but its or a project's pools can't be read. */
  harnessUnread?: true;
  /** The use is on and in the plan, whose provider charges for use beyond what the plan includes. */
  chargesPastPlan?: true;
  /** The operator's yes to this use, when the runtime recorded one: who, when (ms) and from where. */
  allowed?: UsedForAllowed;
  /** A plan whose models run on this key and are used automatically, while the key's per-use models wait for a yes. */
  planInUse?: { provider: string; label: string };
  /** The key is stored as this plan's and its per-use models have no yes: switching the use on asks about them apart. */
  perUseAsk?: { plan: string };
}

/** Whether the account is used by itself for the row's kind: for everything it serves, or for its plan's models. */
export function usedByItself(row: Pick<UsedForRow, "routable" | "planInUse">): boolean {
  return row.routable || row.planInUse !== undefined;
}

/** How the use bills as it stands: a key on for its plan's models only bills nothing past the plan. */
export function phraseInUse(row: Pick<UsedForRow, "phrase" | "planInUse">): BillingPhrase {
  return row.planInUse ? "in_your_plan" : row.phrase;
}

/** Why a use is off: the last step holds it, it bills and waits for the operator's OK, a plan covers it, or placed off. */
export type UsedForWhy = "held" | "needs_ok" | "plan_covers" | "placed_off" | "not_used_in_arc";

/** The operator's yes as the runtime records it: their own, or the upgrade's for a use already on before it. */
export interface UsedForAllowed {
  by: "operator" | "upgrade";
  at: number;
  via: string;
}

function parseAllowed(value: unknown): UsedForAllowed | undefined {
  if (!value || typeof value !== "object") return undefined;
  const allowed = value as Record<string, unknown>;
  if ((allowed.by !== "operator" && allowed.by !== "upgrade") || typeof allowed.at !== "number" || !Number.isFinite(allowed.at)) {
    return undefined;
  }
  return { by: allowed.by, at: allowed.at, via: typeof allowed.via === "string" ? allowed.via : "" };
}

function parsePerUseAsk(value: unknown): UsedForRow["perUseAsk"] {
  if (!value || typeof value !== "object") return undefined;
  const { plan } = value as Record<string, unknown>;
  return typeof plan === "string" && plan ? { plan } : undefined;
}

function parsePlanInUse(value: unknown): UsedForRow["planInUse"] {
  if (!value || typeof value !== "object") return undefined;
  const { provider, label } = value as Record<string, unknown>;
  return typeof provider === "string" && provider && typeof label === "string" && label ? { provider, label } : undefined;
}

export interface UsedForAnswer {
  profileId: string;
  /** The last step of adding the account is still open: its uses that can bill are held off. */
  stepOpen: boolean;
  rows: UsedForRow[];
  /**
   * An account that serves one harness and no kind of Arc's (a sign-in held on a computer, `type: "machine"`): the
   * harness (`antigravity`). Its `rows` are empty; the page draws one fixed row for the harness.
   */
  onlyHarness?: string;
  /**
   * The operator has still to say whether the account is on a plan. Until then `rows` read as if it were, so how the
   * uses bill and which start on come from here.
   */
  planQuestion?: PlanQuestion;
  /** The saved answer to that question, never beside it. */
  planAnswer?: PlanAnswer;
  /** Switching the account on for Chat ends the Player One free trial, whether or not the last step is open. */
  chatEndsTrial?: true;
  /** The account's key was linked without a check when it was connected; nothing says that it works. */
  keyUnchecked?: true;
}

type Answer = { ok: boolean; payload?: unknown; error?: { message?: string; details?: unknown } };
/** The one call this module makes; the gateway client and a test's fake both fit. */
export interface UsedForGateway {
  request(method: string, params?: Record<string, unknown>): Promise<Answer>;
}

/** What the operator saw before a switch-on: the dialog's billing phrase, or `"not_asked"`. */
export type UsedForShownBilling = BillingPhrase | "not_asked";

/** First line shown when a billing confirmation question reopens with changed terms. */
export const BILLING_ASKING_AGAIN_LEAD =
  "This bills differently from what the last question said, so Arc is asking again.";

const BILLING_CHANGED_DEFAULT_MESSAGE =
  "This use bills differently now, so it wasn't switched on. Reload the page and try again.";

/** Typed error thrown when `providers.setAccountPlace` refuses because billing terms changed. */
export class UsedForBillingChangedError extends Error {
  readonly code = "billing_changed" as const;
  readonly kind: RoutingKind;
  readonly phrase: BillingPhrase;

  constructor(params: { kind: RoutingKind; phrase: BillingPhrase; message?: string }) {
    super(params.message ?? BILLING_CHANGED_DEFAULT_MESSAGE);
    this.name = "UsedForBillingChangedError";
    this.kind = params.kind;
    this.phrase = params.phrase;
  }
}

/** True when `setUsedForPlace` failed with `billing_changed`, whether or not this build knows the wire phrase. */
export function isBillingChangedFailure(err: unknown): boolean {
  return (
    err instanceof UsedForBillingChangedError ||
    (err instanceof Error && (err as { code?: unknown }).code === "billing_changed")
  );
}

/** Stand-alone notice for account windows when a switch-on is refused because billing terms changed. */
export function usedForBillingRefusedMessage(
  kindLabel: string,
  accountName: string,
  shown?: UsedForShownBilling,
): string {
  if (!shown || shown === "not_asked") {
    return `${kindLabel} on ${accountName} can add to a bill now, so this wasn't switched on. Switch it on again to allow it.`;
  }
  return `${kindLabel} on ${accountName} bills differently now, so this wasn't switched on. Switch it on again to see how.`;
}

function isPlace(value: unknown): value is AccountPlace {
  return value === "routable" || value === "not_routable";
}

function parseRow(value: unknown): UsedForRow | undefined {
  if (!value || typeof value !== "object") return undefined;
  const row = value as Record<string, unknown>;
  const phrase = billingPhraseFromWire(row.phrase);
  if (!isRoutingKind(row.kind) || !isPlace(row.place) || !phrase || typeof row.routable !== "boolean") {
    return undefined;
  }
  return {
    kind: row.kind,
    place: row.place,
    routable: row.routable,
    phrase,
    // A row that does not say is read as one that can bill: the answer never to be wrong the other way.
    canBill: row.canBill !== false,
    ...(isPlace(row.proposed) ? { proposed: row.proposed } : {}),
    ...(row.held === true ? { held: true as const } : {}),
    ...(row.endsTrial === true ? { endsTrial: true as const } : {}),
    ...(row.decidedBy === "account" || row.decidedBy === "nothing" ? { decidedBy: row.decidedBy } : {}),
    ...(row.why === "held" ||
    row.why === "needs_ok" ||
    row.why === "plan_covers" ||
    row.why === "placed_off" ||
    row.why === "not_used_in_arc"
      ? { why: row.why }
      : {}),
    ...(Array.isArray(row.coveredBy)
      ? { coveredBy: row.coveredBy.filter((id): id is string => typeof id === "string" && id.length > 0) }
      : {}),
    ...(typeof row.position === "number" && Number.isInteger(row.position) && row.position >= 1 ? { position: row.position } : {}),
    ...(row.modelsOff === true ? { modelsOff: true as const } : {}),
    ...(row.harnessBills === true ? { harnessBills: true as const } : {}),
    ...(row.harnessUnread === true ? { harnessUnread: true as const } : {}),
    ...(row.chargesPastPlan === true ? { chargesPastPlan: true as const } : {}),
    ...(Array.isArray(row.billingModels) && row.billingModels.length > 0
      ? { billingModels: row.billingModels.filter((id): id is string => typeof id === "string" && id.length > 0) }
      : {}),
    ...(() => {
      const allowed = parseAllowed(row.allowed);
      return allowed ? { allowed } : {};
    })(),
    ...(() => {
      const planInUse = parsePlanInUse(row.planInUse);
      return planInUse ? { planInUse } : {};
    })(),
    ...(() => {
      const perUseAsk = parsePerUseAsk(row.perUseAsk);
      return perUseAsk ? { perUseAsk } : {};
    })(),
  };
}

/** The rows a wire answer carries that this build can name: a kind or a phrase it cannot is never shown as an id. */
export function parseUsedForRows(value: unknown): UsedForRow[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((entry) => {
    const row = parseRow(entry);
    return row ? [row] : [];
  });
}

/**
 * A `providers.usedFor` or `providers.confirmPlaces` answer, or nothing when it
 * is not one. An answer with a row this build cannot name is no answer at all:
 * a dropped row could be a use that bills, and the page must then neither count
 * the account as answered nor say that nothing can add to a bill. Nor is one
 * with a plan question it cannot read: its rows would show the uses as in the
 * plan before anyone said so.
 */
export function parseUsedFor(payload: unknown): UsedForAnswer | undefined {
  if (!payload || typeof payload !== "object") return undefined;
  const answer = payload as Record<string, unknown>;
  if (typeof answer.profileId !== "string" || !Array.isArray(answer.rows)) return undefined;
  const rows = parseUsedForRows(answer.rows);
  if (rows.length !== answer.rows.length) return undefined;
  const onlyHarness = typeof answer.onlyHarness === "string" && answer.onlyHarness ? answer.onlyHarness : undefined;
  const planQuestion = parsePlanQuestion(answer.planQuestion);
  if (answer.planQuestion !== undefined && !planQuestion) return undefined;
  const planAnswer = planQuestion ? undefined : parsePlanAnswer(answer.planAnswer);
  return {
    profileId: answer.profileId,
    stepOpen: answer.stepOpen === true,
    rows,
    ...(onlyHarness ? { onlyHarness } : {}),
    ...(planQuestion ? { planQuestion } : {}),
    ...(planAnswer ? { planAnswer } : {}),
    ...(answer.chatEndsTrial === true ? { chatEndsTrial: true as const } : {}),
    ...(answer.keyUnchecked === true ? { keyUnchecked: true as const } : {}),
  };
}

function failure(answer: Answer, fallback: string): Error {
  return new Error(answer.error?.message ?? fallback);
}

let nextUsedForReadOrder = 0;
const readOrderByAnswer = new WeakMap<UsedForAnswer, number>();

/** Monotonic request-start order recorded by `readUsedFor`, or undefined for answers not returned by `readUsedFor`. */
export function usedForReadOrder(answer: UsedForAnswer | null | undefined): number | undefined {
  return answer ? readOrderByAnswer.get(answer) : undefined;
}

/** What one account is used for. Undefined when the runtime has no answer for it (not a stored account). */
export async function readUsedFor(gateway: UsedForGateway, profileId: string): Promise<UsedForAnswer | undefined> {
  const readOrder = ++nextUsedForReadOrder;
  const answer = await gateway.request("providers.usedFor", { profileId });
  if (!answer.ok) return undefined;
  const parsed = parseUsedFor(answer.payload);
  if (parsed) readOrderByAnswer.set(parsed, readOrder);
  return parsed;
}

/**
 * One switch of the Used for panel: the account's place for one kind. Switching
 * on is the operator's; when switching off leaves the provider with no account
 * on for the kind, the runtime also switches off the models allowed one by one
 * from it, and says which.
 */
export async function setUsedForPlace(
  gateway: UsedForGateway,
  params: {
    profileId: string;
    kind: RoutingKind;
    place: AccountPlace;
    /** The billing phrase the question showed, or `"not_asked"` when no question was asked. */
    shown?: UsedForShownBilling;
  },
): Promise<{ clearedAllowed: string[] }> {
  const answer = await gateway.request("providers.setAccountPlace", { ...params });
  if (!answer.ok) {
    const details = answer.error?.details as { reason?: unknown; kind?: unknown; phrase?: unknown } | undefined;
    if (details?.reason === "billing_changed") {
      const phrase = billingPhraseFromWire(details.phrase);
      const kind = isRoutingKind(details.kind) ? details.kind : params.kind;
      if (phrase) {
        throw new UsedForBillingChangedError({ kind, phrase, message: answer.error?.message });
      }
      const err = failure(answer, BILLING_CHANGED_DEFAULT_MESSAGE) as Error & { code?: string };
      err.code = "billing_changed";
      throw err;
    }
    throw failure(answer, "The change was not saved.");
  }
  return { clearedAllowed: clearedAllowedOf(answer.payload) };
}

/** The models allowed one by one that a write switched off with it, as the runtime names them. */
export function clearedAllowedOf(payload: unknown): string[] {
  const cleared = (payload as { clearedAllowed?: unknown } | undefined)?.clearedAllowed;
  return Array.isArray(cleared) ? cleared.filter((id): id is string => typeof id === "string") : [];
}

/** Where each use of an account is put, kind by kind. */
export type UsedForPlaces = Array<{ kind: RoutingKind; place: AccountPlace }>;

/** The operator's answer to the plan question. `accountPlanWas` is the saved one they were shown, when they correct it. */
export interface PlanAnswerGiven {
  accountPlan: boolean;
  accountPlanWas?: boolean;
}

/**
 * The last step of adding an account: the person's switches are stored and the step closes. With `plan` it also
 * stores whether the account is on a plan, or corrects that; `places` then names every use, since one left out has
 * no yes at how it bills now. Says which models allowed one by one a correction switched off.
 */
export async function confirmUsedFor(
  gateway: UsedForGateway,
  profileId: string,
  places: Readonly<UsedForPlaces>,
  plan?: PlanAnswerGiven,
): Promise<{ clearedAllowed: string[] }> {
  const answer = await gateway.request("providers.confirmPlaces", { profileId, places: [...places], ...plan });
  if (!answer.ok) throw failure(answer, "What it will be used for was not saved.");
  return { clearedAllowed: clearedAllowedOf(answer.payload) };
}

/** Where a row's switch starts in the last step: what the default proposes while the step is open, else where it is. */
export function stepSwitchStartsOn(row: UsedForRow): boolean {
  return (row.proposed ?? row.place) === "routable";
}

/** What the last step's Done writes: each row where its switch stands. */
export function placesFromSwitches(
  rows: readonly UsedForRow[],
  on: Readonly<Partial<Record<RoutingKind, boolean>>>,
): Array<{ kind: RoutingKind; place: AccountPlace }> {
  return rows.map((row) => ({ kind: row.kind, place: on[row.kind] ? "routable" : "not_routable" }));
}

/** What "Use it only when I pick it" writes: every use that can bill only when picked, the rest where their switches stand. */
export function placesPickedOnly(
  rows: readonly UsedForRow[],
  on: Readonly<Partial<Record<RoutingKind, boolean>>>,
): Array<{ kind: RoutingKind; place: AccountPlace }> {
  return rows.map((row) => ({ kind: row.kind, place: !row.canBill && on[row.kind] ? "routable" : "not_routable" }));
}

/** The uses that can add to a bill now: used automatically, on a phrase the runtime says can bill. */
export function usesThatBill(rows: readonly UsedForRow[]): UsedForRow[] {
  return rows.filter((row) => row.routable && row.canBill);
}

/**
 * The uses the Accounts page's line counts: those, one with a model that bills on an account that itself can't, and one
 * a coding harness pays with. A use whose models are all switched off on the kind's page is not one Arc makes by itself;
 * a harness has models of its own, so what it pays with counts all the same.
 */
export function usesInBillLine(rows: readonly UsedForRow[]): UsedForRow[] {
  return rows.filter(
    (row) =>
      row.harnessBills === true ||
      (row.routable && !row.modelsOff && (row.canBill || (row.billingModels?.length ?? 0) > 0)),
  );
}

/** Whether a use that is on can be charged for past its plan: no use the line names, but no "nothing can" either. */
export function mayChargePastPlan(rows: readonly UsedForRow[]): boolean {
  return rows.some((row) => row.routable && !row.modelsOff && row.chargesPastPlan === true);
}

/**
 * The rows with the kinds the operator came for first (added from Image Models,
 * making images leads), the rest in the runtime's order. Only the order moves:
 * what each switch starts at, and what Done writes, are the same.
 */
export function rowsWithKindsFirst(rows: readonly UsedForRow[], first: readonly RoutingKind[] = []): UsedForRow[] {
  const rank = (row: UsedForRow) => {
    const at = first.indexOf(row.kind);
    return at < 0 ? first.length : at;
  };
  return rows
    .map((row, index) => ({ row, index }))
    .sort((a, b) => rank(a.row) - rank(b.row) || a.index - b.index)
    .map(({ row }) => row);
}
