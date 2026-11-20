/**
 * Which Fold source each memory space is searched through: one of the
 * instance's own spaces through the source bound to its Fold project
 * (`resolveMemorySystemFoldSourceId`), a connected space through its index
 * record. Search, refs and the MCP server read this one mapping, so a source
 * is a memory space for all of them or for none.
 */

import { listSources, resolveMemorySystemFoldSourceId, type ContextSource } from "../context-sources/service.js";
import { listMemorySpaces, type MemorySpace } from "./registry.js";

export type SpaceSources = {
  /** Each memory space's Fold source id, by registry id; a space with none here is absent. */
  sourceOf: ReadonlyMap<string, string>;
  /** The memory space each source is the index of, by source id. */
  spaceOf: ReadonlyMap<string, MemorySpace>;
};

export function memorySpaceSources(
  spaces: readonly MemorySpace[] = listMemorySpaces(),
  sources: ContextSource[] = listSources(),
): SpaceSources {
  const sourceOf = new Map<string, string>();
  const spaceOf = new Map<string, MemorySpace>();
  const registered = new Set(sources.map((source) => source.id));
  for (const space of spaces) {
    const sourceId =
      space.kind === "instance"
        ? space.system.fold_project || space.system.fold_project_id
          ? resolveMemorySystemFoldSourceId(space.system, sources)
          : null
        : registered.has(space.indexSource)
          ? space.indexSource
          : null;
    if (sourceId && !spaceOf.has(sourceId)) {
      sourceOf.set(space.id, sourceId);
      spaceOf.set(sourceId, space);
    }
  }
  return { sourceOf, spaceOf };
}
