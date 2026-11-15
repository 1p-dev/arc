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

/** Whether agents save to an account's memories: now, later (the provider takes saves, Player One cannot write them yet), or never. */
type Saves = { takesSaves: boolean; savesFromAgents: boolean };
export function memorySaves(facts: Saves): "now" | "later" | "never" {
  return !facts.takesSaves ? "never" : facts.savesFromAgents ? "now" : "later";
}

/** The one use a memory account has, as its last step and its row name it. */
export const MEMORY_USE_LABEL = "Memory";
export function memoryUseLine(facts: Saves): string {
  const searched = "Searched in every search of the projects its memories are connected to";
  switch (memorySaves(facts)) {
    case "now":
      return `${searched}, and offered to agents as a place to save.`;
    case "later":
      return `${searched}. Saving to it from Player One is still to come.`;
    case "never":
      return `${searched}.`;
  }
}

export const MEMORY_PLACE_WORDS: Readonly<Record<MemoryAccountPlace, string>> = {
  automatic: "Used automatically",
  "when-picked": "Only when you pick it",
};

/** What a place means for an account's memories, in one line; saves only where agents can make them. */
export function memoryPlaceLine(place: MemoryAccountPlace, facts: Saves): string {
  const saves = memorySaves(facts) === "now";
  if (place === "automatic") {
    return saves
      ? "Its memories are searched in every search of their projects, and offered for saves."
      : "Its memories are searched in every search of their projects.";
  }
  return saves
    ? "Its memories are searched or saved to only when a search or a save names them."
    : "Its memories are searched only when a search names them.";
}

export const MEMORY_ACCESS_WORDS: Readonly<Record<MemoryAccess, string>> = {
  use: "Use",
  update: "Use and update",
};

/** What each access lets agents do, for an account whose memories take saves now or later. */
export function memoryAccessLine(access: MemoryAccess, facts: Saves): string {
  if (access === "use") return "Agents search it and read from it.";
  return memorySaves(facts) === "now"
    ? "Agents search it, read from it and save to it."
    : "Agents search it and read from it; saving to it from Player One is still to come.";
}

/** Where a memory is kept: "Kept at Fold, outside this instance." */
export function memoryKeptAt(where: Where): string {
  if (where.runs === "instance") return "Kept on this instance.";
  if (where.provider === "fold-community" && where.host) return `Kept on your Fold Community server at ${where.host}.`;
  return `Kept at ${where.providerName}, outside this instance.`;
}

/** What leaves the instance for a memory kept outside it, in one line; nothing for one kept on it. */
export function memoryLeavesLine(where: Where & Saves): string | null {
  if (where.runs === "instance") return null;
  const to = where.provider === "fold-community" && where.host ? where.host : where.providerName;
  return memorySaves(where) === "now"
    ? `Searches in its projects send their text to ${to}, and saves send their notes.`
    : `Searches in its projects send their text to ${to}.`;
}
