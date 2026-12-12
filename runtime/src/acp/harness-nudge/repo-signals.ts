/**
 * Pure repo-name extraction and matching for harness memory nudge R2 (`rules.ts`, `observer.ts`):
 * - reads searched repository names from a `context_search` tool call's `rawInput` (`repos`, plus `fold:<slug>` in
 *   `sources`), across Claude Code (`rawInput.repos`), Codex (`rawInput.arguments.repos`) and Antigravity
 *   (`rawInput.repos` and lazy `rawInput.Arguments.repos`),
 * - reads touched repository names from an execute tool call's command (`gh -R`/`--repo`, `gh api repos/...`, GitHub
 *   URLs on `gh`, `git -C <dir>`, `cd <dir> && git ...`, `git clone <url>`, and worktree folder paths),
 * - normalises names through `parseRepoQuery` (`search/sources/repos.ts`) so R2 matches `#1265` and `context_search`.
 *
 * Pure: no filesystem I/O, no `git` subprocess, no clock. Worktree folders whose path does not name a repository
 * (such as `wt-<task>` outside `<repo>/.worktrees/`) are skipped rather than guessed or probed on disk.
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

/** A repository touched by a git/gh command, carrying a validated display name for the R2 reminder. */
export type TouchedRepo = NormalizedRepo & {
  /** Case-preserved, strictly validated repo name (`owner/repo` or `repo`) safe to place in a system notice. */
  display: string;
};

const EMPTY_TOUCHED: readonly TouchedRepo[] = [];

