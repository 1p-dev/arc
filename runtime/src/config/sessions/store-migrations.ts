import type { SessionEntry } from "./types.js";

/**
 * Migrate ONE entry's legacy field names in place (idempotent, best-effort).
 *
 * This is applied at the DB deserialize choke point (`sessions-db.deserializeEntry`)
 * so a point read (`dbReadEntry` / `dbReadEntriesByKeys`) returns the exact same
 * shape the whole-map read (`loadSessionStore` → `applySessionStoreMigrations`)
 * always did. Without it, a point query of a row that still carries a legacy field
 * name would return un-migrated data while the whole-map read returned the renamed
 * field -- a silent divergence as callers move off the threaded map onto point
 * queries.
 */
export function migrateSessionEntryInPlace(entry: SessionEntry | undefined | null): void {
  if (!entry || typeof entry !== "object") {
    return;
  }
  const rec = entry as unknown as Record<string, unknown>;
  // Best-effort migration: message provider → channel naming.
  if (typeof rec.channel !== "string" && typeof rec.provider === "string") {
    rec.channel = rec.provider;
    delete rec.provider;
  }
  if (typeof rec.lastChannel !== "string" && typeof rec.lastProvider === "string") {
    rec.lastChannel = rec.lastProvider;
    delete rec.lastProvider;
  }
  // Best-effort migration: legacy `room` field → `groupChannel` (keep value, prune old key).
  if (typeof rec.groupChannel !== "string" && typeof rec.room === "string") {
    rec.groupChannel = rec.room;
    delete rec.room;
  } else if ("room" in rec) {
    delete rec.room;
  }
}

export function applySessionStoreMigrations(store: Record<string, SessionEntry>): void {
  for (const entry of Object.values(store)) {
    migrateSessionEntryInPlace(entry);
  }
}
