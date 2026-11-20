/**
 * The git repository a Fold Community project indexes, as its server lists it
 * (`remote_owner`, `remote_repo`, `remote_branch` on Fold's ProjectResponse):
 * what makes the project a repository space (private-repo/1p/plans/
 * memory-space-providers/sections/10-one-registry-of-memory-spaces.md, "Three
 * kinds"). Imports only git's branch rules, so the listing, the registry's
 * store and its restore read the same facts the same way.
 *
 * A Fold server is outside the process, and these words reach an agent's save
 * guide, which tells it where to push. So each part is read strictly, ASCII
 * alone, in the shapes GitHub and GitLab give them: an owner (a GitLab group
 * path may hold `/`), a repository name and a branch. An owner or a name that
 * fails is no repository at all; a branch that fails is unsaid (null), and the
 * guide says to push to the branch Fold indexes.
 *
 * A branch is a name git takes as one (`infra/git-branch-name.ts`), and never
 * a full ref: a server that names `refs/tags/v9.9.9` or `HEAD` as the branch
 * would otherwise have an agent push a tag to the remote, and a `v*` tag in a
 * repository like this one is a release. Every place the facts enter reads
 * them through here (a server's listing, a backup restore, and the registry's
 * own rows, which a reconnect may keep from an earlier build), so a branch an
 * older build stored reads as unsaid too.
 */

import { isGitBranchName } from "../infra/git-branch-name.js";

export type RepositoryFacts = {
  owner: string;
  repo: string;
  /** The branch Fold indexes; null when the server did not say one this reads. */
  branch: string | null;
};

const OWNER = /^[A-Za-z0-9][A-Za-z0-9._-]*(?:\/[A-Za-z0-9][A-Za-z0-9._-]*)*$/;
const REPO = /^[A-Za-z0-9._-]+$/;
const BRANCH = /^[A-Za-z0-9][A-Za-z0-9._/-]*$/;

function part(value: unknown, shape: RegExp, max: number): string | null {
  if (typeof value !== "string") {
    return null;
  }
  const text = value.trim();
  if (!text || text.length > max || !shape.test(text) || text.includes("..")) {
    return null;
  }
  return text;
}

function branchOf(value: unknown): string | null {
  const branch = part(value, BRANCH, 200);
  // `refs/heads/x` given as a branch is refused with the rest: the save line names a branch, and the skill writes the `refs/heads/` itself.
  // path-comparison-allow: a git ref name's prefix, not a filesystem path.
  if (!branch || branch.startsWith("refs/") || !isGitBranchName(branch)) {
    return null;
  }
  return branch;
}

/** The repository facts in this record, by Fold's names (`remote_owner`, ...) or the registry's own (`owner`, ...), or null. */
export function readRepositoryFacts(value: unknown): RepositoryFacts | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return null;
  }
  const raw = value as Record<string, unknown>;
  const owner = part(raw.remote_owner ?? raw.owner, OWNER, 200);
  const repo = part(raw.remote_repo ?? raw.repo, REPO, 100);
  if (!owner || !repo) {
    return null;
  }
  return { owner, repo, branch: branchOf(raw.remote_branch ?? raw.branch) };
}

/** `owner/repo`, as people and git hosts write it. */
export function repositoryName(facts: Pick<RepositoryFacts, "owner" | "repo">): string {
  return `${facts.owner}/${facts.repo}`;
}
