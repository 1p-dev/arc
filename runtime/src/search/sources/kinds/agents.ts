/** The team's existing agents, from the agent registry. */

import { searchAgentsProvider } from "../../context-search-providers.js";
import type { SourceKind } from "../types.js";
import { catalogueSource } from "./catalogue-source.js";

export const agentsKind: SourceKind = {
  id: "agents",
  async sources(caller) {
    return [
      catalogueSource(caller, {
        ref: "agents",
        bucket: "agents",
        limitName: "agents",
        search: (query, limit) => searchAgentsProvider(query.keywords, limit, caller.projectScope),
      }),
    ];
  },
};
