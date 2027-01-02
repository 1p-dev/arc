/**
 * Repository matching and per-repo / timeout status lines for `context_search`.
 *
 * A caller passes `repos: ["arc", "1p-dev/arc", "https://github.com/1p-dev/arc.git",
 * "owner/repo@branch"]` to search repository memory spaces in addition to its
 * normal automatic sources. Matching runs ONLY over repository spaces the caller
 * can already reach under its own policy, so a space outside the caller's project
 * never widens reach and never leaks as "ambiguous". Pure: the caller supplies
 * the reachable candidates.
 */

import { repositoryName, type RepositoryFacts } from "../../memory-providers/repository-facts.js";
import { labelledName } from "../../memory-space-registry/space-label.js";
import type { TimedOutSource } from "./types.js";

export type ParsedRepoQuery =
  | { kind: "bare"; repo: string; branch?: string }
  | { kind: "full"; full: string; branch?: string };

export type RepoMatchCandidate = {
  sourceId: string;
  ref: string;
  repository: RepositoryFacts;
};

export type RepoMatchResult =
  | { status: "matched"; query: string; sourceId: string; ref: string; repository: RepositoryFacts }
  | { status: "none"; query: string }
  | { status: "ambiguous"; query: string; candidates: readonly RepoMatchCandidate[] };

const SCHEME_URL = /^[a-z][a-z0-9+.-]*:\/\//i;
const SCP_SSH = /^[^@\s/]+@[^:\s/]+:(.+)$/;

/** Strip git URL syntax (https/http/ssh/git or SCP-style `git@host:path`), `.git` suffix, and optional `@branch`. */
export function parseRepoQuery(raw: string): ParsedRepoQuery | null {
  const trimmed = raw.trim();
  if (!trimmed) {
    return null;
  }

  let body = trimmed;
  let branch: string | undefined;

  // Extract a path from git URLs before splitting `@branch`, because SSH URLs
  // carry `git@host:...` ahead of the repository path.
  if (SCHEME_URL.test(body)) {
    const at = splitTrailingBranch(body);
    body = at.head;
    branch = at.branch;
    try {
      const parsed = new URL(body);
      body = parsed.pathname.replace(/^\/+/, "");
    } catch {
      return null;
    }
  } else {
    const scp = SCP_SSH.exec(body);
    if (scp) {
      const at = splitTrailingBranch(scp[1]);
      body = at.head;
      branch = at.branch;
    } else {
      const at = splitTrailingBranch(body);
      body = at.head;
      branch = at.branch;
    }
  }

  body = body
    .replace(/^\/+/, "")
    .replace(/\/+$/, "")
    .replace(/\.git$/i, "")
    .replace(/\/+$/, "");
  if (!body) {
    return null;
  }
  const normalized = body.toLowerCase();
  if (normalized.includes("/")) {
    const segments = normalized.split("/");
    if (segments.some((segment) => !segment)) {
      return null;
    }
    return { kind: "full", full: normalized, ...(branch ? { branch } : {}) };
  }
  return { kind: "bare", repo: normalized, ...(branch ? { branch } : {}) };
}

function splitTrailingBranch(text: string): { head: string; branch?: string } {
  const at = text.lastIndexOf("@");
  // Ignore `@` in userinfo of `ssh://git@host/owner/repo` (where `/` follows `@`).
  if (at <= 0) {
    return { head: text };
  }
  const tail = text.slice(at + 1).trim();
  const head = text.slice(0, at);
  // A branch selector never contains `:` (which belongs to `git@host:path`) and
  // in a scheme URL sits after the host's first `/`.
  if (!tail || tail.includes(":") || (SCHEME_URL.test(text) && !head.slice(head.indexOf("://") + 3).includes("/"))) {
    return { head: text };
  }
  return { head, branch: tail.toLowerCase() };
}

/** Exact case-insensitive match from caller-supplied repo names to reachable repository spaces. */
export function matchRepositorySpaces(
  queries: readonly string[],
  reachable: readonly RepoMatchCandidate[],
): RepoMatchResult[] {
  const results: RepoMatchResult[] = [];
  const seen = new Set<string>();
  for (const raw of queries) {
    if (typeof raw !== "string") {
      continue;
    }
    const query = raw.trim();
    if (!query) {
      continue;
    }
    const dedupeKey = query.toLowerCase();
    if (seen.has(dedupeKey)) {
      continue;
    }
    seen.add(dedupeKey);

    const parsed = parseRepoQuery(query);
    if (!parsed) {
      results.push({ status: "none", query });
      continue;
    }

    const matches = reachable.filter((candidate) => {
      const repoMatches =
        parsed.kind === "full"
          ? repositoryName(candidate.repository).toLowerCase() === parsed.full
          : candidate.repository.repo.toLowerCase() === parsed.repo;
      if (!repoMatches) {
        return false;
      }
      if (parsed.branch !== undefined) {
        return candidate.repository.branch?.toLowerCase() === parsed.branch;
      }
      return true;
    });

    if (matches.length === 0) {
      results.push({ status: "none", query });
    } else if (matches.length === 1) {
      results.push({ status: "matched", query, ...matches[0] });
    } else {
      results.push({ status: "ambiguous", query, candidates: matches });
    }
  }
  return results;
}

