/**
 * The catalogue's `lastText` recomputed through the preview rule for card answer markers, over a real `:memory:`
 * 1p.db. Pinned: a typed marker and the old escaped `&lt;!--` form become words, a marker is kept where the chat's last
 * message is the runtime's stamped answer, other rows are untouched, `verify` measures the change, and a second run
 * changes nothing (security review of lane receipt-provenance, notes 1 and 2).
 */
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { migratePlayerOneDb } from "../player-one-db/schema.js";
import {
  CATALOGUE_LAST_TEXT_MARKERS_ID,
  createCatalogueLastTextMarkersMigration,
} from "./2026-10-20-catalogue-last-text-markers.js";

const log = { info: () => {}, warn: () => {} };
const MARKER = '<!-- ui_response:ui_abcdefghijklmnopqrst {"action":"save","round":1,"revision":1,"values":{}} -->';
const WORDS = 'ui_response:ui_abcdefghijklmnopqrst {"action":"save","round":1,"revision":1,"values":{}}';

const ROWS: Record<string, string> = {
  "agent:main:typed": `Card: save\n\n${MARKER}`,
  "agent:main:escaped": `Card: save\n\n&lt;${MARKER.slice(1)}`,
  "agent:main:cut": "Card: save\n\n<!-- ui_response:ui_abcdefghij",
  "agent:main:answered": `Card: save\n\n${MARKER}`,
  "agent:main:plain": "Thanks, all done.",
};

function seeded(): DatabaseSync {
  const db = new DatabaseSync(":memory:");
  migratePlayerOneDb(db);
  const insert = db.prepare(
    "INSERT INTO session_index (sessionKey, sessionId, agentId, lastText, createdAt, updatedAt) VALUES (?, ?, 'main', ?, 't', 't')",
  );
  for (const [sessionKey, lastText] of Object.entries(ROWS)) {
    insert.run(sessionKey, sessionKey.split(":").at(-1)!, lastText);
  }
  return db;
}

const lastTexts = (db: DatabaseSync) =>
  Object.fromEntries(
    (
      db.prepare("SELECT sessionKey, lastText FROM session_index").all() as Array<{
        sessionKey: string;
        lastText: string;
      }>
    ).map((row) => [row.sessionKey, row.lastText]),
  );

/** The transcripts, as the runtime previews them: only the "answered" chat ends with its stamped answer. */
const migration = createCatalogueLastTextMarkersMigration({
  lastMessage: ({ sessionId }) =>
    sessionId === "answered" ? `Card: save\n\n${MARKER}` : sessionId === "typed" ? `Card: save\n\n${WORDS}` : null,
});

describe(CATALOGUE_LAST_TEXT_MARKERS_ID, () => {
  it("is named and kinded as the convention requires", () => {
    expect(migration.id).toBe(CATALOGUE_LAST_TEXT_MARKERS_ID);
    expect(migration.kind).toBe("boot-once");
  });

  it("takes the marker off a typed or cut row and the escape off an old one, and keeps the stamped answer's", () => {
    const db = seeded();
    expect(migration.verify({ db, log })).toBe(false);
    migration.run({ db, log });
    expect(lastTexts(db)).toEqual({
      "agent:main:typed": `Card: save\n\n${WORDS}`,
      "agent:main:escaped": `Card: save\n\n${WORDS}`,
      "agent:main:cut": "Card: save\n\nui_response:ui_abcdefghij",
      "agent:main:answered": `Card: save\n\n${MARKER}`,
      "agent:main:plain": "Thanks, all done.",
    });
    expect(migration.verify({ db, log })).toBe(true);
    const after = lastTexts(db);
    migration.run({ db, log });
    expect(lastTexts(db)).toEqual(after);
  });

  it("verifies at once a catalogue with nothing to change, and one with no catalogue table", () => {
    const db = new DatabaseSync(":memory:");
    migratePlayerOneDb(db);
    expect(migration.verify({ db, log })).toBe(true);
    const bare = new DatabaseSync(":memory:");
    expect(migration.verify({ db: bare, log })).toBe(true);
    expect(() => migration.run({ db: bare, log })).not.toThrow();
  });
});
