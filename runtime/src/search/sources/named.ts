/**
 * The source ids the names in a call's `sources` mean (Frank, 2026-11-20):
 * a source id is itself; a memory space's ref, or an older form of naming it
 * (`fold:<slug>`, a Fold source id, `<slug>:<path>`, a registry id or slug),
 * is the source that space is searched through (`resolve-ref.ts`); anything
 * else is passed on as it is, for the policy to report as unknown. Resolving
 * a name reads only what this instance holds and contacts nothing.
 */

import { parseLegacyMemorySpaceRef } from "../../canon/memory-space-ref-legacy.js";
import type { ContextSource } from "../../context-sources/service.js";
import { FOLD_COMMUNITY_ID } from "../../memory-providers/fold-community/declares.js";
import { providerIdOfSource } from "../../memory-providers/space-providers.js";
import { listMemorySpaces } from "../../memory-space-registry/registry.js";
import { resolveMemorySpaceRef, type RefFacts } from "../../memory-space-registry/resolve-ref.js";
import { memorySpaceSources } from "../../memory-space-registry/space-sources.js";
import { foldSourceTag, sourceIdsForNames } from "./refs.js";

/** The step a refusal of a name points to, for the search surfaces. */
const LIST_STEP = "name a source as an answer shows it";

export function sourceIdsForCall(names: readonly string[], registered: readonly ContextSource[]): string[] {
  let facts: RefFacts | null | undefined;
  const factsOnce = (): RefFacts | null => {
    if (facts === undefined) {
      try {
        const spaces = listMemorySpaces();
        facts = {
          spaces,
          sources: registered,
          spaceSources: memorySpaceSources(spaces, [...registered]),
          listStep: LIST_STEP,
        };
      } catch {
        // The registry cannot be read: names are read as sources were before refs, by id and tag.
        facts = null;
      }
    }
    return facts;
  };
  const ids: string[] = [];
  for (const name of names) {
    if (registered.some((source) => source.id === name)) {
      ids.push(name);
      continue;
    }
    // `fold:<slug>` names a Fold Community source by its tag first, every one
    // that carries it, as `sources` always read it, with no read of the registry.
    const tagged = legacyTagSources(name, registered);
    if (tagged.length > 0) {
      ids.push(...tagged);
      continue;
    }
    const known = factsOnce();
    if (!known) {
      ids.push(...sourceIdsForNames([name], registered));
      continue;
    }
    const resolved = resolveMemorySpaceRef(name, known);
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

/** The Fold Community sources a legacy `fold:<slug>` tag names; none for any other name. */
function legacyTagSources(name: string, registered: readonly ContextSource[]): string[] {
  const parsed = parseLegacyMemorySpaceRef(name);
  if (parsed?.form !== "fold-tag") {
    return [];
  }
  return registered
    .filter(
      (source) =>
        source.type === "fold" &&
        providerIdOfSource(source) === FOLD_COMMUNITY_ID &&
        foldSourceTag(source) === name.trim(),
    )
    .map((source) => source.id);
}
