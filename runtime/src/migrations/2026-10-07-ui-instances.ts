import { ensureUiInstancesTable, uiInstancesTableMatches } from "../ui-cards/store.js";
import type { PlayerOneMigration } from "./types.js";

/**
 * The `ui_instances` table for UI cards (private-repo/1p/plans/ui-cards/, seam S2).
 *
 * Schema work only: one additive table and two indexes, created
 * `IF NOT EXISTS`, no data. The DDL's one owner is `ui-cards/store.ts`; this
 * migration puts the table in place at boot so the first card after an
 * upgrade does not pay the DDL inside a tool call, and the store's own open
 * runs the same statement as a no-op. Do not retire this file until the DDL
 * also lives in `player-one-db/schema.ts`: a fresh install needs one of the two.
 */
export const migration: PlayerOneMigration = {
  id: "2026-10-07-ui-instances",
  introducedIn: "0.3.287",
  kind: "schema",
  run: ({ db, log }) => {
    ensureUiInstancesTable(db);
    log.info("ui_instances: table and indexes in place");
  },
  verify: ({ db }) => uiInstancesTableMatches(db),
};
