/**
 * The `ui_recipes` migration over a real `:memory:` main db, through the real schema migrator for everything that is
 * not this table: `verify` is false without the table and true after `run`, it reads the columns and the foreign key
 * from the schema, a second run changes nothing, and the rows go with their project.
 */

import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { migratePlayerOneDb } from "../player-one-db/schema.js";
import { UI_RECIPES_COLUMNS, UI_RECIPES_TABLE } from "../ui-cards/recipes/saved.js";
import { migration } from "./2026-10-14-ui-recipes.js";
import { PLAYER_ONE_MIGRATIONS } from "./registry.js";

const log = { info: () => {}, warn: () => {} };

function freshDb(): DatabaseSync {
  const db = new DatabaseSync(":memory:");
  db.exec("PRAGMA foreign_keys = ON;");
  migratePlayerOneDb(db);
  return db;
}

const columnsOf = (db: DatabaseSync): string[] =>
  (db.prepare(`PRAGMA table_info(${UI_RECIPES_TABLE})`).all() as Array<{ name: string }>).map((row) => row.name);

const addProject = (db: DatabaseSync, id: string) =>
  db
    .prepare("INSERT INTO projects (id, name, created_at, updated_at) VALUES (?, ?, 't', 't')")
    .run(id, `Project ${id}`);

const addRecipe = (db: DatabaseSync, projectId: string, name: string) =>
  db
    .prepare(
      `INSERT INTO ${UI_RECIPES_TABLE} (project_id, name, recipe_json, created_at, updated_at) VALUES (?, ?, '{}', 't', 't')`,
    )
    .run(projectId, name);

describe("2026-10-14-ui-recipes", () => {
  it("is named, kinded and registered as the convention requires", () => {
    expect(migration.id).toBe("2026-10-14-ui-recipes");
    expect(migration.kind).toBe("schema");
    expect(PLAYER_ONE_MIGRATIONS).toContain(migration);
  });

  it("creates the table with every column, keyed by project and name, and verifies from the schema", () => {
    const db = freshDb();
    expect(columnsOf(db)).toEqual([]);
    expect(migration.verify({ db, log })).toBe(false);
    migration.run({ db, log });
    expect(columnsOf(db)).toEqual([...UI_RECIPES_COLUMNS]);
    expect(migration.verify({ db, log })).toBe(true);
    const key = (db.prepare(`PRAGMA table_info(${UI_RECIPES_TABLE})`).all() as Array<{ name: string; pk: number }>)
      .filter((row) => row.pk > 0)
      .toSorted((left, right) => left.pk - right.pk)
      .map((row) => row.name);
    expect(key).toEqual(["project_id", "name"]);
  });

  it("refuses a row that is not JSON or names no project", () => {
    const db = freshDb();
    migration.run({ db, log });
    addProject(db, "p1");
    expect(() =>
      db
        .prepare(
          `INSERT INTO ${UI_RECIPES_TABLE} (project_id, name, recipe_json, created_at, updated_at) VALUES ('p1', 'a', 'not json', 't', 't')`,
        )
        .run(),
    ).toThrow();
    expect(() => addRecipe(db, "no-such-project", "a")).toThrow();
  });

  it("runs twice without touching a row written in between", () => {
    const db = freshDb();
    migration.run({ db, log });
    addProject(db, "p1");
    addRecipe(db, "p1", "weekly");
    const before = db.prepare(`SELECT * FROM ${UI_RECIPES_TABLE}`).all();
    migration.run({ db, log });
    expect(db.prepare(`SELECT * FROM ${UI_RECIPES_TABLE}`).all()).toEqual(before);
  });

  it("takes the rows away with their project", () => {
    const db = freshDb();
    migration.run({ db, log });
    addProject(db, "p1");
    addProject(db, "p2");
    addRecipe(db, "p1", "weekly");
    addRecipe(db, "p2", "weekly");
    db.prepare("DELETE FROM projects WHERE id = 'p1'").run();
    expect(db.prepare(`SELECT project_id FROM ${UI_RECIPES_TABLE}`).all()).toEqual([{ project_id: "p2" }]);
  });

  it("fails verify on a table missing a column, and on one whose rows do not go with their project", () => {
    const missing = freshDb();
    missing.exec(`CREATE TABLE ${UI_RECIPES_TABLE} (project_id TEXT, name TEXT)`);
    expect(migration.verify({ db: missing, log })).toBe(false);

    const unbound = freshDb();
    unbound.exec(
      `CREATE TABLE ${UI_RECIPES_TABLE} (project_id TEXT NOT NULL, name TEXT NOT NULL, recipe_json TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, PRIMARY KEY (project_id, name))`,
    );
    expect(migration.verify({ db: unbound, log })).toBe(false);

    const noCascade = freshDb();
    noCascade.exec(
      `CREATE TABLE ${UI_RECIPES_TABLE} (project_id TEXT NOT NULL REFERENCES projects(id), name TEXT NOT NULL, recipe_json TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, PRIMARY KEY (project_id, name))`,
    );
    expect(migration.verify({ db: noCascade, log })).toBe(false);
  });
});
