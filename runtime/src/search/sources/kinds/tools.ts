/** The tool catalogue and the toolsets, which ride the same source. */

import { searchToolsProvider } from "../../context-search-providers.js";
import type { SourceKind } from "../types.js";
import { catalogueSource } from "./catalogue-source.js";

export const toolsKind: SourceKind = {
  id: "tools",
  async sources(caller) {
    return [
      catalogueSource(caller, {
        ref: "tools",
        bucket: "tools",
        limitName: "tools",
        // Tools are named by verbs the keywords rarely keep ("make a new haiku
        // job" keeps "haiku job", which every job tool matches alike), so the
        // tool search reads the question as well as the keywords.
        search: ({ query, keywords }, limit) =>
          searchToolsProvider(
            query && keywords && query !== keywords ? `${query} ${keywords}` : query || keywords,
            limit,
          ),
      }),
    ];
  },
};
