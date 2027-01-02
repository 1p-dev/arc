/**
 * What every catalogue source shares: the runtime's live catalogues answer on
 * this instance, by keyword, inside the default deadline, and cannot bound a
 * search by date.
 */

import { DEFAULT_TIMEOUT_MS } from "../../context-search-shared.js";
import type { SearchCaller, SearchSource } from "../types.js";

export const THIS_INSTANCE = "this instance";

export function catalogueSource(
  caller: SearchCaller,
  source: Pick<SearchSource, "ref" | "bucket" | "limitName" | "search"> &
    Partial<Pick<SearchSource, "unavailable" | "deadlineMs">>,
): SearchSource {
  return {
    provider: THIS_INSTANCE,
    needs: "keywords",
    dateFilter: false,
    own: false,
    billed: "automatic",
    deadlineMs: caller.profile.timeout ?? DEFAULT_TIMEOUT_MS,
    gated: false,
    ...source,
  };
}
