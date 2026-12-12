/**
 * Pure repo-name extraction and matching for harness memory nudge R2 (`rules.ts`, `observer.ts`):
 * - reads searched repository names from a `context_search` tool call's `rawInput` (`repos`, plus `fold:<slug>` in
 *   `sources`), across Claude Code (`rawInput.repos`), Codex (`rawInput.arguments.repos`) and Antigravity
 *   (`rawInput.repos` and lazy `rawInput.Arguments.repos`),
 * - reads touched repository names from an execute tool call's command (`gh -R`/`--repo`, `gh api repos/...`,
 *   `gh repo clone`, GitHub URLs on `gh`, `git -C <dir>`, `cd`/`Push-Location`/`Set-Location <dir> && git ...`,
 *   `git clone <url>`, and explicit worktree/`repos/<repo>` path markers),
 * - normalises names through `parseRepoQuery` (`search/sources/repos.ts`) so R2 matches `#1265` and `context_search`,
 * - excludes `*-arc` record repos and `private-repo` (matching `coders-repo-memory/repo-check.md`).
 *
 * Pure: no filesystem I/O, no `git` subprocess, no clock. Arbitrary directory basenames and task-only `wt-*` folders
 * are skipped rather than guessed or probed on disk so false nudges stay near zero.
 */

import { parseRepoQuery } from "../../search/sources/repos.js";

type Fields = Record<string, unknown>;

