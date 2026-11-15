/** One source for each Memory Space the caller may search, served by that space's provider. */

import type { SourceKind } from "../types.js";
import { foldSearchSource, isMemorySpaceSource } from "./fold-source.js";

export const memoryKind: SourceKind = {
  id: "memory",
  async sources(caller) {
    return caller.foldSources
      .filter((source) => isMemorySpaceSource(caller, source))
      .map((source) => foldSearchSource(caller, source));
  },
};
