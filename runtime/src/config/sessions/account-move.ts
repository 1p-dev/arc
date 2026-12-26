import type { PlanDeparture, SessionAccountMove, SessionEntry } from "./types.js";

/** How many accounts a move remembers beside the one it left. */
const MAX_LEFT_BEFORE = 4;

/** How many plans a chat's record keeps. */
const MAX_PLANS = 8;

/** A plan the chat leaves for an account that bills per use, and when it resets, if known. */
export type LeftPlan = { plan: string; resetsAt?: number };

export function withPlanLeft(
  plans: Record<string, PlanDeparture> | undefined,
  { plan, resetsAt }: LeftPlan,
  at: number,
): Record<string, PlanDeparture> {
  const left = (plans?.[plan]?.left ?? 0) + 1;
  const others = Object.entries(plans ?? {}).filter(([id]) => id !== plan);
  const newest = others.toSorted(([, a], [, b]) => b.at - a.at).slice(0, MAX_PLANS - 1);
  return { [plan]: { left, at, ...(resetsAt !== undefined ? { resetsAt } : {}) }, ...Object.fromEntries(newest) };
}

/** The plans a chat started in place of, each counted as left once: that start uses up its one free way out. */
export function plansStartedInPlaceOf(
  plans: readonly string[] | undefined,
  at: number,
): Record<string, PlanDeparture> | undefined {
  return plans && plans.length > 0
    ? Object.fromEntries(plans.slice(0, MAX_PLANS).map((plan) => [plan, { left: 1, at }]))
    : undefined;
}

/** A stored record's plans, the well-formed ones; undefined when none is. */
export function planDeparturesOf(raw: unknown): Record<string, PlanDeparture> | undefined {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return undefined;
  }
  const isNumber = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);
  const kept = Object.entries(raw as Record<string, Partial<PlanDeparture> | null>).flatMap(([id, plan]) =>
    plan && isNumber(plan.left) && isNumber(plan.at)
      ? [
          [
            id,
            { left: plan.left, at: plan.at, ...(isNumber(plan.resetsAt) ? { resetsAt: plan.resetsAt } : {}) },
          ] as const,
        ]
      : [],
  );
  return kept.length > 0 ? Object.fromEntries(kept) : undefined;
}

/**
 * The move as the row keeps it: with the accounts the chat left before this one, newest first, and what a later way back
 * to a plan asks (`agents/auth-profiles/plan-reset.ts`).
 */
export function chainAccountMove(
  previous: SessionAccountMove | undefined,
  move: Pick<SessionAccountMove, "from" | "to" | "at" | "cause">,
  facts: { leftPlan?: LeftPlan } = {},
): SessionAccountMove {
  const earlier = previous?.to === move.from ? [previous.from, ...(previous.leftBefore ?? [])] : [];
  const leftBefore = [...new Set(earlier)].filter((id) => id !== move.from && id !== move.to).slice(0, MAX_LEFT_BEFORE);
  const before = previous?.to === move.from ? previous.plans : undefined;
  const plans = facts.leftPlan ? withPlanLeft(before, facts.leftPlan, move.at) : before;
  return {
    ...move,
    ...(leftBefore.length > 0 ? { leftBefore } : {}),
    ...(plans ? { plans } : {}),
  };
}

type AccountRow = Pick<SessionEntry, "authProfileOverride" | "authProfileOverrideSource" | "authProfileMove">;

/** The last move of a chat that is still on the account it moved to. None for an account a person picked. */
export function standingAccountMove(row: AccountRow | undefined): SessionAccountMove | undefined {
  const move = row?.authProfileMove;
  return row?.authProfileOverrideSource === "auto" && move && move.to === row.authProfileOverride?.trim()
    ? move
    : undefined;
}

/** The accounts the chat left on its way to the one it is on, newest first. */
export function accountsLeft(row: AccountRow | undefined): string[] {
  const move = standingAccountMove(row);
  return move ? [move.from, ...(move.leftBefore ?? [])] : [];
}

/** The chat fell over: its account could not serve. A free move of a quiet chat, or one back to a plan, is no such move. */
export function fellOver(row: AccountRow | undefined): boolean {
  const cause = standingAccountMove(row)?.cause;
  return cause === "limit" || cause === "unavailable" || cause === "compaction";
}
