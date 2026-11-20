/**
 * The refusal when an agent changes a Fold source that a project it is not
 * part of also uses (Frank, 2026-11-20, the failure rule: a stable code, one
 * short sentence of what was tried, the next step with a concrete value).
 * The step names who can: the operator on a project's Fold Sources page, or
 * the main agent, which is in every project. A source that indexes a git
 * repository is better linked as a repository space, which carries a
 * description agents see; a plain Fold source has none, and that stays so.
 */

import { repositoryName, type RepositoryFacts } from "../../memory-providers/repository-facts.js";
import { quoteWithoutControlCharacters } from "../../shared/text/control-characters.js";
import { FoldSourcesError } from "./types.js";

export type SharedSourceAttempt = "change" | "remove";

export function sharedSourceRefusal(
  source: { id: string; displayName: string; repository?: RepositoryFacts },
  attempted: SharedSourceAttempt,
): FoldSourcesError {
  const name = quoteWithoutControlCharacters(
    source.displayName.length > 80 ? `${source.displayName.slice(0, 80)}…` : source.displayName,
  );
  const repository = source.repository
    ? ` It indexes the git repository ${repositoryName(source.repository)}: linked as a repository space instead, it has a description agents see. The main agent can do that with memory_accounts, or the operator on the Memories page: remove this plain source, then connect the project from its Fold Community account.`
    : "";
  return new FoldSourcesError(
    "source_access_denied",
    `This agent tried to ${attempted} the Fold Source ${name} (${source.id}), which a project it is not part of also uses, so nothing was changed. The operator can, on a project's Fold Sources page, or the main agent can, with fold_sources id=${source.id}.${repository}`,
  );
}
