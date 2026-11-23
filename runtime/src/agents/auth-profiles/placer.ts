/**
 * The placer: the one choice of the account a session starts on (account
 * placement, part 4). It runs once, when a session has no account, never per
 * turn; after that the session keeps its account and moves only through the
 * failover (`select.ts`).
 *
 * Pure: the caller hands it the eligible accounts in the operator's order, with
 * cooled ones already left out, each with what its provider says the plan is
 * worth (`placementProfile`, plugins/types.ts), its latest usage windows and how
 * many sessions were placed on it lately. It knows nothing about any provider.
 *
 * - `spread` (the default) takes the account with the most room left in its
 *   primary window, weighted by its plan; an account past its stop point takes
 *   no new session while another has room.
 * - `fill` takes the first account in the operator's order, as before.
 * - `reserve` is spread over every account but one, which only sessions that
 *   may use it take while the others have room. Off unless configured.
 *
 * The operator's order breaks every tie.
 */

import type { UsageWindow } from "../../infra/provider-usage.types.js";

export const PLACEMENT_STRATEGIES = ["spread", "fill", "reserve"] as const;
export type PlacementStrategy = (typeof PLACEMENT_STRATEGIES)[number];
export const DEFAULT_PLACEMENT_STRATEGY: PlacementStrategy = "spread";

/** What a provider says one of its accounts' plans is worth to the placer. */
export type PlacementProfile = {
  /** Relative capacity: the provider's largest plan is 1. */
  weight: number;
  /** Percent of a counted window at which the account takes no new session. */
  stopNewAt: number;
  /** The usage window labels that count, the primary first. Empty: the snapshot's first account-wide window only. */
  windows: readonly string[];
};

/** A provider with no `placementProfile`, or an account it gives none for. */
export const DEFAULT_PLACEMENT_PROFILE: PlacementProfile = { weight: 1, stopNewAt: 90, windows: [] };

/**
 * Percent of a weight-1 account's primary window one recent placement is
 * counted as: the meter lags by 5 to 10 minutes, and without this a burst of
 * starts would all pick the same emptiest account.
 */
export const RECENT_PLACEMENT_PERCENT = 5;

export type PlacementCandidate = {
  profileId: string;
  profile: PlacementProfile;
  /** The latest usage snapshot's windows; undefined when the account has not been read. */
  windows?: readonly UsageWindow[];
  /** Sessions placed on the account lately (`placement-recent.ts`). */
  recentPlacements: number;
};

export type PlaceAccountParams = {
  strategy: PlacementStrategy;
  /** Eligible accounts, in the operator's order, cooled ones left out. */
  candidates: readonly PlacementCandidate[];
  /** Reserve only: the kept account, and whether this session may take it. */
  reserve?: { profileId: string; mayUse: boolean };
};

export type Placement = {
  profileId: string | undefined;
  /** Every candidate was past its stop point; the one with the most room was taken anyway. */
  allPastStop: boolean;
};

function countedWindows(candidate: PlacementCandidate): UsageWindow[] {
  const windows = candidate.windows ?? [];
  const labels = candidate.profile.windows;
  if (labels.length === 0) {
    const primary = windows.find((w) => w.accountWide !== false);
    return primary ? [primary] : [];
  }
  return labels.flatMap((label) => windows.filter((w) => w.label === label));
}

function isPastStop(candidate: PlacementCandidate): boolean {
  return countedWindows(candidate).some((w) => w.usedPercent >= candidate.profile.stopNewAt);
}

/** Lower is more room: the primary window's use plus the recent placements, over the plan's weight. */
function score(candidate: PlacementCandidate): number {
  const primary = countedWindows(candidate)[0]?.usedPercent ?? 0;
  const weight = candidate.profile.weight > 0 ? candidate.profile.weight : DEFAULT_PLACEMENT_PROFILE.weight;
  return (primary + RECENT_PLACEMENT_PERCENT * candidate.recentPlacements) / weight;
}

function mostRoom(candidates: readonly PlacementCandidate[]): string | undefined {
  let best: PlacementCandidate | undefined;
  let bestScore = Number.POSITIVE_INFINITY;
  for (const candidate of candidates) {
    const value = score(candidate);
    // Strictly lower only, so the earlier account in the operator's order keeps a tie.
    if (value < bestScore) {
      best = candidate;
      bestScore = value;
    }
  }
  return best?.profileId;
}

function spread(candidates: readonly PlacementCandidate[]): Placement {
  const open = candidates.filter((c) => !isPastStop(c));
  if (open.length > 0) {
    return { profileId: mostRoom(open), allPastStop: false };
  }
  return { profileId: mostRoom(candidates), allPastStop: candidates.length > 0 };
}

export function placeAccount(params: PlaceAccountParams): Placement {
  const { strategy, candidates } = params;
  if (candidates.length === 0) {
    return { profileId: undefined, allPastStop: false };
  }
  if (strategy === "fill") {
    return { profileId: candidates[0].profileId, allPastStop: false };
  }
  const reserve = strategy === "reserve" ? params.reserve : undefined;
  if (reserve && !reserve.mayUse) {
    const others = candidates.filter((c) => c.profileId !== reserve.profileId);
    if (others.some((c) => !isPastStop(c))) {
      return spread(others);
    }
  }
  return spread(candidates);
}
