/** The flows in this session's workspace, and the default workspace's as a shared library. */

import { searchFlowsProvider } from "../../context-search-providers.js";
import type { SourceKind } from "../types.js";
import { catalogueSource } from "./catalogue-source.js";

export const flowsKind: SourceKind = {
  id: "flows",
  async sources(caller) {
    const { workspaceDir } = caller;
    return [
      catalogueSource(caller, {
        ref: "flows",
        bucket: "flows",
        limitName: "flows",
        ...(workspaceDir
          ? {
              search: (query, limit) =>
                searchFlowsProvider(query.keywords, limit, workspaceDir, caller.agentId, caller.projectScope),
            }
          : { unavailable: "this session has no workspace", search: async () => [] }),
      }),
    ];
  },
};
