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
 *   no new session while another has room. Room about to reset is used first:
 *   an open account whose later counted window (a week) resets within
 *   `RESET_SOON_MS` is placed before any account whose does not, since that
 *   room is lost at the reset if no session uses it (D-1217).
 * - `fill` takes the first account in the operator's order, as before.
 * - `reserve` is spread over every account but one, which only sessions that
 *   may use it take while the others have room. Off unless configured.
 *
 * The operator's order breaks every tie.
 */

import { placementStopUsedPercent } from "../../canon/placement-stop.js";
import type { UsageWindow } from "../../infra/provider-usage.types.js";

export const PLACEMENT_STRATEGIES = ["spread", "fill", "reserve"] as const;
export type PlacementStrategy = (typeof PLACEMENT_STRATEGIES)[number];
export const DEFAULT_PLACEMENT_STRATEGY: PlacementStrategy = "spread";

/** What a provider says one of its accounts' plans is worth to the placer. */
export type PlacementProfile = {
  /** Relative capacity: the provider's largest plan is 1. */
  weight: number;
  /**
   * Percent of a counted window at which the account takes no new session. Undefined: the operator's stop
   * (`auth.placement.stopPercentLeft`, 3% left by default). A provider names one only for a plan that must stop earlier;
   * the earlier of the two applies.
   */
  stopNewAt?: number;
  /** The usage window labels that count, the primary first. Empty: the snapshot's first account-wide window only. */
  windows: readonly string[];
};

/** A provider with no `placementProfile`, or an account it gives none for. */
export const DEFAULT_PLACEMENT_PROFILE: PlacementProfile = { weight: 1, windows: [] };

/**
 * Percent of a weight-1 account's primary window one recent placement is
 * counted as: the meter lags by 5 to 10 minutes, and without this a burst of
 * starts would all pick the same emptiest account.
 */
export const RECENT_PLACEMENT_PERCENT = 5;

/**
 * How near its reset an account's later counted window (the week, not the primary 5-hour one, which always resets
 * within hours) must be for its room to count as about to expire: a day. An open account with such a window is placed
 * before every account without one, whatever their room; spread decides within each group.
 */
export const RESET_SOON_MS = 24 * 60 * 60 * 1000;

export type PlacementCandidate = {
  profileId: string;
  profile: PlacementProfile;
  /** The account's last good usage windows; undefined when it has never been read. */
  windows?: readonly UsageWindow[];
  /** The windows are a current reading. False when they are stale (their age, a stale flag, a failed refresh). Default true. */
  fresh?: boolean;
  /** Sessions placed on the account lately (`placement-recent.ts`). */
  recentPlacements: number;
};

export type PlaceAccountParams = {
  strategy: PlacementStrategy;
  /** Eligible accounts, in the operator's order, cooled ones left out. */
  candidates: readonly PlacementCandidate[];
  /** Reserve only: the kept account, and whether this session may take it. */
  reserve?: { profileId: string; mayUse: boolean };
  /** The operator's stop (`auth.placement.stopPercentLeft`): percent left at which an account takes no new session. */
  stopPercentLeft?: number;
  /** For the reset-soon rule; default now. */
  now?: number;
};

export type Placement = {
  profileId: string | undefined;
  /** Every candidate was past its stop point; the one with the most room was taken anyway. */
  allPastStop: boolean;
};

function countedWindows(profile: PlacementProfile, windows: readonly UsageWindow[]): UsageWindow[] {
  const labels = profile.windows;
  if (labels.length > 0) {
    const matched = labels.flatMap((label) => windows.filter((w) => w.label === label));
    if (matched.length > 0) {
      return matched;
    }
  }
  // Account-wide windows first: the first is scored as primary, and any maxed
  // account-wide window (such as Week at 100%) stops new placements while
  // supplemental model meters (`accountWide: false`) still cannot veto.
  const accountWide = windows.filter((w) => w.accountWide !== false);
  if (accountWide.length > 0) {
    return accountWide;
  }
  // Multi-group accounts (Antigravity: "Gemini Models · …" beside "Claude and GPT models · …")
  // expose only group-scoped windows. Weigh the fullest window as primary so a
  // week-full account is skipped in favour of a sibling with room.
  const groupNames = new Set<string>();
  for (const w of windows) {
    const sep = w.label.indexOf(" · ");
    if (sep <= 0) {
      return [];
    }
    groupNames.add(w.label.slice(0, sep).trim());
  }
  if (groupNames.size < 2) {
    return [];
  }
  return windows.toSorted((a, b) => b.usedPercent - a.usedPercent);
}

function isKnown(candidate: PlacementCandidate): boolean {
  return (
    candidate.windows !== undefined &&
    candidate.fresh !== false &&
    countedWindows(candidate.profile, candidate.windows).length > 0
  );
}

function primaryOf(candidate: PlacementCandidate): number | undefined {
  return countedWindows(candidate.profile, candidate.windows ?? [])[0]?.usedPercent;
}

/**
 * A candidate as the placer weighs it. An account with no usable reading (never read, or stale) must never look
 * emptiest (Otto's ruling on #198): its primary window is taken as at least as full as the fullest freshly read
 * account's, or its own last good reading if that is higher, and its stop point applies to that figure. With nothing
 * read at all it is taken at its last good reading, or empty, and the order and the placement count spread them.
 */
type Weighed = { candidate: PlacementCandidate; index: number; known: boolean; windows: UsageWindow[] };

