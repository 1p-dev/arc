/**
 * What the pages say about a memory provider, an account of one and a memory
 * connected from it (private-repo/1p/plans/memory-space-providers, section
 * 03): where it is kept, what leaves the instance, its place and its access.
 * The facts are the runtime's (`memory_accounts.list`); the words are here, so
 * the Accounts page, the Add an account dialog and the Memories page say the
 * same thing about the same memory.
 */

import type { MemoryAccess, MemoryAccountPlace } from "@/gateway/memoryAccountsApi";

type Where = { runs: "instance" | "outside"; providerName: string; host?: string; own?: boolean; provider?: string };

/** The one use a memory account has, as its last step and its row name it. */
export const MEMORY_USE_LABEL = "Memory";
export function memoryUseLine(takesSaves: boolean): string {
  return takesSaves
    ? "Searched in every search of the projects its memories are connected to, and offered to agents as a place to save."
    : "Searched in every search of the projects its memories are connected to.";
}

export const MEMORY_PLACE_WORDS: Readonly<Record<MemoryAccountPlace, string>> = {
  automatic: "Used automatically",
  "when-picked": "Only when you pick it",
};

/** What a place means for an account's memories, in one line; saves only where the account takes them. */
export function memoryPlaceLine(place: MemoryAccountPlace, takesSaves: boolean): string {
  if (place === "automatic") {
    return takesSaves
      ? "Its memories are searched in every search of their projects, and offered for saves."
      : "Its memories are searched in every search of their projects.";
  }
  return takesSaves
    ? "Its memories are searched or saved to only when a search or a save names them."
    : "Its memories are searched only when a search names them.";
}

export const MEMORY_ACCESS_WORDS: Readonly<Record<MemoryAccess, string>> = {
  use: "Use",
  update: "Use and update",
};

export const MEMORY_ACCESS_LINES: Readonly<Record<MemoryAccess, string>> = {
  use: "Agents search it and read from it.",
  update: "Agents search it, read from it and save to it.",
};

/** Where a memory is kept: "Kept at Fold, outside this instance." */
export function memoryKeptAt(where: Where): string {
  if (where.runs === "instance") return "Kept on this instance.";
  if (where.provider === "fold-community" && where.host) return `Kept on your Fold Community server at ${where.host}.`;
  return `Kept at ${where.providerName}, outside this instance.`;
}

/** What leaves the instance for a memory kept outside it, in one line; nothing for one kept on it. */
export function memoryLeavesLine(where: Where & { takesSaves: boolean }): string | null {
  if (where.runs === "instance") return null;
  const to = where.provider === "fold-community" && where.host ? where.host : where.providerName;
  return where.takesSaves
    ? `Searches in its projects send their text to ${to}, and saves send their notes.`
    : `Searches in its projects send their text to ${to}.`;
}
