/**
 * Delete `engram_memory_settings` rows whose Memory Space is no longer
 * registered.
 *
 * agency-agent#643 made `memory_system_delete` tell the coordinator, so a Space
 * deleted from now on takes its settings row with it. Nothing removed the rows
 * that were orphaned before that fix: verify-34 found 22 settings rows on mai
 * against 19 registered Spaces, four of them still `sleep_enabled = 1`, dated
 * 2026-07-04 to 2026-08-23.
 *
 * WHAT AN ORPHAN DOES TODAY, precisely: nothing to the scheduler. The
 * coordinator's tick enumerates `adapter.listMemorySpaces()`, which is
 * `provider().listSpaces()` -- the REGISTRY -- so a slug with no registry row is
 * never a candidate and never reaches the queue. The orphans are inert for
 * sleep.
 *
 * The hazard they actually carry is slug REUSE. `engram_memory_settings.slug`
 * is the primary key and the adoption path is `INSERT OR IGNORE`, so
 * registering a new Space under a retired slug does not create a fresh row: the
 * old one survives, and the new Space silently inherits the dead one's
 * `sleep_enabled`, `last_sleep_at` and fault fields. That is a real
 * misconfiguration an operator cannot see, and it is why these rows are removed
 * rather than left to age out.
 *
 * The two tables are in DIFFERENT databases -- settings in `1p.db`, the
 * registry in `orchestration.db` -- so this cannot be a SQL join. The
 * registered slugs are read through the orchestration store module, never by
 * opening a file.
 *
 * FAIL SAFE, in both directions:
 *  - if the registry cannot be read, nothing is deleted;
 *  - if the registry reads as EMPTY while settings rows exist, nothing is
 *    deleted either. A tenant that genuinely has no Spaces and a tenant whose
 *    orchestration database is not ready look identical from here, and one of
 *    those two answers deletes every row in the table.
 */

import type { DatabaseSync } from "node:sqlite";
import { getOrchestrationDb } from "../player-one-db/orchestration-store.js";
import type { PlayerOneMigration, PlayerOneMigrationLogger } from "./types.js";

export const ENGRAM_ORPHAN_MEMORY_SETTINGS_ID = "2026-08-29-engram-orphan-memory-settings";

/** Registered Memory Space slugs, or null when the registry cannot be read. */
function readRegisteredSlugs(): readonly string[] | null {
  try {
    const rows = getOrchestrationDb().prepare("SELECT slug FROM memory_systems").all() as Array<{ slug: unknown }>;
    return rows.map((row) => (typeof row.slug === "string" ? row.slug.trim() : "")).filter((slug) => slug.length > 0);
  } catch {
    return null;
  }
}

function settingsSlugs(db: DatabaseSync): string[] {
  const rows = db.prepare("SELECT slug FROM engram_memory_settings").all() as Array<{
    slug: unknown;
  }>;
  return rows.map((row) => (typeof row.slug === "string" ? row.slug.trim() : "")).filter((slug) => slug.length > 0);
}

/**
 * The orphaned slugs, or null when the answer cannot be determined safely.
 * Shared by `run` and `verify` so they can never disagree about what an orphan
 * is.
 */
function orphanSlugs(
  db: DatabaseSync,
  registeredSlugs: () => readonly string[] | null,
  log?: PlayerOneMigrationLogger,
): string[] | null {
  const registered = registeredSlugs();
  if (registered === null) {
    log?.warn("engram orphan settings: the Memory Space registry could not be read, nothing removed");
    return null;
  }
  const present = settingsSlugs(db);
  if (present.length === 0) {
    return [];
  }
  if (registered.length === 0) {
    log?.warn(
      `engram orphan settings: the registry reports no Memory Spaces while ${present.length} settings row(s) exist -- refusing to treat every row as an orphan`,
    );
    return null;
  }
  const known = new Set(registered);
  return present.filter((slug) => !known.has(slug));
}

export function createEngramOrphanMemorySettingsMigration(
  deps: { registeredSlugs?: () => readonly string[] | null } = {},
): PlayerOneMigration {
  const registeredSlugs = deps.registeredSlugs ?? readRegisteredSlugs;

  return {
    id: ENGRAM_ORPHAN_MEMORY_SETTINGS_ID,
    introducedIn: "0.3.177",
    kind: "boot-once",
    run: ({ db, log }) => {
      const orphans = orphanSlugs(db, registeredSlugs, log);
      if (orphans === null || orphans.length === 0) {
        return;
      }
      const statement = db.prepare("DELETE FROM engram_memory_settings WHERE slug = ?");
      let removed = 0;
      for (const slug of orphans) {
        removed += Number(statement.run(slug).changes);
      }
      // The count is the point of the log line: an operator reading a boot
      // journal needs to see how much state this took away, and from which
      // Spaces, because nothing else will ever mention them again.
      log.info(
        `engram orphan settings: removed ${removed} row(s) for unregistered Memory Space(s): ${orphans.join(", ")}`,
      );
    },
    verify: ({ db, log }) => {
      const orphans = orphanSlugs(db, registeredSlugs, log);
      // Undeterminable counts as nothing to convert: the alternative is a
      // tenant whose orchestration database is slow to open reporting an
      // unconverted remainder on every boot forever.
      return orphans === null || orphans.length === 0;
    },
  };
}

export const migration: PlayerOneMigration = createEngramOrphanMemorySettingsMigration();
