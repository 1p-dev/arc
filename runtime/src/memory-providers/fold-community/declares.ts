/**
 * What Fold Community can do at all (section 06's table): notes and files
 * searched by meaning and by date, its spaces on this instance kept in order
 * by Engram, shared with nobody outside the instance, their files read out
 * whole for a copy to Fold, and nothing on a bill. Pure data, so Engram reads
 * it without loading the Fold client.
 */

import type { MemoryProviderDeclares } from "../types.js";

/** The provider's id, which only this folder spells. */
export const FOLD_COMMUNITY_ID = "fold-community" as const;

/** The `backend` a Fold source row stores for one of its spaces; a row older than Fold stores none. */
export const FOLD_COMMUNITY_SOURCE_BACKEND = "fold" as const;

export const foldCommunityDeclares: MemoryProviderDeclares = {
  serves: ["notes", "files"],
  hitOpens: "file-lines",
  dateFilter: true,
  sleep: "instance",
  sharesWith: [],
  copiesOut: true,
  copiesIn: false,
  meters: [],
};
