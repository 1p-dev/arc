/**
 * The one registry of memory spaces (private-repo/1p/plans/
 * memory-space-providers/sections/10-one-registry-of-memory-spaces.md, "One
 * registry"): the only code that decides what counts as a memory space and
 * lists them. Search's memory kind, the attach path, Engram's list of spaces to
 * sleep, `save_memory`'s route, the Memories page and the Knowledge page all
 * read it; `registry.guard.test.ts` fails when code outside this folder lists
 * memory spaces for itself.
 *
 * Three kinds. The instance's own spaces are made here, and their files,
 * guides, Fold index and sleep stay in orchestration.db's `memory_systems`,
 * which this reads for them; their registry id is their `memory_id`. A space
 * connected from a memory account is a registry row alone, with the Fold
 * source that is its provider's index record. A repository space is one of
 * those whose Fold Community project indexes a git repository: connected,
 * searched and attached the same way, kept in order by its writers, who push
 * their notes to the repository (the `repository-memory` skill), and never
 * slept by Engram. Every link names a space by its registry id.
 *
 * A connected space is live only while its account is here and it has an
 * index record. One without (restored from a full backup, whose index record
 * stays with the source instance, or one whose account is gone) keeps its row
 * and its links, is listed apart as "connect again"
 * (`listConnectAgainMemorySpaces`), and is never searched, saved to or named
 * as a space until it is connected again from its account.
 */

import { listMemorySystems, type MemorySystemRow } from "../knowledge/memory-systems.js";
import { readStoredMemoryAccount } from "../memory-providers/accounts/store.js";
import type { RepositoryFacts } from "../memory-providers/repository-facts.js";
import type { SpaceHeld } from "../memory-providers/space-facts.js";
import { INSTANCE_SPACE_PROVIDER_ID } from "../memory-providers/space-providers.js";
import type { MemoryProviderId } from "../memory-providers/types.js";
import { recordInstanceMemorySpaceLevel } from "./level.js";
import {
  findStoredMemorySpaceByIndexSource,
  isAccountMemorySpaceKind,
  listStoredMemorySpaces,
  type StoredDescription,
  type StoredMemorySpace,
} from "./store.js";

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

/** What every space connected from a memory account has. */
type FromAccount = {
  id: string;
  provider: MemoryProviderId;
  spaceId: string;
  title: string;
  /** Present while the title is a local one set here (`space-title.ts`), with its provider's own as last said. */
  localTitle?: { providerTitle: string | null };
  account: string;
  held?: SpaceHeld;
  yes?: "migrated";
  /** The Fold source that is its provider's own index record. */
  indexSource: string;
  /** What its provider last said it is called and holds (`describe.ts`); absent until first described. */
  described?: StoredDescription;
};

/** A fold space, or a Fold Community project that indexes no repository. */
export type FoldConnectedMemorySpace = FromAccount & { kind: "connected" };

/** A Fold Community project that indexes a git repository, linked as a memory space. */
export type RepositoryMemorySpace = FromAccount & { kind: "repository"; repository: RepositoryFacts };

/** A space connected from a memory account, of either kind. */
export type ConnectedMemorySpace = FoldConnectedMemorySpace | RepositoryMemorySpace;

export type MemorySpace = InstanceMemorySpace | ConnectedMemorySpace;

/** Why a connected space waits to be connected again before anything uses it. */
export type ConnectAgainReason = "not_connected_here" | "account_missing";

/** A connected space that is not live here: kept with its links, used by nothing until it is connected again. */
export type ConnectAgainMemorySpace = {
  kind: ConnectedMemorySpace["kind"];
  /** The repository a repository space indexes. */
  repository?: RepositoryFacts;
  id: string;
  provider: MemoryProviderId;
  spaceId: string;
  title: string;
  /** The account it came from, when that account is here. */
  account: string | null;
  held?: SpaceHeld;
  yes?: "migrated";
  reason: ConnectAgainReason;
};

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

