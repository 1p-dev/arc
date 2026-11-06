import type { DatabaseSync } from "node:sqlite";
import { RECIPE_RENAMES } from "../ui-cards/recipes/renames.js";
import { UI_INSTANCES_TABLE } from "../ui-cards/store.js";
import type { PlayerOneMigration } from "./types.js";

/**
 * The a2ui recipes are named by the shape of the card now (private-repo/1p/plans/ui-cards/
 * DECISIONS 75): stays is picture-tiles, flights route-rows, confirm
 * yes-or-no, and so on (`ui-cards/recipes/renames.json`, the one table).
 *
 * A stored card names the recipe it came from in `recipe_json` (`{ name }`,
 * and `filled` for a card filled from one, DECISIONS 68; a card shown before
 * recipes carries the name `2026-10-09-ui-cards-recipes` kept for it). Every
 * such name that is an old one is rewritten to its new one; the rest of the
 * reference (`filled`) and of the row is left as it was, and a name that was
 * never a recipe's (`hotels`, `choice-cards`: templates retired before
 * recipes) is left alone. So is deck since its recipe was retired (DECISIONS
 * 84, lane cards-retire-fan): the table no longer maps it to fanned-cards, so a
 * card filled from it keeps the name it was shown under, a historical label
 * that draws from the card's own spec as every stored card does.
 *
 * The old names stay readable for a release, as a rename's alias must
 * (migrations README): the store and the transcript rebuild read an old name
 * as its new one, and `ui_show` takes one and answers with the new. The
 * previous image boots on this state: it reads `recipe_json` as a name and
 * draws a filled card from the components its transcript kept. Idempotent: a
 * renamed row no longer matches.
 */

function columns(db: DatabaseSync, table: string): Set<string> {
  return new Set((db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map((row) => row.name));
}

function tableExists(db: DatabaseSync, name: string): boolean {
  return Boolean(db.prepare("SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = ?").get(name));
}

/** A stored recipe reference whose name is the one bound to `?`. */
const NAMED =
  "recipe_json IS NOT NULL AND json_valid(recipe_json) AND json_type(recipe_json, '$.name') = 'text' AND trim(json_extract(recipe_json, '$.name')) = ?";

/** Whether the cards table has a recipe column to read. */
function hasRecipes(db: DatabaseSync): boolean {
  return tableExists(db, UI_INSTANCES_TABLE) && columns(db, UI_INSTANCES_TABLE).has("recipe_json");
}

/** Cards still naming a recipe by an old name. */
function oldNamed(db: DatabaseSync): number {
  if (!hasRecipes(db)) {
    return 0;
  }
  const count = db.prepare(`SELECT COUNT(*) AS n FROM ${UI_INSTANCES_TABLE} WHERE ${NAMED}`);
  return Object.keys(RECIPE_RENAMES).reduce((sum, old) => sum + (count.get(old) as { n: number }).n, 0);
}

export const migration: PlayerOneMigration = {
  id: "2026-10-10-ui-cards-recipe-shapes",
  introducedIn: "0.3.287",
  kind: "boot-once",
  run: ({ db, log }) => {
    if (!hasRecipes(db)) {
      log.info("ui-cards recipe shapes: no stored cards to rename");
      return;
    }
    const rename = db.prepare(
      `UPDATE ${UI_INSTANCES_TABLE} SET recipe_json = json_set(recipe_json, '$.name', ?) WHERE ${NAMED}`,
    );
    let renamed = 0;
    for (const [old, now] of Object.entries(RECIPE_RENAMES)) {
      renamed += Number(rename.run(now, old).changes);
    }
    log.info(`ui-cards recipe shapes: ${renamed} card(s) renamed to their recipe's shape name`);
  },
  verify: ({ db }) => oldNamed(db) === 0,
};