/** `owner/repo@branch` when branch is known, else `owner/repo`. */
export function formatRepoTarget(repo: RepositoryFacts): string {
  return repo.branch ? `${repositoryName(repo)}@${repo.branch}` : repositoryName(repo);
}

export type RepoSearchCounts = {
  shown: number;
  candidates?: number;
};

/**
 * Top-of-answer status lines for named repositories and any timed-out source
 * (Frank, 11 Dec 2026: never buried in the footer). Returns an empty list when
 * the call named no `repos` and nothing timed out, keeping existing outputs
 * byte-for-byte unchanged.
 */
export function buildSearchStatusLines(params: {
  repoMatches?: readonly RepoMatchResult[];
  timedOutSources?: readonly TimedOutSource[];
  ranSourceIds: ReadonlySet<string>;
  failedReasons?: ReadonlyMap<string, string>;
  countsBySourceId?: ReadonlyMap<string, RepoSearchCounts>;
  spaceLabels?: ReadonlyMap<string, string>;
}): string[] {
  const lines: string[] = [];
  const timedOutById = new Map((params.timedOutSources ?? []).map((entry) => [entry.sourceId, entry]));
  const coveredTimeoutIds = new Set<string>();

  if (params.repoMatches && params.repoMatches.length > 0) {
    lines.push("Repos:");
    for (const match of params.repoMatches) {
      if (match.status === "none") {
        lines.push(`- ${match.query}: no memory space for this repository`);
        continue;
      }
      if (match.status === "ambiguous") {
        const list = match.candidates.map((c) => `${formatRepoTarget(c.repository)} (${c.ref})`).join(", ");
        lines.push(`- ${match.query}: ambiguous -- candidates: ${list}`);
        continue;
      }
      const target = formatRepoTarget(match.repository);
      const timeout = timedOutById.get(match.sourceId);
      if (timeout) {
        coveredTimeoutIds.add(match.sourceId);
        const detail = timeout.reason === "timeout" ? `${timeout.deadlineMs}ms` : "backend at capacity";
        const count = params.countsBySourceId?.get(match.sourceId);
        lines.push(
          timeout.partialAngle
            ? `- ${match.query} (${target}): searched (${formatRepoHits(count)}), partial -- one query angle did not finish (${detail})`
            : `- ${match.query} (${target}): timed out (${detail}), not searched -- search again with repos: [${JSON.stringify(match.query)}]`,
        );
        continue;
      }
      if (params.ranSourceIds.has(match.sourceId)) {
        const count = params.countsBySourceId?.get(match.sourceId);
        lines.push(`- ${match.query} (${target}): searched (${formatRepoHits(count)})`);
        continue;
      }
      const reason = params.failedReasons?.get(match.sourceId)?.trim();
      lines.push(
        reason
          ? `- ${match.query} (${target}): not searched (${reason})`
          : `- ${match.query} (${target}): not searched`,
      );
    }
  }

  for (const timeout of params.timedOutSources ?? []) {
    if (coveredTimeoutIds.has(timeout.sourceId)) {
      continue;
    }
    const label = labelledName(timeout.shownAs, params.spaceLabels);
    if (timeout.reason === "partial") {
      lines.push(
        `Partial (${label}): only all-words matches returned because the wider search timed out; try fewer or rarer words if needed.`,
      );
      continue;
    }
    const detail = timeout.reason === "timeout" ? `${timeout.deadlineMs}ms` : "backend at capacity";
    lines.push(
      timeout.partialAngle
        ? `Partial (${label}): one query angle did not finish (${detail}) -- search again if needed.`
        : `Timed out (not searched): ${label} (${detail}) -- search again.`,
    );
  }

  return lines;
}

function formatRepoHits(count: RepoSearchCounts | undefined): string {
  if (!count) {
    return "0 hits";
  }
  if (count.shown > 0) {
    return `${count.shown} ${count.shown === 1 ? "hit" : "hits"}`;
  }
  if (count.candidates !== undefined && count.candidates > 0) {
    return `0 kept, ${count.candidates} ${count.candidates === 1 ? "candidate" : "candidates"}`;
  }
  return "0 hits";
}
