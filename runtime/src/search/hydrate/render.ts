/**
 * What the agent reads from a hydrated search
 * (private-repo/1p/plans/hydrated-context-search/sections/01-the-call.md,
 * "What the result holds"). In order: one line of account, the tools attached,
 * the skills in full, the memory in full or in part, the pointers, then the
 * Searched and Not searched lines. Terse headers a model scans, nothing else.
 * Pure: the sections arrive resolved.
 */

import { formatRankedRow, RANKER_THRESHOLDS, type RankedRow } from "../context-search-rankers.js";
import type { HydrateAccount } from "./plan.js";

export type AttachedToolLine = { name: string; description: string };
export type RefusedToolLine = { name: string; reason: string };

export type InlinedSkill = {
  name: string;
  probability: number;
  /** The SKILL.md with its notes, as skills_load returns it. */
  body: string;
};

export type InlinedNote = {
  /** Where the full text is: `<path>:<lines>` or `fold:<slug> <path>:<lines>`. */
  reference: string;
  probability: number;
  /** Memory Space and audience, when the note is one's. */
  space?: string;
  text: string;
  /** Set when `text` is the span's opening, not the whole span. */
  partial?: boolean;
};

/** A pointer row: today's ranked row, with what loading it would cost. */
export type PointerRow = RankedRow & { sizeBytes?: number };

export type HydratedResult = {
  model: string;
  account: HydrateAccount;
  /** Items the session already had, left out: named once. */
  alreadyHad: readonly string[];
  attached: readonly AttachedToolLine[];
  refused: readonly RefusedToolLine[];
  skills: readonly InlinedSkill[];
  notes: readonly InlinedNote[];
  pointers: readonly PointerRow[];
  /** Lines after everything: Searched, Not searched, an unresolved root. */
  footer: readonly string[];
  /** The bands the selector used; the judgement ranker's when absent. */
  thresholds?: { upper: number; lower: number };
  /** Groups whose judge did not answer, so their candidates were not placed. */
  unjudged?: ReadonlyArray<{ group: string; reason: string }>;
};

export const NOTHING_USEFUL_LINE = "No useful information was found for this brief.";

/** A size as a pointer row shows it: whole kilobytes, never zero. */
export function formatSize(bytes: number): string {
  return `${Math.max(1, Math.round(bytes / 1000))} kB`;
}

function plural(count: number, one: string, many: string): string {
  return `${count} ${count === 1 ? one : many}`;
}

/**
 * The opening line: what the agent cannot see in the rows and would use for
 * its next decision, never a recital of what follows (Frank, 2026-11-07):
 * how strong the best was, what strong was left out for size, what the
 * session already had, which group went unjudged.
 */
export function accountLine(
  result: Pick<HydratedResult, "model" | "account" | "alreadyHad" | "thresholds" | "unjudged">,
): string {
  const { account } = result;
  const { upper, lower } = result.thresholds ?? RANKER_THRESHOLDS.judgement;
  const facts: string[] = [];
  const best = account.topProbability;
  if (best === null) {
    facts.push("nothing was judged");
  } else if (best < lower) {
    facts.push(`probabilities were low overall (best ${best.toFixed(2)})`);
  } else if (best < upper) {
    facts.push(`the best scored ${best.toFixed(2)}, under the ${upper.toFixed(2)} needed to load anything`);
  }
  if (account.strongLeftForSize > 0) {
    const left = plural(
      account.strongLeftForSize,
      "strong item was left as a pointer",
      "strong items were left as pointers",
    );
    facts.push(`${left} for size (${formatSize(account.usedBytes)} used of a ${formatSize(account.aimBytes)} aim)`);
  }
  if (result.alreadyHad.length > 0) {
    facts.push(`already loaded this session, so left out: ${result.alreadyHad.join(", ")}`);
  }
  for (const { group, reason } of result.unjudged ?? []) {
    facts.push(`${group} went unjudged (${reason})`);
  }
  const judged = `Judged by ${result.model}, ${plural(account.candidateCount, "candidate", "candidates")}`;
  return facts.length > 0 ? `${judged}; ${facts.join("; ")}.` : `${judged}.`;
}

function pointerLines(pointers: readonly PointerRow[]): string[] {
  const kindWidth = Math.max(...pointers.map((row) => row.kind.length));
  return pointers.map(({ sizeBytes, ...row }) => {
    if (!sizeBytes || sizeBytes <= 0) {
      return formatRankedRow(row, kindWidth);
    }
    const size = `(${formatSize(sizeBytes)})`;
    const label = row.label && row.label !== row.id ? `${row.label} ${size}` : size;
    return formatRankedRow({ ...row, label }, kindWidth);
  });
}

export function renderHydratedResult(result: HydratedResult): string {
  const empty =
    result.attached.length === 0 &&
    result.refused.length === 0 &&
    result.skills.length === 0 &&
    result.notes.length === 0 &&
    result.pointers.length === 0;

  // With nothing to show, the result is the one line and what was looked at.
  // A set the session already holds is not "nothing useful": the line says so.
  const lines: string[] = [];
  if (result.account.candidateCount === 0) {
    lines.push(`${NOTHING_USEFUL_LINE} Nothing was found to judge.`);
  } else if (empty && result.alreadyHad.length === 0) {
    lines.push(`${NOTHING_USEFUL_LINE} ${accountLine(result)}`);
  } else {
    lines.push(accountLine(result));
  }

  if (result.attached.length > 0 || result.refused.length > 0) {
    lines.push("", "## Tools attached");
    for (const tool of result.attached) {
      lines.push(`- ${tool.name}: ${tool.description}`);
    }
    for (const tool of result.refused) {
      lines.push(`- ${tool.name}: not attached, ${tool.reason}`);
    }
  }

  for (const skill of result.skills) {
    lines.push("", `## ${skill.name}/SKILL.md (${skill.probability.toFixed(2)})`, skill.body.trimEnd());
  }

  for (const note of result.notes) {
    const space = note.space ? ` [${note.space}]` : "";
    const part = note.partial ? ", opening; the rest is at the reference" : "";
    lines.push("", `## ${note.reference}${space} (${note.probability.toFixed(2)}${part})`, note.text.trimEnd());
  }

  if (result.pointers.length > 0) {
    lines.push("", "## Also found", ...pointerLines(result.pointers));
  }

  for (const note of result.footer) {
    lines.push("", note);
  }
  return lines.join("\n");
}
