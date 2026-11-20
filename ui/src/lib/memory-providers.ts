/**
 * What the pages say about a memory provider, an account of one and a memory
 * connected from it (private-repo/1p/plans/memory-space-providers, section
 * 03): where it is kept, what leaves the instance, its place and its access.
 * The facts are the runtime's (`memory_accounts.list`); the words are here, so
 * the Accounts page, the Add an account dialog and the Memories page say the
 * same thing about the same memory.
 */

import type {
  MemoryAccess,
  MemoryAccountPlace,
  MemoryRepository,
  MemorySpacePayer,
  MemoryUse,
} from "@/gateway/memoryAccountsApi";

type Where = { runs: "instance" | "outside"; providerName: string; host?: string; own?: boolean; selfRun?: boolean };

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
  if (where.selfRun && where.host) return `Kept on your ${where.providerName} server at ${where.host}.`;
  return `Kept at ${where.providerName}, outside this instance.`;
}

/** What leaves the instance for a memory kept outside it, in one line; nothing for one kept on it. */
export function memoryLeavesLine(where: Where & Saves): string | null {
  if (where.runs === "instance") return null;
  const to = where.selfRun && where.host ? where.host : where.providerName;
  return memorySaves(where) === "now"
    ? `Searches in its projects send their text to ${to}, and saves send their notes.`
    : `Searches in its projects send their text to ${to}.`;
}

/** Why a connected memory is used by itself, or that it waits for a pick. */
export const MEMORY_USE_WORDS: Readonly<Record<MemoryUse, string>> = {
  account: "Used automatically",
  migrated: "Used automatically: you moved it here",
  "paid-by-other": "Used automatically: someone else pays",
  "when-picked": "Only when you pick it",
};

/** Who pays for a space. Fold says only that the operator's own organisation does, never whose a direct or team grant is, so anything else is the owner's, without claiming it is not the operator's. */
export function memoryPayerLine(payer: MemorySpacePayer | undefined): string {
  return payer === "you" ? "Your organisation pays" : "Paid by the space's owner";
}

/** The refusal only connecting a memory again answers: it has no record of its own at the account's address. */
const RECORD_NOT_HERE = "memory_index_record_not_here";

/**
 * The step that moves a memory a key change left on its old key (`memory_accounts.add`'s `leftOnOldKey`) onto
 * the account's key, chosen by the code of what refused it: the runtime's own `message` names the call that
 * takes the step, which is the agent's to read, not the operator's.
 */
export function leftOnOldKeyStep(code: string, account: Pick<Where, "providerName" | "host">): string {
  const where = account.host ? ` at ${account.host}` : "";
  if (code === RECORD_NOT_HERE) return `It has no record of its own${where}, so it was left as it was. Connect it again to move it.`;
  return `${account.providerName}${where} did not open it with the account's key. Once the key reaches it, add the account again with the same key, or connect it again. Or give the account a key that reaches it.`;
}

/** A second way in to a space, with the one step the runtime gave that removes it. */
export function memoryTwinLine(twin: { name: string; ref: string; step: string }): string {
  return `Also reached here as ${twin.name} (${twin.ref}). ${twin.step}`;
}

/** The label a repository space wears on the Memories page, in place of its provider's name. */
export const REPOSITORY_KIND_LABEL = "Repository";

/** The kind a connected memory is labelled with: "Repository" for a repository space, else its provider's name. */
export function memoryKindLabel(memory: { repository?: MemoryRepository; providerName: string }): string {
  return memory.repository ? REPOSITORY_KIND_LABEL : memory.providerName;
}

/** `owner/repo`, as git hosts write it. */
export function repositoryName(repository: MemoryRepository): string {
  return `${repository.owner}/${repository.repo}`;
}

/** The branch a repository space's notes are pushed to, in words. */
export function repositoryBranchWords(repository: MemoryRepository): string {
  return repository.branch ?? "the branch Fold indexes";
}

/** Where a repository space is kept: in its repository, which the account's Fold Community server indexes. */
export function repositoryKeptAt(repository: MemoryRepository, where: { host?: string }): string {
  const indexed = where.host ? `, indexed by your Fold Community server at ${where.host}` : "";
  return `Kept in the ${repositoryName(repository)} repository, on ${repositoryBranchWords(repository)}${indexed}. Agents save to it by pushing notes to its engram folder.`;
}

/** What leaves the instance for a repository space: searches go to its Fold Community server, and notes to its repository. */
export function repositoryLeavesLine(repository: MemoryRepository, where: { host?: string }): string {
  const to = where.host ?? "its Fold Community server";
  return `Searches in its projects send their text to ${to}, and notes saved to it are pushed to ${repositoryName(repository)}.`;
}

/** A repository space joins a project's searches only when asked for, until the project switches it (the runtime sets it so on each new link). */
export const REPOSITORY_SEARCH_LINE =
  "Searched only when asked for in each project it joins, until you switch it on that project's Knowledge page.";

/**
 * What saving to a space allows: a repository space takes its writers' notes whatever its account's memories
 * take, as the runtime's access cap reads its kind (`memory-space-registry/access-cap.ts`).
 */
export function spaceSaveFacts<T extends { takesSaves: boolean; savesFromAgents: boolean }>(
  account: T,
  space: { repository?: MemoryRepository } | null | undefined,
): T {
  return space?.repository ? { ...account, takesSaves: true, savesFromAgents: true } : account;
}

/** The projects a connected memory is used in, as a line. */
export function memoryUsedIn(memory: { everyProject: boolean; projectIds: readonly string[] }, projectName: (id: string) => string): string {
  return memory.everyProject ? "All projects" : memory.projectIds.map(projectName).join(", ") || "No project";
}
