/**
 * The hydration record: what a session's model window already holds
 * (private-repo/1p/plans/hydrated-context-search/sections/03-what-the-session-has.md).
 *
 * The record lives on the session entry (`SessionEntry.hydrated`) beside
 * `loadedTools` and `loadedSkills`, and the runtime keeps it; the agent never
 * reports what it has. It is kept per compaction boundary: the compactor drops
 * skill bodies and note spans from its summary, so a record written before a
 * compaction says nothing about the window after it. A read whose compaction
 * count differs from the record's starts empty.
 *
 * Tools are not here: `loadedTools` already says which are attached and they
 * survive a compaction through the next run's tool set.
 *
 * Pure functions only; the store I/O is in `record.runtime.ts`.
 */

import type { SessionEntry } from "../../config/sessions/types.js";
import type { AlreadyHave } from "./plan.js";

/** The shape persisted on the session entry. */
export type SessionHydratedRecord = {
  /** The session's compaction count when this record was written. */
  compactionCount: number;
  /** Skill name -> digest of the body that was inlined. */
  skills: Record<string, string>;
  /** Note key (the candidate's fileKey or id) -> hash of the span that was inlined. */
  notes: Record<string, string>;
};

export function emptyHydratedRecord(compactionCount: number): SessionHydratedRecord {
  return { compactionCount, skills: {}, notes: {} };
}

/**
 * The record as the selector reads it: empty when none was written or when a
 * compaction has happened since. `loadedTools` joins it as the tools set.
 */
export function alreadyHaveFrom(
  entry: Pick<SessionEntry, "hydrated" | "loadedTools"> | undefined,
  compactionCount: number,
): AlreadyHave {
  const tools = new Set(entry?.loadedTools ?? []);
  const record = entry?.hydrated;
  if (!record || record.compactionCount !== compactionCount) {
    return { skills: new Set(), tools, notes: new Set() };
  }
  return {
    skills: new Set(Object.keys(record.skills)),
    tools,
    notes: new Set(Object.keys(record.notes)),
  };
}

export type HydratedAdditions = {
  skills?: Record<string, string>;
  notes?: Record<string, string>;
};

/**
 * The record after a search inlined more. A record from before the current
 * compaction is replaced, not extended: its entries describe a window that
 * is gone.
 */
export function mergeHydratedRecord(
  existing: SessionHydratedRecord | undefined,
  compactionCount: number,
  additions: HydratedAdditions,
): SessionHydratedRecord {
  const base =
    existing && existing.compactionCount === compactionCount ? existing : emptyHydratedRecord(compactionCount);
  return {
    compactionCount,
    skills: { ...base.skills, ...additions.skills },
    notes: { ...base.notes, ...additions.notes },
  };
}

/** True when a skill's or note's content differs from what was inlined, so
 *  it is not the one the session has. */
export function contentChanged(
  record: SessionHydratedRecord | undefined,
  kind: "skills" | "notes",
  key: string,
  digest: string,
): boolean {
  const had = record?.[kind][key];
  return had !== undefined && had !== digest;
}
