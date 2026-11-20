/**
 * The name a search shows a memory space's source by: the space's ref
 * (Frank, 2026-11-20: one ref for every memory space, the new one in every
 * output). A source that is no memory space, such as a code index, keeps its
 * `fold:<slug>` tag; a space with no ref here (the instance's own, on an
 * instance with no public address) keeps its tag too. `sources` takes every
 * one of these names back (`named.ts`).
 */

import type { ContextSource } from "../../context-sources/service.js";
import { memorySpaceRef } from "../../memory-space-registry/ref.js";
import { listMemorySpaces } from "../../memory-space-registry/registry.js";
import { memorySpaceSources } from "../../memory-space-registry/space-sources.js";
import { foldSourceSlug } from "../context-search-providers.js";

/** Each memory space's source id with the space's ref, for the spaces that have one here. */
export function spaceRefsBySource(registered: readonly ContextSource[]): Map<string, string> {
  const refs = new Map<string, string>();
  try {
    const { spaceOf } = memorySpaceSources(listMemorySpaces(), [...registered]);
    for (const [sourceId, space] of spaceOf) {
      const ref = memorySpaceRef(space);
      if (ref) {
        refs.set(sourceId, ref);
      }
    }
  } catch {
    // The registry cannot be read: every source keeps its tag, and search still runs.
  }
  return refs;
}

/** `refs` (source id to shown name) with every memory space's source shown by its ref. */
export function withSpaceRefs(
  refs: ReadonlyMap<string, string>,
  registered: readonly ContextSource[],
): Map<string, string> {
  const shown = new Map(refs);
  for (const [sourceId, ref] of spaceRefsBySource(registered)) {
    shown.set(sourceId, ref);
  }
  return shown;
}

/**
 * Each searched source's row slug (the `<slug>` of the `fold:<slug>` tag its
 * rows carry) with the ref its rows are shown by, for the sources a ref names.
 */
export function refsByFoldSlug(
  foldSources: readonly Pick<ContextSource, "id" | "name" | "config">[],
  sourceRefs: ReadonlyMap<string, string>,
): Map<string, string> {
  const bySlug = new Map<string, string>();
  for (const source of foldSources) {
    const shown = sourceRefs.get(source.id);
    if (shown && isSpaceRef(shown)) {
      bySlug.set(foldSourceSlug(source), shown);
    }
  }
  return bySlug;
}

/** Whether a shown name is a memory space ref rather than a source's tag or id. */
export function isSpaceRef(shown: string): boolean {
  return /^(?:fold-space:|fold-community:\/\/|arc:\/\/)/i.test(shown);
}

/** Each registered source's row slug with its memory space's ref, for the sources a ref names. */
export function spaceRefsBySlug(registered: readonly ContextSource[]): Map<string, string> {
  return refsByFoldSlug(registered, spaceRefsBySource(registered));
}
