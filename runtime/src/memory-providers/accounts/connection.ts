/**
 * A memory connected from an account: a fold space, or a project on a Fold
 * Community server, connected to projects or to every project, as "Use" or
 * "Use and update" (section 03). Its record is a connected space in the one
 * registry of memory spaces (`memory-space-registry/`), attached by its links.
 *
 * `MemoryConnection` is the shape an older build kept on a Fold source row's
 * config as `memory`; `memoryConnectionOf` reads it for the 1p.db migration
 * that moved every one into the registry (`player-one-db/memory-spaces-schema.ts`)
 * and for an older backup restored onto this build, and nothing else.
 * `memoryUse` is the billing rule, read for a connected space. Imports only
 * `space-facts.ts`, so the migration carries it without reaching the providers.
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
  /** The operator said yes to this space itself: a space they migrated to
   *  the provider on a card, which is that space's yes (decision 15). */
  yes?: "migrated";
};

/**
 * Why a connected memory is searched and offered for saves by itself, or that
 * it waits for a call to name it (memory-space-providers, decision 15): the
 * account's switch is the main control; a space the operator migrated was
 * approved on its card; a space someone else pays for cannot add to the
 * operator's bill. A memory whose account cannot be read waits, so nothing
 * bills by surprise.
 */
export type MemoryUse = "account" | "migrated" | "paid-by-other" | "when-picked";

export function memoryUse(
  connection: Pick<MemoryConnection, "held" | "yes">,
  accountPlace: string | undefined,
): MemoryUse {
  if (accountPlace === undefined) {
    return "when-picked";
  }
  if (accountPlace === "automatic") {
    return "account";
  }
  if (connection.yes === "migrated") {
    return "migrated";
  }
  return connection.held?.payer === "other" ? "paid-by-other" : "when-picked";
}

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
  const { account, everyProject, access, held, yes } = memory as Record<string, unknown>;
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
    ...(yes === "migrated" ? { yes } : {}),
  };
}
