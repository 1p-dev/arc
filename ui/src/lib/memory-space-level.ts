/**
 * The level an account holds on a space, as people read it, and what each
 * level lets a connection do. The ids and the words are the runtime's
 * (`runtime/src/memory-providers/space-facts.ts`: SPACE_LEVELS and
 * SPACE_LEVEL_LABELS); a copy this side of the wire is pinned to them by
 * `memory-space-level.parity.test.ts`. A listed space carries the level's id,
 * a connected memory the label as well.
 */

import type { MemorySpaceLevel } from "@/gateway/memoryAccountsApi";

/** Weakest first. */
export const MEMORY_SPACE_LEVELS: readonly MemorySpaceLevel[] = ["read", "contribute", "edit", "admin"];

export const MEMORY_SPACE_LEVEL_LABELS: Readonly<Record<MemorySpaceLevel, string>> = {
  read: "Viewer",
  contribute: "Contributor",
  edit: "Editor",
  admin: "Admin",
};

/** The level in words, or what the provider called the access when it gave no level. */
export function spaceLevelWords(space: { level?: MemorySpaceLevel; access?: string }): string | undefined {
  return space.level ? MEMORY_SPACE_LEVEL_LABELS[space.level] : space.access || undefined;
}

/**
 * Whether agents may be given "Use and update" on a space, and if not, why:
 * the account's provider must take saves, and a level the provider reports
 * must be Contributor or above. A level the provider does not report cannot
 * hold it back.
 */
export function updateReason(
  account: { takesSaves: boolean; providerName: string },
  level: MemorySpaceLevel | undefined,
): string | null {
  if (!account.takesSaves) {
    return `${account.providerName} memories added from an account are searched and read, not saved to.`;
  }
  if (level && MEMORY_SPACE_LEVELS.indexOf(level) < MEMORY_SPACE_LEVELS.indexOf("contribute")) {
    return `This instance holds the ${MEMORY_SPACE_LEVEL_LABELS[level]} level on it, and saving needs Contributor or above.`;
  }
  return null;
}