function isFields(value: unknown): value is Fields {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Lowercase canonical form of a repository name for matching against searched repos. */
export type NormalizedRepo = {
  /** `owner/repo` (or `group/sub/repo`), lowercase, when an owner was given. */
  full?: string;
  /** Bare repository name (final segment), lowercase. */
  bare: string;
};

/** Identity-only `owner/repo` record used to resolve bare repository names unambiguously. */
export type KnownRepo = {
  /** Lowercase `owner/repo` (or `group/sub/repo`). */
  full: string;
  /** Lowercase bare repository name (final segment). */
  bare: string;
  /** Case-preserved, strictly validated `owner/repo` safe to place in a system notice. */
  display: string;
};

/** Read-only view of unambiguous `bare -> owner/repo` knowledge and known-ambiguous bare names. */
export type KnownRepoLookup = {
  resolve(bare: string): KnownRepo | undefined;
  isAmbiguous(bare: string): boolean;
};

/** Maximum distinct bare repo names tracked in one session's identity-only `KnownRepoIndex`. */
export const MAX_TRACKED_KNOWN_REPOS = 128;

/** A repository touched by a git/gh command, carrying a validated display name for the R2 reminder. */
export type TouchedRepo = NormalizedRepo & {
  /** Case-preserved, strictly validated repo name (`owner/repo` or `repo`) safe to place in a system notice. */
  display: string;
};

const EMPTY_TOUCHED: readonly TouchedRepo[] = [];

/** Cap command scanning length so huge PR/commit bodies never add parsing cost. */
export const MAX_COMMAND_SCAN_CHARS = 2_048;

/** Fast pre-check so non-git/gh shell titles pay one regex test and zero allocations. */
const HAS_GIT_OR_GH = /(?:^|[\s;&|(`'"/=])(?:git|gh)(?=\s)/i;

/** Strict ASCII characters permitted in a validated repository segment (matches `repository-facts.ts`). */
const SAFE_REPO_SEGMENT = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;
const SAFE_REPO_DISPLAY = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}(?:\/[A-Za-z0-9][A-Za-z0-9._-]{0,99}){0,3}$/;
const GH_API_REPOS_PATH = /^\/?repos\/([A-Za-z0-9][A-Za-z0-9._-]*\/[A-Za-z0-9][A-Za-z0-9._-]*)(?:\/|\?|$)/;
const GITHUB_URL_REPO =
  /^https?:\/\/(?:www\.)?github\.com\/([A-Za-z0-9][A-Za-z0-9._-]*\/[A-Za-z0-9][A-Za-z0-9._-]*)(?:\/|\.git|\?|$)/i;
const ENV_ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/;
const PS_VAR_NAME = /^\$[A-Za-z_][A-Za-z0-9_]*$/;
const PS_VAR_ASSIGN = /^\$[A-Za-z_][A-Za-z0-9_]*=$/;
const WINDOWS_DRIVE_PATH = /^[A-Za-z]:[\\/]/;

/** Characters that a backslash escapes outside quotes (everything else keeps `\` for Windows paths). */
const BASH_ESCAPE_NEXT = new Set([" ", "\t", "\r", "\n", "'", '"', ";", "&", "|", "<", ">", "(", ")", "$", "`", "\\"]);
const DOUBLE_QUOTE_ESCAPE_NEXT = new Set(['"', "\\", "$", "`", "\n"]);

/** Shell/PowerShell directory-change commands whose target directory applies to a chained `git` call. */
const CD_COMMANDS: ReadonlySet<string> = new Set(["cd", "chdir", "pushd", "push-location", "set-location", "sl"]);

/** Non-repo or legacy alias directory names skipped even under `repos/<name>` or worktree markers. */
const NON_REPO_BASENAMES: ReadonlySet<string> = new Set([
  ".",
  "..",
  "~",
  "tmp",
  "var",
  "etc",
  "usr",
  "opt",
  "home",
  "root",
  "src",
  "lib",
  "dist",
  "build",
  "out",
  "node_modules",
  "runtime",
  "ui",
  "packages",
  "docs",
  "scripts",
  "test",
  "tests",
  "work",
  "workspace",
  "workspaces",
  "worktrees",
  ".worktrees",
  ".git",
  "repos",
  "git",
  "agents",
  "1p",
]);

/** Git global flags before the subcommand that consume a separate following argument. */
const GIT_GLOBAL_VALUE_FLAGS: ReadonlySet<string> = new Set([
  "-c",
  "--exec-path",
  "--namespace",
  "--config-env",
  "--super-prefix",
]);

/** `git clone` flags that consume a separate following argument. */
const GIT_CLONE_VALUE_FLAGS: ReadonlySet<string> = new Set([
  "-b",
  "--branch",
  "--depth",
  "-o",
  "--origin",
  "--reference",
  "--reference-if-able",
  "-j",
  "--jobs",
  "--filter",
  "-c",
  "--config",
  "--separate-git-dir",
  "--template",
  "--upload-pack",
  "-u",
]);

function lastSegment(full: string): string {
  const slash = full.lastIndexOf("/");
  return slash >= 0 ? full.slice(slash + 1) : full;
}

/** Strips a leading `host/` segment containing a dot (e.g. `github.com/owner/repo` -> `owner/repo`). */
function stripLeadingHost(full: string): string {
  const segments = full.split("/");
  if (segments.length >= 3 && segments[0].includes(".")) {
    return segments.slice(1).join("/");
  }
  return full;
}

/** Stable map key for deduplicating `NormalizedRepo` entries. */
export function repoKey(repo: NormalizedRepo): string {
  return repo.full ?? repo.bare;
}

/**
 * Record/plan repositories excluded from R2 nudges (matching `coders-repo-memory/repo-check.md`):
 * `*-arc` record repos (`arc-arc`, `ops-arc`, `local-arc`, ...) and `private-repo`.
 */
export function isExcludedRecordRepo(repo: Pick<NormalizedRepo, "bare">): boolean {
  return repo.bare.endsWith("-arc") || repo.bare === "private-repo";
}

/** Normalise a repository name or `fold:<slug>` reference the same way `context_search` and `#1265` do. */
export function normalizeSearchedRepo(raw: string): NormalizedRepo | null {
  const trimmed = raw.trim();
  if (!trimmed) {
    return null;
  }
  if (/^fold:/i.test(trimmed)) {
    const slug = trimmed.slice(5).trim().replace(/\/+$/, "");
    if (!slug || slug.includes("/") || slug.includes("..") || !SAFE_REPO_SEGMENT.test(slug)) {
      return null;
    }
    return { bare: slug.toLowerCase() };
  }
  const parsed = parseRepoQuery(trimmed);
  if (!parsed) {
    return null;
  }
  if (parsed.kind === "full") {
    const full = stripLeadingHost(parsed.full);
    return { full, bare: lastSegment(full) };
  }
  return { bare: parsed.repo };
}

/**
 * Normalises a full `owner/repo` string (or git/GitHub URL) into an identity-only `KnownRepo` with a validated,
 * case-preserved `display` name. Bare names, `fold:<slug>`, excluded record repos, and invalid strings return `null`.
 */
export function normalizeKnownRepo(raw: string): KnownRepo | null {
  const trimmed = raw.trim();
  if (
    !trimmed ||
    /^fold:/i.test(trimmed) ||
    trimmed.startsWith("-") ||
    trimmed.includes("$") ||
    trimmed.includes("`") ||
    isLocalPathLike(trimmed)
  ) {
    return null;
  }
  const ghUrl = GITHUB_URL_REPO.exec(trimmed);
  if (ghUrl) {
    const fullDisplay = ghUrl[1].replace(/\.git$/i, "");
    const lower = fullDisplay.toLowerCase();
    const bare = lastSegment(lower);
    if (isExcludedRecordRepo({ bare })) {
      return null;
    }
    const touched = makeTouchedRepo(fullDisplay, { full: lower, bare });
    return touched?.full ? { full: touched.full, bare: touched.bare, display: touched.display } : null;
  }
  const parsed = parseRepoQuery(trimmed);
  if (!parsed || parsed.kind !== "full") {
    return null;
  }
  const full = stripLeadingHost(parsed.full);
  const bare = lastSegment(full);
  if (isExcludedRecordRepo({ bare })) {
    return null;
  }
  const display = preserveCaseFull(trimmed, full);
  const touched = makeTouchedRepo(display, { full, bare });
  return touched?.full ? { full: touched.full, bare: touched.bare, display: touched.display } : null;
}

/**
 * Bounded, identity-only map from bare repo names to unambiguous `owner/repo` identities.
 * Never marks a repository as searched; survives compaction so post-compaction bare paths still name `owner/repo`.
 * If two distinct owners share a bare name, that bare name is marked ambiguous (even at capacity) and stays unresolved.
 */
export class KnownRepoIndex implements KnownRepoLookup {
  private readonly byBare = new Map<string, KnownRepo | "ambiguous">();

  constructor(private readonly maxEntries = MAX_TRACKED_KNOWN_REPOS) {}

  add(repo: KnownRepo): void {
    if (isExcludedRecordRepo(repo)) {
      return;
    }
    const existing = this.byBare.get(repo.bare);
    if (existing === undefined) {
      if (this.byBare.size >= this.maxEntries) {
        return;
      }
      this.byBare.set(repo.bare, repo);
      return;
    }
    if (existing === "ambiguous") {
      return;
    }
    if (existing.full === repo.full) {
      // Upgrade an all-lowercase display name when canonical mixed casing arrives for the same owner/repo.
      if (existing.display === existing.full && repo.display !== repo.full) {
        this.byBare.set(repo.bare, repo);
      }
      return;
    }
    this.byBare.set(repo.bare, "ambiguous");
  }

  addRaw(raw: string): void {
    const parsed = normalizeKnownRepo(raw);
    if (parsed) {
      this.add(parsed);
    }
  }

  addManyRaw(raws: readonly string[]): void {
    for (const raw of raws) {
      if (typeof raw === "string") {
        this.addRaw(raw);
      }
    }
  }

  resolve(bare: string): KnownRepo | undefined {
    const entry = this.byBare.get(bare.toLowerCase());
    return entry && entry !== "ambiguous" ? entry : undefined;
  }

  isAmbiguous(bare: string): boolean {
    return this.byBare.get(bare.toLowerCase()) === "ambiguous";
  }

  get size(): number {
    return this.byBare.size;
  }
}

/** Resolves a bare `NormalizedRepo` to its unambiguous `owner/repo` when known; leaves explicit or ambiguous entries as-is. */
export function resolveNormalizedRepo(repo: NormalizedRepo, known?: KnownRepoLookup): NormalizedRepo {
  if (repo.full || !known) {
    return repo;
  }
  const resolved = known.resolve(repo.bare);
  return resolved ? { full: resolved.full, bare: resolved.bare } : repo;
}

/** Resolves a bare `TouchedRepo` to its unambiguous `owner/repo` (and canonical display) when known. */
export function resolveTouchedRepo(repo: TouchedRepo, known?: KnownRepoLookup): TouchedRepo {
  if (repo.full || !known) {
    return repo;
  }
  const resolved = known.resolve(repo.bare);
  return resolved ? { full: resolved.full, bare: resolved.bare, display: resolved.display } : repo;
}

/**
 * Whether `touched` is already covered by `searched`, normalising unambiguous bare names to `owner/repo` on both sides:
 * - when both sides have (or resolve to) an owner (`full`), require exact `owner/repo` match,
 * - when both sides stay bare, match by lowercase bare name,
 * - when one side is bare and the other has an owner, match only when the bare name is not known-ambiguous.
 */
export function repoMatchesSearched(
  touched: NormalizedRepo,
  searched: Iterable<NormalizedRepo>,
  known?: KnownRepoLookup,
): boolean {
  const normTouched = resolveNormalizedRepo(touched, known);
  for (const rawEntry of searched) {
    const entry = resolveNormalizedRepo(rawEntry, known);
    if (normTouched.full && entry.full) {
      if (entry.full === normTouched.full) {
        return true;
      }
      continue;
    }
    if (!normTouched.full && !entry.full) {
      if (entry.bare === normTouched.bare) {
        return true;
      }
      continue;
    }
    if (entry.bare === normTouched.bare && !known?.isAmbiguous(normTouched.bare)) {
      return true;
    }
  }
  return false;
}

function parseRawInputObject(raw: unknown): Fields | undefined {
  if (isFields(raw)) {
    return raw;
  }
  if (typeof raw !== "string") {
    return undefined;
  }
  const trimmed = raw.trim();
  if (!trimmed.startsWith("{")) {
    return undefined;
  }
  try {
    const parsed: unknown = JSON.parse(trimmed);
    return isFields(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

function searchPayloadContainers(update: Fields): Fields[] {
  const input = parseRawInputObject(update.rawInput);
  if (!input) {
    return [];
  }
  const containers: Fields[] = [input];
  if (isFields(input.arguments)) {
    containers.push(input.arguments);
  }
  if (isFields(input.Arguments)) {
    containers.push(input.Arguments);
  }
  return containers;
}

/**
 * Whether a `context_search` call actually performed a search (rather than listing `named_sources` or `read`ing a
 * single hit), used to decide whether post-compaction R2 may consult `#1265`'s `SessionEntry.searchedRepos`.
 */
export function isActualMemorySearchAction(update: Fields): boolean {
  for (const container of searchPayloadContainers(update)) {
    const action = container.action;
    if (action === "named_sources" || action === "read") {
      return false;
    }
  }
  return true;
}

/**
 * Extracts searched repositories from a `context_search` ACP update's `rawInput`.
 * Supports Claude Code (`rawInput.repos`), Codex (`rawInput.arguments.repos`) and Antigravity
 * (`rawInput.repos` and lazy `rawInput.Arguments.repos`), plus `fold:<slug>` entries in `sources`.
 */
export function extractSearchedReposFromSearchCall(update: Fields): NormalizedRepo[] {
  const containers = searchPayloadContainers(update);
  if (containers.length === 0) {
    return [];
  }
  const out: NormalizedRepo[] = [];
  const seen = new Set<string>();
  const add = (raw: unknown, foldOnly = false) => {
    if (typeof raw !== "string") {
      return;
    }
    if (foldOnly && !/^fold:/i.test(raw.trim())) {
      return;
    }
    const norm = normalizeSearchedRepo(raw);
    if (!norm) {
      return;
    }
    const key = repoKey(norm);
    if (!seen.has(key)) {
      seen.add(key);
      out.push(norm);
    }
  };
  for (const container of containers) {
    if (Array.isArray(container.repos)) {
      for (const entry of container.repos) {
        add(entry, false);
      }
    }
    if (Array.isArray(container.sources)) {
      for (const entry of container.sources) {
        add(entry, true);
      }
    }
  }
  return out;
}

/**
 * Extracts identity-only `owner/repo` entries from a `context_search` ACP update's `rawInput` (`repos` only),
 * preserving canonical casing for later bare-path resolution without marking anything searched by itself.
 */
export function extractKnownReposFromSearchCall(update: Fields): KnownRepo[] {
  const containers = searchPayloadContainers(update);
  if (containers.length === 0) {
    return [];
  }
  const out: KnownRepo[] = [];
  const seen = new Set<string>();
  for (const container of containers) {
    if (!Array.isArray(container.repos)) {
      continue;
    }
    for (const entry of container.repos) {
      if (typeof entry !== "string") {
        continue;
      }
      const known = normalizeKnownRepo(entry);
      if (known && !seen.has(known.full)) {
        seen.add(known.full);
        out.push(known);
      }
    }
  }
  return out;
}

function makeTouchedRepo(display: string, parsed: NormalizedRepo): TouchedRepo | null {
  const cleaned = display.trim().replace(/\.git$/i, "");
  if (!cleaned || cleaned.length > 120 || cleaned.includes("..") || !SAFE_REPO_DISPLAY.test(cleaned)) {
    return null;
  }
  return { ...parsed, display: cleaned };
}

function preserveCaseFull(raw: string, normalizedFull: string): string {
  // Preserve original casing from `owner/repo` when the input had no URL wrapper; strip URL/host prefix otherwise.
  let text = raw.trim().replace(/\.git$/i, "");
  const atIdx = text.lastIndexOf("@");
  if (atIdx > 0 && !text.slice(atIdx + 1).includes(":") && !text.slice(atIdx + 1).includes("/")) {
    text = text.slice(0, atIdx);
  }
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(text)) {
    try {
      text = new URL(text).pathname
        .replace(/^\/+/, "")
        .replace(/\/+$/, "")
        .replace(/\.git$/i, "");
    } catch {
      return normalizedFull;
    }
  } else {
    const colon = text.indexOf(":");
    if (colon > 0 && !text.slice(0, colon).includes("/")) {
      text = text
        .slice(colon + 1)
        .replace(/^\/+/, "")
        .replace(/\/+$/, "")
        .replace(/\.git$/i, "");
    }
  }
  text = stripLeadingHost(text);
  return text.toLowerCase() === normalizedFull ? text : normalizedFull;
}

function isLocalPathLike(raw: string): boolean {
  return raw.startsWith("/") || raw.startsWith("~") || raw.startsWith(".") || WINDOWS_DRIVE_PATH.test(raw);
}

function extractRepoFromSpec(raw: string): TouchedRepo | null {
  const trimmed = raw.trim();
  if (
    !trimmed ||
    trimmed.startsWith("-") ||
    trimmed.includes("$") ||
    trimmed.includes("`") ||
    isLocalPathLike(trimmed)
  ) {
    return null;
  }
  // GitHub web URL such as https://github.com/owner/repo/pull/123
  const ghUrl = GITHUB_URL_REPO.exec(trimmed);
  if (ghUrl) {
    const fullDisplay = ghUrl[1].replace(/\.git$/i, "");
    const lower = fullDisplay.toLowerCase();
    return makeTouchedRepo(fullDisplay, { full: lower, bare: lastSegment(lower) });
  }
  const parsed = parseRepoQuery(trimmed);
  if (!parsed) {
    return null;
  }
  if (parsed.kind === "full") {
    const full = stripLeadingHost(parsed.full);
    const display = preserveCaseFull(trimmed, full);
    return makeTouchedRepo(display, { full, bare: lastSegment(full) });
  }
  const bareDisplay = trimmed.replace(/\.git$/i, "").split("@")[0] ?? parsed.repo;
  return makeTouchedRepo(bareDisplay, { bare: parsed.repo });
}

/**
 * Extracts a repository name from a filesystem path passed to `git -C` or `cd`/`Push-Location ... && git`, using
 * explicit path conventions only (zero filesystem I/O, zero `git` spawns, no arbitrary basename guessing):
 * 1. Worktree layouts: `<repo>/.worktrees/...`, `<repo>/.git/worktrees/...`, `<repo>/worktrees/...`,
 *    `<repo>-worktrees/...`, `<repo>-wt/...`.
 * 2. Known clone root: `.../repos/<repo>(/...)` (excluding `/tmp`, `/var/tmp`, `NON_REPO_BASENAMES`, and `wt-*`).
 */
export function extractRepoFromPath(rawPath: string): TouchedRepo | null {
  const trimmed = rawPath.trim();
  if (
    !trimmed ||
    trimmed.startsWith("-") ||
    trimmed.includes("$") ||
    trimmed.includes("`") ||
    trimmed.includes("*") ||
    trimmed.includes("?")
  ) {
    return null;
  }
  const normalized = trimmed.replace(/\\/g, "/").replace(/\/+$/, "");
  if (!normalized || normalized === "." || normalized === ".." || normalized === "~") {
    return null;
  }
  const parts = normalized.split("/").filter(Boolean);
  if (parts.length === 0) {
    return null;
  }

  // Pass 1: explicit worktree directory markers.
  for (let i = 0; i < parts.length; i += 1) {
    const seg = parts[i];
    if (seg === ".worktrees" && i > 0) {
      return toBareTouched(parts[i - 1]);
    }
    if (seg === "worktrees" && i > 0) {
      const parent = parts[i - 1] === ".git" && i > 1 ? parts[i - 2] : parts[i - 1];
      return toBareTouched(parent);
    }
    if (seg.endsWith("-worktrees") && seg.length > "-worktrees".length) {
      return toBareTouched(seg.slice(0, -"-worktrees".length));
    }
    if (seg.endsWith("-wt") && seg.length > "-wt".length) {
      return toBareTouched(seg.slice(0, -"-wt".length));
    }
  }

  // Skip scratch paths under `/tmp/...` and `/var/tmp/...` when no explicit worktree marker was present.
  if (
    normalized === "/tmp" ||
    normalized.startsWith("/tmp/") ||
    normalized === "/var/tmp" ||
    normalized.startsWith("/var/tmp/")
  ) {
    return null;
  }

  // Pass 2: explicit `.../repos/<repo>` clone directory (still filtered by `NON_REPO_BASENAMES` and `wt-*`).
  for (let i = 0; i < parts.length - 1; i += 1) {
    if (parts[i].toLowerCase() === "repos") {
      return toBareTouched(parts[i + 1]);
    }
  }

  return null;
}

function toBareTouched(segment: string): TouchedRepo | null {
  const cleaned = segment.replace(/\.git$/i, "");
  const lower = cleaned.toLowerCase();
  if (
    !cleaned ||
    cleaned.includes("..") ||
    !SAFE_REPO_SEGMENT.test(cleaned) ||
    NON_REPO_BASENAMES.has(lower) ||
    lower.startsWith("wt-")
  ) {
    return null;
  }
  return makeTouchedRepo(cleaned, { bare: lower });
}

/**
 * Splits a shell/PowerShell command line into segments on unquoted `;`, `&&`, `||`, `|`, `\n` and tokenizes each
 * segment. Preserves Windows path backslashes (`repos\Acme.Orders.Coop`) and skips unquoted heredoc body lines (`<<EOF`).
 */
function splitShellSegments(command: string): string[][] {
  const segments: string[][] = [];
  let tokens: string[] = [];
  let current = "";
  let inToken = false;
  let quote: "'" | '"' | null = null;
  const pendingHeredocs: string[] = [];

  const pushToken = () => {
    if (inToken) {
      tokens.push(current);
      current = "";
      inToken = false;
    }
  };
  const pushSegment = () => {
    pushToken();
    if (tokens.length > 0) {
      segments.push(tokens);
      tokens = [];
    }
  };

  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i];
    if (quote) {
      if (quote === '"' && ch === "\\" && i + 1 < command.length && DOUBLE_QUOTE_ESCAPE_NEXT.has(command[i + 1])) {
        current += command[i + 1];
        i += 1;
        continue;
      }
      if (ch === quote) {
        quote = null;
        continue;
      }
      current += ch;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      inToken = true;
      continue;
    }
    if (ch === "\\" && i + 1 < command.length && BASH_ESCAPE_NEXT.has(command[i + 1])) {
      current += command[i + 1];
      inToken = true;
      i += 1;
      continue;
    }
    // Unquoted heredoc operator `<<` or `<<-` (not here-string `<<<`): record delimiter and skip its body after `\n`.
    if (ch === "<" && command[i + 1] === "<" && command[i + 2] !== "<") {
      pushToken();
      let j = i + 2;
      if (command[j] === "-") {
        j += 1;
      }
      while (j < command.length && (command[j] === " " || command[j] === "\t")) {
        j += 1;
      }
      let delim = "";
      let dQuote: "'" | '"' | null = null;
      while (j < command.length) {
        const dch = command[j];
        if (dQuote) {
          if (dch === dQuote) {
            dQuote = null;
          } else {
            delim += dch;
          }
          j += 1;
          continue;
        }
        if (dch === "'" || dch === '"') {
          dQuote = dch;
          j += 1;
          continue;
        }
        if (dch === "\\" && j + 1 < command.length) {
          delim += command[j + 1];
          j += 2;
          continue;
        }
        if (dch === " " || dch === "\t" || dch === "\r" || dch === "\n" || dch === ";" || dch === "&" || dch === "|") {
          break;
        }
        delim += dch;
        j += 1;
      }
      if (delim) {
        pendingHeredocs.push(delim);
      }
      i = j - 1;
      continue;
    }
    if (ch === "\n") {
      pushSegment();
      while (pendingHeredocs.length > 0 && i + 1 < command.length) {
        const delim = pendingHeredocs.shift()!;
        let lineStart = i + 1;
        while (lineStart < command.length) {
          let lineEnd = command.indexOf("\n", lineStart);
          if (lineEnd < 0) {
            lineEnd = command.length;
          }
          const line = command.slice(lineStart, lineEnd).replace(/\r$/, "").replace(/^\t+/, "");
          i = lineEnd;
          if (line === delim) {
            break;
          }
          lineStart = lineEnd + 1;
        }
      }
      continue;
    }
    if (ch === ";" || ch === ")") {
      pushSegment();
      continue;
    }
    if (ch === "&" && command[i + 1] === "&") {
      pushSegment();
      i += 1;
      continue;
    }
    if (ch === "|") {
      pushSegment();
      if (command[i + 1] === "|") {
        i += 1;
      }
      continue;
    }
    if (ch === " " || ch === "\t" || ch === "\r") {
      pushToken();
      continue;
    }
    current += ch;
    inToken = true;
  }
  pushSegment();
  return segments;
}

function unwrapCommandToken(tok: string): string {
  if (tok.startsWith("$(")) {
    return tok.slice(2);
  }
  if (tok.startsWith("(")) {
    return tok.slice(1);
  }
  return tok;
}

function commandIndex(tokens: readonly string[]): number {
  let i = 0;
  while (i < tokens.length) {
    const tok = tokens[i];
    if (ENV_ASSIGNMENT.test(tok) || PS_VAR_ASSIGN.test(tok)) {
      i += 1;
      continue;
    }
    if (PS_VAR_NAME.test(tok) && tokens[i + 1] === "=") {
      i += 2;
      continue;
    }
    if (tok === "(" || tok === "$(") {
      i += 1;
      continue;
    }
    const base = lastSegment(unwrapCommandToken(tok)).toLowerCase();
    if (base === "env" || base === "command" || base === "builtin" || base === "nice" || base === "sudo") {
      i += 1;
      while (i < tokens.length && tokens[i].startsWith("-")) {
        i += 1;
      }
      continue;
    }
    if (base === "timeout") {
      i += 1;
      while (i < tokens.length && tokens[i].startsWith("-")) {
        i += 1;
      }
      // Skip duration operand of `timeout <seconds> <cmd>`.
      if (i < tokens.length) {
        i += 1;
      }
      continue;
    }
    break;
  }
  return i;
}

/**
 * Extracts repositories touched by `git` or `gh` invocations in a shell/PowerShell command line.
 * Returns a shared empty array with zero allocations when the command invokes neither `git` nor `gh`.
 */
export function extractTouchedReposFromCommand(command: string): readonly TouchedRepo[] {
  const slice = command.length > MAX_COMMAND_SCAN_CHARS ? command.slice(0, MAX_COMMAND_SCAN_CHARS) : command;
  if (!slice || !HAS_GIT_OR_GH.test(slice)) {
    return EMPTY_TOUCHED;
  }
  const segments = splitShellSegments(slice);
  const found: TouchedRepo[] = [];
  const seen = new Set<string>();
  const record = (repo: TouchedRepo | null) => {
    if (!repo || isExcludedRecordRepo(repo)) {
      return;
    }
    const key = repoKey(repo);
    if (!seen.has(key)) {
      seen.add(key);
      found.push(repo);
    }
  };

  let currentCdDir: string | undefined;

  for (const tokens of segments) {
    const start = commandIndex(tokens);
    if (start >= tokens.length) {
      continue;
    }
    const cmd = lastSegment(unwrapCommandToken(tokens[start])).toLowerCase();

    if (CD_COMMANDS.has(cmd)) {
      currentCdDir = undefined;
      for (let i = start + 1; i < tokens.length; i += 1) {
        const arg = tokens[i];
        if (arg === "--") {
          currentCdDir = tokens[i + 1];
          break;
        }
        if (arg.startsWith("-")) {
          continue;
        }
        currentCdDir = arg;
        break;
      }
      continue;
    }

    if (cmd === "git") {
      let explicitDir = false;
      let subcommand: string | undefined;
      let subIndex = -1;
      for (let i = start + 1; i < tokens.length; i += 1) {
        const arg = tokens[i];
        if (arg === "-C" && i + 1 < tokens.length) {
          explicitDir = true;
          record(extractRepoFromPath(tokens[i + 1]));
          i += 1;
          continue;
        }
        if (arg.startsWith("-C") && arg.length > 2) {
          explicitDir = true;
          record(extractRepoFromPath(arg.slice(2)));
          continue;
        }
        if ((arg === "--git-dir" || arg === "--work-tree") && i + 1 < tokens.length) {
          explicitDir = true;
          record(extractRepoFromPath(tokens[i + 1]));
          i += 1;
          continue;
        }
        if (arg.startsWith("--git-dir=")) {
          explicitDir = true;
          record(extractRepoFromPath(arg.slice("--git-dir=".length)));
          continue;
        }
        if (arg.startsWith("--work-tree=")) {
          explicitDir = true;
          record(extractRepoFromPath(arg.slice("--work-tree=".length)));
          continue;
        }
        if (GIT_GLOBAL_VALUE_FLAGS.has(arg)) {
          i += 1;
          continue;
        }
        if (arg.startsWith("-")) {
          continue;
        }
        subcommand = arg;
        subIndex = i;
        break;
      }
      if (subcommand === "clone" && subIndex >= 0) {
        for (let i = subIndex + 1; i < tokens.length; i += 1) {
          const arg = tokens[i];
          if (GIT_CLONE_VALUE_FLAGS.has(arg)) {
            i += 1;
            continue;
          }
          if (arg.startsWith("-")) {
            continue;
          }
          record(extractRepoFromSpec(arg));
          break;
        }
      } else if (!explicitDir && currentCdDir) {
        record(extractRepoFromPath(currentCdDir));
      }
      continue;
    }

    if (cmd === "gh") {
      let subcommand: string | undefined;
      let subsubcommand: string | undefined;
      let consumedCloneTarget = false;
      for (let i = start + 1; i < tokens.length; i += 1) {
        const arg = tokens[i];
        if ((arg === "-R" || arg === "--repo") && i + 1 < tokens.length) {
          record(extractRepoFromSpec(tokens[i + 1]));
          i += 1;
          continue;
        }
        if (arg.startsWith("--repo=")) {
          record(extractRepoFromSpec(arg.slice("--repo=".length)));
          continue;
        }
        if (arg.startsWith("-R") && arg.length > 2 && arg[2] !== "-") {
          record(extractRepoFromSpec(arg.slice(2)));
          continue;
        }
        if (!subcommand && !arg.startsWith("-")) {
          subcommand = arg.toLowerCase();
          continue;
        }
        if (subcommand === "repo" && !subsubcommand && !arg.startsWith("-")) {
          subsubcommand = arg.toLowerCase();
          continue;
        }
        if (subcommand === "repo" && subsubcommand === "clone" && !consumedCloneTarget && !arg.startsWith("-")) {
          consumedCloneTarget = true;
          record(extractRepoFromSpec(arg));
          continue;
        }
        if (subcommand === "api" && !arg.startsWith("-")) {
          const apiMatch = GH_API_REPOS_PATH.exec(arg);
          if (apiMatch) {
            record(extractRepoFromSpec(apiMatch[1]));
            continue;
          }
        }
        if (GITHUB_URL_REPO.test(arg)) {
          record(extractRepoFromSpec(arg));
        }
      }
    }
  }

  return found.length > 0 ? found : EMPTY_TOUCHED;
}

function commandFromRawInput(raw: unknown): string | undefined {
  if (isFields(raw)) {
    if (typeof raw.command === "string") {
      return raw.command;
    }
    if (typeof raw.CommandLine === "string") {
      return raw.CommandLine;
    }
    return undefined;
  }
  if (typeof raw === "string") {
    const head = raw.length > MAX_COMMAND_SCAN_CHARS + 256 ? raw.slice(0, MAX_COMMAND_SCAN_CHARS + 256) : raw;
    if (HAS_GIT_OR_GH.test(head)) {
      const parsed = parseRawInputObject(raw);
      if (parsed) {
        if (typeof parsed.command === "string") {
          return parsed.command;
        }
        if (typeof parsed.CommandLine === "string") {
          return parsed.CommandLine;
        }
      }
    }
  }
  return undefined;
}

/**
 * Extracts touched repositories from an ACP `tool_call` or `tool_call_update` update.
 * Inspects execute titles first and falls back to `rawInput.command` / `rawInput.CommandLine`
 * (Claude Code titles Bash calls `"Terminal"` and passes the command in `rawInput.command`).
 */
export function extractTouchedReposFromUpdate(update: Fields): readonly TouchedRepo[] {
  const kind = update.kind;
  if (kind !== undefined && kind !== "execute") {
    return EMPTY_TOUCHED;
  }
  const title = typeof update.title === "string" ? update.title : undefined;
  if (update.sessionUpdate === "tool_call_update" && kind !== "execute" && update.rawInput === undefined) {
    return EMPTY_TOUCHED;
  }
  const fromTitle = title && kind === "execute" ? extractTouchedReposFromCommand(title) : EMPTY_TOUCHED;
  const rawCommand = commandFromRawInput(update.rawInput);
  if (!rawCommand || rawCommand === title) {
    return fromTitle;
  }
  const fromInput = extractTouchedReposFromCommand(rawCommand);
  if (fromTitle.length === 0) {
    return fromInput;
  }
  if (fromInput.length === 0) {
    return fromTitle;
  }
  const seen = new Set(fromTitle.map(repoKey));
  const merged = [...fromTitle];
  for (const repo of fromInput) {
    const key = repoKey(repo);
    if (!seen.has(key)) {
      seen.add(key);
      merged.push(repo);
    }
  }
  return merged;
}
