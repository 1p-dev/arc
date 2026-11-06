/**
 * The recipe shapes migration (private-repo/1p/plans/ui-cards/ DECISIONS 75) over a real
 * `:memory:` 1p.db holding cards as the previous release left them: cards
 * shown before recipes under the name `2026-10-09-ui-cards-recipes` kept,
 * cards filled from a recipe under its old name and marked filled, cards sent
 * as components with no recipe, and names that were never a recipe's.
 *
 * Pinned: every old name becomes its new one by the one table and nothing
 * else in the row moves (the `filled` mark kept); a name that was never a
 * recipe's, a reference that does not parse and a card with no recipe are
 * left alone; the store reads every card back under its new name; a second
 * run changes nothing; `verify` answers from the data; a fresh install and a
 * table from before recipes are already there; and the previous release's
 * chain (templates, then recipes, then shapes) ends on the shape names.
 */

import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { migratePlayerOneDb } from "../player-one-db/schema.js";
import { RECIPE_RENAMES } from "../ui-cards/recipes/renames.js";
import { createUiInstancesStore, ensureUiInstancesTable, UI_INSTANCES_TABLE } from "../ui-cards/store.js";
import { migration as uiCardsRecipes } from "./2026-10-09-ui-cards-recipes.js";
import { migration } from "./2026-10-10-ui-cards-recipe-shapes.js";
import { PLAYER_ONE_MIGRATIONS } from "./registry.js";

const log = { info: () => {}, warn: () => {} };
const SPEC = (text: string) =>
  JSON.stringify({ components: [{ id: "root", component: "Text", text }], root: "root", version: "v0.9.1" });

/** The cards the previous release stored, by id and recipe reference (`recipe_json`). */
const CARDS: Array<[uiId: string, recipe: string | null]> = [
  ["ui_confirmconfirmconfi", '{"name":"confirm"}'],
  ["ui_staysstaysstaysstay", '{"name":"stays","filled":true}'],
  ["ui_planreviewplanrevie", '{"name":"plan-review","filled":true}'],
  ["ui_statusstatusstatuss", '{"name":" status "}'],
  ["ui_hotelshotelshotelsh", '{"name":"hotels"}'],
  ["ui_choicecardschoiceca", '{"name":"choice-cards"}'],
  ["ui_alreadyalreadyalrea", '{"name":"picture-tiles","filled":true}'],
  ["ui_composedcomposedcom", null],
  ["ui_brokenbrokenbrokenb", "not json"],
  ["ui_namelessnamelessnam", '{"filled":true}'],
];

function previousDb(cards: ReadonlyArray<[string, string | null]> = CARDS): DatabaseSync {
  const db = new DatabaseSync(":memory:");
  migratePlayerOneDb(db);
  ensureUiInstancesTable(db);
  const insert = db.prepare(
    `INSERT INTO ${UI_INSTANCES_TABLE} (ui_id, version, catalogue, session_key, title, spec_json, data_json, recipe_json, final_actions_json, wait, state, created_at, updated_at)
     VALUES (?, 'v0.9.1', 'player-one-chat@1', 'agent:main:main', ?, ?, '{}', ?, '["choose"]', 1, 'answered', ?, ?)`,
  );
  cards.forEach(([uiId, recipe], index) => {
    const at = new Date(Date.UTC(2026, 9, 10, 12, 0, index)).toISOString();
    insert.run(uiId, `Card ${index}`, SPEC(uiId), recipe, at, at);
  });
  return db;
}

const rows = (db: DatabaseSync) =>
  db.prepare(`SELECT * FROM ${UI_INSTANCES_TABLE} ORDER BY created_at`).all() as Array<Record<string, unknown>>;

