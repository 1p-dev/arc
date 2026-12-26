/**
 * The hydration record: what a session's model window already holds
 * (private-repo/1p/plans/hydrated-context-search/sections/03-what-the-session-has.md).
 *
 * The record lives on the session entry (`SessionEntry.hydrated`) beside
 * `loadedTools` and `loadedSkills`, and the runtime keeps it; the agent never
 * reports what it has. It is kept per compaction boundary: the compactor drops
 * skill bodies and note spans from its summary, so a record written before a
 * compaction says nothing about the window after it. Two things end it: the
 * compaction's completed edge empties it as the compaction lands, mid-run
 * included (`forgetHydratedRecord` in record.runtime.ts), and a read at a
 * compaction count past the record's starts empty, for a compaction that
 * emptied nothing. The row's count moves only when the run ends, so the emptied
 * record is stamped with the count the row is about to reach
 * (`clearedHydratedRecord`): what is loaded later in that run is still had once
 * the run has ended.
 *
 * Tools are not here: `loadedTools` already says which are attached and they
 * survive a compaction through the next run's tool set.
 *
 * The record also answers for a pinned skill. `loadedSkills` (a pin, a
 * `persistent` load, a start's skills) is rebuilt into the system prompt every
 * turn, so a skill the window already holds in full from a tool result is left
 * out of the prompt until a compaction empties the record (`promptCarriedSkills`).
 * One signal says "the text is in this chat" for the search, `skills_load` and
 * the pin, and nothing is put in twice.
 *
 * Pure functions only; the store I/O is in `record.runtime.ts`.
 */

import { createHash } from "node:crypto";
import type { SessionEntry } from "../../config/sessions/types.js";
import type { AlreadyHave } from "./plan.js";

/**
 * The digest the record keeps for what was inlined: sha1 over the parts, 16
 * hex characters. A skill's parts are its SKILL.md and its attached notes
 * (shared, user, project); a note's span is one part. Each part is closed with
 * a NUL, so moving text from one part to the next changes the digest.
 */
export function contentDigest(...parts: ReadonlyArray<string | null | undefined>): string {
  const hash = createHash("sha1");
  for (const part of parts) {
    hash.update(part ?? "").update("\0");
  }
  return hash.digest("hex").slice(0, 16);
}

/**
 * The tools whose results carry the text this record counts as in the chat:
 * `context_search` inlines skill bodies and note spans, `skills_load` loads
 * skills, and `tools_load` delivers a tool's guide skill. The record holds
 * until a compaction, so nothing before that may cut these results down:
 * context pruning leaves them whole (context-pruning/tools.ts), or the search
 * and the loader would skip a skill whose text the model no longer has.
 */
export const RECORDED_RESULT_TOOLS: readonly string[] = ["context_search", "skills_load", "tools_load"];

/** The shape persisted on the session entry. */
export type SessionHydratedRecord = {
  /** The session's compaction count when this record was written. */
  compactionCount: number;
  /** Skill name -> digest of the body that was inlined. */
  skills: Record<string, string>;
  /** Note key (`noteKey` in plan.ts: the span's id, path with lines) -> hash of the span that was inlined. */
  notes: Record<string, string>;
};

export function emptyHydratedRecord(compactionCount: number): SessionHydratedRecord {
  return { compactionCount, skills: {}, notes: {} };
}

/**
 * Whether the record describes the window at this compaction count. One stamped
 * ahead of the row was emptied by a compaction the row has not counted yet.
 */
export function isCurrentHydratedRecord(
  record: SessionHydratedRecord | undefined,
  compactionCount: number,
): record is SessionHydratedRecord {
  return record !== undefined && record.compactionCount >= compactionCount;
}

/**
 * The record a landing compaction leaves: empty, at the count the row reaches
 * when it counts this compaction. The same record comes back when it is already
 * that, so an edge recorded twice for one compaction moves it once. A second
 * compaction with nothing loaded since the first leaves it there too; the row
 * then passes it, and what was loaded in between is loaded once more.
 */
export function clearedHydratedRecord(
  existing: SessionHydratedRecord | undefined,
  compactionCount: number,
): SessionHydratedRecord {
  if (
    existing &&
    existing.compactionCount > compactionCount &&
    Object.keys(existing.skills).length === 0 &&
    Object.keys(existing.notes).length === 0
  ) {
    return existing;
  }
  return emptyHydratedRecord(Math.max(existing?.compactionCount ?? 0, compactionCount) + 1);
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
  if (!isCurrentHydratedRecord(record, compactionCount)) {
    return { skills: new Set(), tools, notes: new Set() };
  }
  return {
    skills: new Set(Object.keys(record.skills)),
    tools,
    notes: new Set(Object.keys(record.notes)),
  };
}

/**
 * Of a session's loaded skills, those the system prompt carries this turn: the
 * ones the window does not already hold in full from a tool result since the
 * last compaction (`held`, from the record). A compaction empties the record,
 * so the next turn carries them again: that is what keeping a skill is for.
 */
export function promptCarriedSkills(loaded: readonly string[], held: ReadonlySet<string>): string[] {
  return loaded.filter((name) => !held.has(name));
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
  const base = isCurrentHydratedRecord(existing, compactionCount) ? existing : emptyHydratedRecord(compactionCount);
  return {
    compactionCount: base.compactionCount,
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

/**
 * What the session has, less the skills whose content has changed since they
 * were inlined: the window holds the old body, so the new one attaches again.
 * `current` maps a skill name to the digest it has now; a name it lacks (the
 * skill no longer resolves, or could not be read) stays, since nothing says it
 * changed.
 */
export function dropChangedSkills(
  have: AlreadyHave,
  record: SessionHydratedRecord | undefined,
  current: ReadonlyMap<string, string>,
): AlreadyHave {
  const kept = [...have.skills].filter((name) => {
    const digest = current.get(name);
    return digest === undefined || !contentChanged(record, "skills", name, digest);
  });
  return kept.length === have.skills.size ? have : { ...have, skills: new Set(kept) };
}
