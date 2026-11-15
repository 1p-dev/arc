/** The Forge's agent templates. Off by default; the Forge matching flow asks for them. */

import { searchForgeTemplatesProvider } from "../../context-search-providers.js";
import type { SourceKind } from "../types.js";
import { catalogueSource } from "./catalogue-source.js";

export const templatesKind: SourceKind = {
  id: "templates",
  async sources(caller) {
    return [
      catalogueSource(caller, {
        ref: "forge_templates",
        bucket: "agents",
        limitName: "forge_templates",
        search: (query, limit) =>
          searchForgeTemplatesProvider(query.keywords, limit, {
            verbose: caller.profile.verbose,
            relaxed: caller.profile.relaxed,
          }),
      }),
    ];
  },
};