/** Fast pre-check so non-git/gh shell titles pay one regex test and zero allocations. */
const HAS_GIT_OR_GH = /(?:^|[\s;&|(`'"/])(?:git|gh)(?=\s)/;

/** Strict ASCII characters permitted in a validated repository segment (matches `repository-facts.ts`). */
const SAFE_REPO_SEGMENT = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;
const SAFE_REPO_DISPLAY = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}(?:\/[A-Za-z0-9][A-Za-z0-9._-]{0,99}){0,3}$/;
const GH_API_REPOS_PATH = /^\/?repos\/([A-Za-z0-9][A-Za-z0-9._-]*\/[A-Za-z0-9][A-Za-z0-9._-]*)(?:\/|\?|$)/;
const GITHUB_URL_REPO =
  /^https?:\/\/(?:www\.)?github\.com\/([A-Za-z0-9][A-Za-z0-9._-]*\/[A-Za-z0-9][A-Za-z0-9._-]*)(?:\/|\.git|\?|$)/i;
const ENV_ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/;

/** Generic path basenames that never identify a repository on their own. */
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

/** Stable map key for deduplicating `NormalizedRepo` entries. */
export function repoKey(repo: NormalizedRepo): string {
  return repo.full ?? repo.bare;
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
    return { full: parsed.full, bare: lastSegment(parsed.full) };
  }
  return { bare: parsed.repo };
}

/**
 * Whether `touched` is already covered by `searched`:
 * - when both specify an owner (`full`), require exact `owner/repo` match (different owners never match),
 * - when either side is bare (`repo` only), match by lowercase bare repo name.
 */
export function repoMatchesSearched(touched: NormalizedRepo, searched: Iterable<NormalizedRepo>): boolean {
  for (const entry of searched) {
    if (touched.full && entry.full) {
      if (entry.full === touched.full) {
        return true;
      }
      continue;
    }
    if (entry.bare === touched.bare) {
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

/**
 * Extracts searched repositories from a `context_search` ACP update's `rawInput`.
 * Supports Claude Code (`rawInput.repos`), Codex (`rawInput.arguments.repos`) and Antigravity
 * (`rawInput.repos` and lazy `rawInput.Arguments.repos`), plus `fold:<slug>` entries in `sources`.
 */
export function extractSearchedReposFromSearchCall(update: Fields): NormalizedRepo[] {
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
  return text.toLowerCase() === normalizedFull ? text : normalizedFull;
}

function extractRepoFromSpec(raw: string): TouchedRepo | null {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.startsWith("-") || trimmed.includes("$") || trimmed.includes("`")) {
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
    const display = preserveCaseFull(trimmed, parsed.full);
    return makeTouchedRepo(display, { full: parsed.full, bare: lastSegment(parsed.full) });
  }
  const bareDisplay = trimmed.replace(/\.git$/i, "").split("@")[0] ?? parsed.repo;
  return makeTouchedRepo(bareDisplay, { bare: parsed.repo });
}

/**
 * Extracts a repository name from a filesystem path passed to `git -C` or `cd ... && git`, using pure path
 * conventions (zero filesystem I/O, zero `git` spawns):
 * 1. Worktree layouts: `<repo>/.worktrees/...`, `<repo>/.git/worktrees/...`, `<repo>/worktrees/...`,
 *    `<repo>-worktrees/...`, `<repo>-wt/...`.
 * 2. Known clone root: `.../repos/<repo>(/...)`.
 * 3. Directory basename, skipping generic non-repo segments and task-only `wt-*` folders.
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

  // Pass 1: explicit worktree directory markers take precedence over `/tmp` and basename rules.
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

  // Skip scratch paths under `/tmp/...` when no explicit worktree marker was present.
  if (normalized.startsWith("/tmp/") || normalized === "/tmp") {
    return null;
  }

  // Pass 2: explicit `.../repos/<repo>` clone directory.
  for (let i = 0; i < parts.length - 1; i += 1) {
    if (parts[i] === "repos") {
      const candidate = parts[i + 1];
      if (!candidate.toLowerCase().startsWith("wt-")) {
        return toBareTouched(candidate);
      }
      return null;
    }
  }

  // Pass 3: final directory segment (stripping trailing `.git`).
  let last = parts[parts.length - 1];
  if (last === ".git" && parts.length > 1) {
    last = parts[parts.length - 2];
  } else if (last.endsWith(".git") && last.length > 4) {
    last = last.slice(0, -4);
  }
  const lower = last.toLowerCase();
  if (NON_REPO_BASENAMES.has(lower) || lower.startsWith("wt-")) {
    return null;
  }
  return toBareTouched(last);
}

function toBareTouched(segment: string): TouchedRepo | null {
  const cleaned = segment.replace(/\.git$/i, "");
  if (!cleaned || cleaned.includes("..") || !SAFE_REPO_SEGMENT.test(cleaned)) {
    return null;
  }
  return makeTouchedRepo(cleaned, { bare: cleaned.toLowerCase() });
}

/** Splits a shell command line into segments on unquoted `;`, `&&`, `||`, `|`, `\n` and tokenizes each segment. */
function splitShellSegments(command: string): string[][] {
  const segments: string[][] = [];
  let tokens: string[] = [];
  let current = "";
  let inToken = false;
  let quote: "'" | '"' | null = null;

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
      if (quote === '"' && ch === "\\" && i + 1 < command.length) {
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
    if (ch === "\\" && i + 1 < command.length) {
      current += command[i + 1];
      inToken = true;
      i += 1;
      continue;
    }
    if (ch === ";" || ch === "\n") {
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

function commandIndex(tokens: readonly string[]): number {
  let i = 0;
  while (i < tokens.length) {
    const tok = tokens[i];
    if (ENV_ASSIGNMENT.test(tok)) {
      i += 1;
      continue;
    }
    const base = lastSegment(tok);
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
 * Extracts repositories touched by `git` or `gh` invocations in a shell command line.
 * Returns a shared empty array with zero allocations when the command invokes neither `git` nor `gh`.
 */
export function extractTouchedReposFromCommand(command: string): readonly TouchedRepo[] {
  if (!command || !HAS_GIT_OR_GH.test(command)) {
    return EMPTY_TOUCHED;
  }
  const segments = splitShellSegments(command);
  const found: TouchedRepo[] = [];
  const seen = new Set<string>();
  const record = (repo: TouchedRepo | null) => {
    if (!repo) {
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
    const cmd = lastSegment(tokens[start]);

    if (cmd === "cd") {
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
          subcommand = arg;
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
  if (typeof raw === "string" && HAS_GIT_OR_GH.test(raw)) {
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
