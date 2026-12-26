// The confirm card's lines on which account pool will be used after an import,
// from the plan's facts (`import-account-pools.ts`). The Restore page words the
// same facts in `ui/src/pages/backups/ImportPoolLines.tsx`: keep the words alike.
// Each line is true in every state it shows in. "Will be set to", never "will
// pay from", since an agent's or a chat's own pool can come first. Pure.
//
// A chat channel cuts a long card while its button still works, so the lines on
// unreadable or missing pools and on Default Project come first, and every list is short. The
// page has room for all of them, in the backup's order.

import type { ImportAccountPools, ImportCreatedProjectPools, ImportDefaultProjectChats } from "../full-contracts.js";

const OTHER_ACCOUNTS = "This Arc's pools can have other accounts than the ones used where the backup was made.";
const POOLS_UNREADABLE =
  "This Arc's account pools can't be read right now, so check the new projects' pools in their Advanced tab after the import.";
const CHAT_CHOICE =
  "If a chat in this backup had an account or account pool of its own, that choice may not come with it. The chat then follows";
export const CHAT_CHOICE_IMPORT = `${CHAT_CHOICE} this Arc's account pool settings.`;
export const CHAT_CHOICE_RESTORE = `${CHAT_CHOICE} the account pool settings restored from the backup.`;

function joinAnd(words: readonly string[]): string {
  return words.length <= 1 ? (words[0] ?? "") : `${words.slice(0, -1).join(", ")} and ${words[words.length - 1]}`;
}

/** At most `limit` of the names, the rest counted. */
function shortList(names: readonly string[], limit: number): string {
  const more = names.length - limit;
  return joinAnd(more > 0 ? [...names.slice(0, limit), `${more} more`] : names);
}

function projectLines(project: ImportCreatedProjectPools, q: (name: string) => string, limit: number): string[] {
  const name = q(project.name);
  const others = shortList(project.alsoAllows.map(q), limit);
  const lines =
    project.mainPool !== null
      ? [
          `${name} will be set to this Arc's account pool ${q(project.mainPool)}${others ? `, and also allows ${others}` : ""}.`,
        ]
      : [
          `${name} will be set to an account pool that isn't on this Arc. Chats that would use it pause until the project has another pool.`,
          ...(others
            ? [
                `${name} also allows this Arc's account ${project.alsoAllows.length === 1 ? "pool" : "pools"} ${others}.`,
              ]
            : []),
        ];
  return project.alsoAllowsMissing ? [...lines, `${name} also allows an account pool that isn't on this Arc.`] : lines;
}

/** The lines of at most `limit` created projects, the rest counted. */
function cappedProjectLines(
  projects: readonly ImportCreatedProjectPools[],
  q: (name: string) => string,
  limit: number,
): string[] {
  const more = projects.length - limit;
  const lines = projects.slice(0, limit).flatMap((project) => projectLines(project, q, limit));
  if (more <= 0) {
    return lines;
  }
  const missing = projects[0].mainPool === null;
  const pools =
    more === 1
      ? missing
        ? "an account pool that isn't on this Arc"
        : "an account pool of this Arc"
      : missing
        ? "account pools that aren't on this Arc"
        : "account pools of this Arc";
  return [...lines, `${more} more new ${more === 1 ? "project" : "projects"} will be set to ${pools}.`];
}

/** Created projects whose saved pools could not be read: at most `limit` by name, the rest counted. */
function unreadableLines(names: readonly string[], q: (name: string) => string, limit: number): string[] {
  const more = names.length - limit;
  const lines = names
    .slice(0, limit)
    .map(
      (name) =>
        `The account pools saved for ${q(name)} can't be read. Until you choose, its chats use your connected accounts only where you picked a pool for the chat yourself.`,
    );
  if (more <= 0) {
    return lines;
  }
  const rest =
    more === 1
      ? "1 more new project can't be read. Until you choose, its chats use your connected accounts only where you picked a pool for the chat yourself."
      : `${more} more new projects can't be read. Until you choose, their chats use your connected accounts only where you picked a pool for the chat yourself.`;
  return [...lines, `The account pools saved for ${rest}`];
}

function chatsLine(
  rows: readonly ImportDefaultProjectChats[],
  canMatch: boolean,
  q: (name: string) => string,
  limit: number,
): string {
  const count = rows.reduce((sum, row) => sum + row.chats, 0);
  const names = rows.flatMap((row) => (row.name === null ? [] : [q(row.name)]));
  const one = count === 1;
  const which =
    names.length === 0
      ? "neither creates their project nor matches it to one here"
      : names.length === 1
        ? "neither creates that project nor matches it to one here"
        : "neither creates those projects nor matches them to ones here";
  const elsewhere =
    names.length === 0 || !canMatch
      ? ""
      : ` To put ${one ? "it" : "them"} somewhere else, ask for ${names.length === 1 ? `${names[0]} to be matched to a project here` : "those projects to be matched to ones here"}.`;
  return (
    `${count} ${one ? "chat" : "chats"}${names.length > 0 ? ` from ${shortList(names, limit)}` : ""} ${one ? "goes" : "go"} to Default Project: ` +
    `this import ${one && names.length === 0 ? which.replace("their", "its") : which}. ` +
    `${one ? "It follows" : "They follow"} Default Project's account pool settings.${elsewhere}`
  );
}

/**
 * The lines, one sentence group each; empty when the import changes nothing about who pays.
 * `q` makes a name safe to show, and `limit` is the most entries one list names.
 */
export function importPoolLines(
  facts: ImportAccountPools | undefined,
  q: (name: string) => string,
  limit: number,
): string[] {
  if (!facts) {
    return [];
  }
  const named = facts.defaultProjectChats.filter((row) => row.name !== null);
  const unnamed = facts.defaultProjectChats.filter((row) => row.name === null);
  const poolMissing = facts.createdProjects.filter((project) => project.mainPool === null);
  const poolHere = facts.createdProjects.filter((project) => project.mainPool !== null);
  const namesAPoolHere = facts.createdProjects.some(
    (project) => project.mainPool !== null || project.alsoAllows.length > 0,
  );
  return [
    ...unreadableLines(facts.unreadableProjects, q, limit),
    ...(facts.poolsReadable ? cappedProjectLines(poolMissing, q, limit) : [POOLS_UNREADABLE]),
    ...(named.length > 0 ? [chatsLine(named, facts.canMatchProjects, q, limit)] : []),
    ...(unnamed.length > 0 ? [chatsLine(unnamed, false, q, limit)] : []),
    ...cappedProjectLines(poolHere, q, limit),
    ...(namesAPoolHere ? [OTHER_ACCOUNTS] : []),
    ...(facts.addsChats ? [CHAT_CHOICE_IMPORT] : []),
  ];
}
