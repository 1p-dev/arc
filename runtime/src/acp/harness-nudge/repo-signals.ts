/**
 * Pure repo-name extraction and matching for harness memory nudge R2 (`rules.ts`, `observer.ts`):
 * - reads searched repository names from a `context_search` tool call's `rawInput` (`repos`, plus `fold:<slug>` in
 *   `sources`), across Claude Code (`rawInput.repos`), Codex (`rawInput.arguments.repos`) and Antigravity
 *   (`rawInput.repos` and lazy `rawInput.Arguments.repos`),
 * - reads touched repository names from code-reading/changing shell commands (`git show`, `git grep`, `git diff`,
 *   `git log -p`/`-S`/`-G`/`-L`, mutating git ops, `gh pr diff`/`checkout`/`create`/`merge`, `gh repo clone`,
 *   `gh api repos/.../contents/...`, and `cat`/`Get-Content`/`head`/`tail`/`sed`/`awk`/`rg`/`grep` on explicit
 *   worktree/`repos/<repo>`/`git/<org>/<repo>`/`git/<repo>` paths) and ACP `read`/`edit`/`search` tool calls on clone/worktree paths,
 * - ignores metadata commands (`git fetch`, `ls-remote`, `ls-tree`, `branch`, `status`, `remote`, plain `git log`,
 *   `gh pr list`/`view`/`checks`/`status`, `gh issue`/`run`/`workflow`, non-content `gh api`),
 * - normalises names through `parseRepoQuery` (`search/sources/repos.ts`) so R2 matches `#1265` and `context_search`,
 * - excludes `*-arc` record repos.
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

/** Fast pre-check so non-repo shell titles pay one regex test and zero allocations. */
const HAS_REPO_COMMAND_SIGNAL =
  /(?:^|[\s;&|(`'"/=])(?:git|gh)(?:\.exe)?(?=\s)|(?:^|[\s;&|(`'"/=\\])(?:repos[\\/]|git(?:\/|\\{1,2})|[A-Za-z0-9._-]+-(?:worktrees|wt)(?:[\\/]|$)|\.?worktrees(?:[\\/]|$))/i;
/** Fast pre-check for stringified rawInput on file read/edit/search updates. */
const HAS_PATH_REPO_MARKER =
  /(?:^|[\s"'/=\\])(?:repos[\\/]|git(?:\/|\\{1,2})|[A-Za-z0-9._-]+-(?:worktrees|wt)(?:[\\/]|["'\s]|$)|\.?worktrees(?:[\\/]|["'\s]|$))/i;

/** Strict ASCII characters permitted in a validated repository segment (matches `repository-facts.ts`). */
const SAFE_REPO_SEGMENT = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;
const SAFE_REPO_DISPLAY = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}(?:\/[A-Za-z0-9][A-Za-z0-9._-]{0,99}){0,3}$/;
const GH_API_CODE_PATH =
  /^\/?repos\/([A-Za-z0-9][A-Za-z0-9._-]*\/[A-Za-z0-9][A-Za-z0-9._-]*)\/(?:contents|git\/blobs)(?:\/|\?|$)/i;
const GITHUB_URL_REPO =
  /^https?:\/\/(?:www\.)?github\.com\/([A-Za-z0-9][A-Za-z0-9._-]*\/[A-Za-z0-9][A-Za-z0-9._-]*)(?:\/|\.git|\?|$)/i;
const ENV_ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/;
const PS_VAR_NAME = /^\$[A-Za-z_][A-Za-z0-9_]*$/;
const PS_VAR_ASSIGN = /^\$[A-Za-z_][A-Za-z0-9_]*=$/;
const WINDOWS_DRIVE_PATH = /^[A-Za-z]:[\\/]/;
const EXCLUDED_NON_REPO_PATH_SEGMENTS = [
  "/.gemini/",
  "/.1p/workspaces/",
  "/.easy/workspaces/",
  "/.openclaw/workspaces/",
] as const;

/** Characters that a backslash escapes outside quotes (everything else keeps `\` for Windows paths). */
const BASH_ESCAPE_NEXT = new Set([" ", "\t", "\r", "\n", "'", '"', ";", "&", "|", "<", ">", "(", ")", "$", "`", "\\"]);
const DOUBLE_QUOTE_ESCAPE_NEXT = new Set(['"', "\\", "$", "`", "\n"]);

/** Shell/PowerShell directory-change commands whose target directory applies to a chained `git` or file-read call. */
const CD_COMMANDS: ReadonlySet<string> = new Set(["cd", "chdir", "pushd", "push-location", "set-location", "sl"]);

/** Git subcommands that read or modify repository file contents / working tree (metadata subcommands excluded). */
const GIT_CODE_SUBCOMMANDS: ReadonlySet<string> = new Set([
  "show",
  "grep",
  "diff",
  "difftool",
  "range-diff",
  "blame",
  "annotate",
  "cat-file",
  "add",
  "commit",
  "checkout",
  "switch",
  "restore",
  "merge",
  "rebase",
  "cherry-pick",
  "revert",
  "apply",
  "am",
  "stash",
  "reset",
  "rm",
  "mv",
  "pull",
  "clone",
  "format-patch",
  "bisect",
]);

/** `gh pr` subcommands that read or change repository code (listings/views/checks/status excluded). */
const GH_PR_CODE_SUBCOMMANDS: ReadonlySet<string> = new Set(["diff", "checkout", "create", "merge"]);

/** `gh` flags that consume a separate following value token (not a repo spec or subcommand). */
const GH_VALUE_FLAGS: ReadonlySet<string> = new Set([
  "-H",
  "--header",
  "--hostname",
  "-X",
  "--method",
  "-f",
  "--field",
  "-F",
  "--raw-field",
  "-q",
  "--jq",
  "-t",
  "--template",
  "--body",
  "--body-file",
  "--title",
  "--base",
  "--head",
]);

/** Shell/PowerShell commands that read file contents directly without taking a leading pattern operand. */
const DIRECT_FILE_READ_COMMANDS: ReadonlySet<string> = new Set([
  "cat",
  "head",
  "tail",
  "less",
  "more",
  "nl",
  "bat",
  "get-content",
  "gc",
  "type",
]);

/** Shell/PowerShell commands whose first positional operand is a pattern/script unless `-e`/`-f`/`-Pattern` is given. */
const PATTERN_FILE_READ_COMMANDS: ReadonlySet<string> = new Set([
  "rg",
  "grep",
  "egrep",
  "fgrep",
  "sed",
  "awk",
  "select-string",
  "sls",
]);

const DIRECT_READ_VALUE_FLAGS: ReadonlySet<string> = new Set([
  "-n",
  "--lines",
  "-c",
  "--bytes",
  "-totalcount",
  "-head",
  "-tail",
  "-first",
  "-last",
  "-encoding",
  "-delimiter",
  "-readcount",
]);

const PATTERN_READ_CASE_VALUE_FLAGS: ReadonlySet<string> = new Set([
  "-m",
  "--max-count",
  "-A",
  "-B",
  "-C",
  "--context",
  "--after-context",
  "--before-context",
  "-g",
  "--glob",
  "-t",
  "--type",
  "--type-not",
  "--max-depth",
  "-j",
  "--threads",
]);

const PATTERN_READ_LOWER_VALUE_FLAGS: ReadonlySet<string> = new Set(["-context", "-encoding", "-exclude", "-include"]);

const PATTERN_VALUE_FLAGS: ReadonlySet<string> = new Set(["-e", "--regexp", "-f", "--file", "-pattern"]);
const FILE_READ_PATH_VALUE_FLAGS: ReadonlySet<string> = new Set(["-path", "-literalpath"]);
const TOUCH_UPDATE_KINDS: ReadonlySet<unknown> = new Set(["execute", "read", "edit", "search"]);
const FILE_PATH_INPUT_KEYS = ["Path", "file_path", "path", "TargetFile", "SearchPath", "DirectoryPath"] as const;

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

/** Parent directories whose immediate children are agent or user homes rather than repositories. */
const NON_REPO_WORKTREE_CONTAINERS: ReadonlySet<string> = new Set(["agents", "home", "users"]);

/** Subdirectory names that identify the preceding segment under `.../git/<repo>/<subdir>` as the repository name. */
const IN_REPO_SUBDIRS: ReadonlySet<string> = new Set([
  "src",
  "lib",
  "dist",
  "build",
  "out",
  "runtime",
  "ui",
  "packages",
  "docs",
  "scripts",
  "test",
  "tests",
  "extensions",
  "deploy",
  "services",
  "platform-tests",
  "crates",
  "cmd",
  "pkg",
  "internal",
  "app",
  "apps",
  "web",
  "server",
  "client",
  "bin",
  "config",
  ".github",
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
 * Record/plan repositories excluded from R2 nudges:
 * `*-arc` record repos (`example-arc`, `example-ops-arc`, `local-arc`, ...).
 */
export function isExcludedRecordRepo(repo: Pick<NormalizedRepo, "bare">): boolean {
  return repo.bare.endsWith("-arc");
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
const NON_SEARCH_ACTIONS: ReadonlySet<string> = new Set([
  "named_sources",
  "read",
  "sources",
  "set_defaults",
  "add_defaults",
  "remove_defaults",
]);

export function isActualMemorySearchAction(update: Fields): boolean {
  for (const container of searchPayloadContainers(update)) {
    const action = container.action;
    if (typeof action === "string" && NON_SEARCH_ACTIONS.has(action)) {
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
  if (
    !cleaned ||
    cleaned.length > 120 ||
    cleaned.includes("..") ||
    !SAFE_REPO_DISPLAY.test(cleaned) ||
    parsed.bare.endsWith(".bundle")
  ) {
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
 * Extracts a repository name from a filesystem path passed to `git -C`, `cd`/`Push-Location`, file-reading shell
 * commands (`cat`/`grep`/`rg`/`sed`/etc.), or ACP `read`/`edit`/`search` tool calls, using explicit path conventions
 * only (zero filesystem I/O, zero `git` spawns, no arbitrary basename guessing):
 * 1. Worktree layouts: `<repo>/.worktrees/...`, `<repo>/.git/worktrees/...`, `<repo>/worktrees/...`,
 *    `<repo>-worktrees/...`, `<repo>-wt/...` (the two suffixes not under `/tmp` or `/var/tmp`, where a worktree is
 *    named for its task).
 * 2. Known clone roots: `.../repos/<repo>(/...)`, `.../git/<org>/<repo>(/...)`, and `.../git/<repo>(/...)`
 *    (excluding `/tmp`, `/var/tmp`, `NON_REPO_BASENAMES`, and `wt-*`).
 */
export function extractRepoFromPath(rawPath: string): TouchedRepo | null {
  const trimmed = rawPath.trim();
  if (
    !trimmed ||
    trimmed.startsWith("-") ||
    trimmed.includes("$") ||
    trimmed.includes("`") ||
    trimmed.includes("\n") ||
    trimmed.includes("\r")
  ) {
    return null;
  }
  const normalized = trimmed.replace(/\\/g, "/").replace(/\/+$/, "");
  if (!normalized || normalized === "." || normalized === ".." || normalized === "~") {
    return null;
  }
  const lowerNormalized = normalized.toLowerCase();
  if (EXCLUDED_NON_REPO_PATH_SEGMENTS.some((seg) => lowerNormalized.includes(seg))) {
    return null;
  }
  const parts = normalized.split("/").filter(Boolean);
  if (parts.length === 0 || /\s-/.test(parts[0])) {
    return null;
  }

  const inScratch = /^\/(?:var\/)?tmp(?:\/|$)/.test(normalized);

  // Pass 1: explicit worktree directory markers.
  for (let i = 0; i < parts.length; i += 1) {
    const seg = parts[i];
    if (seg === ".worktrees" && i > 0) {
      if (i > 1 && NON_REPO_WORKTREE_CONTAINERS.has(parts[i - 2].toLowerCase())) {
        return null;
      }
      return toBareTouched(parts[i - 1]);
    }
    if (seg === "worktrees" && i > 0) {
      if (parts[i - 1] === ".git" && i > 1) {
        return toBareTouched(parts[i - 2]);
      }
      if (i > 1 && NON_REPO_WORKTREE_CONTAINERS.has(parts[i - 2].toLowerCase())) {
        return null;
      }
      return toBareTouched(parts[i - 1]);
    }
    // A scratch worktree is named for its task (`/tmp/billing-wt`), so its suffix says nothing about the repository.
    if (inScratch) {
      continue;
    }
    if (seg.endsWith("-worktrees") && seg.length > "-worktrees".length) {
      return toBareTouched(seg.slice(0, -"-worktrees".length));
    }
    if (seg.endsWith("-wt") && seg.length > "-wt".length) {
      return toBareTouched(seg.slice(0, -"-wt".length));
    }
  }

  // Skip scratch paths under `/tmp/...` and `/var/tmp/...` when no explicit worktree marker was present.
  if (inScratch) {
    return null;
  }

  // Pass 2: explicit clone roots (`.../repos/<repo>`, `.../git/<org>/<repo>`, and `.../git/<repo>`), left-to-right so
  // an outer clone root wins over a nested `repos/` subdir inside a repo (still filtered by `NON_REPO_BASENAMES` and
  // `wt-*`).
  for (let i = 0; i < parts.length - 1; i += 1) {
    const seg = parts[i].toLowerCase();
    if (seg === "repos") {
      return toBareTouched(parts[i + 1]);
    }
    if (seg === "git") {
      const first = parts[i + 1];
      const firstLower = first.toLowerCase();
      if (!first || first.includes("..") || !SAFE_REPO_SEGMENT.test(first) || firstLower.startsWith("wt-")) {
        return null;
      }
      if (i + 2 < parts.length) {
        const second = parts[i + 2];
        const secondLower = second.toLowerCase();
        if (IN_REPO_SUBDIRS.has(secondLower)) {
          return toBareTouched(first);
        }
        return toBareTouched(second);
      }
      return toBareTouched(first);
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

type ShellSegment = {
  tokens: string[];
  /** True when this segment reads piped stdout from the preceding segment (`|`), not `||`/`&&`/`;`/`\n`. */
  piped: boolean;
};

/**
 * Splits a shell/PowerShell command line into segments on unquoted `;`, `&&`, `||`, `|`, `\n` and tokenizes each
 * segment. Preserves Windows path backslashes (`repos\Acme.Orders.Coop`) and skips unquoted heredoc body lines (`<<EOF`).
 */
function splitShellSegments(command: string): ShellSegment[] {
  const segments: ShellSegment[] = [];
  let tokens: string[] = [];
  let current = "";
  let inToken = false;
  let segmentPiped = false;
  let quote: "'" | '"' | null = null;
  const pendingHeredocs: string[] = [];

  const pushToken = () => {
    if (inToken) {
      tokens.push(current);
      current = "";
      inToken = false;
    }
  };
  const pushSegment = (nextPiped = false) => {
    pushToken();
    if (tokens.length > 0) {
      segments.push({ tokens, piped: segmentPiped });
      tokens = [];
    }
    segmentPiped = nextPiped;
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
      const isOr = command[i + 1] === "|";
      pushSegment(!isOr);
      if (isOr) {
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
  let out = tok;
  while (out.startsWith("$(") || out.startsWith("(")) {
    out = out.startsWith("$(") ? out.slice(2) : out.slice(1);
  }
  return out;
}

function isGitLogCodeRead(argsAfter: readonly string[]): boolean {
  for (const arg of argsAfter) {
    if (arg === "--") {
      break;
    }
    if (
      arg === "-p" ||
      arg === "-u" ||
      arg === "--patch" ||
      arg === "--patch-with-raw" ||
      arg === "--patch-with-stat" ||
      arg === "--cc" ||
      arg === "-S" ||
      arg === "-G" ||
      arg === "-L" ||
      arg.startsWith("-S") ||
      arg.startsWith("-G") ||
      arg.startsWith("-L") ||
      arg === "--pickaxe-all" ||
      arg === "--pickaxe-regex"
    ) {
      return true;
    }
  }
  return false;
}

function isGitCodeTouchSubcommand(subcommand: string | undefined, argsAfter: readonly string[]): boolean {
  if (!subcommand) {
    return false;
  }
  const sub = subcommand.toLowerCase();
  if (GIT_CODE_SUBCOMMANDS.has(sub)) {
    return true;
  }
  if (sub === "log") {
    return isGitLogCodeRead(argsAfter);
  }
  if (sub === "worktree") {
    return argsAfter[0]?.toLowerCase() === "add";
  }
  if (sub === "push") {
    return !argsAfter.some((arg) => arg === "--delete" || arg === "-d" || arg.startsWith(":"));
  }
  return false;
}

function isRelativeFilePath(arg: string): boolean {
  return !arg.startsWith("/") && !arg.startsWith("~") && !WINDOWS_DRIVE_PATH.test(arg);
}

function isRedirectionOperator(tok: string): boolean {
  return /^(?:\d*>>?|\d*<&|\d*>&|&>>?)$/.test(tok);
}

/** Leading shell control keywords that can immediately precede a command within a semicolon-split segment. */
const SHELL_LEAD_KEYWORDS: ReadonlySet<string> = new Set(["if", "elif", "then", "else", "do", "!"]);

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
    if (tok === "(" || tok === "$(" || SHELL_LEAD_KEYWORDS.has(tok.toLowerCase())) {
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
 * Extracts repositories whose code is read or changed by `git`, `gh`, or file-reading shell/PowerShell invocations.
 * Metadata-only `git` (`fetch`, `ls-remote`, `ls-tree`, `branch`, `status`, `remote`, plain `log`) and `gh`
 * (`pr list`/`view`/`checks`/`status`, `issue`, `run`, non-content `api`) commands are ignored.
 * Returns a shared empty array with zero allocations when the command has no repo command or path marker.
 */
export function extractTouchedReposFromCommand(
  command: string,
  options?: { initialCwd?: string },
): readonly TouchedRepo[] {
  const slice = command.length > MAX_COMMAND_SCAN_CHARS ? command.slice(0, MAX_COMMAND_SCAN_CHARS) : command;
  const initialCwd = options?.initialCwd?.trim() || undefined;
  const hasCwdSignal = initialCwd !== undefined && HAS_PATH_REPO_MARKER.test(initialCwd);
  if (!slice || (!HAS_REPO_COMMAND_SIGNAL.test(slice) && !hasCwdSignal)) {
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

  let currentCdDir: string | undefined = hasCwdSignal ? initialCwd : undefined;

  for (const { tokens, piped } of segments) {
    const start = commandIndex(tokens);
    if (start >= tokens.length) {
      continue;
    }
    const rawCmd = lastSegment(unwrapCommandToken(tokens[start])).toLowerCase();
    const cmd = rawCmd.endsWith(".exe") ? rawCmd.slice(0, -4) : rawCmd;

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
      const explicitDirs: string[] = [];
      let subcommand: string | undefined;
      let subIndex = -1;
      for (let i = start + 1; i < tokens.length; i += 1) {
        const arg = tokens[i];
        if (arg === "-C" && i + 1 < tokens.length) {
          explicitDirs.push(tokens[i + 1]);
          i += 1;
          continue;
        }
        if (arg.startsWith("-C") && arg.length > 2) {
          explicitDirs.push(arg.slice(2));
          continue;
        }
        if ((arg === "--git-dir" || arg === "--work-tree") && i + 1 < tokens.length) {
          explicitDirs.push(tokens[i + 1]);
          i += 1;
          continue;
        }
        if (arg.startsWith("--git-dir=")) {
          explicitDirs.push(arg.slice("--git-dir=".length));
          continue;
        }
        if (arg.startsWith("--work-tree=")) {
          explicitDirs.push(arg.slice("--work-tree=".length));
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
      const argsAfter = subIndex >= 0 ? tokens.slice(subIndex + 1) : [];
      if (!isGitCodeTouchSubcommand(subcommand, argsAfter)) {
        continue;
      }
      if (subcommand?.toLowerCase() === "clone" && subIndex >= 0) {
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
      } else if (explicitDirs.length > 0) {
        for (const dir of explicitDirs) {
          record(extractRepoFromPath(dir));
        }
      } else if (currentCdDir) {
        record(extractRepoFromPath(currentCdDir));
      }
      continue;
    }

    if (cmd === "gh") {
      let subcommand: string | undefined;
      let subsubcommand: string | undefined;
      let consumedCloneTarget = false;
      const ghCandidates: Array<TouchedRepo | null> = [];
      const ghApiCodeCandidates: Array<TouchedRepo | null> = [];
      for (let i = start + 1; i < tokens.length; i += 1) {
        const arg = tokens[i];
        if ((arg === "-R" || arg === "--repo") && i + 1 < tokens.length) {
          ghCandidates.push(extractRepoFromSpec(tokens[i + 1]));
          i += 1;
          continue;
        }
        if (arg.startsWith("--repo=")) {
          ghCandidates.push(extractRepoFromSpec(arg.slice("--repo=".length)));
          continue;
        }
        if (arg.startsWith("-R") && arg.length > 2 && arg[2] !== "-") {
          ghCandidates.push(extractRepoFromSpec(arg.slice(2)));
          continue;
        }
        if (GH_VALUE_FLAGS.has(arg) && i + 1 < tokens.length) {
          i += 1;
          continue;
        }
        if (!subcommand && !arg.startsWith("-")) {
          subcommand = arg.toLowerCase();
          continue;
        }
        if ((subcommand === "repo" || subcommand === "pr") && !subsubcommand && !arg.startsWith("-")) {
          subsubcommand = arg.toLowerCase();
          continue;
        }
        if (subcommand === "repo" && subsubcommand === "clone" && !consumedCloneTarget && !arg.startsWith("-")) {
          consumedCloneTarget = true;
          ghCandidates.push(extractRepoFromSpec(arg));
          continue;
        }
        if (subcommand === "api" && !arg.startsWith("-")) {
          const apiMatch = GH_API_CODE_PATH.exec(arg);
          if (apiMatch) {
            ghApiCodeCandidates.push(extractRepoFromSpec(apiMatch[1]));
            continue;
          }
        }
        if (GITHUB_URL_REPO.test(arg)) {
          ghCandidates.push(extractRepoFromSpec(arg));
        }
      }
      if (
        (subcommand === "pr" && subsubcommand && GH_PR_CODE_SUBCOMMANDS.has(subsubcommand)) ||
        (subcommand === "repo" && subsubcommand === "clone")
      ) {
        for (const candidate of ghCandidates) {
          record(candidate);
        }
      } else if (subcommand === "api") {
        for (const candidate of ghApiCodeCandidates) {
          record(candidate);
        }
      }
      continue;
    }

    const isDirectRead = DIRECT_FILE_READ_COMMANDS.has(cmd);
    const isPatternRead = !isDirectRead && PATTERN_FILE_READ_COMMANDS.has(cmd);
    if (isDirectRead || isPatternRead) {
      let hasPattern = !isPatternRead;
      let afterDoubleDash = false;
      let sawPathArg = false;
      let matchedExplicitPath = false;
      let sawRelativePath = false;
      let sawRecursiveFlag = false;
      for (let i = start + 1; i < tokens.length; i += 1) {
        const arg = tokens[i];
        if (!afterDoubleDash && isRedirectionOperator(arg)) {
          i += 1;
          continue;
        }
        if (!afterDoubleDash && arg === "--") {
          afterDoubleDash = true;
          continue;
        }
        if (!afterDoubleDash && arg.startsWith("-")) {
          const lowerFlag = arg.toLowerCase();
          if (
            (cmd === "grep" || cmd === "egrep" || cmd === "fgrep") &&
            (lowerFlag === "--recursive" || lowerFlag === "--dereference-recursive" || /^-[A-Za-z]*[rR]/.test(arg))
          ) {
            sawRecursiveFlag = true;
          }
          if (FILE_READ_PATH_VALUE_FLAGS.has(lowerFlag) && i + 1 < tokens.length) {
            const pathVal = tokens[i + 1];
            sawPathArg = true;
            const repo = extractRepoFromPath(pathVal);
            if (repo) {
              matchedExplicitPath = true;
              record(repo);
            } else if (isRelativeFilePath(pathVal)) {
              sawRelativePath = true;
            }
            i += 1;
            continue;
          }
          if (isPatternRead && PATTERN_VALUE_FLAGS.has(lowerFlag) && i + 1 < tokens.length) {
            hasPattern = true;
            i += 1;
            continue;
          }
          if (
            isPatternRead &&
            (lowerFlag.startsWith("-e") ||
              lowerFlag.startsWith("--regexp=") ||
              lowerFlag.startsWith("-f") ||
              lowerFlag.startsWith("--file=") ||
              lowerFlag.startsWith("-pattern:"))
          ) {
            hasPattern = true;
            continue;
          }
          if (isDirectRead && DIRECT_READ_VALUE_FLAGS.has(lowerFlag) && i + 1 < tokens.length) {
            i += 1;
            continue;
          }
          if (
            isPatternRead &&
            (PATTERN_READ_CASE_VALUE_FLAGS.has(arg) || PATTERN_READ_LOWER_VALUE_FLAGS.has(lowerFlag)) &&
            i + 1 < tokens.length
          ) {
            i += 1;
            continue;
          }
          continue;
        }
        if (!hasPattern) {
          hasPattern = true;
          continue;
        }
        sawPathArg = true;
        const repo = extractRepoFromPath(arg);
        if (repo) {
          matchedExplicitPath = true;
          record(repo);
        } else if (isRelativeFilePath(arg)) {
          sawRelativePath = true;
        }
      }
      const searchesImplicitCwd = !piped && !sawPathArg && hasPattern && (cmd === "rg" || sawRecursiveFlag);
      if (((sawPathArg && !matchedExplicitPath && sawRelativePath) || searchesImplicitCwd) && currentCdDir) {
        record(extractRepoFromPath(currentCdDir));
      }
    }
  }

  return found.length > 0 ? found : EMPTY_TOUCHED;
}

function workdirFromRawInput(raw: unknown): string | undefined {
  if (isFields(raw)) {
    if (typeof raw.workdir === "string" && raw.workdir.trim()) {
      return raw.workdir;
    }
    if (typeof raw.cwd === "string" && raw.cwd.trim()) {
      return raw.cwd;
    }
    return undefined;
  }
  if (typeof raw === "string") {
    const head = raw.length > MAX_COMMAND_SCAN_CHARS + 256 ? raw.slice(0, MAX_COMMAND_SCAN_CHARS + 256) : raw;
    if (HAS_PATH_REPO_MARKER.test(head)) {
      const parsed = parseRawInputObject(raw);
      if (parsed) {
        if (typeof parsed.workdir === "string" && parsed.workdir.trim()) {
          return parsed.workdir;
        }
        if (typeof parsed.cwd === "string" && parsed.cwd.trim()) {
          return parsed.cwd;
        }
      }
    }
  }
  return undefined;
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
    if (HAS_REPO_COMMAND_SIGNAL.test(head)) {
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

function filePathFromTitle(title: string): string | undefined {
  const trimmed = title.trim();
  if (!trimmed) {
    return undefined;
  }
  for (const prefix of ["File ", "Read ", "Edit ", "Write ", "View "]) {
    if (trimmed.startsWith(prefix)) {
      const rest = trimmed.slice(prefix.length).trim();
      return rest.includes("/") || rest.includes("\\") ? rest : undefined;
    }
  }
  if (!trimmed.includes(" ") && (trimmed.includes("/") || trimmed.includes("\\"))) {
    return trimmed;
  }
  return undefined;
}

function filePathsFromRawInput(raw: unknown): string[] {
  const paths: string[] = [];
  const collectFromObject = (obj: Fields) => {
    for (const key of FILE_PATH_INPUT_KEYS) {
      const val = obj[key];
      if (typeof val === "string" && val.trim()) {
        paths.push(val);
      }
    }
  };
  if (isFields(raw)) {
    collectFromObject(raw);
    return paths;
  }
  if (typeof raw === "string") {
    const head = raw.length > MAX_COMMAND_SCAN_CHARS + 256 ? raw.slice(0, MAX_COMMAND_SCAN_CHARS + 256) : raw;
    if (HAS_PATH_REPO_MARKER.test(head)) {
      const parsed = parseRawInputObject(raw);
      if (parsed) {
        collectFromObject(parsed);
      }
    }
  }
  return paths;
}

function extractTouchedReposFromFileUpdate(update: Fields, includeTitle: boolean): readonly TouchedRepo[] {
  const candidates = filePathsFromRawInput(update.rawInput);
  if (Array.isArray(update.locations)) {
    for (const loc of update.locations) {
      if (isFields(loc) && typeof loc.path === "string" && loc.path.trim()) {
        candidates.push(loc.path);
      }
    }
  }
  if (includeTitle && typeof update.title === "string") {
    const fromTitle = filePathFromTitle(update.title);
    if (fromTitle) {
      candidates.push(fromTitle);
    }
  }
  if (candidates.length === 0) {
    return EMPTY_TOUCHED;
  }
  const found: TouchedRepo[] = [];
  const seen = new Set<string>();
  for (const candidate of candidates) {
    const repo = extractRepoFromPath(candidate);
    if (!repo || isExcludedRecordRepo(repo)) {
      continue;
    }
    const key = repoKey(repo);
    if (!seen.has(key)) {
      seen.add(key);
      found.push(repo);
    }
  }
  return found.length > 0 ? found : EMPTY_TOUCHED;
}

function mergeTouchedRepos(first: readonly TouchedRepo[], second: readonly TouchedRepo[]): readonly TouchedRepo[] {
  if (first.length === 0) {
    return second;
  }
  if (second.length === 0) {
    return first;
  }
  const seen = new Set(first.map(repoKey));
  const merged = [...first];
  for (const repo of second) {
    const key = repoKey(repo);
    if (!seen.has(key)) {
      seen.add(key);
      merged.push(repo);
    }
  }
  return merged;
}

/**
 * Extracts touched repositories from an ACP `tool_call` or `tool_call_update` update.
 * - For `execute` updates: inspects command titles and `rawInput.command` / `rawInput.CommandLine`.
 * - For `read` / `edit` / `search` updates: inspects `rawInput` file path fields, ACP `locations`, and `"File ..."` titles.
 */
export function extractTouchedReposFromUpdate(update: Fields): readonly TouchedRepo[] {
  const kind = update.kind;
  if (kind !== undefined && !TOUCH_UPDATE_KINDS.has(kind)) {
    return EMPTY_TOUCHED;
  }
  const hasPayload = update.rawInput !== undefined || Array.isArray(update.locations);
  if (update.sessionUpdate === "tool_call_update" && !TOUCH_UPDATE_KINDS.has(kind) && !hasPayload) {
    return EMPTY_TOUCHED;
  }
  if (kind === "read" || kind === "edit" || kind === "search") {
    return extractTouchedReposFromFileUpdate(update, true);
  }
  const title = typeof update.title === "string" ? update.title : undefined;
  const rawWorkdir = workdirFromRawInput(update.rawInput);
  const cmdOpts = rawWorkdir ? { initialCwd: rawWorkdir } : undefined;
  const fromTitle = title && kind === "execute" ? extractTouchedReposFromCommand(title, cmdOpts) : EMPTY_TOUCHED;
  const rawCommand = commandFromRawInput(update.rawInput);
  const fromCommand =
    rawCommand && rawCommand !== title ? extractTouchedReposFromCommand(rawCommand, cmdOpts) : EMPTY_TOUCHED;
  const fromExecute = mergeTouchedRepos(fromTitle, fromCommand);
  if (kind === "execute") {
    return fromExecute;
  }
  // `tool_call_update` without `kind`: may carry either a streamed shell command or streamed file path fields.
  const fromFile = extractTouchedReposFromFileUpdate(update, false);
  return mergeTouchedRepos(fromExecute, fromFile);
}
