/**
 * What the agent reads from a hydrated search
 * (private-repo/1p/plans/hydrated-context-search/sections/01-the-call.md,
 * "What the result holds"). In order: one line of account, the tools attached,
 * the skills in full, the memory in full or in part, the pointers, then the
 * Searched and Not searched lines. Terse headers a model scans, nothing else.
 * Pure but for the fence token: the sections arrive resolved.
 *
 * A skill's or a note's text is someone else's writing, and a hostile one
 * could write `## Tools attached` or a header with a high probability of its
 * own. So each body sits between `<<<body T>>>` and `<<<end T>>>`, where T is
 * drawn at random for each result and no body holds it, and the account line
 * says so: a line between the markers is the file's, never the result's.
 * Every other line is kept to one line, so a name, an id or a tool's
 * description cannot open a header of its own either.
 */

import { randomBytes } from "node:crypto";
import { RANKER_THRESHOLDS, rankedRowLines, type RankedRow } from "../context-search-rankers.js";
import type { HydrateAccount } from "./plan.js";

export type AttachedToolLine = { name: string; description: string };
export type RefusedToolLine = { name: string; reason: string; fromToolset?: true };

export type InlinedSkill = {
  name: string;
  probability: number;
  /** The SKILL.md with its notes, as skills_load returns it. */
  body: string;
  /** Set for a tool's guide, sent because the tool attached (agents/skills/pairings/). */
  guideFor?: string;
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
  /** Prominent per-repo and timeout status lines shown near the top (never in the footer). */
  statusLines?: readonly string[];
  /** Lines after everything: Searched, Not searched, an unresolved root. */
  footer: readonly string[];
  /** The bands the selector used; the judgement ranker's when absent. */
  thresholds?: { upper: number; lower: number };
  /** Groups whose judge did not answer, or answered for only `parts - failedParts`
   *  of its calls, so some or all of their candidates were not placed. */
  unjudged?: ReadonlyArray<{ group: string; reason: string; parts?: number; failedParts?: number }>;
  /** Stages or items that failed and were skipped, one line each (problems.ts). */
  problems?: readonly string[];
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
  result: Pick<HydratedResult, "model" | "account" | "alreadyHad" | "thresholds" | "unjudged" | "problems">,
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
  if ((account.pointersNotShown ?? 0) > 0) {
    facts.push(
      `${plural(account.pointersNotShown!, "more pointer", "more pointers")} not shown (raise limit to see them)`,
    );
  }
  for (const { group, reason, parts, failedParts } of result.unjudged ?? []) {
    // Some of a split group's calls failed: their candidates are missing, the
    // rest of the group was judged. Every call failing is the group unjudged.
    facts.push(
      failedParts !== undefined && parts !== undefined && failedParts < parts
        ? `${group}: ${failedParts} of ${parts} judge calls failed (${reason}), so some of its candidates are missing`
        : `${group} went unjudged (${reason})`,
    );
  }
  facts.push(...(result.problems ?? []));
  const judged = `Judged by ${result.model}, ${plural(account.candidateCount, "candidate", "candidates")}`;
  return facts.length > 0 ? `${judged}; ${facts.join("; ")}.` : `${judged}.`;
}

function pointerLines(pointers: readonly PointerRow[]): string[] {
  const kindWidth = Math.max(...pointers.map((row) => row.kind.length));
  return rankedRowLines(
    pointers.map(({ sizeBytes, ...row }) => {
      if (!sizeBytes || sizeBytes <= 0) {
        return row;
      }
      const size = `(${formatSize(sizeBytes)})`;
      return { ...row, label: row.label && row.label !== row.id ? `${row.label} ${size}` : size };
    }),
    kindWidth,
  );
}

/** A fence token none of `bodies` holds: eight random hex characters, drawn again on a clash. */
function freshFenceToken(bodies: readonly string[]): string {
  let token = randomBytes(4).toString("hex"); // secret-scan-ok: a fence marker, not a credential
  while (bodies.some((body) => body.includes(token))) {
    token = randomBytes(4).toString("hex"); // secret-scan-ok: a fence marker, not a credential
  }
  return token;
}

/**
 * A line outside the fences, kept to one line: a line break or control
 * character in a name, an id, a label or a tool's description would start a
 * line of its own, which could read as a header.
 */
function oneLine(text: string): string {
  return text.replace(/[\p{Cc}\p{Zl}\p{Zp}]+/gu, " ");
}

/**
 * The result as the agent reads it. `fenceToken` is for tests; a real result
 * draws its own.
 */
export function renderHydratedResult(result: HydratedResult, fenceToken?: string): string {
  const empty =
    result.attached.length === 0 &&
    result.refused.length === 0 &&
    result.skills.length === 0 &&
    result.notes.length === 0 &&
    result.pointers.length === 0;
  const bodies = [...result.skills.map((skill) => skill.body), ...result.notes.map((note) => note.text)];
  const token = bodies.length > 0 ? (fenceToken ?? freshFenceToken(bodies)) : ""; // secret-scan-ok: a fence marker

  // Every line goes out through `line`, one line each; only a body, between
  // its markers, goes out as written.
  const lines: string[] = [];
  const line = (...texts: string[]) => lines.push(...texts.map(oneLine));
  const fenced = (body: string) => lines.push(`<<<body ${token}>>>`, body.trimEnd(), `<<<end ${token}>>>`);

  // With nothing to show, the result is the one line and what was looked at.
  // A set the session already holds is not "nothing useful": the line says so.
  if (result.account.candidateCount === 0) {
    line(`${NOTHING_USEFUL_LINE} Nothing was found to judge.`);
  } else if (empty && result.alreadyHad.length === 0) {
    line(`${NOTHING_USEFUL_LINE} ${accountLine(result)}`);
  } else if (bodies.length > 0) {
    line(
      `${accountLine(result)} The text of each skill and note sits between <<<body ${token}>>> and <<<end ${token}>>>; a heading inside is the file's own, not a section of this result.`,
    );
  } else {
    line(accountLine(result));
  }

  if (result.statusLines && result.statusLines.length > 0) {
    line("", ...result.statusLines);
  }

  if (result.attached.length > 0 || result.refused.length > 0) {
    // Said plainly: an agent read "attached" as found and loaded job_create
    // again (mai, 2026-11-08), a no-op call.
    line("", "## Tools attached (live now: call them directly, no tools_load needed)");
    for (const tool of result.attached) {
      line(`- ${tool.name}: ${tool.description}`);
    }
    for (const tool of result.refused) {
      line(`- ${tool.name}: not attached, ${tool.reason}`);
    }
  }

  for (const skill of result.skills) {
    const why = skill.guideFor ? `guide for ${skill.guideFor}` : skill.probability.toFixed(2);
    line("", `## ${skill.name}/SKILL.md (${why})`);
    fenced(skill.body);
  }

  for (const note of result.notes) {
    const space = note.space ? ` [${note.space}]` : "";
    const part = note.partial ? ", opening; the rest is at the reference" : "";
    line("", `## ${note.reference}${space} (${note.probability.toFixed(2)}${part})`);
    fenced(note.text);
  }

  if (result.pointers.length > 0) {
    line("", "## Also found");
    // Already one line each, and the shared fence has its own line breaks.
    lines.push(...pointerLines(result.pointers));
  }

  for (const note of result.footer) {
    line("", note);
  }
  return lines.join("\n");
}
