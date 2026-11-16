/** One source for each memory the caller may search, served by its provider: a
 *  Memory Space on the instance, or a memory connected from a memory account. */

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
