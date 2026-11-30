/**
 * The rule table of Arc's runtime memory nudges (memory-nudge step C, Websites `arc/work/memory-nudge/plan.md`
 * section 2). Each rule: when it is due, from what the observer saw (`observer.ts`) and what the session was already
 * told (the ledger); and its fixed text, with no sender's words in it. Pure.
 *
 * - R1: a hunting call after `HUNT_AFTER_CALLS` calls with no memory search. Cool-down `R1_COOLDOWN_CALLS`, at most
 *   `R1_MAX_PER_JOB` in one job (one of Arc's turns started by a prompt; a steered message starts none).
 * - R4: `used` at `R4_AT` of the point where the harness compacts on its own (`acp.capabilities.compaction.at`),
 *   once per generation of its context.
 *
 * R0 and R3 ride a brief and a send's answer, not a steer, and stay in `acp/harness-nudges.ts`.
 */

import type { HarnessDefinition } from "../../canon/harnesses/index.js";
import { buildHarnessSystemNoticeMarker } from "../harness-system-notice.js";
import type { HarnessNudgeView } from "./observer.js";

export const R1_COOLDOWN_CALLS = 60;
export const R1_MAX_PER_JOB = 3;
/** The share of the compaction point at which R4 fires. */
export const R4_AT = 0.9;

export type HarnessNudgeRuleId = "R1" | "R4";

/** What this session was already told: R1 per job, R4 per generation. */
export type HarnessNudgeLedger = {
  r1Sent: number;
  /** `calls` when R1 was last sent. */
  r1At?: number;
  /** The generation R4 was last sent in. */
  r4Generation?: number;
};

export function freshLedger(previous?: HarnessNudgeLedger): HarnessNudgeLedger {
  // A new job clears R1's count only: its cool-down runs on calls, across jobs, so a new prompt is no reason to say it
  // again at once; R4 belongs to the context's generation, which a job does not end.
  return {
    r1Sent: 0,
    ...(previous?.r1At !== undefined ? { r1At: previous.r1At } : {}),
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
  text(view: HarnessNudgeView): string;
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

/** In order of urgency: the first due one goes at a seam, the next at the one after. */
export const HARNESS_NUDGE_RULES: readonly HarnessNudgeRule[] = [R4, R1];

/** The rule due now, or undefined. */
export function dueNudge(
  view: HarnessNudgeView,
  ledger: HarnessNudgeLedger,
  facts: Facts,
): HarnessNudgeRule | undefined {
  return HARNESS_NUDGE_RULES.find((rule) => rule.applies(facts) && rule.due(view, ledger, facts));
}

/** What the harness reads: the text under Arc's tag, never the operator's or its lead's. */
export function harnessNudgeText(rule: HarnessNudgeRule, view: HarnessNudgeView): string {
  return `${buildHarnessSystemNoticeMarker(rule.notice)} ${rule.text(view)}`;
}
