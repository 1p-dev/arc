/**
 * The kinds of memory space the registry holds (private-repo/1p/plans/
 * memory-space-providers/sections/10-one-registry-of-memory-spaces.md, "Three
 * kinds"): made on the instance; connected from a memory account; or a
 * repository space, a Fold Community project that indexes a git repository,
 * connected from its account the same way and kept in order by its writers.
 * Imports nothing, so the backup census reads the same list the store writes.
 */

export const MEMORY_SPACE_KINDS = ["instance", "connected", "repository"] as const;
export type MemorySpaceKind = (typeof MEMORY_SPACE_KINDS)[number];

/** The kinds connected from a memory account: each has an account and an index record, and is connected again after a restore. */
export const ACCOUNT_MEMORY_SPACE_KINDS = ["connected", "repository"] as const satisfies readonly MemorySpaceKind[];
export type AccountMemorySpaceKind = (typeof ACCOUNT_MEMORY_SPACE_KINDS)[number];

export function isAccountMemorySpaceKind(kind: unknown): kind is AccountMemorySpaceKind {
  return (ACCOUNT_MEMORY_SPACE_KINDS as readonly unknown[]).includes(kind);
}

/** The SQL that selects those rows, for the store and the backup census. */
export const ACCOUNT_MEMORY_SPACE_KINDS_SQL = `kind IN (${ACCOUNT_MEMORY_SPACE_KINDS.map((kind) => `'${kind}'`).join(", ")})`;
