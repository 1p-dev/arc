/**
 * Pure helpers for tracking repository memory spaces searched in a session and
 * appending Arc's authoritative `[Arc] Repos searched:` line to coder reports
 * (plan `coders-repo-memory`, step 2 / T-1212-repo-search-report-line).
 *
 * Store I/O lives in `searched-repos-record.runtime.ts` so pure callers and
 * unit tests pull in no database or gateway modules.
 */

import type { SessionEntry } from "../config/sessions/types.js";
import { isAcpSessionKey } from "../routing/session-key.js";

export const REPOS_SEARCHED_LINE_PREFIX = "[Arc] Repos searched: ";

/** Cap displayed entries on the footer line so pathological lists cannot crowd out a report. */
const MAX_DISPLAYED_REPOS = 50;

/** Skills whose presence marks an ordinary agent session as a coder for report footers. */
const CODER_REPORT_SKILLS: ReadonlySet<string> = new Set(["coding-best-practices", "arc-coding"]);

/** Matches any sender-written line trying to mimic Arc's footer, with or without `[Arc]`. */
const FORGED_REPOS_SEARCHED_LINE_RE = /^([ \t]*)(?:\[Arc\][ \t]*)?Repos searched:/gim;

/** Matches the `[Arc] Repos searched:` mark anywhere in the body (e.g. bold or blockquote). */
const FORGED_ARC_REPOS_SEARCHED_INLINE_RE = /\[Arc\][ \t]*Repos searched:/gi;

const REPOS_SEARCHED_FOOTER_RE = /(?:^|\n\n)\[Arc\] Repos searched: [^\n]+$/;

/**
 * Merge newly answered repository labels into a session's stored list.
 * Deduplicates case-insensitively, sorts deterministically, and returns `null`
 * when nothing changed so callers can skip redundant writes.
 */
export function mergeSearchedRepos(
  existing: readonly string[] | undefined,
  additions: readonly string[],
): string[] | null {
  const byKey = new Map<string, string>();
  for (const raw of existing ?? []) {
    const label = raw.trim();
    if (label) {
      const key = label.toLowerCase();
      if (!byKey.has(key)) {
        byKey.set(key, label);
      }
    }
  }
  let added = false;
  for (const raw of additions) {
    const label = raw.trim();
    if (!label) {
      continue;
    }
    const key = label.toLowerCase();
    if (!byKey.has(key)) {
      byKey.set(key, label);
      added = true;
    }
  }
  if (!added) {
    return null;
  }
  return [...byKey.values()].toSorted((left, right) => left.localeCompare(right));
}

/** One-line Arc-marked footer saying which repository memory spaces answered in this session, or `none`. */
export function formatReposSearchedLine(repos: readonly string[] | undefined): string {
  const cleaned = (repos ?? []).map((entry) => entry.trim()).filter(Boolean);
  if (cleaned.length === 0) {
    return `${REPOS_SEARCHED_LINE_PREFIX}none`;
  }
  if (cleaned.length <= MAX_DISPLAYED_REPOS) {
    return `${REPOS_SEARCHED_LINE_PREFIX}${cleaned.join(", ")}`;
  }
  const shown = cleaned.slice(0, MAX_DISPLAYED_REPOS);
  return `${REPOS_SEARCHED_LINE_PREFIX}${shown.join(", ")} (+${cleaned.length - shown.length} more)`;
}

/** UTF-8 byte cost of the `\n\n[Arc] Repos searched: ...` footer appended to a report. */
export function reposSearchedFooterBytes(repos: readonly string[] | undefined): number {
  return Buffer.byteLength(`\n\n${formatReposSearchedLine(repos)}`, "utf8");
}

/**
 * Neutralize any sender-written line resembling `Repos searched:` or any
 * inline `[Arc] Repos searched:` mark (such as bold or blockquoted) so only
 * Arc's own trailing line carries the `[Arc]` mark.
 */
export function neutralizeForgedReposSearchedLines(message: string): string {
  return message
    .replace(FORGED_REPOS_SEARCHED_LINE_RE, "$1Repos searched (sender's words):")
    .replace(FORGED_ARC_REPOS_SEARCHED_INLINE_RE, "Repos searched (sender's words):");
}

/**
 * Whether a report to this session's lead should carry the `[Arc] Repos searched:` line.
 * Applies to coding sessions (harness, `coding`/`harness` profile, or
 * `coding-best-practices` / `arc-coding` loaded) plus any session that actually
 * searched a repository space; non-coding workers that never touched a repo get no line.
 */
export function shouldAppendReposSearchedLine(params: {
  sessionKey: string;
  entry: Pick<SessionEntry, "loadedSkills" | "searchedRepos" | "acp"> | undefined;
  profileId?: string;
}): boolean {
  if (isAcpSessionKey(params.sessionKey) || Boolean(params.entry?.acp)) {
    return true;
  }
  if (params.profileId === "coding" || params.profileId === "harness") {
    return true;
  }
  if (params.entry?.loadedSkills?.some((skill) => CODER_REPORT_SKILLS.has(skill))) {
    return true;
  }
  if (Array.isArray(params.entry?.searchedRepos) && params.entry.searchedRepos.length > 0) {
    return true;
  }
  return false;
}

/** Neutralize any forged lines in `message` and append `\n\n[Arc] Repos searched: ...`. */
export function appendReposSearchedLine(message: string, repos: readonly string[] | undefined): string {
  const body = neutralizeForgedReposSearchedLines(message).trimEnd();
  const line = formatReposSearchedLine(repos);
  return body ? `${body}\n\n${line}` : line;
}

/** Strip a trailing Arc-appended `[Arc] Repos searched:` footer for post idempotency comparison. */
export function stripReposSearchedFooter(text: string): string {
  return text.replace(REPOS_SEARCHED_FOOTER_RE, "");
}
