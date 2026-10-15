/**
 * Admit the notes stranded in old inbox folders beside modern Memory Spaces
 * (agency-agent#900).
 *
 * A Space registered in the modern shape consolidates only `memory/inbox`.
 * Notes left on an old route -- inside the Space by a modernisation that did
 * not finish, or in an agent's former Engram beside its primary Space -- were
 * never read and never reported. A live audit found ten durable notes across
 * five agents stranded that way for two months.
 *
 * From this release the Space's baseline check admits such notes on its own
 * (`knowledge/memory-space-legacy-inbox.ts`). This migration is the first pass
 * for every existing modern Space, and it can do one thing the recurring check
 * cannot: read this Space's own consolidation history. A note whose name this
 * Space has already consolidated is most likely one an operator copied in by
 * hand before this fix, the recovery the report itself describes; copying it
 * again would consolidate it twice. Those are held back rather than admitted,
 * recorded as held in the Space's ledger so no later pass admits them either,
 * and reported to the operator by the baseline check, who decides.
 *
 * Originals are never moved or changed; every write lands inside the Space's
 * own root. A Space that cannot be processed is logged and left for its
 * baseline check, never allowed to fail the migration or the boot.
 *
 * `verify` answers from the files: every modern Space has nothing in its old
 * inbox folders that is neither admitted nor held. What is held or cannot be
 * admitted is the remainder the runner reports, and the baseline check keeps
 * it in front of the operator until it is resolved.
 */

import type { DatabaseSync } from "node:sqlite";
import { admitLegacyInboxContent, inspectLegacyInboxContent } from "../knowledge/memory-space-legacy-inbox.js";
import { listMemorySystems, type MemorySystemRow } from "../knowledge/memory-systems.js";
import type { PlayerOneMigration, PlayerOneMigrationLogger } from "./types.js";

export const MEMORY_LEGACY_INBOX_ADMISSION_ID = "2026-09-30-memory-legacy-inbox-admission";

/** Registered Memory Spaces, or null when the registry cannot be read. */
function readRegistry(): MemorySystemRow[] | null {
  try {
    return listMemorySystems();
  } catch {
    return null;
  }
}

/**
 * When this Space last consolidated an inbox note of this name, or null. Read
 * from the detailed run history in `1p.db`; the daily fold keeps counts, not
 * names, so only the retained runs can answer.
 */
function consolidatedBefore(db: DatabaseSync, slug: string, name: string): string | null {
  try {
    const row = db
      .prepare(
        `SELECT MAX(runs.finished_at) AS finished_at
           FROM engram_runs AS runs, json_each(runs.inbox_items_cleared_json) AS item
          WHERE runs.slug = ? AND item.value = ?`,
      )
      .get(slug, name) as { finished_at?: number | null } | undefined;
    const finishedAt = row?.finished_at;
    if (typeof finishedAt !== "number" || !Number.isFinite(finishedAt)) {
      return null;
    }
    return new Date(finishedAt).toISOString().slice(0, 10);
  } catch {
    return null;
  }
}

export function createMemoryLegacyInboxAdmissionMigration(
  deps: { registry?: () => MemorySystemRow[] | null } = {},
): PlayerOneMigration {
  const registry = deps.registry ?? readRegistry;

  const modernSpaces = (
    log?: PlayerOneMigrationLogger,
  ): { rows: MemorySystemRow[]; modern: MemorySystemRow[] } | null => {
    const rows = registry();
    if (rows === null) {
      log?.warn("memory legacy inbox: the Memory Space registry could not be read, nothing admitted");
      return null;
    }
    return { rows, modern: rows.filter((row) => !row.is_legacy_engram) };
  };

  return {
    id: MEMORY_LEGACY_INBOX_ADMISSION_ID,
    introducedIn: "0.3.278",
    kind: "boot-once",
    run: ({ db, log }) => {
      const spaces = modernSpaces(log);
      if (!spaces) {
        return;
      }
      for (const row of spaces.modern) {
        try {
          const report = admitLegacyInboxContent(row, spaces.rows, {
            holdBack: (name) => {
              const on = consolidatedBefore(db, row.slug, name);
              return on
                ? `a note of this name was consolidated into the Space on ${on}, so this is probably a copy of it`
                : null;
            },
          });
          const left = report.held.length + report.blocked.length;
          if (report.admitted.length + report.recorded + left === 0) {
            continue;
          }
          log.info(
            `memory legacy inbox: ${row.slug}: admitted ${report.admitted.length}, already present ${report.recorded}, ` +
              `held back ${report.held.length}, cannot admit ${report.blocked.length}` +
              (report.admitted.length > 0
                ? ` (${report.admitted.map((file) => `${file.from} -> ${file.to}`).join(", ")})`
                : ""),
          );
        } catch (error) {
          log.warn(
            `memory legacy inbox: ${row.slug}: not processed (${error instanceof Error ? error.message : String(error)}); its baseline check will retry`,
          );
        }
      }
    },
    verify: ({ log }) => {
      const spaces = modernSpaces(log);
      // Undeterminable counts as nothing to convert: a registry that is slow
      // to open must not read as an unconverted remainder on every boot.
      if (!spaces) {
        return true;
      }
      return spaces.modern.every((row) => {
        try {
          const left = inspectLegacyInboxContent(row, spaces.rows);
          return left.unadmitted.length + left.held.length + left.blocked.length === 0;
        } catch {
          return false;
        }
      });
    },
  };
}

export const migration: PlayerOneMigration = createMemoryLegacyInboxAdmissionMigration();
