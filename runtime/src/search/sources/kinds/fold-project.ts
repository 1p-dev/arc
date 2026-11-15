/** One source for each Fold project connected to the chat's project, served by Fold Community or Fold. */

import type { SourceKind } from "../types.js";
import { foldSearchSource, isMemorySpaceSource } from "./fold-source.js";

export const foldProjectKind: SourceKind = {
  id: "fold-project",
  async sources(caller) {
    return caller.foldSources
      .filter((source) => !isMemorySpaceSource(caller, source))
      .map((source) => foldSearchSource(caller, source));
  },
};
