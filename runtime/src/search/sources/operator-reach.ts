/**
 * What the operator's key searches (Frank, 2026-11-20): every memory space
 * this instance holds, of every kind, and with `kinds: ["code"]` the plain
 * Fold sources too (code and document indexes). A connected space waiting to
 * be connected again is not live and is never searched; a space on an account
 * set to "only when you pick it" is searched only when a call names it, which
 * the policy's `withoutUnpicked` decides as for every caller. A repository
 * space is searched only when named too: the operator's door has no project
 * to switch it to automatic (`memory-space-registry/repository-search.ts`).
 *
 * The MCP server's `memory_search` and the Memories page's Search tab read it
 * through the `operator` caller policy (`policy.ts`).
 */

import type { ContextSource } from "../../context-sources/service.js";
import { memorySpaceCard, type MemorySpaceCard } from "../../memory-space-registry/card.js";
import { listMemorySpaces } from "../../memory-space-registry/registry.js";
import { namedByDefaultMemoryIds } from "../../memory-space-registry/repository-search.js";
import { memorySpaceSources } from "../../memory-space-registry/space-sources.js";
import { foldSourceSlug } from "../context-search-providers.js";

/** What a search may cover: memory spaces, and plain Fold sources such as code indexes. */
export const SEARCH_KINDS = ["memory", "code"] as const;
export type SearchKind = (typeof SEARCH_KINDS)[number];

export function isSearchKind(value: unknown): value is SearchKind {
  return typeof value === "string" && (SEARCH_KINDS as readonly string[]).includes(value);
}

/** One source the operator may search, with what a selection by fit reads. */
export type OperatorCandidate = {
  sourceId: string;
  kind: SearchKind;
  /** The memory space it indexes, for a memory candidate. */
  card?: MemorySpaceCard;
  title: string;
  description: string;
  /** One of the instance's own spaces, which ranks above a connected one of equal fit (`space-fit.ts`). */
  own?: true;
  /** Searched only when a call names it: a repository space. */
  namedOnly?: true;
};

/** Every source the operator may search for these kinds, memory spaces first, in registry order. */
export function operatorCandidates(
  kinds: readonly SearchKind[],
  registered: readonly ContextSource[],
  options: { instanceOnly?: boolean } = {},
): OperatorCandidate[] {
  // The instance's own alone, for a caller whose queries must not leave it (the voice look-up).
  const spaces = listMemorySpaces().filter((space) => !options.instanceOnly || space.kind === "instance");
  const { sourceOf, spaceOf } = memorySpaceSources(spaces, [...registered]);
  const candidates: OperatorCandidate[] = [];
  if (kinds.includes("memory")) {
    const namedByDefault = namedByDefaultMemoryIds();
    for (const space of spaces) {
      const sourceId = sourceOf.get(space.id);
      if (!sourceId) {
        continue;
      }
      const card = memorySpaceCard(space);
      candidates.push({
        sourceId,
        kind: "memory",
        card,
        title: card.title,
        description: card.description,
        ...(space.kind === "instance" ? { own: true as const } : {}),
        ...(namedByDefault.has(space.id) ? { namedOnly: true as const } : {}),
      });
    }
  }
  if (kinds.includes("code") && !options.instanceOnly) {
    for (const source of registered) {
      if (source.type !== "fold" || spaceOf.has(source.id)) {
        continue;
      }
      candidates.push({
        sourceId: source.id,
        kind: "code",
        title: source.name?.trim() || foldSourceSlug(source),
        description: source.description?.trim() ?? "",
      });
    }
  }
  return candidates;
}
