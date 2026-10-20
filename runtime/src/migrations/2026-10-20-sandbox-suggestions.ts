import { ensureSandboxSuggestionsTable, sandboxSuggestionsTableMatches } from "../agents/sandbox/suggestions/store.js";
import type { PlayerOneMigration } from "./types.js";

/**
 * The `sandbox_suggestions` table: what sandboxed agents record for their
 * owner, one row per suggestion (operator ruling, 2026-10-20, item A6 of the
 * public sandbox audit; `agents/sandbox/suggestions/store.ts`).
 *
 * Schema work only: one additive table and its two indexes, created `IF NOT
 * EXISTS`, no data. The DDL's one owner is the store; its first use on a
 * connection runs the same statement as a no-op. `verify` reads the columns
 * from the schema. Do not retire this file until the DDL also lives in
 * `player-one-db/schema.ts`: a fresh install needs one of the two.
 */
export const migration: PlayerOneMigration = {
  id: "2026-10-20-sandbox-suggestions",
  introducedIn: "4.0.10",
  kind: "schema",
  run: ({ db, log }) => {
    ensureSandboxSuggestionsTable(db);
    log.info("sandbox_suggestions: table in place");
  },
  verify: ({ db }) => sandboxSuggestionsTableMatches(db),
};
