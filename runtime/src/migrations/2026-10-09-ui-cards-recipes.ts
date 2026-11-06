import type { DatabaseSync } from "node:sqlite";
import { UI_INSTANCES_TABLE } from "../ui-cards/store.js";
import type { PlayerOneMigration } from "./types.js";

/**
 * Cards are a2ui recipes now, not templates (private-repo/1p/plans/ui-cards/ DECISIONS 60).
 *
 * 1. Every card shown from a template is frozen as the components it was
 *    stored with. A stored card already holds its expanded components and
 *    data model; what made it a template card was its `template_json`, the
 *    template's name, version and arguments, which an update filled again
 *    through the template's expander. Nothing expands a template any more,
 *    so the card keeps only the name, as `recipe_json` `{ "name" }`, and is
 *    patched and answered as the components it is. A rebuild leaves it out,
 *    as its call sent no components (DECISIONS 76: nothing from the template
 *    phase is carried).
 * 2. The template registry's tables go: the built-in templates (synced from
 *    the assets at every boot) and any template a project saved, its search
 *    index, its versions, its dependencies and the quick lists. An agent
 *    starts from the bundled recipes instead.
 *
 * The run leaves `template_json` on a table that has it and never adds it.
 * The store neither creates nor reads the column any more (DECISIONS 76, lane
 * cards-drop-template), so a fresh table has none and every check here passes
 * over its absence; where it remains (mai and host.example.com) it is dropped by hand
 * (private-repo/1p/plans/ui-cards/). Every step is idempotent: a
 * column that exists is not added again, a row with a recipe is not
 * rewritten, a table that is gone is not dropped.
 */

/** The template registry's tables, as `2026-10-08-ui-templates-registry` created them (its file is retired with this one). */
export const RETIRED_REGISTRY_TABLES = [
  "ui_templates_fts",
  "ui_template_dependencies",
  "ui_template_versions",
  "ui_quicklists",
  "ui_templates",
] as const;

function columns(db: DatabaseSync, table: string): Set<string> {
  return new Set((db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map((row) => row.name));
}

function tableExists(db: DatabaseSync, name: string): boolean {
  return Boolean(db.prepare("SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = ?").get(name));
}

/** A stored template reference that names its template: the rows the run freezes. */
const NAMED_TEMPLATE =
  "template_json IS NOT NULL AND json_valid(template_json) AND json_type(template_json, '$.name') = 'text'";

/**
 * Rows still waiting to be frozen: a template reference that names its template and no recipe. A reference that
 * does not parse or names nothing is left as it is, by the run and here alike, and its card reads as components.
 */
function unfrozen(db: DatabaseSync): number {
  if (!tableExists(db, UI_INSTANCES_TABLE)) {
    return 0;
  }
  const present = columns(db, UI_INSTANCES_TABLE);
  if (!present.has("template_json")) {
    return 0;
  }
  const waiting = present.has("recipe_json") ? `${NAMED_TEMPLATE} AND recipe_json IS NULL` : NAMED_TEMPLATE;
  const row = db.prepare(`SELECT COUNT(*) AS n FROM ${UI_INSTANCES_TABLE} WHERE ${waiting}`).get() as { n: number };
  return row.n;
}

export const migration: PlayerOneMigration = {
  id: "2026-10-09-ui-cards-recipes",
  introducedIn: "0.3.287",
  kind: "schema",
  run: ({ db, log }) => {
    if (tableExists(db, UI_INSTANCES_TABLE)) {
      const present = columns(db, UI_INSTANCES_TABLE);
      if (!present.has("recipe_json")) {
        db.exec(`ALTER TABLE ${UI_INSTANCES_TABLE} ADD COLUMN recipe_json TEXT`);
      }
      if (present.has("template_json")) {
        // The template's name alone: its version and arguments filled it again on an update, which no longer happens.
        const frozen = db
          .prepare(
            `UPDATE ${UI_INSTANCES_TABLE}
                SET recipe_json = json_object('name', json_extract(template_json, '$.name'))
              WHERE ${NAMED_TEMPLATE} AND recipe_json IS NULL`,
          )
          .run();
        log.info(`ui-cards recipes: ${frozen.changes} card(s) shown from a template frozen as their components`);
      }
    }
    let dropped = 0;
    for (const table of RETIRED_REGISTRY_TABLES) {
      if (tableExists(db, table)) {
        db.exec(`DROP TABLE ${table}`);
        dropped += 1;
      }
    }
    log.info(`ui-cards recipes: ${dropped} template registry table(s) dropped`);
  },
  verify: ({ db }) =>
    (!tableExists(db, UI_INSTANCES_TABLE) || columns(db, UI_INSTANCES_TABLE).has("recipe_json")) &&
    unfrozen(db) === 0 &&
    RETIRED_REGISTRY_TABLES.every((table) => !tableExists(db, table)),
};
