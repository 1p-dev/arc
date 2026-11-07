/**
 * What the agent reads from a hydrated search
 * (private-repo/1p/plans/hydrated-context-search/sections/01-the-call.md,
 * "What the result holds"). In order: one line of account, the tools attached,
 * the skills in full, the memory in full or in part, the pointers, then the
 * Searched and Not searched lines. Pure: the sections arrive resolved.
 */

import { formatRankedRow, type RankedRow } from "../context-search-rankers.js";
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

export type HydratedResult = {
  model: string;
  account: HydrateAccount;
  /** Items the session already had, left out: named once. */
  alreadyHad: readonly string[];
  attached: readonly AttachedToolLine[];
  refused: readonly RefusedToolLine[];
  skills: readonly InlinedSkill[];
  notes: readonly InlinedNote[];
  pointers: readonly RankedRow[];
  /** Lines after everything: Searched, Not searched, an unresolved root. */
  footer: readonly string[];
};

/**
 * The opening line: what the agent cannot see in the rows and would use for
 * its next decision, never a recital of what follows (Frank, 2026-11-07).
 */
export function accountLine(result: Pick<HydratedResult, "model" | "account" | "alreadyHad">): string {
  const { account } = result;
  const facts: string[] = [];
  if (account.candidateCount === 0) {
    return `context_search: nothing found to judge.`;
  }
  if (account.topProbability === null) {
    facts.push("nothing was judged");
  } else if (account.topProbability < 0.5) {
    facts.push(`probabilities were low overall (best ${account.topProbability.toFixed(2)})`);
  } else if (account.topProbability < 0.7) {
    facts.push(`nothing cleared the upper band (best ${account.topProbability.toFixed(2)})`);
  }
  if (account.strongLeftForSize > 0) {
    facts.push(
      `${account.strongLeftForSize} strong ${account.strongLeftForSize === 1 ? "item was" : "items were"} left as pointers for size`,
    );
  }
  if (result.alreadyHad.length > 0) {
    facts.push(`already loaded this session: ${result.alreadyHad.join(", ")}`);
  }
  const judged = `Judged by ${result.model}, ${account.candidateCount} candidates`;
  return facts.length > 0 ? `${judged}; ${facts.join("; ")}.` : `${judged}.`;
}

export const NOTHING_USEFUL_LINE = "No useful information was found for this brief.";

export function renderHydratedResult(result: HydratedResult): string {
  const lines: string[] = [];
  const empty =
    result.attached.length === 0 &&
    result.skills.length === 0 &&
    result.notes.length === 0 &&
    result.pointers.length === 0;

  if (empty) {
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
    lines.push("", "## Also found");
    const kindWidth = Math.max(...result.pointers.map((row) => row.kind.length));
    for (const row of result.pointers) {
      lines.push(formatRankedRow(row, kindWidth));
    }
  }

  for (const note of result.footer) {
    lines.push("", note);
  }
  return lines.join("\n");
}
