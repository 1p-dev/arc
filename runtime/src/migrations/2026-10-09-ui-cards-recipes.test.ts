/**
 * The recipes migration (private-repo/1p/plans/ui-cards/ DECISIONS 60) over a real `:memory:`
 * 1p.db in the shape the previous release left it: `ui_instances` with
 * `template_json` and no `recipe_json`, and the template registry's tables,
 * triggers and rows as `2026-10-08-ui-templates-registry` created them (the
 * DDL below is that file's, retired with this one).
 *
 * Pinned: every card shown from a template is frozen as its stored components
 * with the template's name as its recipe, nothing else in its row moves, and
 * the store reads it back; a card sent as components gets no recipe; the
 * registry's tables and triggers are gone; a second run changes nothing;
 * `verify` answers from the data; and a fresh install is already there.
 */

import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { migratePlayerOneDb } from "../player-one-db/schema.js";
import { createUiInstancesStore, UI_INSTANCES_TABLE } from "../ui-cards/store.js";
import { migration as uiInstances } from "./2026-10-07-ui-instances.js";
import { migration, RETIRED_REGISTRY_TABLES } from "./2026-10-09-ui-cards-recipes.js";
import { PLAYER_ONE_MIGRATIONS } from "./registry.js";

/** `ui_instances` as release 0.3.286 created it. */
const PREVIOUS_UI_INSTANCES = `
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
  CREATE INDEX idx_ui_instances_session ON ui_instances(session_key, created_at);
  CREATE INDEX idx_ui_instances_pending ON ui_instances(transcript_path) WHERE state = 'pending';
`;

/** The template registry as release 0.3.286 created it: tables, search index, triggers. */
const PREVIOUS_REGISTRY = `
  CREATE TABLE ui_templates (
    item_id TEXT PRIMARY KEY, slug TEXT NOT NULL CHECK (length(slug) > 0),
    kind TEXT NOT NULL CHECK (kind IN ('template', 'view')),
    project_id TEXT REFERENCES projects(id) ON DELETE CASCADE,
    origin TEXT NOT NULL CHECK (origin IN ('builtin', 'saved')), owner_agent_id TEXT, notes TEXT,
    archived INTEGER NOT NULL DEFAULT 0 CHECK (archived IN (0, 1)), current_version INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL, updated_at TEXT NOT NULL, CHECK (origin = 'saved' OR project_id IS NULL)
  );
  CREATE UNIQUE INDEX idx_ui_templates_scope_slug ON ui_templates(ifnull(project_id, ''), slug);
  CREATE TABLE ui_template_versions (
    version_id TEXT PRIMARY KEY, item_id TEXT NOT NULL REFERENCES ui_templates(item_id) ON DELETE CASCADE,
    version INTEGER NOT NULL CHECK (version >= 1), use_for TEXT NOT NULL, data_shape TEXT NOT NULL,
    spec_json TEXT NOT NULL CHECK (json_valid(spec_json)), schema_json TEXT NOT NULL CHECK (json_valid(schema_json)),
    defaults_json TEXT NOT NULL CHECK (json_valid(defaults_json)),
    final_actions_json TEXT NOT NULL CHECK (json_valid(final_actions_json)), wait INTEGER NOT NULL CHECK (wait IN (0, 1)),
    base_template TEXT, a2ui_version TEXT NOT NULL, catalogue TEXT NOT NULL, platform_version TEXT NOT NULL,
    content_hash TEXT NOT NULL, source_ui_id TEXT, based_on_version_id TEXT, created_by_agent_id TEXT,
    created_at TEXT NOT NULL, UNIQUE (item_id, version)
  );
  CREATE TRIGGER ui_template_versions_immutable BEFORE UPDATE ON ui_template_versions
  BEGIN SELECT RAISE(ABORT, 'ui_template_versions rows are immutable: save a new version'); END;
  CREATE TABLE ui_template_dependencies (
    version_id TEXT NOT NULL REFERENCES ui_template_versions(version_id) ON DELETE CASCADE,
    kind TEXT NOT NULL CHECK (kind IN ('method')), name TEXT NOT NULL CHECK (length(name) > 0),
    PRIMARY KEY (version_id, kind, name)
  );
  CREATE TRIGGER ui_template_dependencies_immutable BEFORE UPDATE ON ui_template_dependencies
  BEGIN SELECT RAISE(ABORT, 'ui_template_dependencies rows are immutable'); END;
  CREATE VIRTUAL TABLE ui_templates_fts USING fts5(item_id UNINDEXED, slug, use_for, notes, tokenize = 'porter unicode61');
  CREATE TRIGGER ui_templates_fts_ai AFTER INSERT ON ui_templates
  BEGIN INSERT INTO ui_templates_fts(item_id, slug, use_for, notes) VALUES (new.item_id, new.slug, '', ifnull(new.notes, '')); END;
  CREATE TRIGGER ui_templates_fts_ad AFTER DELETE ON ui_templates
  BEGIN DELETE FROM ui_templates_fts WHERE item_id = old.item_id; END;
  CREATE TABLE ui_quicklists (
    list_id TEXT PRIMARY KEY, project_id TEXT REFERENCES projects(id) ON DELETE CASCADE,
    version INTEGER NOT NULL CHECK (version >= 1), slugs_json TEXT NOT NULL CHECK (json_valid(slugs_json)),
    origin TEXT NOT NULL CHECK (origin IN ('builtin', 'agent')), created_by_agent_id TEXT, created_at TEXT NOT NULL,
    CHECK (origin = 'agent' OR project_id IS NULL)
  );
  CREATE TRIGGER ui_quicklists_immutable BEFORE UPDATE ON ui_quicklists
  BEGIN SELECT RAISE(ABORT, 'ui_quicklists rows are immutable: set a new version'); END;
`;

