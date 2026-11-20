/**
 * The source ids the names in a call's `sources` mean (Frank, 2026-11-20):
 * a source id is itself; a memory space's ref, or an older form of naming it
 * (`fold:<slug>`, a Fold source id, `<slug>:<path>`, a registry id or slug),
 * is the source that space is searched through (`resolve-ref.ts`); anything
 * else is passed on as it is, for the policy to report as unknown. Resolving
 * a name reads only what this instance holds and contacts nothing.
 */

import type { ContextSource } from "../../context-sources/service.js";
import { listMemorySpaces } from "../../memory-space-registry/registry.js";
import { resolveMemorySpaceRef, type RefFacts } from "../../memory-space-registry/resolve-ref.js";
import { memorySpaceSources } from "../../memory-space-registry/space-sources.js";
import { sourceIdsForNames } from "./refs.js";

/** The step a refusal of a name points to, for the search surfaces. */
const LIST_STEP = "name a source as an answer shows it";

export function sourceIdsForCall(names: readonly string[], registered: readonly ContextSource[]): string[] {
  let facts: RefFacts | undefined;
  const factsOnce = (): RefFacts => {
    if (!facts) {
      const spaces = listMemorySpaces();
      facts = {
        spaces,
        sources: registered,
        spaceSources: memorySpaceSources(spaces, [...registered]),
        listStep: LIST_STEP,
      };
    }
    return facts;
  };
  const ids: string[] = [];
  for (const name of names) {
    if (registered.some((source) => source.id === name)) {
      ids.push(name);
      continue;
    }
    const resolved = resolveMemorySpaceRef(name, factsOnce());
    if (resolved.ok) {
      const { target } = resolved;
      const sourceId = target.kind === "space" ? target.sourceId : target.source.id;
      if (sourceId) {
        ids.push(sourceId);
        continue;
      }
    }
    // A tag several sources share names them all, as `sources` always read
    // it; any other name that resolves to nothing is passed on to be refused.
    ids.push(
      ...(!resolved.ok && resolved.code === "memory_space_ambiguous" ? sourceIdsForNames([name], registered) : [name]),
    );
  }
  return [...new Set(ids)];
}
