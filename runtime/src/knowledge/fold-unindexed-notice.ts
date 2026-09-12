/**
 * The one chat notice: Fold could not index some of a source's files, and the
 * count went UP since the last time we said so.
 *
 * Two rules decide it, and both exist because this is a background sweep
 * talking into a person's main chat:
 *
 * 1. Only a RISE. A standing count is the strip's job, not a message's. A count
 *    that fell is good news nobody asked for.
 * 2. Once per source per rise. The last count we told them is persisted, so a
 *    restart does not re-announce a number the operator has already seen -- in
 *    memory it would, and a pod that restarts nightly would notice the same 18
 *    files every night.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { easyStatePath } from "../canon/paths.js";

const NOTICE_STATE_VERSION = 1;

export type FoldUnindexedNoticeRecord = {
  /** The actionable count the operator was last told about. */
  count: number;
  noticedAt: string;
};

export type FoldUnindexedNoticeState = {
  version: number;
  sources: Record<string, FoldUnindexedNoticeRecord>;
};

/** The state dir, never a literal: k8s and bare metal put it in different places. */
export function foldUnindexedNoticeStatePath(): string {
  return easyStatePath("fold-unindexed-notices.json");
}

export function readFoldUnindexedNoticeState(filePath = foldUnindexedNoticeStatePath()): FoldUnindexedNoticeState {
  try {
    // Read as unknown, not as the type it is supposed to be: this file is on
    // the tenant's own disk and a hand-edited or half-written one must degrade
    // to an empty record rather than hand a number-shaped hole to the caller.
    const parsed = JSON.parse(fs.readFileSync(filePath, "utf-8")) as { sources?: Record<string, unknown> } | null;
    const sources: Record<string, FoldUnindexedNoticeRecord> = {};
    for (const [id, record] of Object.entries(parsed?.sources ?? {})) {
      const row = record as { count?: unknown; noticedAt?: unknown } | null;
      const count = row?.count;
      if (typeof count === "number" && Number.isFinite(count)) {
        sources[id] = {
          count,
          noticedAt: typeof row?.noticedAt === "string" ? row.noticedAt : new Date(0).toISOString(),
        };
      }
    }
    return { version: NOTICE_STATE_VERSION, sources };
  } catch {
    // No file, unreadable, or corrupt: an empty record. The cost of being wrong
    // here is one repeated notice, never a lost one.
    return { version: NOTICE_STATE_VERSION, sources: {} };
  }
}

export function writeFoldUnindexedNoticeState(
  state: FoldUnindexedNoticeState,
  filePath = foldUnindexedNoticeStatePath(),
): void {
  try {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, JSON.stringify(state, null, 2) + "\n", "utf-8");
  } catch {
    // A state dir we cannot write is a degraded notice surface, not a failed
    // sweep. The pass still fills the cache and every other surface works.
  }
}

/**
 * Whether this pass should say something about one source.
 *
 * Pure, so the rule is tested without a filesystem: a rise from a known number,
 * a first sighting of a non-zero count, and nothing else.
 */
export function shouldNoticeFoldUnindexed(params: { previous: number | null; current: number }): boolean {
  if (params.current <= 0) {
    return false;
  }
  return params.previous === null ? true : params.current > params.previous;
}

/**
 * The line itself. The second sentence is the whole point of the notice: it
 * tells the operator the words that start the fix, which the agent then does
 * with the `fold-prepare-large-files` skill.
 */
export function foldUnindexedNoticeText(summary: string): string {
  return `${summary} Say "prepare them" and I will split, exclude or retry them.`;
}