const log = { info: () => {}, warn: () => {} };
const SPEC = (text: string) =>
  JSON.stringify({ components: [{ id: "root", component: "Text", text }], root: "root", version: "v0.9.1" });

type Card = { uiId: string; template: string | null; spec: string; data: string };

/** The cards the previous release stored: three from templates, one sent as components, one whose reference names nothing. */
const CARDS: Card[] = [
  {
    uiId: "ui_confirmconfirmconfi",
    template: '{"name":"confirm","version":1,"args":{"body":"Send it?"}}',
    spec: SPEC("Send it?"),
    data: '{"body":"Send it?"}',
  },
  {
    uiId: "ui_hotelshotelshotels",
    template: '{"name":"hotels","version":3,"args":{"hotels":[{"name":"The Ned"}]}}',
    spec: SPEC("The Ned"),
    data: '{"hotels":[{"name":"The Ned"}]}',
  },
  {
    uiId: "ui_formformformformfo",
    template: '{"name":"form","version":1,"args":{}}',
    spec: SPEC("Your name"),
    data: "{}",
  },
  { uiId: "ui_composedcomposedco", template: null, spec: SPEC("Composed"), data: "{}" },
  { uiId: "ui_brokenbrokenbroken", template: '{"version":1}', spec: SPEC("Broken"), data: "{}" },
];

/** An 1p.db as the previous release left it, cards and registry rows included. */
function previousDb(): DatabaseSync {
  const db = new DatabaseSync(":memory:");
  migratePlayerOneDb(db);
  db.exec(PREVIOUS_UI_INSTANCES);
  db.exec(PREVIOUS_REGISTRY);
  const insert = db.prepare(
    `INSERT INTO ui_instances (ui_id, version, catalogue, session_key, title, spec_json, data_json, template_json, final_actions_json, wait, state, created_at, updated_at)
     VALUES (?, 'v0.9.1', 'player-one-chat@1', 'agent:main:main', ?, ?, ?, ?, '["choose"]', 1, 'answered', ?, ?)`,
  );
  CARDS.forEach((card, index) => {
    const at = new Date(Date.UTC(2026, 9, 8, 12, 0, index)).toISOString();
    insert.run(card.uiId, `Card ${index}`, card.spec, card.data, card.template, at, at);
  });
  db.exec(`
    INSERT INTO ui_templates (item_id, slug, kind, origin, current_version, created_at, updated_at)
      VALUES ('tpl_confirm', 'confirm', 'template', 'builtin', 1, 't', 't');
    INSERT INTO ui_template_versions (version_id, item_id, version, use_for, data_shape, spec_json, schema_json, defaults_json,
        final_actions_json, wait, a2ui_version, catalogue, platform_version, content_hash, created_at)
      VALUES ('ver_confirm_1', 'tpl_confirm', 1, 'a yes or no', '{body}', '{}', '{}', '{}', '["confirm"]', 1, 'v0.9.1', 'player-one-chat@1', '0.3.286', 'h', 't');
    INSERT INTO ui_template_dependencies (version_id, kind, name) VALUES ('ver_confirm_1', 'method', 'ui.cards.get');
    INSERT INTO ui_quicklists (list_id, version, slugs_json, origin, created_at) VALUES ('ql_builtin_1', 1, '["confirm"]', 'builtin', 't');
  `);
  return db;
}

const rows = (db: DatabaseSync) =>
  db.prepare(`SELECT * FROM ${UI_INSTANCES_TABLE} ORDER BY created_at`).all() as Array<Record<string, unknown>>;
const schemaObjects = (db: DatabaseSync) =>
  (
    db
      .prepare(
        "SELECT type, name FROM sqlite_master WHERE name LIKE 'ui_templ%' OR name LIKE 'ui_quick%' ORDER BY name",
      )
      .all() as Array<{ name: string }>
  ).map((r) => r.name);

