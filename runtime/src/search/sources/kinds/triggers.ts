/** The flow triggers: the events, schedules and bindings that start a flow. */

import { searchTriggersProvider } from "../../context-search-providers.js";
import type { SourceKind } from "../types.js";
import { catalogueSource } from "./catalogue-source.js";

export const triggersKind: SourceKind = {
  id: "triggers",
  async sources(caller) {
    return [
      catalogueSource(caller, {
        ref: "triggers",
        bucket: "flows",
        limitName: "triggers",
        search: (query, limit) => searchTriggersProvider(query.keywords, limit, caller.projectScope),
      }),
    ];
  },
};