describe("2026-10-10-ui-cards-recipe-shapes", () => {
  it("is named, kinded and registered, after the recipes migration whose names it renames", () => {
    expect(migration.id).toBe("2026-10-10-ui-cards-recipe-shapes");
    expect(migration.kind).toBe("boot-once");
    expect(PLAYER_ONE_MIGRATIONS).toContain(migration);
    expect(migration.id > uiCardsRecipes.id).toBe(true);
  });

  it("renames every old name to its new one, keeps the filled mark, and moves nothing else", () => {
    const db = previousDb();
    const before = rows(db);
    expect(migration.verify({ db, log })).toBe(false);

    migration.run({ db, log });

    const after = rows(db);
    expect(after.map((row) => row.recipe_json)).toEqual([
      '{"name":"yes-or-no"}',
      '{"name":"picture-tiles","filled":true}',
      '{"name":"plan-to-approve","filled":true}',
      '{"name":"progress"}',
      '{"name":"hotels"}',
      '{"name":"choice-cards"}',
      '{"name":"picture-tiles","filled":true}',
      null,
      "not json",
      '{"filled":true}',
    ]);
    expect(after.map(({ recipe_json: _recipe, ...rest }) => rest)).toEqual(
      before.map(({ recipe_json: _recipe, ...rest }) => rest),
    );
    expect(migration.verify({ db, log })).toBe(true);
  });

  it("leaves a retired recipe's names as they were stored: deck is nobody's old name since the fan was retired (DECISIONS 84)", () => {
    // A card filled from the recipe when it was called deck, on a tenant that never booted this migration, and one
    // filled under fanned-cards: both keep the name they were shown under, a historical label, and draw from their spec.
    const db = previousDb([
      ["ui_deckdeckdeckdeckdeck", '{"name":"deck","filled":true}'],
      ["ui_fannedfannedfannedfa", '{"name":"fanned-cards","filled":true}'],
    ]);
    const before = rows(db);
    expect(migration.verify({ db, log })).toBe(true);
    migration.run({ db, log });
    expect(rows(db)).toEqual(before);
    const store = createUiInstancesStore({ db, now: () => 0 });
    expect(store.listBySession("agent:main:main").map((card) => card.recipe)).toEqual([
      { name: "deck", filled: true },
      { name: "fanned-cards", filled: true },
    ]);
  });

  it("renames by the one table, every old name of the twenty that name a recipe now", () => {
    const old = Object.keys(RECIPE_RENAMES);
    expect(old).toHaveLength(20);
    const db = previousDb(
      old.map((name, index) => [`ui_${String(index).padStart(20, "a")}`, JSON.stringify({ name })]),
    );
    migration.run({ db, log });
    expect(rows(db).map((row) => JSON.parse(String(row.recipe_json)).name)).toEqual(Object.values(RECIPE_RENAMES));
    expect(migration.verify({ db, log })).toBe(true);
  });

  it("leaves the store reading every card under its new name", () => {
    const db = previousDb();
    migration.run({ db, log });
    const cards = createUiInstancesStore({ db, now: () => Date.now() }).listBySession("agent:main:main");
    expect(cards.map((card) => [card.uiId, card.recipe ?? null])).toEqual([
      ["ui_confirmconfirmconfi", { name: "yes-or-no" }],
      ["ui_staysstaysstaysstay", { name: "picture-tiles", filled: true }],
      ["ui_planreviewplanrevie", { name: "plan-to-approve", filled: true }],
      ["ui_statusstatusstatuss", { name: "progress" }],
      ["ui_hotelshotelshotelsh", { name: "hotels" }],
      ["ui_choicecardschoiceca", { name: "choice-cards" }],
      ["ui_alreadyalreadyalrea", { name: "picture-tiles", filled: true }],
      ["ui_composedcomposedcom", null],
      ["ui_brokenbrokenbrokenb", null],
      ["ui_namelessnamelessnam", null],
    ]);
  });

  it("changes nothing on a second run", () => {
    const db = previousDb();
    migration.run({ db, log });
    const once = rows(db);
    migration.run({ db, log });
    expect(rows(db)).toEqual(once);
    expect(migration.verify({ db, log })).toBe(true);
  });

  it("is already there on a fresh install, with no cards, and on a table from before recipes", () => {
    const fresh = new DatabaseSync(":memory:");
    migratePlayerOneDb(fresh);
    expect(migration.verify({ db: fresh, log })).toBe(true);
    expect(() => migration.run({ db: fresh, log })).not.toThrow();

    const empty = previousDb([]);
    expect(migration.verify({ db: empty, log })).toBe(true);

    const templates = new DatabaseSync(":memory:");
    migratePlayerOneDb(templates);
    templates.exec(`CREATE TABLE ${UI_INSTANCES_TABLE} (ui_id TEXT PRIMARY KEY, template_json TEXT)`);
    expect(migration.verify({ db: templates, log })).toBe(true);
    expect(() => migration.run({ db: templates, log })).not.toThrow();
  });

  it("ends the previous release's chain on the shape names: a template card, frozen as a recipe, renamed by its shape", () => {
    const db = new DatabaseSync(":memory:");
    migratePlayerOneDb(db);
    db.exec(`
      CREATE TABLE ui_instances (
        ui_id TEXT PRIMARY KEY, version TEXT NOT NULL, catalogue TEXT NOT NULL, session_key TEXT NOT NULL,
        project_id TEXT, title TEXT NOT NULL, summary TEXT, spec_json TEXT NOT NULL, data_json TEXT NOT NULL,
        template_json TEXT, final_actions_json TEXT NOT NULL, wait INTEGER NOT NULL DEFAULT 0,
        round INTEGER NOT NULL DEFAULT 1, revision INTEGER NOT NULL DEFAULT 1,
        state TEXT NOT NULL CHECK (state IN ('open', 'pending', 'answered', 'closed')),
        allowed_senders_json TEXT, chat_pending INTEGER NOT NULL DEFAULT 0, owner_agent_id TEXT, notes TEXT,
        created_at TEXT NOT NULL, updated_at TEXT NOT NULL, answered_entry_id TEXT,
        transcript_path TEXT, press_key TEXT, pending_since TEXT, stale INTEGER NOT NULL DEFAULT 0
      );
    `);
    const insert = db.prepare(
      `INSERT INTO ui_instances (ui_id, version, catalogue, session_key, title, spec_json, data_json, template_json, final_actions_json, state, created_at, updated_at)
       VALUES (?, 'v0.9.1', 'player-one-chat@1', 'agent:main:main', 'Card', ?, '{}', ?, '["confirm"]', 'answered', ?, ?)`,
    );
    insert.run(
      "ui_confirmconfirmconfi",
      SPEC("Send it?"),
      '{"name":"confirm","version":1,"args":{}}',
      "2026-10-08T12:00:00.000Z",
      "2026-10-08T12:00:00.000Z",
    );
    insert.run(
      "ui_hotelshotelshotelsh",
      SPEC("The Ned"),
      '{"name":"hotels","version":3,"args":{}}',
      "2026-10-08T12:00:01.000Z",
      "2026-10-08T12:00:01.000Z",
    );
    for (const step of PLAYER_ONE_MIGRATIONS.filter(
      (m) => m.id.startsWith("2026-10-09-ui-cards") || m === migration,
    ).toSorted((a, b) => (a.id < b.id ? -1 : 1))) {
      step.run({ db, log });
    }
    expect(rows(db).map((row) => [row.recipe_json, row.template_json])).toEqual([
      ['{"name":"yes-or-no"}', '{"name":"confirm","version":1,"args":{}}'],
      ['{"name":"hotels"}', '{"name":"hotels","version":3,"args":{}}'],
    ]);
  });
});