/** Why a connected row is not live, or null when it is. */
function connectAgainReason(stored: StoredMemorySpace): ConnectAgainReason | null {
  if (!stored.account || !readStoredMemoryAccount(stored.account)) {
    return "account_missing";
  }
  return stored.indexSource ? null : "not_connected_here";
}

function connectedSpace(stored: StoredMemorySpace): ConnectedMemorySpace | null {
  if (!isAccountMemorySpaceKind(stored.kind) || !stored.account || !stored.indexSource || connectAgainReason(stored)) {
    return null;
  }
  const kind =
    stored.kind === "repository" && stored.repository
      ? { kind: "repository" as const, repository: stored.repository }
      : { kind: "connected" as const };
  return {
    ...kind,
    id: stored.id,
    provider: stored.provider,
    spaceId: stored.spaceId,
    title: stored.title ?? stored.spaceId,
    ...(stored.titleFrom === "local" ? { localTitle: { providerTitle: stored.providerTitle } } : {}),
    account: stored.account,
    ...(stored.held ? { held: stored.held } : {}),
    ...(stored.yes ? { yes: stored.yes } : {}),
    indexSource: stored.indexSource,
    ...(stored.described ? { described: stored.described } : {}),
  };
}

/**
 * The instance's own spaces. One registered since the last level (a row
 * written straight into orchestration.db) is recorded as it is first read, so
 * nothing the instance has is missing from the list; as made no index here,
 * like any row the level records.
 */
export function listInstanceMemorySpaces(
  stored: readonly StoredMemorySpace[] = listStoredMemorySpaces(),
): InstanceMemorySpace[] {
  const byId = new Map(stored.map((space) => [space.id, space]));
  return listMemorySystems().map((system) => {
    const row = byId.get(system.memory_id);
    if (!row) {
      try {
        recordInstanceMemorySpaceLevel(system);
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

/** The connected spaces that wait to be connected again from their account. */
export function listConnectAgainMemorySpaces(
  stored: readonly StoredMemorySpace[] = listStoredMemorySpaces(),
): ConnectAgainMemorySpace[] {
  return stored.flatMap((space): ConnectAgainMemorySpace[] => {
    const reason = isAccountMemorySpaceKind(space.kind) ? connectAgainReason(space) : null;
    if (!reason) {
      return [];
    }
    return [
      {
        kind: space.kind === "repository" ? "repository" : "connected",
        ...(space.repository ? { repository: space.repository } : {}),
        id: space.id,
        provider: space.provider,
        spaceId: space.spaceId,
        title: space.title ?? space.spaceId,
        account: reason === "account_missing" ? null : space.account,
        ...(space.held ? { held: space.held } : {}),
        ...(space.yes ? { yes: space.yes } : {}),
        reason,
      },
    ];
  });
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
    spaces.find((space) => space.kind !== "instance" && space.indexSource === value) ??
    null
  );
}

/**
 * The connected space, live or waiting to be connected again, whose provider
 * keeps its index in this Fold source: that source is the memory's, never a
 * plain one, for Fold Sources access and for "a space is connected once".
 */
export function connectedRowOfSource(sourceId: string): StoredMemorySpace | null {
  const row = findStoredMemorySpaceByIndexSource(sourceId);
  return row && isAccountMemorySpaceKind(row.kind) ? row : null;
}

/** Every Fold source that is a connected space's index record, live or waiting to be connected again. */
export function connectedIndexSourceIds(stored: readonly StoredMemorySpace[] = listStoredMemorySpaces()): Set<string> {
  return new Set(
    stored.flatMap((space) => (isAccountMemorySpaceKind(space.kind) && space.indexSource ? [space.indexSource] : [])),
  );
}

/** The registry id of one of the instance's own spaces, by its slug. */
export function instanceMemorySpaceId(slug: string): string | null {
  return listMemorySystems().find((system) => system.slug === slug)?.memory_id ?? null;
}
