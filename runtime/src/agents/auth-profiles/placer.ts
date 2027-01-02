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
 *   scarcest counted window (the fuller of the 5-hour window and the week),
 *   weighted by its plan; an account past its stop point takes no new session
 *   while another has room. Room about to reset is used first: an open account
 *   whose later counted window (a week) resets within `RESET_SOON_MS`, with
 *   more room left than it is expected to use before that reset, is placed
 *   before any account without such room, since that room is lost at the reset
 *   if no session uses it (D-1217).
 * - `fill` takes the first account in the operator's order, as before.
 * - `reserve` is spread over every account but one, which only sessions that
 *   may use it take while the others have room. Off unless configured.
 *
 * The operator's order breaks every tie.
 */

import { placementStopUsedPercent } from "../../canon/placement-stop.js";
import type { UsageWindow } from "../../infra/provider-usage.types.js";

export const PLACEMENT_STRATEGIES = ["spread", "fill", "reserve", "soonest-refill"] as const;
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
 * Percent of a 5-hour window at which `soonest-refill` skips an account for new work while another has room.
 * One figure for every account: no plan sizes, weights, or per-plan early stops apply.
 */
export const SOONEST_REFILL_FIVE_HOUR_STOP_PERCENT = 95;

const LONG_WINDOW_RE = /\b(?:week|weekly|\d+w|7d|month|monthly|30d)\b/i;
const FIVE_HOUR_WINDOW_RE = /\b5h\b|5[- ]?hour/i;

/**
 * How near its reset an account's later counted window (the week, not the primary 5-hour one, which always resets
 * within hours) must be for its room to count as about to expire: a day. An open account with such a window is placed
 * before every account without one, whatever their room; spread decides within each group.
 */
export const RESET_SOON_MS = 24 * 60 * 60 * 1000;

/**
 * What a weight-1 account is expected to use of a later counted window per hour until its reset, for the reset-soon
 * rule: room is "about to expire" only when it is more than this rate, over the plan's weight, times the hours left.
 * Fixed and on the high side on purpose: a Max 20x carrying the arc's coders used about 1.8% of its week an hour on
 * 18 Dec 2026, and a higher rate only makes the rule jump ahead less often. Room the expected use would take anyway is
 * left to the plain scarcest-window score, so it is not spent early on new long sessions that then hit the wall.
 */
export const RESET_SOON_USE_PERCENT_PER_HOUR = 2;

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
  /** Told why the account was chosen and how every candidate was weighed, for the placement log. */
  explain?: (why: PlacementWhy) => void;
};

/** Why the placer chose its account, for the log: the deciding rule and every candidate as it was weighed. */
export type PlacementWhy = {
  /**
   * `reset-soon`: the most room among accounts whose room would expire unused. `most-room`: the lowest score.
   * `order`: the lowest score was shared, and the operator's order decided. `all-past-stop`: every account was past its
   * stop. `fill`: the fill strategy's first open account. `soonest-refill`: the open account whose long window refills soonest.
   */
  reason: "reset-soon" | "most-room" | "order" | "all-past-stop" | "fill" | "soonest-refill";
  /** The account chosen. */
  chosen?: string;
  considered: readonly PlacementConsidered[];
};

