/**
 * The rule table of Arc's runtime memory nudges (memory-nudge step C, Websites `arc/work/memory-nudge/plan.md`
 * section 2). Each rule: when it is due, from what the observer saw (`observer.ts`) and what the session was already
 * told (the ledger); and its fixed text, with no sender's words in it. Pure.
 *
 * - R1: a hunting call after `HUNT_AFTER_CALLS` calls with no memory search. Cool-down `R1_COOLDOWN_CALLS`, at most
 *   `R1_MAX_PER_JOB` in one job (one of Arc's turns started by a prompt; a steered message starts none).
 * - R2: a git or gh call touching a repository whose memory has not been searched in the current context generation.
 *   Nudges once per unsearched repo per generation with no call gap between distinct repos, capped at `R2_MAX_PER_JOB`
 *   (8) per job; cleared when compaction bumps `generation`.
 * - R4: `used` at `R4_AT` of the point where the harness compacts on its own (`acp.capabilities.compaction.at`),
 *   once per generation of its context.
 *
 * R0 and R3 ride a brief and a send's answer, not a steer, and stay in `acp/harness-nudges.ts`.
 */

import type { HarnessDefinition } from "../../canon/harnesses/index.js";
import { buildHarnessSystemNoticeMarker } from "../harness-system-notice.js";
import type { HarnessNudgeView } from "./observer.js";
import { repoMatchesSearched, type NormalizedRepo, type TouchedRepo } from "./repo-signals.js";

export const R1_COOLDOWN_CALLS = 60;
export const R1_MAX_PER_JOB = 3;
/** Hard ceiling on R2 nudges per job; firing once per unsearched repo per generation is the spam guard. */
export const R2_MAX_PER_JOB = 8;
/** The share of the compaction point at which R4 fires. */
export const R4_AT = 0.9;

/**
 * Reminder template for R2 (behaviour text held for operator word-for-word approval before merge; mirrors
 * `arc-000000000000/plans/coders-repo-memory/03-r2-nudge-text.md`).
 */
export const R2_NUDGE_TEMPLATE =
  "You're working in <repo> but haven't searched its memory in this context. Search it first: context_search with repos: [\"<repo>\"].";

export function formatR2NudgeText(repo: string): string {
  return R2_NUDGE_TEMPLATE.replaceAll("<repo>", repo);
}

/**
 * Reminder template for R2b (a code read in a repository with no connected repository memory space; mirrors
 * `arc-000000000000/plans/coders-repo-memory/03-r2-nudge-text.md`, section "R2b").
 */
export const R2B_NO_MEMORY_SPACE_TEMPLATE =
  "<repo> has no memory space. Don't change code here: tell your lead and move on.";

export function formatR2bNudgeText(repo: string): string {
  return R2B_NO_MEMORY_SPACE_TEMPLATE.replaceAll("<repo>", repo);
}

/** Whether a touched repo matches any connected repository memory space. */
export function isRepoConnected(repo: NormalizedRepo, connectedRepos: readonly NormalizedRepo[]): boolean {
  if (repo.full) {
    return connectedRepos.some((connected) =>
      connected.full ? connected.full === repo.full : connected.bare === repo.bare,
    );
  }
  return connectedRepos.some((connected) => connected.bare === repo.bare);
}

export type HarnessNudgeRuleId = "R1" | "R2" | "R4";

/** What this session was already told: R1 and R2 per job, R2 per-repo per generation, R4 per generation. */
export type HarnessNudgeLedger = {
  r1Sent: number;
  /** `calls` when R1 was last sent. */
  r1At?: number;
  r2Sent: number;
  /** The generation `r2NudgedRepos` belongs to. */
  r2Generation?: number;
  /** Repositories already nudged by R2 in `r2Generation` (nudge once per repo per generation). */
  r2NudgedRepos?: readonly NormalizedRepo[];
  /** The generation R4 was last sent in. */
  r4Generation?: number;
};

export function freshLedger(previous?: HarnessNudgeLedger): HarnessNudgeLedger {
  // A new job clears R1's and R2's per-job counts only: R1's cool-down runs on calls across jobs, while R2's nudged
  // repos and R4 belong to the context's generation, which a job does not end.
  return {
    r1Sent: 0,
    r2Sent: 0,
    ...(previous?.r1At !== undefined ? { r1At: previous.r1At } : {}),
    ...(previous?.r2Generation !== undefined ? { r2Generation: previous.r2Generation } : {}),
    ...(previous?.r2NudgedRepos?.length ? { r2NudgedRepos: previous.r2NudgedRepos } : {}),
    ...(previous?.r4Generation !== undefined ? { r4Generation: previous.r4Generation } : {}),
  };
}

type Facts = Pick<HarnessDefinition, "acp">;

export type HarnessNudgeRule = {
  id: HarnessNudgeRuleId;
  /** The notice type in the tag the harness reads it under (`buildHarnessSystemNoticeMarker`). */
  notice: string;
  /** Whether the harness's definition lets the rule apply at all. */
  applies(facts: Facts): boolean;
  due(view: HarnessNudgeView, ledger: HarnessNudgeLedger, facts: Facts): boolean;
  /** The text, as shown in its chat and, under the tag, read by the harness. */
  text(view: HarnessNudgeView, ledger?: HarnessNudgeLedger): string;
  /** The ledger once it was delivered. */
  sent(view: HarnessNudgeView, ledger: HarnessNudgeLedger): HarnessNudgeLedger;
};

