/**
 * Pure helpers for tracking repository memory spaces searched in a session and
 * appending Arc's authoritative `Repos searched:` line to coder reports
 * (plan `coders-repo-memory`, step 2 / T-1212-repo-search-report-line).
 *
 * Store I/O lives in `searched-repos-record.runtime.ts` so pure callers and
 * unit tests pull in no database or gateway modules.
 */

import type { SessionEntry } from "../config/sessions/types.js";
import { isAcpSessionKey } from "../routing/session-key.js";

export const REPOS_SEARCHED_LINE_PREFIX = "Repos searched: ";

/** Cap displayed entries on the footer line so pathological lists cannot crowd out a report. */
const MAX_DISPLAYED_REPOS = 50;

const TRUNCATED_FOR_FOOTER_MARKER = "\n… [truncated to fit report footer]";

/** Skills whose presence marks an ordinary agent session as a coder for report footers. */
const CODER_REPORT_SKILLS: ReadonlySet<string> = new Set(["coding-best-practices", "arc-coding"]);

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

/** One-line footer saying which repository memory spaces answered in this session, or `none`. */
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

/**
 * Whether a report to this session's lead should carry the `Repos searched:` line.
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

/** Append `\n\nRepos searched: ...` to a report body. */
export function appendReposSearchedLine(message: string, repos: readonly string[] | undefined): string {
  const body = message.trimEnd();
  const line = formatReposSearchedLine(repos);
  return body ? `${body}\n\n${line}` : line;
}

/** Truncate `text` to at most `maxBytes` UTF-8 bytes without splitting a surrogate pair or code point. */
function truncateUtf8Bytes(text: string, maxBytes: number): string {
  if (maxBytes <= 0) {
    return "";
  }
  if (Buffer.byteLength(text, "utf8") <= maxBytes) {
    return text;
  }
  let bytes = 0;
  let end = 0;
  for (let index = 0; index < text.length; ) {
    const codePoint = text.codePointAt(index)!;
    const step = codePoint > 0xffff ? 2 : 1;
    const charBytes = codePoint <= 0x7f ? 1 : codePoint <= 0x7ff ? 2 : codePoint <= 0xffff ? 3 : 4;
    if (bytes + charBytes > maxBytes) {
      break;
    }
    bytes += charBytes;
    index += step;
    end = index;
  }
  return text.slice(0, end);
}

/**
 * Append the `Repos searched:` line without ever pushing an otherwise valid
 * message over `limitBytes`. If `message` itself already exceeds `limitBytes`,
 * returns `message` untouched so the caller's normal size refusal fires.
 */
export function appendReposSearchedLineWithinLimit(
  message: string,
  repos: readonly string[] | undefined,
  limitBytes: number,
): string {
  if (Buffer.byteLength(message, "utf8") > limitBytes) {
    return message;
  }
  const appended = appendReposSearchedLine(message, repos);
  if (Buffer.byteLength(appended, "utf8") <= limitBytes) {
    return appended;
  }
  const footer = `\n\n${formatReposSearchedLine(repos)}`;
  const overheadBytes = Buffer.byteLength(`${TRUNCATED_FOR_FOOTER_MARKER}${footer}`, "utf8");
  const bodyBudget = Math.max(0, limitBytes - overheadBytes);
  const trimmedBody = truncateUtf8Bytes(message.trimEnd(), bodyBudget).trimEnd();
  if (!trimmedBody) {
    return truncateUtf8Bytes(formatReposSearchedLine(repos), limitBytes);
  }
  return `${trimmedBody}${TRUNCATED_FOR_FOOTER_MARKER}${footer}`;
}

const REPOS_SEARCHED_FOOTER_RE = /\n\nRepos searched: [^\n]+$/;

/** Strip a trailing Arc-appended `Repos searched:` footer for post idempotency comparison. */
export function stripReposSearchedFooter(text: string): string {
  return text.replace(REPOS_SEARCHED_FOOTER_RE, "");
}
