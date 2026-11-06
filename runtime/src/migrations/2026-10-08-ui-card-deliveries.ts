import { ensureUiCardDeliveriesTable, uiCardDeliveriesTableMatches } from "../ui-cards/channels/deliveries.js";
import type { PlayerOneMigration } from "./types.js";

/**
 * The `ui_card_deliveries` table: where a card was projected to a channel
 * (private-repo/1p/plans/ui-cards/ slice 6, `ui-cards/channels/deliveries.ts`).
 *
 * Schema work only: one additive table and one index, created `IF NOT
 * EXISTS`, no data. The DDL's one owner is `ui-cards/channels/deliveries.ts`;
 * the store's own open runs the same statement as a no-op. Do not retire this
 * file until the DDL also lives in `player-one-db/schema.ts`: a fresh install needs
 * one of the two.
 */
export const migration: PlayerOneMigration = {
  id: "2026-10-08-ui-card-deliveries",
  introducedIn: "0.3.287",
  kind: "schema",
  run: ({ db, log }) => {
    ensureUiCardDeliveriesTable(db);
    log.info("ui_card_deliveries: table and index in place");
  },
  verify: ({ db }) => uiCardDeliveriesTableMatches(db),
};
