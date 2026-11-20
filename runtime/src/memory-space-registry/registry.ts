/**
 * The one registry of memory spaces (private-repo/1p/plans/
 * memory-space-providers/sections/10-one-registry-of-memory-spaces.md, "One
 * registry"): the only code that decides what counts as a memory space and
 * lists them. Search's memory kind, the attach path, Engram's list of spaces to
 * sleep, `save_memory`'s route, the Memories page and the Knowledge page all
 * read it; `registry.guard.test.ts` fails when code outside this folder lists
 * memory spaces for itself.
 *
 * Two kinds today. The instance's own spaces are made here, and their files,
 * guides, Fold index and sleep stay in orchestration.db's `memory_systems`,
 * which this reads for them; their registry id is their `memory_id`. A space
 * connected from a memory account is a registry row alone, with the Fold
 * source that is its provider's index record. Every link names a space by its
 * registry id.
 */

import { listMemorySystems, type MemorySystemRow } from "../knowledge/memory-systems.js";
import type { SpaceHeld } from "../memory-providers/space-facts.js";
import { INSTANCE_SPACE_PROVIDER_ID } from "../memory-providers/space-providers.js";
import type { MemoryProviderId } from "../memory-providers/types.js";
import { recordInstanceMemorySpaceLevel } from "./level.js";
import { listStoredMemorySpaces, type StoredMemorySpace } from "./store.js";

/** One of the instance's own spaces. */
export type InstanceMemorySpace = {
  kind: "instance";
  id: string;
  provider: MemoryProviderId;
  spaceId: string;
  slug: string;
  title: string;
  /** Its files, guides, Fold index and sleep, as the instance records them. */
  system: MemorySystemRow;
  /** The index the instance itself made for it, by id. */
  indexMade: string | null;
};

/** A space connected from a memory account. */
export type ConnectedMemorySpace = {
  kind: "connected";
  id: string;
  provider: MemoryProviderId;
  spaceId: string;
  title: string;
  account: string;
  held?: SpaceHeld;
  yes?: "migrated";
  /** The Fold source that is its provider's own index record. */
  indexSource: string;
};

export type MemorySpace = InstanceMemorySpace | ConnectedMemorySpace;

function instanceSpace(system: MemorySystemRow, stored: StoredMemorySpace | undefined): InstanceMemorySpace {
  return {
    kind: "instance",
    id: system.memory_id,
    provider: stored?.provider ?? INSTANCE_SPACE_PROVIDER_ID,
    spaceId: system.memory_id,
    slug: system.slug,
    title: system.title ?? system.slug,
    system,
    indexMade: stored?.indexMade ?? null,
  };
}

function connectedSpace(stored: StoredMemorySpace): ConnectedMemorySpace | null {
  if (stored.kind !== "connected" || !stored.account || !stored.indexSource) {
    return null;
  }
  return {
    kind: "connected",
    id: stored.id,
    provider: stored.provider,
    spaceId: stored.spaceId,
    title: stored.title ?? stored.spaceId,
    account: stored.account,
    ...(stored.held ? { held: stored.held } : {}),
    ...(stored.yes ? { yes: stored.yes } : {}),
    indexSource: stored.indexSource,
  };
}

/**
 * The instance's own spaces. One registered since the last level (a row
 * written straight into orchestration.db) is recorded as it is first read, so
 * nothing the instance has is missing from the list.
 */
export function listInstanceMemorySpaces(
  stored: readonly StoredMemorySpace[] = listStoredMemorySpaces(),
): InstanceMemorySpace[] {
  const byId = new Map(stored.map((space) => [space.id, space]));
  return listMemorySystems().map((system) => {
    const row = byId.get(system.memory_id);
    if (!row) {
      try {
        recordInstanceMemorySpaceLevel(system, { predates: true });
      } catch {
        // Listed all the same; the next boot's level records it.
      }
    }
    return instanceSpace(system, row);
  });
}

export function listConnectedMemorySpaces(
  stored: readonly StoredMemorySpace[] = listStoredMemorySpaces(),
): ConnectedMemorySpace[] {
  return stored.flatMap((space) => connectedSpace(space) ?? []);
}

/** Every memory space here, of every kind: the instance's own first, in slug order, then the connected ones. */
export function listMemorySpaces(): MemorySpace[] {
  const stored = listStoredMemorySpaces();
  return [...listInstanceMemorySpaces(stored), ...listConnectedMemorySpaces(stored)];
}

export function getMemorySpace(id: string): MemorySpace | null {
  return listMemorySpaces().find((space) => space.id === id) ?? null;
}

/**
 * The space a caller names: by its registry id, or in a form an older build
 * or an agent wrote, accepted as input for ever (section 10, "Existing
 * references keep working"): one of the instance's own spaces by its slug, or
 * a connected space by its Fold source's id. Exact matches only: an id that
 * differs by case, or by space around it beyond a trim, names nothing.
 */
export function resolveMemorySpace(
  input: unknown,
  spaces: readonly MemorySpace[] = listMemorySpaces(),
): MemorySpace | null {
  const value = typeof input === "string" ? input.trim() : "";
  if (!value) {
    return null;
  }
  return (
    spaces.find((space) => space.id === value) ??
    spaces.find((space) => space.kind === "instance" && space.slug === value) ??
    spaces.find((space) => space.kind === "connected" && space.indexSource === value) ??
    null
  );
}

/** The connected space whose provider keeps its index in this Fold source, if any. */
export function connectedSpaceOfSource(
  sourceId: string,
  spaces: readonly ConnectedMemorySpace[] = listConnectedMemorySpaces(),
): ConnectedMemorySpace | null {
  return spaces.find((space) => space.indexSource === sourceId) ?? null;
}

/** The registry id of one of the instance's own spaces, by its slug. */
export function instanceMemorySpaceId(slug: string): string | null {
  return listMemorySystems().find((system) => system.slug === slug)?.memory_id ?? null;
}
