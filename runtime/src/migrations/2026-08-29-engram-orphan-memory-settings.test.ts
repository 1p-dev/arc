import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { closePlayerOneDb, getPlayerOneDb, setPlayerOneDbPathForTests } from "../player-one-db/database.js";
import {
  createEngramOrphanMemorySettingsMigration,
  ENGRAM_ORPHAN_MEMORY_SETTINGS_ID,
} from "./2026-08-29-engram-orphan-memory-settings.js";
import type { PlayerOneMigrationLogger } from "./types.js";

/**
 * The one-time removal of `engram_memory_settings` rows whose Memory Space is
 * no longer registered (verify-34 on mai: 22 rows against 19 Spaces).
 *
 * The registry lives in a different database, so the migration takes the
 * registered slugs from a function; these cases drive that seam directly rather
 * than standing up a second database, and the two refusal cases are the ones
 * that matter most -- between them they are what stops this deleting the whole
 * table on a tenant whose orchestration database is not ready.
 */
let directory: string;
const STAMP = "2026-07-04T00:00:00.000Z";
const lines: string[] = [];
const log: PlayerOneMigrationLogger = {
  info: (message) => lines.push(`info:${message}`),
  warn: (message) => lines.push(`warn:${message}`),
};

function seedSettings(slug: string, sleepEnabled = 1): void {
  getPlayerOneDb()
    .prepare(
      `INSERT INTO engram_memory_settings
         (slug, title, sleep_enabled, discovered_at, migrated_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    )
    .run(slug, slug, sleepEnabled, STAMP, STAMP, STAMP);
}

function slugsNow(): string[] {
  return (
    getPlayerOneDb().prepare("SELECT slug FROM engram_memory_settings ORDER BY slug").all() as Array<{
      slug: string;
    }>
  ).map((row) => row.slug);
}

const context = () => ({ db: getPlayerOneDb(), log });

beforeEach(() => {
  lines.length = 0;
  directory = fs.mkdtempSync(path.join(os.tmpdir(), "engram-orphans-"));
  setPlayerOneDbPathForTests(path.join(directory, "1p.db"));
});

afterEach(() => {
  closePlayerOneDb();
  setPlayerOneDbPathForTests(null);
  fs.rmSync(directory, { recursive: true, force: true });
});

describe("the orphan Memory Space settings migration", () => {
  it("has an id matching its file name", () => {
    expect(createEngramOrphanMemorySettingsMigration().id).toBe(ENGRAM_ORPHAN_MEMORY_SETTINGS_ID);
    expect(createEngramOrphanMemorySettingsMigration().kind).toBe("boot-once");
  });

  it("removes only the unregistered Space, and says how many and which", () => {
    seedSettings("live-one");
    seedSettings("live-two");
    seedSettings("retired-space");

    const migration = createEngramOrphanMemorySettingsMigration({
      registeredSlugs: () => ["live-one", "live-two"],
    });
    expect(migration.verify(context())).toBe(false);
    migration.run(context());

    expect(slugsNow()).toEqual(["live-one", "live-two"]);
    expect(lines.some((line) => line.startsWith("info:") && line.includes("removed 1 row(s)"))).toBe(true);
    expect(lines.some((line) => line.includes("retired-space"))).toBe(true);
    expect(migration.verify(context())).toBe(true);
  });

  it("removes nothing on a second run", () => {
    seedSettings("live-one");
    seedSettings("retired-space");
    const migration = createEngramOrphanMemorySettingsMigration({
      registeredSlugs: () => ["live-one"],
    });

    migration.run(context());
    expect(slugsNow()).toEqual(["live-one"]);

    lines.length = 0;
    migration.run(context());

    // Idempotent, and silent about it: a second boot must not log a removal it
    // did not make, or an operator reading the journal counts the same loss
    // twice.
    expect(slugsNow()).toEqual(["live-one"]);
    expect(lines).toEqual([]);
    expect(migration.verify(context())).toBe(true);
  });

  it("deletes NOTHING when the registry cannot be read", () => {
    seedSettings("live-one");
    seedSettings("retired-space");
    const migration = createEngramOrphanMemorySettingsMigration({
      registeredSlugs: () => null,
    });

    migration.run(context());

    expect(slugsNow()).toEqual(["live-one", "retired-space"]);
    expect(lines.some((line) => line.startsWith("warn:") && line.includes("could not be read"))).toBe(true);
    // Undeterminable reports as nothing to convert, so a tenant whose
    // orchestration database is slow to open does not report an unconverted
    // remainder on every boot forever.
    expect(migration.verify(context())).toBe(true);
  });

  it("deletes NOTHING when the registry reads as empty but settings rows exist", () => {
    seedSettings("live-one");
    seedSettings("live-two");
    const migration = createEngramOrphanMemorySettingsMigration({
      registeredSlugs: () => [],
    });

    migration.run(context());

    // A tenant that genuinely has no Spaces and one whose registry is not ready
    // look identical from here, and one of those two answers empties the table.
    expect(slugsNow()).toEqual(["live-one", "live-two"]);
    expect(lines.some((line) => line.startsWith("warn:") && line.includes("refusing"))).toBe(true);
  });

  it("is a no-op on a tenant with no settings rows at all", () => {
    const migration = createEngramOrphanMemorySettingsMigration({
      registeredSlugs: () => [],
    });
    expect(migration.verify(context())).toBe(true);
    migration.run(context());
    expect(slugsNow()).toEqual([]);
    // No warning either: an empty table with an empty registry is not the
    // ambiguous case, it is a fresh install.
    expect(lines).toEqual([]);
  });

  it("keeps a Space that is registered but disabled for sleep", () => {
    seedSettings("paused-space", 0);
    const migration = createEngramOrphanMemorySettingsMigration({
      registeredSlugs: () => ["paused-space"],
    });
    migration.run(context());
    // Registered is the test, not enabled: an operator who turned sleep off
    // must not lose the setting that turned it off.
    expect(slugsNow()).toEqual(["paused-space"]);
  });

  it("takes the orphan's stale queue rows with it, and leaves a live Space's alone", () => {
    seedSettings("live-one");
    seedSettings("retired-space");
    const queue = (id: string, slug: string) =>
      getPlayerOneDb()
        .prepare(
          `INSERT INTO engram_queue
             (id, slug, trigger_kind, reason, status, queued_at, not_before_at, updated_at)
           VALUES (?, ?, 'automatic', 'files', 'queued', 0, 0, ?)`,
        )
        .run(id, slug, 0);
    queue("q-live", "live-one");
    queue("q-orphan", "retired-space");

    createEngramOrphanMemorySettingsMigration({
      registeredSlugs: () => ["live-one"],
    }).run(context());

    // engram_queue.slug is ON DELETE CASCADE, so removing the settings row is
    // also what clears any queue entry still pointing at a Space that no longer
    // exists. Worth pinning: it means this migration cleans two tables, and the
    // live Space's entry must survive it.
    const remaining = (
      getPlayerOneDb().prepare("SELECT id FROM engram_queue ORDER BY id").all() as Array<{ id: string }>
    ).map((row) => row.id);
    expect(remaining).toEqual(["q-live"]);
  });
});