function weigh(candidates: readonly PlacementCandidate[]): Weighed[] {
  const freshPrimaries = candidates.filter(isKnown).map((c) => primaryOf(c) ?? 0);
  const fullestFresh = freshPrimaries.length > 0 ? Math.max(...freshPrimaries) : 0;
  return candidates.map((candidate, index) => {
    const counted = countedWindows(candidate.profile, candidate.windows ?? []);
    if (isKnown(candidate)) {
      return { candidate, index, known: true, windows: counted };
    }
    const [primary, ...rest] = counted;
    const assumed = Math.max(primary?.usedPercent ?? 0, fullestFresh);
    const label = primary?.label ?? candidate.profile.windows[0] ?? "primary";
    return { candidate, index, known: false, windows: [{ label, usedPercent: assumed }, ...rest] };
  });
}

/** The operator's stop and the clock, as one placement reads them. */
type Rules = { stopUsedPercent: number; now: number };

function rulesOf(params: { stopPercentLeft?: number; now?: number }): Rules {
  return { stopUsedPercent: placementStopUsedPercent(params.stopPercentLeft), now: params.now ?? Date.now() };
}

function isPastStop(weighed: Weighed, rules: Rules): boolean {
  // A provider's own stop for a plan only ever makes it stop earlier: a stricter operator stop still applies to it.
  const own = weighed.candidate.profile.stopNewAt;
  const stopAt = own === undefined ? rules.stopUsedPercent : Math.min(own, rules.stopUsedPercent);
  return weighed.windows.some((w) => w.usedPercent >= stopAt);
}

/**
 * Its room is about to expire: a later counted window (not the primary) of a current reading resets within
 * `RESET_SOON_MS`. Only a fresh reading counts, so an unread or stale account never jumps ahead (Otto's ruling on #198).
 * A plan its provider stops early (a Claude Pro at 75%) is held back on purpose and never jumps ahead either: it takes
 * sessions only by its weighted room, as before.
 */
function resetsSoon(weighed: Weighed, rules: Rules): boolean {
  return (
    weighed.known &&
    weighed.candidate.profile.stopNewAt === undefined &&
    weighed.windows
      .slice(1)
      .some((w) => typeof w.resetAt === "number" && w.resetAt > rules.now && w.resetAt - rules.now <= RESET_SOON_MS)
  );
}

/** True when a candidate has a fresh counted window reading at or past 100% (real limit reached). */
function isAtLimit(candidate: PlacementCandidate): boolean {
  return (
    isKnown(candidate) && countedWindows(candidate.profile, candidate.windows ?? []).some((w) => w.usedPercent >= 100)
  );
}

/** Lower is more room: the primary window's use plus the recent placements, over the plan's weight. */
function score(weighed: Weighed): number {
  const { profile, recentPlacements } = weighed.candidate;
  const weight = profile.weight > 0 ? profile.weight : DEFAULT_PLACEMENT_PROFILE.weight;
  return ((weighed.windows[0]?.usedPercent ?? 0) + RECENT_PLACEMENT_PERCENT * recentPlacements) / weight;
}

/** The most room; at an equal score a freshly read account beats one that is not, then the operator's order decides. */
function mostRoom(weighed: readonly Weighed[]): string | undefined {
  return weighed.toSorted((a, b) => score(a) - score(b) || Number(b.known) - Number(a.known) || a.index - b.index)[0]
    ?.candidate.profileId;
}

function spread(candidates: readonly PlacementCandidate[], rules: Rules): Placement {
  const weighed = weigh(candidates);
  const open = weighed.filter((w) => !isPastStop(w, rules));
  if (open.length > 0) {
    const expiring = open.filter((w) => resetsSoon(w, rules));
    return { profileId: mostRoom(expiring.length > 0 ? expiring : open), allPastStop: false };
  }
  return { profileId: mostRoom(weighed), allPastStop: weighed.length > 0 };
}

export function placeAccount(params: PlaceAccountParams): Placement {
  const { strategy, candidates } = params;
  const rules = rulesOf(params);
  if (candidates.length === 0) {
    return { profileId: undefined, allPastStop: false };
  }
  if (strategy === "fill") {
    const open = candidates.find((c) => !isAtLimit(c));
    if (open) {
      return { profileId: open.profileId, allPastStop: false };
    }
    return { profileId: candidates[0].profileId, allPastStop: true };
  }
  const reserve = strategy === "reserve" ? params.reserve : undefined;
  if (reserve && !reserve.mayUse) {
    const others = candidates.filter((c) => c.profileId !== reserve.profileId);
    // Weighed among all candidates, so the fullest fresh reading is the same one the reserved account counts in.
    const othersOpen = weigh(candidates).some(
      (w) => w.candidate.profileId !== reserve.profileId && !isPastStop(w, rules),
    );
    if (othersOpen) {
      return spread(others, rules);
    }
  }
  return spread(candidates, rules);
}

/**
 * Whether the account is past its stop point on a reading of its own (part 6: a quiet session on it may then move for
 * free). An account with no current reading is never taken as past it here: a move is made only on what was read.
 */
export function isPastStopPoint(candidate: PlacementCandidate, stopPercentLeft?: number): boolean {
  const [weighed] = weigh([candidate]);
  return weighed !== undefined && weighed.known && isPastStop(weighed, rulesOf({ stopPercentLeft }));
}

/**
 * Whether an account whose provider declared an early stop (`profile.stopNewAt`, e.g. Claude Pro at 75%) is at or
 * past that stop on a current reading. Returns false for plans without a provider `stopNewAt` (such as Max) and for
 * stale or unread accounts, so only verified early-stop plans are held back or evacuated.
 */
export function isPastPlanOwnStop(candidate: PlacementCandidate, stopPercentLeft?: number): boolean {
  return candidate.profile.stopNewAt !== undefined && isPastStopPoint(candidate, stopPercentLeft);
}
