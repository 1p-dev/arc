/**
 * Brings the registry level with the instance's own Memory Spaces, which
 * orchestration.db's `memory_systems` records (private-repo/1p/plans/
 * memory-space-providers/sections/10-one-registry-of-memory-spaces.md, "The
 * migration": two databases, so two steps that each stand alone). Each space
 * gets its registry row, and every link, every-project link and search setting
 * that still names it by its slug is rewritten to its registry id, its
 * `memory_id`. Idempotent: a second run changes nothing.
 *
 * Run at boot for every space, before anything reads the registry, after a
 * backup import, and for one space each time it is registered. Adds only: a
 * row whose space has gone is forgotten by the delete that removed it
 * (`forgetInstanceMemorySpace`), never by a sweep, so an orchestration store
 * that reads empty for a moment cannot take an index record or a link with it.
 *
 * A row it records says the instance made no index for the space: only
 * `attachFoldToMemorySystem`, as it makes one, records that it did. Which
 * index a space that predates the registry made is decided once, by the boot
 * migration `migrations/2026-11-20-memory-space-index-made.ts`, and never
 * here, so a register or a first read can never make a bound index the
 * instance's.
 *
 * Imports only the store and the databases, so `knowledge/memory-systems.ts`
 * calls it without a cycle.
 */

import type { DatabaseSync } from "node:sqlite";
import { INSTANCE_SPACE_PROVIDER_ID } from "../memory-providers/space-providers.js";
import { getPlayerOneDb } from "../player-one-db/database.js";
import { getOrchestrationDb } from "../player-one-db/orchestration-store.js";
import { deleteStoredMemorySpace, recordInstanceMemorySpace, readStoredMemorySpace } from "./store.js";

/** What the level needs of one of the instance's own spaces. */
export type InstanceSpaceIdentity = {
  slug: string;
  memory_id: string;
};

/** Plain `?` only: Node 22.19.0 refuses a value for a numbered parameter (`?1`) with "column index out of range". */
function namesSlug(db: DatabaseSync, slug: string): boolean {
  return (
    db
      .prepare(
        `SELECT 1 FROM project_links WHERE entity_type = 'memory' AND entity_id = ?
         UNION ALL SELECT 1 FROM global_links WHERE entity_type = 'memory' AND entity_id = ?
         UNION ALL SELECT 1 FROM project_knowledge_settings WHERE item_type = 'memory' AND item_id = ?
         LIMIT 1`,
      )
      .get(slug, slug, slug) !== undefined
  );
}

/** Rewrites what names the space by its slug to its registry id; a row already keyed by the id wins. */
function relink(db: DatabaseSync, slug: string, id: string): void {
  db.prepare("UPDATE OR IGNORE project_links SET entity_id = ? WHERE entity_type = 'memory' AND entity_id = ?").run(
    id,
    slug,
  );
  db.prepare("DELETE FROM project_links WHERE entity_type = 'memory' AND entity_id = ?").run(slug);
  db.prepare("UPDATE OR IGNORE global_links SET entity_id = ? WHERE entity_type = 'memory' AND entity_id = ?").run(
    id,
    slug,
  );
  db.prepare("DELETE FROM global_links WHERE entity_type = 'memory' AND entity_id = ?").run(slug);
  db.prepare(
    "UPDATE OR IGNORE project_knowledge_settings SET item_id = ? WHERE item_type = 'memory' AND item_id = ?",
  ).run(id, slug);
  db.prepare("DELETE FROM project_knowledge_settings WHERE item_type = 'memory' AND item_id = ?").run(slug);
}

function levelOne(db: DatabaseSync, space: InstanceSpaceIdentity, now: number): boolean {
  const id = space.memory_id.trim();
  const slug = space.slug.trim();
  if (!id || !slug) {
    return false;
  }
  // No index made here: the attach that makes one records it.
  recordInstanceMemorySpace(id, INSTANCE_SPACE_PROVIDER_ID, null, now);
  // A slug that is itself some space's registry id names that space, not this one.
  if (slug === id || readStoredMemorySpace(slug) || !namesSlug(db, slug)) {
    return false;
  }
  relink(db, slug, id);
  return true;
}

/** These spaces, in one transaction. Returns how many had links rewritten. */
export function bringInstanceMemorySpacesLevel(spaces: readonly InstanceSpaceIdentity[], now = Date.now()): number {
  const db = getPlayerOneDb();
  let relinked = 0;
  db.exec("BEGIN IMMEDIATE");
  try {
    for (const space of spaces) {
      relinked += levelOne(db, space, now) ? 1 : 0;
    }
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
  return relinked;
}

/**
 * Every one of the instance's own spaces, as orchestration.db holds them: at
 * boot (`projects/entity-links.ts`) and after a backup import
 * (`backup/import-run.ts`). Returns how many had links rewritten.
 */
export function bringAllInstanceMemorySpacesLevel(now = Date.now()): number {
  const spaces = getOrchestrationDb().prepare("SELECT slug, memory_id FROM memory_systems").all() as Array<{
    slug: string;
    memory_id: string;
  }>;
  return bringInstanceMemorySpacesLevel(spaces, now);
}

/** The registry ids of the instance's own spaces, as orchestration.db holds them, for the boot's membership backfill. */
export function listInstanceMemorySpaceIds(): string[] {
  return (
    getOrchestrationDb().prepare("SELECT memory_id FROM memory_systems").all() as Array<{ memory_id: string }>
  ).map((row) => row.memory_id);
}

/** One space, as it is registered or first read. */
export function recordInstanceMemorySpaceLevel(space: InstanceSpaceIdentity, now = Date.now()): void {
  bringInstanceMemorySpacesLevel([space], now);
}

/** The registry row of a space the instance no longer has; its links go with its delete. */
export function forgetInstanceMemorySpace(memoryId: string): void {
  const stored = readStoredMemorySpace(memoryId);
  if (stored?.kind === "instance") {
    deleteStoredMemorySpace(memoryId);
  }
}
