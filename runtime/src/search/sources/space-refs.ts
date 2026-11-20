/**
 * The name a search shows a memory space's source by: the space's ref
 * (Frank, 2026-11-20: one ref for every memory space, the new one in every
 * output). A source that is no memory space, such as a code index, keeps its
 * `fold:<slug>` tag; a space with no ref here (the instance's own, on an
 * instance with no public address) keeps its tag too. `sources` takes every
 * one of these names back (`named.ts`).
 */

import type { ContextSource, ContextSourceResourceSnapshot } from "../../context-sources/service.js";
import { INSTANCE_SPACE_PROVIDER_ID } from "../../memory-providers/space-providers.js";
import { memorySpaceRef } from "../../memory-space-registry/ref.js";
import { listConnectedMemorySpaces, listMemorySpaces } from "../../memory-space-registry/registry.js";
import { spaceLabel } from "../../memory-space-registry/space-label.js";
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

/**
 * Each memory space's source id with its ref, from the search's own resource
 * snapshot rather than a second read of the instance's spaces: a search reads
 * `memory_systems` once (`context-search-source-policy.test.ts`). A binding
 * whose registry id is a connected space's takes that space's ref; any other
 * is one of the instance's own, whose ref is its memory id at the public origin.
 */
export function spaceRefsOfSnapshot(snapshot: Pick<ContextSourceResourceSnapshot, "memories">): Map<string, string> {
  const refs = new Map<string, string>();
  try {
    const connected = listConnectedMemorySpaces();
    // A connected space is searched through its index record, whatever scope this call has.
    for (const space of connected) {
      const ref = memorySpaceRef(space);
      if (ref) {
        refs.set(space.indexSource, ref);
      }
    }
    const connectedIds = new Set(connected.map((space) => space.id));
    for (const binding of snapshot.memories) {
      if (connectedIds.has(binding.memoryId) || refs.has(binding.sourceId)) {
        continue;
      }
      const ref = memorySpaceRef({ kind: "instance", provider: INSTANCE_SPACE_PROVIDER_ID, spaceId: binding.memoryId });
      if (ref) {
        refs.set(binding.sourceId, ref);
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
  snapshot?: Pick<ContextSourceResourceSnapshot, "memories">,
): Map<string, string> {
  const shown = new Map(refs);
  for (const [sourceId, ref] of snapshot ? spaceRefsOfSnapshot(snapshot) : spaceRefsBySource(registered)) {
    shown.set(sourceId, ref);
  }
  return shown;
}

/**
 * Each memory space's ref with the label a list shows it by, its title beside
 * the ref (`space-label.ts`), from the search's own snapshot: the Searched,
 * Not searched and Skipped lines and a hit's label read it. A space shown by
 * its source's tag (no ref here) keeps the tag, which its rows already pair
 * with its slug; one whose title adds nothing to its ref is left out.
 */
export function spaceLabelsOf(
  snapshot: Pick<ContextSourceResourceSnapshot, "memories">,
  sourceRefs: ReadonlyMap<string, string>,
): Map<string, string> {
  const labels = new Map<string, string>();
  for (const binding of snapshot.memories) {
    const ref = sourceRefs.get(binding.sourceId);
    if (!ref || !isSpaceRef(ref) || labels.has(ref)) {
      continue;
    }
    const label = spaceLabel(ref, binding.title);
    if (label !== ref) {
      labels.set(ref, label);
    }
  }
  return labels;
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
