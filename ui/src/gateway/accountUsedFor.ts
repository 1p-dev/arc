import { billingPhraseFromWire, type BillingPhrase } from "@/lib/billingPhrase";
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
  /** The level of the rule that decided the row: the account's place, or nothing above it. */
  decidedBy?: "account" | "nothing";
  /** Why a use is off: the last step holds it, a plan covers the kind (`coveredBy` names which), or it was placed off. */
  why?: UsedForWhy;
  /** The plan accounts (profile ids) that cover the kind, when `why` is `plan_covers`. */
  coveredBy?: string[];
  /** Where the account's provider comes in the kind's order, 1 first, while the use is on. */
  position?: number;
}

export type UsedForWhy = "held" | "plan_covers" | "placed_off";

export interface UsedForAnswer {
  profileId: string;
  /** The last step of adding the account is still open: its uses that can bill are held off. */
  stepOpen: boolean;
  rows: UsedForRow[];
}

type Answer = { ok: boolean; payload?: unknown; error?: { message?: string; details?: unknown } };
/** The one call this module makes; the gateway client and a test's fake both fit. */
export interface UsedForGateway {
  request(method: string, params?: Record<string, unknown>): Promise<Answer>;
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
    ...(row.decidedBy === "account" || row.decidedBy === "nothing" ? { decidedBy: row.decidedBy } : {}),
    ...(row.why === "held" || row.why === "plan_covers" || row.why === "placed_off" ? { why: row.why } : {}),
    ...(Array.isArray(row.coveredBy)
      ? { coveredBy: row.coveredBy.filter((id): id is string => typeof id === "string" && id.length > 0) }
      : {}),
    ...(typeof row.position === "number" && Number.isInteger(row.position) && row.position >= 1 ? { position: row.position } : {}),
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
 * the account as answered nor say that nothing can add to a bill.
 */
export function parseUsedFor(payload: unknown): UsedForAnswer | undefined {
  if (!payload || typeof payload !== "object") return undefined;
  const answer = payload as Record<string, unknown>;
  if (typeof answer.profileId !== "string" || !Array.isArray(answer.rows)) return undefined;
  const rows = parseUsedForRows(answer.rows);
  if (rows.length !== answer.rows.length) return undefined;
  return { profileId: answer.profileId, stepOpen: answer.stepOpen === true, rows };
}

/** A memory index a switch would leave: the agent, what it is built on, and what it would be rebuilt on (null: nothing can). */
export type IndexAtStake = {
  agentId: string;
  built: { provider: string; model: string } | null;
  wants: { provider: string; model: string } | null;
};

/**
 * The runtime held a switch of memory search until the operator confirms the
 * rebuild it leads to: an index is built on this account's provider. Asking is
 * the page's job; sending the same write with `confirmRebuild` is the yes.
 */
export class UsedForNeedsRebuild extends Error {
  constructor(
    message: string,
    readonly indexes: IndexAtStake[],
  ) {
    super(message);
    this.name = "UsedForNeedsRebuild";
  }
}

function failure(answer: Answer, fallback: string): Error {
  const details = answer.error?.details as { reason?: unknown; indexes?: unknown } | undefined;
  if (details?.reason === "embedding_rebuild_needs_confirmation") {
    const indexes = Array.isArray(details.indexes) ? (details.indexes as IndexAtStake[]) : [];
    return new UsedForNeedsRebuild(answer.error?.message ?? fallback, indexes);
  }
  return new Error(answer.error?.message ?? fallback);
}

/** What one account is used for. Undefined when the runtime has no answer for it (not a stored account). */
export async function readUsedFor(gateway: UsedForGateway, profileId: string): Promise<UsedForAnswer | undefined> {
  const answer = await gateway.request("providers.usedFor", { profileId });
  return answer.ok ? parseUsedFor(answer.payload) : undefined;
}

/**
 * One switch of the Used for panel: the account's place for one kind. Switching
 * on is the operator's; when switching off leaves the provider with no account
 * on for the kind, the runtime also switches off the models allowed one by one
 * from it, and says which.
 */
/** The yes to a held switch of memory search: for exactly the indexes the operator was shown, each on its model. */
export function rebuildConfirmation(shown: readonly IndexAtStake[]): {
  confirmRebuild: true;
  confirmedIndexes: Array<{ agentId: string; to: { provider: string; model: string } | null }>;
} {
  return { confirmRebuild: true, confirmedIndexes: shown.map((entry) => ({ agentId: entry.agentId, to: entry.wants })) };
}

export async function setUsedForPlace(
  gateway: UsedForGateway,
  params: { profileId: string; kind: RoutingKind; place: AccountPlace },
  /** The indexes the operator confirmed a rebuild of, when the runtime held this switch. */
  confirmed?: readonly IndexAtStake[],
): Promise<{ clearedAllowed: string[] }> {
  const answer = await gateway.request("providers.setAccountPlace", {
    ...params,
    ...(confirmed ? rebuildConfirmation(confirmed) : {}),
  });
  if (!answer.ok) throw failure(answer, "The change was not saved.");
  const cleared = (answer.payload as { clearedAllowed?: unknown } | undefined)?.clearedAllowed;
  return { clearedAllowed: Array.isArray(cleared) ? cleared.filter((id): id is string => typeof id === "string") : [] };
}

/** The last step of adding an account: the person's switches are stored and the step closes. */
export async function confirmUsedFor(
  gateway: UsedForGateway,
  profileId: string,
  places: ReadonlyArray<{ kind: RoutingKind; place: AccountPlace }>,
  /** The indexes the operator confirmed a rebuild of, when the runtime held the step. */
  confirmed?: readonly IndexAtStake[],
): Promise<UsedForAnswer | undefined> {
  const answer = await gateway.request("providers.confirmPlaces", {
    profileId,
    places: [...places],
    ...(confirmed ? rebuildConfirmation(confirmed) : {}),
  });
  if (!answer.ok) throw failure(answer, "What it will be used for was not saved.");
  return parseUsedFor(answer.payload);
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
