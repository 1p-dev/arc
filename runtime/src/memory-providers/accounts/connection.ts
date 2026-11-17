/**
 * A memory connected from an account: a fold space, or a project on a Fold
 * Community server, kept as a Fold source whose row says which account it
 * came from, whether every project uses it, and whether agents may update it
 * (section 03: "connect a memory to a project or to every project", as "Use"
 * or "Use and update"). The projects it is connected to are the source's
 * ordinary project links, so search, the Knowledge page and the project tree
 * read them as they read any Fold source's.
 *
 * Stored on the source row's config as `memory`; this module is the one
 * reader and writer of that shape. Imports only `space-facts.ts`, which
 * imports nothing, so the Fold sources store can carry it without reaching
 * the providers.
 */

import { readSpaceHeld, type SpaceHeld } from "../space-facts.js";

export const MEMORY_CONNECTION_ACCESS = ["use", "update"] as const;
/** "use": searched and read. "update": agents may also save to it. */
export type MemoryConnectionAccess = (typeof MEMORY_CONNECTION_ACCESS)[number];

export type MemoryConnection = {
  /** The memory account it was connected from. */
  account: string;
  /** Every project uses it, beside the projects it is linked to. */
  everyProject: boolean;
  access: MemoryConnectionAccess;
  /** What the account held on the space when it was connected: the level and
   *  who pays. Absent where the provider says neither. */
  held?: SpaceHeld;
};

export function isMemoryConnectionAccess(value: unknown): value is MemoryConnectionAccess {
  return typeof value === "string" && (MEMORY_CONNECTION_ACCESS as readonly string[]).includes(value);
}

/** The connection a source row's config carries, or null for a Fold source
 *  added any other way. */
export function memoryConnectionOf(config: unknown): MemoryConnection | null {
  if (!config || typeof config !== "object") {
    return null;
  }
  const memory = (config as { memory?: unknown }).memory;
  if (!memory || typeof memory !== "object") {
    return null;
  }
  const { account, everyProject, access, held } = memory as Record<string, unknown>;
  if (typeof account !== "string" || !account) {
    return null;
  }
  const spaceHeld = readSpaceHeld(held);
  return {
    account,
    everyProject: everyProject === true,
    // A connection that cannot say otherwise only reads.
    access: isMemoryConnectionAccess(access) ? access : "use",
    ...(spaceHeld ? { held: spaceHeld } : {}),
  };
}