describe("2026-10-09-ui-cards-recipes", () => {
  it("is named, kinded and registered, after the table it changes", () => {
    expect(migration.id).toBe("2026-10-09-ui-cards-recipes");
    expect(migration.kind).toBe("schema");
    expect(PLAYER_ONE_MIGRATIONS).toContain(migration);
    expect(migration.id > uiInstances.id).toBe(true);
    expect(PLAYER_ONE_MIGRATIONS.map((m) => m.id)).not.toContain("2026-10-08-ui-templates-registry");
  });

  it("freezes every card shown from a template as its stored components, named after the template, and moves nothing else", () => {
    const db = previousDb();
    const before = rows(db);
    expect(migration.verify({ db, log })).toBe(false);

    migration.run({ db, log });

    const after = rows(db);
    expect(after.map((row) => row.recipe_json)).toEqual([
      '{"name":"confirm"}',
      '{"name":"hotels"}',
      '{"name":"form"}',
      null,
      null,
    ]);
    // The components, the data model, the old reference (the run leaves it; it is dropped by hand) and the row's state as they were.
    expect(after.map(({ recipe_json: _recipe, ...rest }) => rest)).toEqual(
      before.map(({ recipe_json: _recipe, ...rest }) => rest),
    );
    expect(migration.verify({ db, log })).toBe(true);
  });

  it("leaves the store reading every card, the frozen ones with their recipe", () => {
    const db = previousDb();
    migration.run({ db, log });
    const cards = createUiInstancesStore({ db, now: () => Date.now() }).listBySession("agent:main:main");
    // The store reads a recipe's old name as its new one (DECISIONS 75, `2026-10-10-ui-cards-recipe-shapes`):
    // confirm and form are yes-or-no and fields now; hotels was never a recipe's name.
    expect(cards.map((card) => [card.uiId, card.recipe ?? null])).toEqual([
      ["ui_confirmconfirmconfi", { name: "yes-or-no" }],
      ["ui_hotelshotelshotels", { name: "hotels" }],
      ["ui_formformformformfo", { name: "fields" }],
      ["ui_composedcomposedco", null],
      ["ui_brokenbrokenbroken", null],
    ]);
    expect(cards.map((card) => JSON.stringify(card.spec))).toEqual(CARDS.map((card) => card.spec));
    expect(cards.every((card) => !("template" in card))).toBe(true);
  });

  it("drops the template registry's tables, search index and triggers, rows and all", () => {
    const db = previousDb();
    expect(schemaObjects(db)).toEqual(
      expect.arrayContaining([...RETIRED_REGISTRY_TABLES, "ui_templates_fts_ai", "ui_quicklists_immutable"]),
    );
    migration.run({ db, log });
    expect(schemaObjects(db)).toEqual([]);
    // The tables the registry pointed at are untouched.
    expect((db.prepare("SELECT COUNT(*) AS n FROM projects").get() as { n: number }).n).toBeGreaterThanOrEqual(0);
  });

  it("changes nothing on a second run, and says so", () => {
    const db = previousDb();
    migration.run({ db, log });
    const once = rows(db);
    const lines: string[] = [];
    migration.run({ db, log: { info: (line: string) => lines.push(line), warn: (line: string) => lines.push(line) } });
    expect(rows(db)).toEqual(once);
    expect(lines).toEqual([
      "ui-cards recipes: 0 card(s) shown from a template frozen as their components",
      "ui-cards recipes: 0 template registry table(s) dropped",
    ]);
  });

  it("answers verify from the data: a card left unfrozen, or a registry table back, is not done", () => {
    const db = previousDb();
    migration.run({ db, log });
    db.exec(`UPDATE ${UI_INSTANCES_TABLE} SET recipe_json = NULL WHERE ui_id = 'ui_hotelshotelshotels'`);
    expect(migration.verify({ db, log })).toBe(false);
    migration.run({ db, log });
    expect(migration.verify({ db, log })).toBe(true);
    db.exec("CREATE TABLE ui_quicklists (list_id TEXT)");
    expect(migration.verify({ db, log })).toBe(false);
  });

  it("finds a fresh install already there: the table has its recipe column, no template_json, and there is no registry", () => {
    const db = new DatabaseSync(":memory:");
    migratePlayerOneDb(db);
    uiInstances.run({ db, log });
    const fresh = (db.prepare(`PRAGMA table_info(${UI_INSTANCES_TABLE})`).all() as Array<{ name: string }>).map(
      (c) => c.name,
    );
    expect(fresh).toContain("recipe_json");
    expect(fresh).not.toContain("template_json");
    expect(migration.verify({ db, log })).toBe(true);
    migration.run({ db, log });
    expect(migration.verify({ db, log })).toBe(true);
    // And an install that never had cards at all.
    const bare = new DatabaseSync(":memory:");
    migratePlayerOneDb(bare);
    expect(migration.verify({ db: bare, log })).toBe(true);
    migration.run({ db: bare, log });
    expect(migration.verify({ db: bare, log })).toBe(true);
  });
});