/** Where the harness compacts on its own, in tokens, from its declaration and the `size` it reports. */
export function compactionPoint(facts: Facts, size: number | undefined): number | undefined {
  const at = facts.acp.capabilities?.compaction?.at;
  if (!at || size === undefined || size <= 0) {
    return undefined;
  }
  const point = "reserveTokens" in at ? size - at.reserveTokens : size * at.fraction;
  return point > 0 ? point : undefined;
}

const R1: HarnessNudgeRule = {
  id: "R1",
  notice: "memory-nudge",
  applies: (facts) => facts.acp.memorySearchCall !== undefined,
  due: (view, ledger) =>
    view.hunting &&
    ledger.r1Sent < R1_MAX_PER_JOB &&
    (ledger.r1At === undefined || view.calls - ledger.r1At >= R1_COOLDOWN_CALLS),
  text: (view) =>
    `You have made ${view.callsSinceSearch} tool calls without searching memory. Search it for this area first, then use grep to confirm what it says.`,
  sent: (view, ledger) => ({ ...ledger, r1Sent: ledger.r1Sent + 1, r1At: view.calls }),
};

function nextUnsearchedRepo(view: HarnessNudgeView, ledger?: HarnessNudgeLedger): TouchedRepo | undefined {
  const candidates = view.unsearchedRepos;
  if (!candidates?.length) {
    return undefined;
  }
  const nudged = ledger && ledger.r2Generation === view.generation ? ledger.r2NudgedRepos : undefined;
  if (!nudged?.length) {
    return candidates[0];
  }
  const ambiguous = view.ambiguousBareRepos?.length ? new Set(view.ambiguousBareRepos) : undefined;
  const knownLookup = ambiguous
    ? { resolve: () => undefined, isAmbiguous: (bare: string) => ambiguous.has(bare.toLowerCase()) }
    : undefined;
  return candidates.find((repo) => !repoMatchesSearched(repo, nudged, knownLookup));
}

const R2: HarnessNudgeRule = {
  id: "R2",
  notice: "repo-memory-nudge",
  applies: (facts) => facts.acp.memorySearchCall !== undefined,
  due: (view, ledger) => nextUnsearchedRepo(view, ledger) !== undefined && ledger.r2Sent < R2_MAX_PER_JOB,
  text: (view, ledger) => {
    const target = nextUnsearchedRepo(view, ledger);
    const name = target?.display ?? "this repository";
    if (target && view.connectedRepos !== undefined && !isRepoConnected(target, view.connectedRepos)) {
      return formatR2bNudgeText(name);
    }
    return formatR2NudgeText(name);
  },
  sent: (view, ledger) => {
    const target = nextUnsearchedRepo(view, ledger);
    const prevNudged = ledger.r2Generation === view.generation ? (ledger.r2NudgedRepos ?? []) : [];
    const nextNudged = target
      ? [...prevNudged, { ...(target.full ? { full: target.full } : {}), bare: target.bare }]
      : prevNudged;
    return {
      ...ledger,
      r2Sent: ledger.r2Sent + 1,
      r2Generation: view.generation,
      ...(nextNudged.length > 0 ? { r2NudgedRepos: nextNudged } : {}),
    };
  },
};

const R4: HarnessNudgeRule = {
  id: "R4",
  notice: "compaction-near",
  applies: (facts) =>
    facts.acp.capabilities?.contextFill?.reports === true && facts.acp.capabilities.compaction?.at !== undefined,
  due: (view, ledger, facts) => {
    const point = compactionPoint(facts, view.size);
    return (
      point !== undefined &&
      view.used !== undefined &&
      view.used >= point * R4_AT &&
      ledger.r4Generation !== view.generation
    );
  },
  text: () =>
    "You are close to compacting your context. Save what you learned (memory, journal), write your state in your working note, then carry on.",
  sent: (view, ledger) => ({ ...ledger, r4Generation: view.generation }),
};

/**
 * In order of urgency: the first due one goes at a seam, the next at the one after.
 * R4 (imminent compaction) goes first; R2 (specific unsearched repo) sits ahead of generic R1 (60-call hunt) and
 * fires once per unsearched repo (capped at `R2_MAX_PER_JOB` per job), so R1 is not lost and fires at a later seam.
 */
export const HARNESS_NUDGE_RULES: readonly HarnessNudgeRule[] = [R4, R2, R1];

/** The rule due now, or undefined. */
export function dueNudge(
  view: HarnessNudgeView,
  ledger: HarnessNudgeLedger,
  facts: Facts,
): HarnessNudgeRule | undefined {
  return HARNESS_NUDGE_RULES.find((rule) => rule.applies(facts) && rule.due(view, ledger, facts));
}

/** What the harness reads: the text under Arc's tag, never the operator's or its lead's. */
export function harnessNudgeText(rule: HarnessNudgeRule, view: HarnessNudgeView, ledger?: HarnessNudgeLedger): string {
  return `${buildHarnessSystemNoticeMarker(rule.notice)} ${rule.text(view, ledger)}`;
}
