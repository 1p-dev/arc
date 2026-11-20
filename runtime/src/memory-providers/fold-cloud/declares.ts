/**
 * What Fold can do at all (section 06's table): notes and files searched by
 * meaning, each space kept in order by Fold's own sleep and shared by Fold
 * itself with people, teams and the whole organisation, files copied in as
 * Fold takes any file, and a bill per use paid by the space's owner. Pure
 * data, so Engram reads it without loading Fold's client.
 */

import type { MemoryProviderDeclares } from "../types.js";

/** The provider's id, which only this folder spells. */
export const FOLD_CLOUD_ID = "fold-cloud" as const;

/** The `backend` a Fold source row stores for one of its spaces. */
export const FOLD_CLOUD_SOURCE_BACKEND = "fold-spaces" as const;

export const foldCloudDeclares: MemoryProviderDeclares = {
  serves: ["notes", "files"],
  hitOpens: "file-lines",
  // Fold cannot yet bound a search by date (fold-spaces plan, section 01).
  dateFilter: false,
  sleep: "provider",
  sharesWith: ["person", "team", "organisation"],
  // An Admin exports a space in Fold's web app; Player One copies nothing back.
  copiesOut: false,
  copiesIn: true,
  meters: ["search", "read", "save", "index", "sleep", "storage"],
};
