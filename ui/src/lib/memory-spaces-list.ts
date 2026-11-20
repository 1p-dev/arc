/**
 * The Memories page's one list: this instance's own Memory Spaces and the
 * memories connected from an account, side by side, each with the label of
 * the kind it is kept as (Frank, 17 Nov 2026: "one list of memory spaces with
 * labels, but they are managed differently ... we can have filter by tag
 * things"). Filtering and counting are here, pure, so the counts a filter
 * shows are the rows it leaves. The words are the runtime's: an instance
 * space's kind is the provider that keeps this instance's spaces (the own
 * account that serves notes), a connected memory's its `providerName`, and a
 * repository space's "Repository", since it is kept in its repository.
 */

import type { ConnectedMemory, MemoryAccount } from "@/gateway/memoryAccountsApi";
import { memoryKindLabel } from "@/lib/memory-providers";
import type { MemorySystemRow } from "@/monitors/memory-systems";

export type SpaceEntry =
  | { type: "instance"; key: string; kind: string | null; system: MemorySystemRow }
  | { type: "connected"; key: string; kind: string; memory: ConnectedMemory };

export type Audience = "all" | "internal" | "public";
export type SpaceFilters = { audience: Audience; kind: string; tag: string; query: string };
export const ALL = "all";

/**
 * The kind of this instance's own Memory Spaces: the provider that keeps them, by the own account that serves
 * notes. Null until the runtime has said (loading, or no such account), when the spaces carry no label rather
 * than one the page makes up.
 */
export function instanceKind(accounts: readonly MemoryAccount[] | undefined): string | null {
  return accounts?.find((account) => account.own && account.declares?.serves.includes("notes"))?.providerName ?? null;
}

/** A connected memory is used in the selected project (or every project uses it). */
export function memoryInProject(memory: ConnectedMemory, scopeProjectId: string | undefined): boolean {
  return !scopeProjectId || memory.everyProject || memory.projectIds.includes(scopeProjectId);
}

export function spaceEntries(
  systems: readonly MemorySystemRow[],
  memories: readonly ConnectedMemory[],
  kindOfSystems: string | null,
): SpaceEntry[] {
  return [
    ...systems.map((system): SpaceEntry => ({ type: "instance", key: `space:${system.slug}`, kind: kindOfSystems, system })),
    ...memories.map((memory): SpaceEntry => ({ type: "connected", key: `memory:${memory.sourceId}`, kind: memoryKindLabel(memory), memory })),
  ];
}

/** A connected memory has no tags yet. */
export function entryTags(entry: SpaceEntry): readonly string[] {
  return entry.type === "instance" ? entry.system.categories ?? [] : [];
}

function searchText(entry: SpaceEntry): string {
  if (entry.type === "connected") {
    const { memory } = entry;
    const repository = memory.repository ? `${memory.repository.owner}/${memory.repository.repo}` : "";
    return `${memory.name} ${memory.providerName} ${memory.space} ${repository}`.toLowerCase();
  }
  const { system } = entry;
  return `${system.slug} ${system.title ?? ""} ${system.summary ?? ""} ${system.purpose ?? ""}`.toLowerCase();
}

/** Every filter but the one named, so that filter's options count what choosing each would leave. */
function passes(entry: SpaceEntry, filters: SpaceFilters, except?: "kind" | "tag"): boolean {
  // Internal and Public say who may read a space of this instance; a memory kept elsewhere has neither.
  if (filters.audience !== ALL && (entry.type !== "instance" || entry.system.audience !== filters.audience)) return false;
  if (except !== "kind" && filters.kind !== ALL && entry.kind !== filters.kind) return false;
  if (except !== "tag" && filters.tag !== ALL && !entryTags(entry).includes(filters.tag)) return false;
  const query = filters.query.trim().toLowerCase();
  return !query || searchText(entry).includes(query);
}

export const filterEntries = (entries: readonly SpaceEntry[], filters: SpaceFilters) =>
  entries.filter((entry) => passes(entry, filters));

/** The kinds present, in the order they first appear, each with how many entries choosing it would show. */
export function kindOptions(entries: readonly SpaceEntry[], filters: SpaceFilters): Array<{ kind: string; count: number }> {
  const seen = [...new Set(entries.map((entry) => entry.kind).filter((kind): kind is string => kind !== null))];
  const counted = entries.filter((entry) => passes(entry, filters, "kind"));
  return seen.map((kind) => ({ kind, count: counted.filter((entry) => entry.kind === kind).length }));
}

/** The tags present, A to Z, each with how many entries choosing it would show. */
export function tagOptions(entries: readonly SpaceEntry[], filters: SpaceFilters): Array<{ tag: string; count: number }> {
  const seen = [...new Set(entries.flatMap(entryTags))].sort((a, b) => a.localeCompare(b));
  const counted = entries.filter((entry) => passes(entry, filters, "tag"));
  return seen.map((tag) => ({ tag, count: counted.filter((entry) => entryTags(entry).includes(tag)).length }));
}

/** How many entries each choice of kind would show, with "all" for the list as it stands without the kind filter. */
export const kindTotal = (entries: readonly SpaceEntry[], filters: SpaceFilters) =>
  entries.filter((entry) => passes(entry, filters, "kind")).length;
