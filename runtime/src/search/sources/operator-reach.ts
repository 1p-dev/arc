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
 *
 * What a search that names no space cannot ask is said, never dropped (Frank,
 * 2026-11-20, from a live check on an instance with no Fold, where three
 * spaces with no index answered as "no hits"): a space with no search index
 * here, and a connected one waiting to be connected again, each group on one
 * entry of the Not searched line with its step.
 */

import type { ContextSource } from "../../context-sources/service.js";
import { memorySpaceCard, type MemorySpaceCard } from "../../memory-space-registry/card.js";
import { memorySpaceRef } from "../../memory-space-registry/ref.js";
import {
  listConnectAgainMemorySpaces,
  listMemorySpaces,
  type ConnectAgainMemorySpace,
  type MemorySpace,
} from "../../memory-space-registry/registry.js";
import { namedByDefaultMemoryIds } from "../../memory-space-registry/repository-search.js";
import { attachSearchIndexStep, CONNECT_AGAIN_FOR_SEARCH_STEP } from "../../memory-space-registry/search-index-step.js";
import { memorySpaceSources } from "../../memory-space-registry/space-sources.js";
import { namesWithMore } from "../context-search-format.js";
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

/** What the operator's key reaches for these kinds, and the memory spaces it cannot ask. */
export type OperatorReach = {
  /** Every source it may search, memory spaces first, in registry order. */
  candidates: OperatorCandidate[];
  /** The memory spaces no search can ask here, each group one `names (reason: step)` entry. */
  unsearchable: string[];
};

type ReachOptions = { instanceOnly?: boolean };

/** How many names a group of unsearchable spaces shows before it counts the rest. */
const UNSEARCHABLE_SHOWN = 3;

/** Every source the operator may search for these kinds, memory spaces first, in registry order. */
export function operatorCandidates(
  kinds: readonly SearchKind[],
  registered: readonly ContextSource[],
  options: ReachOptions = {},
): OperatorCandidate[] {
  return reachOf(kinds, registered, options).candidates;
}

/** What the operator's key may search for these kinds, and the memory spaces it holds that it cannot. */
export function operatorReach(
  kinds: readonly SearchKind[],
  registered: readonly ContextSource[],
  options: ReachOptions = {},
): OperatorReach {
  const { spaces, sourceOf, candidates } = reachOf(kinds, registered, options);
  const unsearchable = kinds.includes("memory")
    ? unsearchableEntries(spaces, sourceOf, options.instanceOnly ? [] : listConnectAgainMemorySpaces())
    : [];
  return { candidates, unsearchable };
}

function reachOf(
  kinds: readonly SearchKind[],
  registered: readonly ContextSource[],
  options: ReachOptions,
): { spaces: MemorySpace[]; sourceOf: ReadonlyMap<string, string>; candidates: OperatorCandidate[] } {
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
  return { spaces, sourceOf, candidates };
}

/** A space as an answer names it: by its ref, else the instance's own by its slug, else its title. */
function shownName(space: MemorySpace | ConnectAgainMemorySpace): string {
  if (space.kind === "instance") {
    return memorySpaceRef(space) ?? space.slug;
  }
  return memorySpaceRef({ ...space, account: space.account ?? undefined }) ?? JSON.stringify(space.title);
}

/**
 * The memory spaces the operator's key holds and no search can ask: the
 * instance's own with no search index here, and connected ones with no index
 * record (waiting to be connected again).
 */
function unsearchableEntries(
  spaces: readonly MemorySpace[],
  sourceOf: ReadonlyMap<string, string>,
  connectAgain: readonly ConnectAgainMemorySpace[],
): string[] {
  const unindexed = spaces.filter((space) => space.kind === "instance" && !sourceOf.has(space.id));
  const unrecorded = spaces.filter((space) => space.kind !== "instance" && !sourceOf.has(space.id));
  const entry = (group: ReadonlyArray<MemorySpace | ConnectAgainMemorySpace>, reason: string): string[] =>
    group.length > 0 ? [`${namesWithMore(group.map(shownName), UNSEARCHABLE_SHOWN)} (${reason})`] : [];
  return [
    ...entry(unindexed, `no search index here, so not searched: ${attachSearchIndexStep()}`),
    ...entry([...unrecorded, ...connectAgain], `not connected here, so not searched: ${CONNECT_AGAIN_FOR_SEARCH_STEP}`),
  ];
}
