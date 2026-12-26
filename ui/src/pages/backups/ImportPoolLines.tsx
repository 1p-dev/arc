import type { ImportAccountPools, ImportCreatedProjectPools, ImportDefaultProjectChats } from "@/gateway/backupApi";
import { CHAT_CHOICE_IMPORT_WORDS } from "@/gateway/backupWords";
import { joinWords } from "./restore/restore-state";

const q = (name: string) => `“${name}”`;

function projectLines(project: ImportCreatedProjectPools): string[] {
  const name = q(project.name);
  const others = joinWords(project.alsoAllows.map(q));
  const lines =
    project.mainPool !== null
      ? [`${name} will be set to this Arc's account pool ${q(project.mainPool)}${others ? `, and also allows ${others}` : ""}.`]
      : [
          `${name} will be set to an account pool that isn't on this Arc. Chats that would use it pause until the project has another pool.`,
          ...(others ? [`${name} also allows this Arc's account ${project.alsoAllows.length === 1 ? "pool" : "pools"} ${others}.`] : []),
        ];
  return project.alsoAllowsMissing ? [...lines, `${name} also allows an account pool that isn't on this Arc.`] : lines;
}

function chatsLine(rows: readonly ImportDefaultProjectChats[], canMatch: boolean): string {
  const count = rows.reduce((sum, row) => sum + row.chats, 0);
  const names = rows.flatMap((row) => (row.name === null ? [] : [q(row.name)]));
  const one = count === 1;
  const which =
    names.length === 0
      ? `neither creates ${one ? "its" : "their"} project nor matches it to one here`
      : names.length === 1
        ? "neither creates that project nor matches it to one here"
        : "neither creates those projects nor matches them to ones here";
  const elsewhere =
    names.length === 0 || !canMatch
      ? ""
      : ` To put ${one ? "it" : "them"} somewhere else, match ${names.length === 1 ? `${names[0]} to a project here` : "those projects to ones here"}.`;
  return (
    `${count.toLocaleString()} ${one ? "chat" : "chats"}${names.length > 0 ? ` from ${joinWords(names)}` : ""} ${one ? "goes" : "go"} to Default Project: ` +
    `this import ${which}. ${one ? "It follows" : "They follow"} Default Project's account pool settings.${elsewhere}`
  );
}

/** What the reviewed import does to who pays, one line each. The agent's card words the same facts (runtime `import-pool-lines.ts`): keep the two alike. */
function importPoolLines(facts: ImportAccountPools, fixedMatches: ReadonlySet<string>): string[] {
  const named = facts.defaultProjectChats.filter((row) => row.name !== null);
  const canMatch = facts.canMatchProjects && !named.some((row) => row.sourceProjectId !== null && fixedMatches.has(row.sourceProjectId));
  const unnamed = facts.defaultProjectChats.filter((row) => row.name === null);
  const namesAPoolHere = facts.createdProjects.some((project) => project.mainPool !== null || project.alsoAllows.length > 0);
  return [
    ...facts.unreadableProjects.map(
      (name) => `The account pools saved for ${q(name)} can't be read. Until you choose, its chats use your connected accounts only where you picked a pool for the chat yourself.`,
    ),
    ...(facts.poolsReadable
      ? facts.createdProjects.flatMap(projectLines)
      : ["This Arc's account pools can't be read right now, so check the new projects' pools in their Advanced tab after the import."]),
    ...(namesAPoolHere ? ["This Arc's pools can have other accounts than the ones used where the backup was made."] : []),
    ...(named.length > 0 ? [chatsLine(named, canMatch)] : []),
    ...(unnamed.length > 0 ? [chatsLine(unnamed, false)] : []),
    ...(facts.addsChats ? [CHAT_CHOICE_IMPORT_WORDS] : []),
  ];
}

/** In the reviewed plan, under a heading of its own: which account pools the import will use, before it runs. */
export function ImportPoolLines({
  facts,
  fixedMatches,
}: {
  facts: ImportAccountPools | undefined;
  /** Projects of the backup whose match the page doesn't let the operator change. */
  fixedMatches: ReadonlySet<string>;
}) {
  const lines = facts ? importPoolLines(facts, fixedMatches) : [];
  if (lines.length === 0) return null;
  return (
    <div className="space-y-1 pt-2" data-testid="import-account-pools">
      <div className="text-xs font-medium">Account pools</div>
      {lines.map((line) => (
        <div key={line} className="break-words text-xs text-muted-foreground">
          {line}
        </div>
      ))}
    </div>
  );
}
