/**
 * Turn Sleep back on for Memory Spaces that were turned off for good only
 * because their folder had no workspace registration (old tracker #901).
 *
 * Before this release that gap was a permanent fault: the Space was disabled
 * and stayed disabled, although its files and Fold index were intact and one
 * registration brought it straight back. The provider now registers such a
 * folder itself when that is safe, so a Space disabled for this reason alone
 * should get the chance. This does not repair anything itself: it re-enables
 * the Space exactly as the operator's own "re-enable Sleep" does, including
 * the fresh baseline check, and the Space's next run either registers the
 * folder or faults again. A fault now reaches the operator's bell with what to
 * register, so either way somebody learns about it this time.
 *
 * WHICH SPACES, precisely: Sleep off, a permanent fault confined to the Space
 * whose code is `memory_workspace_not_registered`, and no run started since
 * that fault. The fault columns are overwritten by every later fault, so the
 * code still naming this one means nothing else went wrong since; and a run
 * started after it means Sleep was turned back on and later off again by a
 * person, whose choice this must not undo. The fault columns stay as they are:
 * they are the Space's diagnostic history, not a switch.
 *
 * Everything is in `engram_memory_settings` in `1p.db`, the connection the
 * runner hands over, so this is one synchronous statement inside the runner's
 * transaction.
 */

import type { DatabaseSync } from "node:sqlite";
import type { PlayerOneMigration } from "./types.js";

export const MEMORY_SPACE_WORKSPACE_GAP_RESUME_ID = "2026-09-30-memory-space-workspace-gap-resume";

/** The fault code the Memory Space provider raises for the gap. */
const WORKSPACE_GAP_FAULT_CODE = "memory_workspace_not_registered";

type Candidate = { slug: string; fault_at: string | null; last_started_at: string | null };

function timeOf(value: string | null): number | null {
  if (!value) {
    return null;
  }
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
}

/** Shared by `run` and `verify`, so the two can never disagree about which Spaces qualify. */
function disabledByWorkspaceGap(db: DatabaseSync): string[] {
  const rows = db
    .prepare(
      `SELECT slug, fault_at, last_started_at FROM engram_memory_settings
        WHERE sleep_enabled = 0
          AND fault_code = ?
          AND fault_scope = 'memory_space'
          AND fault_permanence = 'permanent'
        ORDER BY slug`,
    )
    .all(WORKSPACE_GAP_FAULT_CODE) as Candidate[];
  return rows
    .filter((row) => {
      const faultAt = timeOf(row.fault_at);
      if (faultAt === null) {
        return false;
      }
      const startedAt = timeOf(row.last_started_at);
      return startedAt === null || startedAt <= faultAt;
    })
    .map((row) => row.slug);
}

export const migration: PlayerOneMigration = {
  id: MEMORY_SPACE_WORKSPACE_GAP_RESUME_ID,
  introducedIn: "0.3.278",
  kind: "boot-once",
  run: ({ db, log }) => {
    const slugs = disabledByWorkspaceGap(db);
    if (slugs.length === 0) {
      return;
    }
    const updatedAt = new Date().toISOString();
    const statement = db.prepare(
      `UPDATE engram_memory_settings
          SET sleep_enabled = 1, baseline_next_check_at = NULL, updated_at = ?
        WHERE slug = ?`,
    );
    for (const slug of slugs) {
      statement.run(updatedAt, slug);
    }
    log.info(
      `memory space workspace gap: re-enabled Sleep for ${slugs.length} Memory Space(s) turned off only because their folder had no workspace registration: ${slugs.join(", ")}`,
    );
  },
  verify: ({ db }) => disabledByWorkspaceGap(db).length === 0,
};