export type PlacementConsidered = {
  profileId: string;
  /** Lower is more room (`score`). */
  score: number;
  /** A fresh reading; false when the account was weighed at an assumed figure. */
  known: boolean;
  pastStop: boolean;
  resetSoon: boolean;
  /** The counted windows as weighed: primary first. */
  windows: readonly UsageWindow[];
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

/** The fullest of a candidate's counted windows: what spread scores and what an unread account is measured against. */
function fullestOf(candidate: PlacementCandidate): number {
  return Math.max(0, ...countedWindows(candidate.profile, candidate.windows ?? []).map((w) => w.usedPercent));
}

/**
 * A candidate as the placer weighs it. An account with no usable reading (never read, or stale) must never look
 * emptiest (Otto's ruling on #198): its primary window is taken as at least as full as the fullest counted window of
 * any freshly read account (a week included, since spread scores the fullest window), or its own last good reading if
 * that is higher, and its stop point applies to that figure. With nothing read at all it is taken at its last good
 * reading, or empty, and the order and the placement count spread them.
 */
type Weighed = { candidate: PlacementCandidate; index: number; known: boolean; windows: UsageWindow[] };

function weigh(candidates: readonly PlacementCandidate[]): Weighed[] {
  const fullestFresh = Math.max(0, ...candidates.filter(isKnown).map(fullestOf));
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
 * Its room is about to expire: a later counted window of a current reading resets within `RESET_SOON_MS`, and its room
 * to the stop, less the recent placements the meter has not seen yet, is more than the account is expected to use
 * before that reset. A later window is one the provider's profile names after the primary (a Claude week), matched by
 * label, so an account read with its week alone still counts and a 5-hour window never does. A provider that names no
 * windows has none, and its accounts never jump ahead. Only a fresh reading counts, so an unread or stale account never
 * jumps ahead (Otto's ruling on #198). A plan its provider stops early (a Claude Pro at 75%) is held back on purpose
 * and never jumps ahead either: it takes sessions only by its weighted room, as before.
 */
function resetsSoon(weighed: Weighed, rules: Rules): boolean {
  if (!weighed.known || weighed.candidate.profile.stopNewAt !== undefined) {
    return false;
  }
  const later = new Set(weighed.candidate.profile.windows.slice(1));
  const weight = weightOf(weighed);
  const unseen = (RECENT_PLACEMENT_PERCENT * weighed.candidate.recentPlacements) / weight;
  return weighed.windows.some((w) => {
    if (!later.has(w.label)) {
      return false;
    }
    if (!Number.isFinite(w.resetAt) || (w.resetAt as number) <= rules.now) {
      return false;
    }
    const left = (w.resetAt as number) - rules.now;
    if (left > RESET_SOON_MS) {
      return false;
    }
    // Room the account would use before the reset anyway is not about to expire.
    const expectedUse = (RESET_SOON_USE_PERCENT_PER_HOUR / weight) * (left / (60 * 60 * 1000));
    return rules.stopUsedPercent - w.usedPercent - unseen > expectedUse;
  });
}

/** True when a candidate has a fresh counted window reading at or past 100% (real limit reached). */
export function isAtLimit(candidate: PlacementCandidate): boolean {
  return (
    isKnown(candidate) && countedWindows(candidate.profile, candidate.windows ?? []).some((w) => w.usedPercent >= 100)
  );
}

/** True when a candidate has a fresh 5-hour window reading at or past `SOONEST_REFILL_FIVE_HOUR_STOP_PERCENT`. */
export function isNearFiveHourLimit(candidate: PlacementCandidate): boolean {
  return (
    isKnown(candidate) &&
    countedWindows(candidate.profile, candidate.windows ?? []).some(
      (w) => FIVE_HOUR_WINDOW_RE.test(w.label) && w.usedPercent >= SOONEST_REFILL_FIVE_HOUR_STOP_PERCENT,
    )
  );
}

function longWindowResetAt(candidate: PlacementCandidate, now: number): number | undefined {
  if (!isKnown(candidate)) {
    return undefined;
  }
  let soonest: number | undefined;
  for (const w of countedWindows(candidate.profile, candidate.windows ?? [])) {
    if (!LONG_WINDOW_RE.test(w.label) || !Number.isFinite(w.resetAt) || (w.resetAt as number) <= now) {
      continue;
    }
    if (soonest === undefined || (w.resetAt as number) < soonest) {
      soonest = w.resetAt as number;
    }
  }
  return soonest;
}

function soonestRefill(
  candidates: readonly PlacementCandidate[],
  rules: Rules,
  explain?: (why: PlacementWhy) => void,
): Placement {
  const entries = candidates.map((candidate, index) => {
    const held = { ...candidate, fresh: true };
    const atLimit = isAtLimit(held);
    const resetAt = longWindowResetAt(held, rules.now) ?? Number.POSITIVE_INFINITY;
    return { candidate, index, resetAt, atLimit, skipped: atLimit || isNearFiveHourLimit(held) };
  });
  const open = entries.filter((e) => !e.skipped);
  const notHardLimit = entries.filter((e) => !e.atLimit);
  const pool = open.length > 0 ? open : notHardLimit.length > 0 ? notHardLimit : entries;
  const [pick] = pool.toSorted((a, b) => (a.resetAt === b.resetAt ? a.index - b.index : a.resetAt - b.resetAt));
  const allPastStop = open.length === 0 && entries.length > 0;
  tell(explain, () => ({
    reason: allPastStop ? "all-past-stop" : "soonest-refill",
    ...(pick ? { chosen: pick.candidate.profileId } : {}),
    considered: weigh(candidates).map((w) => ({
      profileId: w.candidate.profileId,
      score: score(w),
      known: w.known,
      pastStop: entries[w.index].skipped,
      resetSoon: false,
      windows: w.windows,
    })),
  }));
  return { profileId: pick?.candidate.profileId, allPastStop };
}

function weightOf(weighed: Weighed): number {
  const { weight } = weighed.candidate.profile;
  return weight > 0 ? weight : DEFAULT_PLACEMENT_PROFILE.weight;
}

/**
 * Lower is more room: the fullest counted window's use (the scarcer of the 5-hour window and the week), plus the
 * recent placements, over the plan's weight. An account with an empty 5-hour window and 7% of its week left has 7% of
 * room, not 100% (D-1217: spread prefers the account with the most room).
 */
function score(weighed: Weighed): number {
  // The same fullest window `fullestOf` reads, over the windows as weighed (an unread account's assumed primary).
  const used = Math.max(0, ...weighed.windows.map((w) => w.usedPercent));
  return (used + RECENT_PLACEMENT_PERCENT * weighed.candidate.recentPlacements) / weightOf(weighed);
}

function byRoom(a: Weighed, b: Weighed): number {
  return score(a) - score(b) || Number(b.known) - Number(a.known);
}

/** The most room; at an equal score a freshly read account beats one that is not, then the operator's order decides. */
function mostRoom(weighed: readonly Weighed[]): { pick?: Weighed; byOrder: boolean } {
  const [pick, next] = weighed.toSorted((a, b) => byRoom(a, b) || a.index - b.index);
  return { ...(pick ? { pick } : {}), byOrder: pick !== undefined && next !== undefined && byRoom(pick, next) === 0 };
}

/** Explains a placement for the log; an explanation that fails never costs the placement. */
function tell(explain: ((why: PlacementWhy) => void) | undefined, why: () => PlacementWhy): void {
  if (!explain) {
    return;
  }
  try {
    explain(why());
  } catch {
    // The log line loses its reason; the session still gets its account.
  }
}

function spread(
  candidates: readonly PlacementCandidate[],
  rules: Rules,
  explain?: (why: PlacementWhy) => void,
): Placement {
  const weighed = weigh(candidates);
  const open = weighed.filter((w) => !isPastStop(w, rules));
  const expiring = open.filter((w) => resetsSoon(w, rules));
  const pool = expiring.length > 0 ? expiring : open.length > 0 ? open : weighed;
  const { pick, byOrder } = mostRoom(pool);
  const allPastStop = open.length === 0 && weighed.length > 0;
  tell(explain, () => ({
    reason: allPastStop ? "all-past-stop" : expiring.length > 0 ? "reset-soon" : byOrder ? "order" : "most-room",
    ...(pick ? { chosen: pick.candidate.profileId } : {}),
    considered: weighed.map((w) => ({
      profileId: w.candidate.profileId,
      score: score(w),
      known: w.known,
      pastStop: isPastStop(w, rules),
      resetSoon: expiring.includes(w),
      windows: w.windows,
    })),
  }));
  return { profileId: pick?.candidate.profileId, allPastStop };
}

export function placeAccount(params: PlaceAccountParams): Placement {
  const { strategy, candidates } = params;
  const rules = rulesOf(params);
  if (candidates.length === 0) {
    return { profileId: undefined, allPastStop: false };
  }
  if (strategy === "fill") {
    const open = candidates.find((c) => !isAtLimit(c));
    tell(params.explain, () => ({
      reason: open ? "fill" : "all-past-stop",
      chosen: (open ?? candidates[0]).profileId,
      considered: weigh(candidates).map((w) => ({
        profileId: w.candidate.profileId,
        score: score(w),
        known: w.known,
        pastStop: isAtLimit(w.candidate),
        resetSoon: false,
        windows: w.windows,
      })),
    }));
    if (open) {
      return { profileId: open.profileId, allPastStop: false };
    }
    return { profileId: candidates[0].profileId, allPastStop: true };
  }
  if (strategy === "soonest-refill") {
    return soonestRefill(candidates, rules, params.explain);
  }
  const reserve = strategy === "reserve" ? params.reserve : undefined;
  if (reserve && !reserve.mayUse) {
    const others = candidates.filter((c) => c.profileId !== reserve.profileId);
    // Weighed among all candidates, so the fullest fresh reading is the same one the reserved account counts in.
    const othersOpen = weigh(candidates).some(
      (w) => w.candidate.profileId !== reserve.profileId && !isPastStop(w, rules),
    );
    if (othersOpen) {
      return spread(others, rules, params.explain);
    }
  }
  return spread(candidates, rules, params.explain);
}

function percent(value: number): string {
  return `${Math.round(value * 10) / 10}%`;
}

/** At most this many candidates in a placement log line: the lowest scores, the chosen account always among them. */
export const PLACEMENT_LOG_CANDIDATES = 6;

function resetText(resetAt: number | undefined): string {
  if (resetAt === undefined || !Number.isFinite(resetAt)) {
    return "";
  }
  const at = new Date(resetAt);
  return Number.isNaN(at.getTime()) ? "" : `@${at.toISOString().slice(0, 16)}Z`;
}

/**
 * The placement log's account fields: the reason, then the candidates with the lowest scores (the chosen one always
 * included, at most `PLACEMENT_LOG_CANDIDATES`) as `<id>(score=…,<window>=<used>[@<reset>],…)`, with `stale` for an
 * assumed reading, `stop` past its stop and `soon` in the reset-soon group, then `more=<n>` for any left out.
 * Identifiers and figures only; window labels have their spaces replaced so the line stays one `key=value` list.
 */
export function formatPlacementWhy(why: PlacementWhy): string {
  const ranked = why.considered.toSorted((a, b) => a.score - b.score);
  let shown = ranked.slice(0, PLACEMENT_LOG_CANDIDATES);
  const chosen = why.chosen === undefined ? undefined : ranked.find((c) => c.profileId === why.chosen);
  if (chosen && !shown.includes(chosen)) {
    shown = [...shown.slice(0, PLACEMENT_LOG_CANDIDATES - 1), chosen];
  }
  const accounts = shown.map((c) => {
    const parts = [`score=${Math.round(c.score * 10) / 10}`];
    for (const w of c.windows) {
      const reset = resetText(w.resetAt);
      parts.push(`${w.label.replace(/[\s,()=]+/g, "_")}=${percent(w.usedPercent)}${reset}`);
    }
    if (!c.known) {
      parts.push("stale");
    }
    if (c.pastStop) {
      parts.push("stop");
    }
    if (c.resetSoon) {
      parts.push("soon");
    }
    return `${c.profileId}(${parts.join(",")})`;
  });
  const more = why.considered.length - shown.length;
  return `reason=${why.reason} candidates=${accounts.join(";")}${more > 0 ? ` more=${more}` : ""}`;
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
