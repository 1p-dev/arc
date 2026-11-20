/**
 * What an account holds on one of a provider's spaces: the level its key
 * holds there and who pays for what is done in it (section 06, "What this
 * instance may do on one space now"). A provider fills them from its own
 * answer; the pages, the tool and the billing rule read them here and never
 * ask which provider said so. Imports nothing but the repository facts'
 * type, so the connection's shape (`accounts/connection.ts`) can carry them.
 */

import type { RepositoryFacts } from "./repository-facts.js";

/** A level on a space, weakest first. A provider maps its own levels onto these. */
export const SPACE_LEVELS = ["read", "contribute", "edit", "admin"] as const;
export type SpaceLevel = (typeof SPACE_LEVELS)[number];

/** As people read each level. */
export const SPACE_LEVEL_LABELS: Readonly<Record<SpaceLevel, string>> = {
  read: "Viewer",
  contribute: "Contributor",
  edit: "Editor",
  admin: "Admin",
};

export function isSpaceLevel(value: unknown): value is SpaceLevel {
  return typeof value === "string" && (SPACE_LEVELS as readonly string[]).includes(value);
}

/** Whether the first level is at least the second. */
export function levelAtLeast(held: SpaceLevel, needed: SpaceLevel): boolean {
  return SPACE_LEVELS.indexOf(held) >= SPACE_LEVELS.indexOf(needed);
}

/**
 * Who pays for what is done in a space: the operator's own organisation, or
 * someone else, its owner. A space someone else pays for cannot add to the
 * operator's bill, so it needs no yes before it is used (Frank, 17 November
 * 2026, decision 15).
 */
export type SpacePayer = "you" | "other";

export type { RepositoryFacts } from "./repository-facts.js";

/** One space an account can connect: a fold space, or a Fold Community project. */
export type AccountSpace = {
  /** The id the provider names it by, which never changes: the space id, or the project's durable id. */
  id: string;
  title: string;
  summary: string;
  /** The level the account holds on it, as the provider names it, where it says. */
  access?: string;
  /** Who owns it, by name, where the provider says. */
  owner?: string;
  /** The level held, where the provider says. */
  level?: SpaceLevel;
  /** Who pays for what is done in it, where the provider says. */
  payer?: SpacePayer;
  /** The git repository it indexes, for a Fold Community project that indexes one: a repository space. */
  repository?: RepositoryFacts;
};

/** What an account holds on a space it connected, as kept with the connection. */
export type SpaceHeld = {
  level?: SpaceLevel;
  payer?: SpacePayer;
  owner?: string;
  /**
   * When the provider last said the level, in epoch ms: as it said the level
   * kept here, or, with no level kept, the last time it said one. A connect
   * whose listing says no level now keeps none, never the old one, so a level
   * that has since changed at the provider never passes the access cap.
   */
  levelKnownAt?: number;
};

export function heldOf(space: AccountSpace): SpaceHeld {
  return {
    ...(space.level ? { level: space.level } : {}),
    ...(space.payer ? { payer: space.payer } : {}),
    ...(space.owner ? { owner: space.owner } : {}),
  };
}

/** Reads what a connection kept, leaving out what it cannot read. */
export function readSpaceHeld(value: unknown): SpaceHeld | undefined {
  if (!value || typeof value !== "object") {
    return undefined;
  }
  const raw = value as Record<string, unknown>;
  const held: SpaceHeld = {
    ...(isSpaceLevel(raw.level) ? { level: raw.level } : {}),
    ...(raw.payer === "you" || raw.payer === "other" ? { payer: raw.payer } : {}),
    ...(typeof raw.owner === "string" && raw.owner ? { owner: raw.owner } : {}),
    ...(typeof raw.levelKnownAt === "number" && Number.isFinite(raw.levelKnownAt) && raw.levelKnownAt > 0
      ? { levelKnownAt: Math.trunc(raw.levelKnownAt) }
      : {}),
  };
  return Object.keys(held).length > 0 ? held : undefined;
}
