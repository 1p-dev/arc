/**
 * What the job's living plan still says is outstanding (#272).
 *
 * A job's mandatory stages are already written down. Every job-planning template
 * lays its phases out as markdown checkboxes in `plan.md`, and `task_claim`
 * makes each worker read that file before it starts. Nothing on the *completion*
 * path read it, so a run whose task board happened to be empty of live work read
 * as "objective met" even when the plan's review, verification and synthesis
 * stages had never been turned into tasks at all. Terminal task state is a fact
 * about the board, not about the objective; the plan is what carries the
 * objective, so the completion path asks the plan.
 *
 * Deliberately conservative in one direction: anything other than an empty
 * checkbox counts as resolved (`[x]`, `[-]`, `[~]`), and a job with no plan file
 * has nothing outstanding. A false "still outstanding" blocks a finished job,
 * which is worse than the bug being fixed, so ambiguity resolves to "done".
 */

import * as fs from "node:fs/promises";
import * as nodePath from "node:path";
import type { Job } from "../../orchestration/types.js";

/** Guard against reading a pathological plan into memory. */
const MAX_PLAN_BYTES = 256 * 1024;

/** How many outstanding items a caller-facing message lists before summarising. */
export const MAX_LISTED_PLAN_ITEMS = 12;

/** Longest single item rendered into a message. */
const MAX_ITEM_CHARS = 120;

export type JobPlanLocation = {
  /** Absolute path on disk. */
  absPath: string;
  /** Path relative to the workspace root, as `workspace_read_file` takes it. */
  relPath: string;
  /** Directory portion the job's tools pass as `basePath`. */
  basePath: string;
  workspaceId?: string;
};

export type JobPlanProgress = {
  /** Null when the job has no local workspace or no plan.md was ever written. */
  location: JobPlanLocation | null;
  /** Unchecked checkbox items, in document order. */
  outstanding: string[];
  /** Total checkbox items found, checked or not. */
  total: number;
};

/**
 * Resolve where a job's living plan lives. Same rule as the plan context handed
 * to a claiming worker, kept here so the claim path and the completion path
 * cannot drift onto different files.
 */
export function resolveJobPlanLocation(job: Job): JobPlanLocation | null {
  const ws = job.workspaces?.[0];
  if (!ws || ws.provider !== "local" || !ws.uri) {
    return null;
  }
  const basePath = ws.path ?? "";
  return {
    absPath: basePath
      ? nodePath.join(ws.uri, basePath, "plan.md")
      : nodePath.join(ws.uri, "plan.md"),
    relPath: basePath ? `${basePath}/plan.md` : "plan.md",
    basePath,
    workspaceId: ws.workspaceId,
  };
}

const FENCE = /^\s*(```|~~~)/;
const CHECKBOX = /^\s*[-*+]\s+\[([^\]])\]\s*(.*)$/;

/**
 * Pull the checkbox items out of a plan document. Fenced code blocks are
 * skipped so a plan that quotes a checklist does not read as outstanding work.
 */
export function parsePlanCheckboxes(markdown: string): { outstanding: string[]; total: number } {
  const outstanding: string[] = [];
  let total = 0;
  let inFence = false;

  for (const line of markdown.split(/\r?\n/)) {
    if (FENCE.test(line)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) {
      continue;
    }

    const match = CHECKBOX.exec(line);
    if (!match) {
      continue;
    }
    total += 1;
    // Only a literal space is unchecked. `[x]`, `[-]` and `[~]` are all ways
    // plans mark an item resolved, dropped or struck.
    if (match[1] !== " ") {
      continue;
    }

    const text = match[2].replace(/\s+/g, " ").trim();
    outstanding.push(text || "(untitled plan item)");
  }

  return { outstanding, total };
}

/**
 * Read the job's plan and report what it still has unchecked. Any read failure
 * (no workspace, no plan.md, unreadable, oversized) reports nothing
 * outstanding: this gate must never be the reason a finished job cannot close.
 */
export async function readJobPlanProgress(job: Job): Promise<JobPlanProgress> {
  const location = resolveJobPlanLocation(job);
  if (!location) {
    return { location: null, outstanding: [], total: 0 };
  }

  try {
    const stat = await fs.stat(location.absPath);
    if (!stat.isFile() || stat.size > MAX_PLAN_BYTES) {
      return { location: null, outstanding: [], total: 0 };
    }
    const markdown = await fs.readFile(location.absPath, "utf8");
    const { outstanding, total } = parsePlanCheckboxes(markdown);
    return { location, outstanding, total };
  } catch {
    return { location: null, outstanding: [], total: 0 };
  }
}

/** Render the outstanding items for an agent-facing message, bounded. */
export function describeOutstandingPlanItems(outstanding: string[]): string {
  const shown = outstanding.slice(0, MAX_LISTED_PLAN_ITEMS).map((item) => {
    const text = item.length > MAX_ITEM_CHARS ? `${item.slice(0, MAX_ITEM_CHARS - 1)}…` : item;
    return `- ${text}`;
  });
  const remaining = outstanding.length - shown.length;
  if (remaining > 0) {
    shown.push(`- (+${remaining} more)`);
  }
  return shown.join("\n");
}
