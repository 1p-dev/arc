import { ensureUiRecipesTable, uiRecipesTableMatches } from "../ui-cards/recipes/saved.js";
import type { PlayerOneMigration } from "./types.js";

/**
 * The `ui_recipes` table: the recipes agents save for their own project (private-repo/1p/plans/ui-cards/ DECISIONS 100,
 * `ui-cards/recipes/saved.ts`).
 *
 * Schema work only: one additive table, created `IF NOT EXISTS`, no data. Its rows reference `projects(id) ON DELETE
 * CASCADE`, so they join the project delete. The DDL's one owner is `ui-cards/recipes/saved.ts`; its first use on a
 * connection runs the same statement as a no-op. `verify` reads the columns and the foreign key from the schema. Do
 * not retire this file until the DDL also lives in `player-one-db/schema.ts`: a fresh install needs one of the two.
 */
export const migration: PlayerOneMigration = {
  id: "2026-10-14-ui-recipes",
  introducedIn: "0.3.287",
  kind: "schema",
  run: ({ db, log }) => {
    ensureUiRecipesTable(db);
    log.info("ui_recipes: table in place");
  },
  verify: ({ db }) => uiRecipesTableMatches(db),
};
