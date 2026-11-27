import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { resolveStateDir } from "../canon/config-path.js";
import { braceExpansions, globExpansions, resolveAsKernel } from "./exec-permission-targets.js";
import { DIAGNOSTICS_DIRNAME, resolveDiagnosticsDir } from "./heap-snapshot-paths.js";
import { resolveRequiredHomeDir } from "./home-dir.js";
import { isPathInside } from "./path-guards.js";

/**
 * Detects commands that read another process's environment, memory or maps on
 * the gateway host, or that attach a debugger or tracer to one.
 *
 * This is a rule, not a boundary. A read routed through a language runtime is
 * caught only when the literal `/proc` path survives into the command text, and
 * a path assembled at runtime is not caught at all. The boundary for an agent
 * that must not see the node user's processes is the sandbox jail; this guard
 * exists so that an unsandboxed agent needs an operator's Vault grant before it
 * can read a sibling process, and so that the attempt is visible when it does.
 *
 * Beside `exec-obfuscation-detect.ts`, and deliberately the same shape:
 * `detectProcessInspection` is a pure function of the command text with no
 * configuration and no I/O, while `detectGatewayDiagnosticsAccess` adds the
 * host-side check for `<stateDir>/diagnostics` (including symlinks from
 * `workdir`), since gateway heap snapshots are the gateway process's memory.
 */

export type ProcessInspectionDetection = {
  detected: boolean;
  reasons: string[];
  matchedPatterns: string[];
};

type ProcessInspectionPattern = {
  id: string;
  description: string;
  regex: RegExp;
};

const MAX_COMMAND_CHARS = 10_000;

/**
 * The per-process files that expose another process's secrets or address
 * space. `environ` and `cmdline` carry credentials passed to a child; `mem`,
 * `maps`, `stack` and `pagemap` expose its address space; `fd` reaches its open
 * files, and `status` leaks enough to target the rest. `status` precedes `stat`
 * in the alternation so the longer name wins.
 */
const SENSITIVE_PROC_ENTRIES =
  "environ|mem|maps|smaps_rollup|smaps|pagemap|cmdline|fdinfo|fd|stack|syscall|status|stat|task|root|cwd|exe|auxv|personality|io";

/**
 * Everything that can name a process other than this one: a literal pid, a
 * glob, a command substitution, a variable and an `xargs` placeholder.
 *
 * `self` and `thread-self` are the two spellings of "me" and are deliberately
 * absent, and `$$` is absent for the same reason -- it is the invoking shell's
 * own pid, so refusing it would refuse a process reading itself.
 */
const OTHER_PROCESS_ID = String.raw`(?:\d+|\$\([^)]*\)|\$\{[A-Za-z_]\w*\}|\$[A-Za-z_]\w*|\{\}|[0-9*?\[\]-]*[*?\[][0-9*?\[\]-]*)`;

/**
 * Tools whose whole purpose is to attach to a running process. Matched at a
 * command position only, so that prose naming one of them is not a refusal.
 */
const PROCESS_ATTACH_TOOLS =
  "gdbserver|gdb|lldb|strace|ltrace|dtruss|dtrace|ktrace|gcore|pstack|eu-stack|jstack|jmap|pmap|ptrace";

/** Wrappers that sit between a command position and the real executable. */
const COMMAND_PREFIX = String.raw`(?:(?:sudo|doas|nohup|time|command|builtin|exec|nice|ionice|setsid|stdbuf|xargs|env)\s+(?:-\S+\s+|\w+=\S+\s+)*)*`;

/** Start of the command, or immediately after a token that opens a new one. */
const COMMAND_POSITION = "(?:^|[;&|(){}\\n\\r`]|&&|\\|\\||\\$\\()\\s*";

/** Readers that can be pointed at the whole of `/proc` instead of one process. */
const PROC_SWEEP_TOOLS = "grep|rg|egrep|fgrep|find|cat|tar|cp|rsync|strings";

/** Flags that turn one of those into a sweep across every process. */
const PROC_SWEEP_FLAGS = String.raw`(?:-r|-R|--recursive|-name|-exec|--include|-type)(?![\w-])`;

const PROCESS_INSPECTION_PATTERNS: ProcessInspectionPattern[] = [
  {
    id: "proc-other-process-read",
    description: "Reads another process's /proc entry (environment, memory, maps or descriptors)",
    regex: new RegExp(String.raw`/proc/${OTHER_PROCESS_ID}/(?:${SENSITIVE_PROC_ENTRIES})(?![\w-])`, "u"),
  },
  {
    id: "process-attach-tool",
    description: "Attaches a debugger or tracer to a running process",
    regex: new RegExp(String.raw`${COMMAND_POSITION}${COMMAND_PREFIX}(?:${PROCESS_ATTACH_TOOLS})(?![\w./-])`, "u"),
  },
  {
    id: "proc-recursive-sweep",
    description: "Sweeps /proc for another process's environment or memory",
    regex: new RegExp(
      String.raw`${COMMAND_POSITION}${COMMAND_PREFIX}(?:${PROC_SWEEP_TOOLS})(?![\w./-])` +
        String.raw`(?=[^;&|\n\r]*${PROC_SWEEP_FLAGS})(?=[^;&|\n\r]*/proc(?![\w-]))`,
      "u",
    ),
  },
];

/**
 * `/proc/self` and `/proc/thread-self` are the process reading itself, and the
 * system-wide files under `/proc` (`cpuinfo`, `meminfo`, `uptime`) are public.
 * Neither is process inspection, and both are ordinary in everyday commands, so
 * neither may reach the grant. Bare `/proc` is not self: it is the directory a
 * sweep is pointed at.
 */
function isSelfOrSystemProcPath(value: string): boolean {
  return /^\/proc\/(?:self|thread-self)(?:\/|$)/u.test(value) || /^\/proc\/[a-z][\w-]*\/?$/u.test(value);
}

/** Every `/proc` path the command names. Exported for the guard's own tests. */
export function listProcPaths(command: string): string[] {
  return command.match(/\/proc(?:\/[^\s"';|&)]*)?/gu) ?? [];
}

/**
 * Decide whether a command reads a process other than its own.
 *
 * Runs on the whole command text rather than on parsed segments: the sibling
 * obfuscation guard does the same, and a command whose shell shape fails to
 * parse must still be judged rather than waved through.
 */
export function detectProcessInspection(command: string): ProcessInspectionDetection {
  if (!command || !command.trim()) {
    return { detected: false, reasons: [], matchedPatterns: [] };
  }
  // A command past the length ceiling is refused by the obfuscation guard
  // before it reaches here; this one only declines to scan it.
  if (command.length > MAX_COMMAND_CHARS) {
    return { detected: false, reasons: [], matchedPatterns: [] };
  }

  const reasons: string[] = [];
  const matchedPatterns: string[] = [];
  const procPaths = listProcPaths(command);
  const selfOrSystemOnly = procPaths.length > 0 && procPaths.every(isSelfOrSystemProcPath);

  for (const pattern of PROCESS_INSPECTION_PATTERNS) {
    // A sweep whose only `/proc` path is the process's own is not a sweep.
    if (pattern.id === "proc-recursive-sweep" && selfOrSystemOnly) {
      continue;
    }
    if (!pattern.regex.test(command)) {
      continue;
    }
    matchedPatterns.push(pattern.id);
    reasons.push(pattern.description);
  }

  return {
    detected: matchedPatterns.length > 0,
    reasons,
    matchedPatterns,
  };
}

export type GatewayDiagnosticsAccessParams = {
  command: string;
  workdir?: string;
  env?: NodeJS.ProcessEnv;
  homedir?: () => string;
};

const GATEWAY_DIAGNOSTICS_PATTERN_ID = "gateway-diagnostics-read";
const GATEWAY_DIAGNOSTICS_REASON = "Reads gateway diagnostics or heap snapshots (gateway memory)";

const COMMAND_WRAPPERS = new Set([
  "sudo",
  "doas",
  "nohup",
  "time",
  "command",
  "builtin",
  "exec",
  "nice",
  "ionice",
  "setsid",
  "stdbuf",
  "xargs",
  "env",
]);

const ARCHIVE_OR_RECURSIVE_TOOLS = new Set([
  "tar",
  "cp",
  "rsync",
  "zip",
  "7z",
  "7za",
  "pax",
  "cpio",
  "find",
  "grep",
  "rg",
  "egrep",
  "fgrep",
]);

const MAX_SYMLINK_HOPS = 16;
const MAX_DIR_SCAN_DEPTH = 3;
const MAX_DIR_SCAN_ENTRIES = 256;

function escapeRegexLiteral(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

function tryRealpathSync(target: string): string | null {
  try {
    return fs.realpathSync(target);
  } catch {
    return null;
  }
}

/**
 * Resolves `target` through symlinks even when the leaf or a symlink target
 * does not exist yet (e.g. a dangling symlink pointing into `<stateDir>/diagnostics`
 * or `symlink/nonexistent.heapsnapshot`).
 */
function resolveRealPathFollowingDanglingSymlinks(target: string, depth = 0): string {
  const resolved = path.resolve(target);
  if (depth >= MAX_SYMLINK_HOPS) {
    return resolved;
  }
  const direct = tryRealpathSync(resolved);
  if (direct) {
    return direct;
  }

  // Walk up to the nearest path component that exists as a file, directory, or symlink.
  const trailing: string[] = [];
  let cursor = resolved;
  while (true) {
    try {
      const stat = fs.lstatSync(cursor);
      if (stat.isSymbolicLink()) {
        const linkTarget = fs.readlinkSync(cursor);
        const nextBase = path.isAbsolute(linkTarget) ? linkTarget : path.resolve(path.dirname(cursor), linkTarget);
        const combined = trailing.length > 0 ? path.join(nextBase, ...trailing) : nextBase;
        return resolveRealPathFollowingDanglingSymlinks(combined, depth + 1);
      }
      const realCursor = tryRealpathSync(cursor) ?? cursor;
      return trailing.length > 0 ? path.join(realCursor, ...trailing) : realCursor;
    } catch {
      const parent = path.dirname(cursor);
      if (parent === cursor) {
        return resolved;
      }
      trailing.unshift(path.basename(cursor));
      cursor = parent;
    }
  }
}

function buildProtectedDiagnosticsRoots(params: { env: NodeJS.ProcessEnv; homedir?: () => string }): {
  stateDir: string;
  homeDir: string | null;
  roots: string[];
} {
  const stateDir = resolveStateDir(params.env, params.homedir);
  let homeDir: string | null = null;
  try {
    homeDir = resolveRequiredHomeDir(params.env, params.homedir ?? os.homedir);
  } catch {
    homeDir = null;
  }

  const rawRoots = new Set<string>([resolveDiagnosticsDir(params.env, params.homedir)]);
  if (homeDir) {
    rawRoots.add(path.join(homeDir, ".1p", DIAGNOSTICS_DIRNAME));
    rawRoots.add(path.join(homeDir, ".player-one", DIAGNOSTICS_DIRNAME));
  }

  const roots = new Set<string>();
  for (const candidate of rawRoots) {
    const lexical = path.resolve(candidate);
    roots.add(lexical);
    const canonical = resolveRealPathFollowingDanglingSymlinks(lexical);
    roots.add(canonical);
  }
  return { stateDir, homeDir, roots: [...roots] };
}

function isInsideAnyProtectedRoot(candidate: string, protectedRoots: readonly string[]): boolean {
  const lexical = path.resolve(candidate);
  const kernel = resolveAsKernel(candidate);
  const canonical = resolveRealPathFollowingDanglingSymlinks(lexical);
  const canonicalKernel = kernel === lexical ? canonical : resolveRealPathFollowingDanglingSymlinks(kernel);
  const forms = [lexical, kernel, canonical, canonicalKernel];
  for (const form of forms) {
    for (const root of protectedRoots) {
      if (isPathInside(root, form)) {
        return true;
      }
    }
  }
  return false;
}

function globComponentToRegex(component: string): RegExp {
  let source = "";
  for (let i = 0; i < component.length; i += 1) {
    const ch = component[i] ?? "";
    if (ch === "*") {
      source += "[^/]*";
      continue;
    }
    if (ch === "?") {
      source += "[^/]";
      continue;
    }
    if (ch === "[") {
      const close = component.indexOf("]", component[i + 1] === "!" || component[i + 1] === "]" ? i + 2 : i + 1);
      if (close !== -1 && !component.slice(i + 1, close).includes("/")) {
        const body = component.slice(i + 1, close).replace(/^!/u, "^");
        source += `[${body.replace(/\\/gu, "\\\\")}]`;
        i = close;
        continue;
      }
    }
    source += ch.replace(/[.+^${}()|[\]\\]/gu, "\\$&");
  }
  return new RegExp(`^${source}$`, "u");
}

function globPathToRegex(patternPath: string): RegExp {
  let source = "";
  for (let i = 0; i < patternPath.length; i += 1) {
    const ch = patternPath[i] ?? "";
    if (ch === "*" && patternPath[i + 1] === "*") {
      // Globstar `**` matches zero or more path segments.
      if (patternPath[i + 2] === "/") {
        source += "(?:.*/)?";
        i += 2;
      } else {
        source += ".*";
        i += 1;
      }
      continue;
    }
    if (ch === "*") {
      source += "[^/]*";
      continue;
    }
    if (ch === "?") {
      source += "[^/]";
      continue;
    }
    if (ch === "[") {
      const close = patternPath.indexOf("]", patternPath[i + 1] === "!" || patternPath[i + 1] === "]" ? i + 2 : i + 1);
      if (close !== -1 && !patternPath.slice(i + 1, close).includes("/")) {
        const body = patternPath.slice(i + 1, close).replace(/^!/u, "^");
        source += `[${body.replace(/\\/gu, "\\\\")}]`;
        i = close;
        continue;
      }
    }
    source += ch.replace(/[.+^${}()|[\]\\]/gu, "\\$&");
  }
  return new RegExp(`^${source}$`, "u");
}

function hasGlobOrBraceSyntax(value: string): boolean {
  return /[*?[]/u.test(value) || /\{[^{}]*(?:,|\.\.)[^{}]*\}/u.test(value);
}

/**
 * Resolves the literal (non-glob) directory prefix of a glob path through
 * symlinks so a glob after a symlink (e.g. `state-link/d*\/h*\/*`) normalizes
 * to `<stateDir>/d*\/h*\/*` before pattern matching.
 */
function normalizeGlobPatternPrefix(patternPath: string): string[] {
  const firstWildcard = patternPath.search(/[*?[]/u);
  if (firstWildcard < 0) {
    return [path.resolve(patternPath)];
  }
  const before = patternPath.slice(0, firstWildcard);
  const lastSlash = before.lastIndexOf("/");
  if (lastSlash <= 0) {
    return [patternPath];
  }
  const literalPrefix = before.slice(0, lastSlash);
  const globTail = patternPath.slice(lastSlash + 1);
  const lexicalPrefix = path.resolve(literalPrefix);
  const kernelPrefix = resolveAsKernel(literalPrefix);
  const realPrefix = resolveRealPathFollowingDanglingSymlinks(kernelPrefix);
  const prefixes = [...new Set([lexicalPrefix, kernelPrefix, realPrefix])];
  return prefixes.map((prefix) => (prefix === "/" ? `/${globTail}` : `${prefix}/${globTail}`));
}

/**
 * Checks whether an unexpanded glob pattern can match `<stateDir>/diagnostics`
 * or any file beneath it (at any depth), even before files exist on disk.
 */
function globPatternCanReachProtectedRoot(patternPath: string, protectedRoots: readonly string[]): boolean {
  const normalizedPatterns = normalizeGlobPatternPrefix(patternPath);
  for (const normalized of normalizedPatterns) {
    const patParts = normalized.split("/").filter(Boolean);
    const hasGlobstar = patParts.includes("**");
    const fullRegex = globPathToRegex(normalized);

    for (const root of protectedRoots) {
      const probePaths = [
        root,
        path.join(root, "heapsnapshots"),
        path.join(root, "heapsnapshots", "heap-sample.heapsnapshot"),
        path.join(root, "heapsnapshots", "latest.json"),
      ];
      if (probePaths.some((probe) => fullRegex.test(probe))) {
        return true;
      }

      if (hasGlobstar) {
        continue;
      }

      const rootParts = root.split("/").filter(Boolean);
      if (patParts.length < rootParts.length) {
        continue;
      }
      let allRootPartsMatch = true;
      for (let i = 0; i < rootParts.length; i += 1) {
        const patPart = patParts[i] ?? "";
        const rootPart = rootParts[i] ?? "";
        if (!globComponentToRegex(patPart).test(rootPart)) {
          allRootPartsMatch = false;
          break;
        }
      }
      if (allRootPartsMatch) {
        return true;
      }
    }
  }
  return false;
}

/**
 * Checks whether a glob/brace token reaches `<stateDir>/diagnostics` either by
 * pattern matching against the protected tree OR by expanding against the live
 * filesystem (which catches globs over symlinks like `diag-l*\/*` or `snap-*`).
 */
function globTokenReachesProtectedDiagnostics(
  rawJoined: string,
  protectedRoots: readonly string[],
  stateDirs: readonly string[],
): boolean {
  const expandedBraces = braceExpansions(rawJoined);
  if (expandedBraces === null) {
    // Fail closed if brace expansion overflows on a path prefixed by stateDir or an ancestor of diagnostics.
    const prefix = stripGlobTail(rawJoined.replace(/\{.*/u, "*"));
    if (prefix) {
      const resolvedPrefix = path.resolve(prefix);
      if (
        isSamePathAsStateDir(resolvedPrefix, stateDirs) ||
        protectedRoots.some((root) => isPathInside(resolvedPrefix, root))
      ) {
        return true;
      }
    }
    return false;
  }

  for (const patternPath of expandedBraces) {
    if (isInsideAnyProtectedRoot(patternPath, protectedRoots)) {
      return true;
    }
    if (!/[*?[]/u.test(patternPath)) {
      continue;
    }
    if (globPatternCanReachProtectedRoot(patternPath, protectedRoots)) {
      return true;
    }
    const fsMatches = globExpansions(patternPath, globComponentToRegex);
    if (fsMatches === null) {
      // Expansion exceeded cap: fail closed when rooted at stateDir or an ancestor of diagnostics.
      const prefix = stripGlobTail(patternPath);
      if (prefix) {
        const resolvedPrefix = path.resolve(prefix);
        if (
          isSamePathAsStateDir(resolvedPrefix, stateDirs) ||
          protectedRoots.some((root) => isPathInside(resolvedPrefix, root))
        ) {
          return true;
        }
      }
      continue;
    }
    for (const match of fsMatches) {
      if (isInsideAnyProtectedRoot(match, protectedRoots)) {
        return true;
      }
    }
  }
  return false;
}

/**
 * True when `command` contains a shell command substitution (`$(...)` or
 * backticks) outside single quotes.
 */
function hasCommandSubstitution(command: string): boolean {
  let inSingle = false;
  let inDouble = false;
  let escaped = false;
  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i] ?? "";
    if (escaped) {
      escaped = false;
      continue;
    }
    if (!inSingle && ch === "\\") {
      escaped = true;
      continue;
    }
    if (!inDouble && ch === "'") {
      inSingle = !inSingle;
      continue;
    }
    if (!inSingle && ch === '"') {
      inDouble = !inDouble;
      continue;
    }
    if (inSingle) {
      continue;
    }
    if (ch === "`") {
      return true;
    }
    if (ch === "$" && command[i + 1] === "(") {
      return true;
    }
  }
  return false;
}

/**
 * Checks whether `command` references the gateway state directory itself
 * (outside strictly safe workspace subpaths with no `..` and no embedded
 * command substitution). Used together with `hasCommandSubstitution` so an
 * opaque read target like `cat $(find ~/.1p -name '*.heapsnapshot')` or
 * `cat ~/.1p/$(echo diagnostics)/...` cannot hide a diagnostics read.
 */
function matchesRawStateDirLexical(command: string, stateDirs: readonly string[]): boolean {
  const isSafeWorkspaceSuffix = (tail: string): boolean => {
    if (!tail.startsWith("/")) {
      return false;
    }
    if (tail.includes("..") || tail.includes("$(") || tail.includes("`")) {
      return false;
    }
    return /^\/(?:workspaces\/[^/\s"'`;|&)]+|agents\/[^/\s"'`;|&)]+\/workspace)(?:\/|$)/u.test(tail);
  };

  const patterns: RegExp[] = [
    /(?:^|[\s"'`=:(,<])(?:~(?=[/\s"'`;|&)>?*\\]|$)|~[A-Za-z0-9._-]+\/|\$\{?HOME\}?\/)(?:\.1p|\.player-one)([^\s"'`;|&)]*)/gu,
    /(?:^|[\s"'`=:(,<])\$\{?PLAYER_ONE_STATE_DIR\}?([^\s"'`;|&)]*)/gu,
  ];
  for (const dir of stateDirs) {
    const normalized = dir.replace(/[/\\]+$/u, "");
    if (!normalized) {
      continue;
    }
    patterns.push(
      new RegExp(
        String.raw`(?:^|[\s"'` +
          "`" +
          String.raw`=:(,<])${escapeRegexLiteral(normalized)}([^\s"'` +
          "`" +
          String.raw`;|&)]*)`,
        "gu",
      ),
    );
  }

  for (const regex of patterns) {
    for (const match of command.matchAll(regex)) {
      const tail = match[1] ?? "";
      // Ignore longer unrelated sibling names like `~/.1p-backup`.
      if (tail.length > 0 && !tail.startsWith("/")) {
        continue;
      }
      if (!isSafeWorkspaceSuffix(tail)) {
        return true;
      }
    }
  }
  return false;
}

function matchesRawDiagnosticsLexical(command: string, protectedRoots: readonly string[]): boolean {
  // Catch home-shorthand and env-var spellings even inside quotes, scripts, or
  // unparseable shell lines (e.g. `cat ~/.1p/diagnostics/...`, `python3 -c ...`).
  const envOrHomePatterns = [
    /(?:^|[\s"'`=:(,<])(?:~(?=[/\s"'`;|&)>?*\\]|$)|~[A-Za-z0-9._-]+\/|\$\{?HOME\}?\/)(?:\.1p|\.player-one)\/diagnostics(?=$|[\s/"'`;|&)>?*[\\])/u,
    /(?:^|[\s"'`=:(,<])\$\{?PLAYER_ONE_STATE_DIR\}?\/diagnostics(?=$|[\s/"'`;|&)>?*[\\])/u,
  ];
  for (const pattern of envOrHomePatterns) {
    if (pattern.test(command)) {
      return true;
    }
  }

  for (const root of protectedRoots) {
    const normalized = root.replace(/[/\\]+$/u, "");
    if (!normalized) {
      continue;
    }
    const escaped = escapeRegexLiteral(normalized);
    const pattern = new RegExp(
      String.raw`(?:^|[\s"'` + "`" + String.raw`=:(,<])${escaped}(?=$|[\s/"'` + "`" + String.raw`;|&)>?*[\\])`,
      "u",
    );
    if (pattern.test(command)) {
      return true;
    }
  }
  return false;
}

/**
 * Splits a shell command into command segments and tokens without bailing out
 * on unclosed quotes. Redirections (`<file`, `0<file`) yield their file target
 * as a token so `cat<link` is inspected identically to `cat link`.
 */
function tokenizeShellSegments(command: string): string[][] {
  const segments: string[][] = [];
  let current: string[] = [];
  let buf = "";
  let inSingle = false;
  let inDouble = false;
  let escaped = false;

  const pushWord = () => {
    if (buf.length > 0) {
      current.push(buf);
      buf = "";
    }
  };
  const pushSegment = () => {
    pushWord();
    if (current.length > 0) {
      segments.push(current);
      current = [];
    }
  };

  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i] ?? "";
    if (escaped) {
      buf += ch;
      escaped = false;
      continue;
    }
    if (!inSingle && !inDouble && ch === "\\") {
      escaped = true;
      continue;
    }
    if (inSingle) {
      if (ch === "'") {
        inSingle = false;
      } else {
        buf += ch;
      }
      continue;
    }
    if (inDouble) {
      if (ch === '"') {
        inDouble = false;
      } else if (ch === "\\" && i + 1 < command.length) {
        buf += command[i + 1] ?? "";
        i += 1;
      } else {
        buf += ch;
      }
      continue;
    }
    if (ch === "'") {
      inSingle = true;
      continue;
    }
    if (ch === '"') {
      inDouble = true;
      continue;
    }
    if (ch === "#" && buf.length === 0) {
      // Skip comment to end of line.
      while (i < command.length && command[i] !== "\n") {
        i += 1;
      }
      pushSegment();
      continue;
    }
    if (
      ch === ";" ||
      ch === "|" ||
      ch === "&" ||
      ch === "\n" ||
      ch === "\r" ||
      ch === "(" ||
      ch === ")" ||
      ch === "`"
    ) {
      pushSegment();
      continue;
    }
    if (ch === "<" || ch === ">") {
      // Strip optional fd prefix like `0<` or `2>` when it sits alone before the redirect.
      if (/^\d+$/u.test(buf)) {
        buf = "";
      } else {
        pushWord();
      }
      continue;
    }
    if (/\s/u.test(ch)) {
      pushWord();
      continue;
    }
    buf += ch;
  }
  pushSegment();
  return segments;
}

function expandKnownPathPrefixes(
  token: string,
  stateDir: string,
  homeDir: string | null,
  currentWorkdir?: string,
): string {
  if (homeDir) {
    if (token === "~") {
      return homeDir;
    }
    if (token.startsWith("~/")) {
      return path.join(homeDir, token.slice(2));
    }
    if (token === "$HOME" || token === "${HOME}") {
      return homeDir;
    }
    if (token.startsWith("$HOME/")) {
      return path.join(homeDir, token.slice("$HOME/".length));
    }
    if (token.startsWith("${HOME}/")) {
      return path.join(homeDir, token.slice("${HOME}/".length));
    }
  }
  if (currentWorkdir) {
    if (token === "$PWD" || token === "${PWD}") {
      return currentWorkdir;
    }
    if (token.startsWith("$PWD/")) {
      return path.join(currentWorkdir, token.slice("$PWD/".length));
    }
    if (token.startsWith("${PWD}/")) {
      return path.join(currentWorkdir, token.slice("${PWD}/".length));
    }
  }
  if (token === "$PLAYER_ONE_STATE_DIR" || token === "${PLAYER_ONE_STATE_DIR}") {
    return stateDir;
  }
  if (token.startsWith("$PLAYER_ONE_STATE_DIR/")) {
    return path.join(stateDir, token.slice("$PLAYER_ONE_STATE_DIR/".length));
  }
  if (token.startsWith("${PLAYER_ONE_STATE_DIR}/")) {
    return path.join(stateDir, token.slice("${PLAYER_ONE_STATE_DIR}/".length));
  }
  return token;
}

function stripGlobTail(rawPath: string): string | null {
  const globIndex = rawPath.search(/[*?[]/u);
  if (globIndex < 0) {
    return null;
  }
  const beforeGlob = rawPath.slice(0, globIndex);
  const lastSlash = Math.max(beforeGlob.lastIndexOf("/"), beforeGlob.lastIndexOf("\\"));
  if (lastSlash < 0) {
    return ".";
  }
  return lastSlash === 0 ? "/" : beforeGlob.slice(0, lastSlash);
}

function resolveCandidateFromBase(rawCandidate: string, baseDir: string | undefined): string | null {
  if (!rawCandidate || rawCandidate === "-") {
    return null;
  }
  if (path.isAbsolute(rawCandidate)) {
    return rawCandidate;
  }
  if (!baseDir) {
    return null;
  }
  const normalizedBase = baseDir.endsWith("/") ? baseDir.slice(0, -1) : baseDir;
  return `${normalizedBase}/${rawCandidate}`;
}

function extractTokenPathCandidates(token: string): string[] {
  if (!token) {
    return [];
  }
  const out: string[] = [];
  if (!token.startsWith("-")) {
    out.push(token);
  } else if (token.length > 2 && (token.startsWith("-C") || token.startsWith("-f"))) {
    // Handles `tar -C/path` or `tar -f/path` without separating space.
    out.push(token.slice(2));
  }
  const eqIndex = token.indexOf("=");
  if (eqIndex > 0 && eqIndex < token.length - 1) {
    out.push(token.slice(eqIndex + 1));
  }
  return out;
}

function resolveSegmentCommandVerb(tokens: readonly string[]): { verb: string; argStart: number } {
  let i = 0;
  while (i < tokens.length) {
    const token = tokens[i] ?? "";
    if (/^[A-Za-z_]\w*=/u.test(token)) {
      i += 1;
      continue;
    }
    const base = path.basename(token);
    if (COMMAND_WRAPPERS.has(base)) {
      i += 1;
      while (i < tokens.length && ((tokens[i] ?? "").startsWith("-") || /^[A-Za-z_]\w*=/u.test(tokens[i] ?? ""))) {
        i += 1;
      }
      continue;
    }
    return { verb: base, argStart: i + 1 };
  }
  return { verb: "", argStart: tokens.length };
}

/**
 * Bounded directory scan for symlinks targeting `<stateDir>/diagnostics`, so
 * commands like `tar czf out.tar .` or `cp -r subdir /tmp/out` cannot harvest
 * a symlink planted inside the directory they archive or copy.
 */
function directoryContainsDiagnosticsSymlink(dirPath: string, protectedRoots: readonly string[]): boolean {
  let rootStat: fs.Stats;
  try {
    rootStat = fs.statSync(dirPath);
    if (!rootStat.isDirectory()) {
      return false;
    }
  } catch {
    return false;
  }

  let visitedEntries = 0;
  const queue: Array<{ currentDir: string; depth: number }> = [{ currentDir: dirPath, depth: 0 }];

  while (queue.length > 0 && visitedEntries < MAX_DIR_SCAN_ENTRIES) {
    const item = queue.shift();
    if (!item) {
      break;
    }
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(item.currentDir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      visitedEntries += 1;
      if (visitedEntries > MAX_DIR_SCAN_ENTRIES) {
        return false;
      }
      const entryPath = path.join(item.currentDir, entry.name);
      if (entry.isSymbolicLink()) {
        if (isInsideAnyProtectedRoot(entryPath, protectedRoots)) {
          return true;
        }
        continue;
      }
      if (entry.isDirectory() && item.depth < MAX_DIR_SCAN_DEPTH) {
        queue.push({ currentDir: entryPath, depth: item.depth + 1 });
      }
    }
  }

  return false;
}

const SHELL_INTERPRETERS = new Set(["sh", "bash", "zsh", "dash", "ash", "ksh"]);

function isSamePathAsStateDir(candidate: string, stateDirs: readonly string[]): boolean {
  const lexical = path.resolve(candidate);
  const canonical = resolveRealPathFollowingDanglingSymlinks(lexical);
  for (const dir of stateDirs) {
    if (lexical === dir || canonical === dir) {
      return true;
    }
  }
  return false;
}

/**
 * Detects exec commands that read, copy, archive, or traverse into
 * `<stateDir>/diagnostics` (including via `cd`, relative paths, env/tilde
 * expansion, `sh -c`, or symlinks from `workdir`).
 *
 * Gateway heap snapshots hold the gateway process's entire memory (tokens,
 * secrets, session state), so unsandboxed exec access to `<stateDir>/diagnostics`
 * is gated under the same Process inspection Vault grant as `/proc/<pid>/mem`.
 */
export function detectGatewayDiagnosticsAccess(
  params: GatewayDiagnosticsAccessParams,
  recursionDepth = 0,
): ProcessInspectionDetection {
  const { command } = params;
  if (!command || !command.trim() || command.length > MAX_COMMAND_CHARS || recursionDepth > 2) {
    return { detected: false, reasons: [], matchedPatterns: [] };
  }

  const env = params.env ?? process.env;
  const {
    stateDir,
    homeDir,
    roots: protectedRoots,
  } = buildProtectedDiagnosticsRoots({
    env,
    homedir: params.homedir,
  });
  const stateDirs = [
    ...new Set([
      path.resolve(stateDir),
      resolveRealPathFollowingDanglingSymlinks(stateDir),
      ...(homeDir
        ? [
            path.resolve(path.join(homeDir, ".1p")),
            resolveRealPathFollowingDanglingSymlinks(path.join(homeDir, ".1p")),
            path.resolve(path.join(homeDir, ".player-one")),
            resolveRealPathFollowingDanglingSymlinks(path.join(homeDir, ".player-one")),
          ]
        : []),
    ]),
  ];

  const detectedResult = (): ProcessInspectionDetection => ({
    detected: true,
    reasons: [GATEWAY_DIAGNOSTICS_REASON],
    matchedPatterns: [GATEWAY_DIAGNOSTICS_PATTERN_ID],
  });

  if (params.workdir && isInsideAnyProtectedRoot(params.workdir, protectedRoots)) {
    return detectedResult();
  }

  if (matchesRawDiagnosticsLexical(command, protectedRoots)) {
    return detectedResult();
  }

  const commandHasSubstitution = hasCommandSubstitution(command);
  if (
    commandHasSubstitution &&
    (matchesRawStateDirLexical(command, stateDirs) ||
      (params.workdir !== undefined && isSamePathAsStateDir(params.workdir, stateDirs)) ||
      /\.heapsnapshot\b/u.test(command))
  ) {
    return detectedResult();
  }

  let currentWorkdir = params.workdir ? path.resolve(params.workdir) : undefined;
  const segments = tokenizeShellSegments(command);

  for (const tokens of segments) {
    const { verb, argStart } = resolveSegmentCommandVerb(tokens);
    const isArchiveOrRecursive = ARCHIVE_OR_RECURSIVE_TOOLS.has(verb);
    let segmentWorkdir = currentWorkdir;

    if (SHELL_INTERPRETERS.has(verb)) {
      for (let i = argStart; i < tokens.length; i += 1) {
        const tok = tokens[i] ?? "";
        if (/^-[A-Za-z]*c[A-Za-z]*$/u.test(tok) && i + 1 < tokens.length) {
          const inner = detectGatewayDiagnosticsAccess(
            {
              command: tokens[i + 1] ?? "",
              workdir: currentWorkdir,
              env,
              homedir: params.homedir,
            },
            recursionDepth + 1,
          );
          if (inner.detected) {
            return inner;
          }
          break;
        }
      }
    }

    if (verb === "cd" || verb === "pushd") {
      let targetArg: string | undefined;
      for (let i = argStart; i < tokens.length; i += 1) {
        const tok = tokens[i] ?? "";
        if (tok === "--" || tok === "-L" || tok === "-P") {
          continue;
        }
        targetArg = tok;
        break;
      }
      const rawTarget = targetArg
        ? expandKnownPathPrefixes(targetArg, stateDir, homeDir, currentWorkdir)
        : (homeDir ?? undefined);
      if (rawTarget) {
        const joinedCd = resolveCandidateFromBase(rawTarget, currentWorkdir);
        if (joinedCd) {
          if (
            isInsideAnyProtectedRoot(joinedCd, protectedRoots) ||
            (hasGlobOrBraceSyntax(joinedCd) &&
              globTokenReachesProtectedDiagnostics(joinedCd, protectedRoots, stateDirs))
          ) {
            return detectedResult();
          }
          if (commandHasSubstitution && isSamePathAsStateDir(joinedCd, stateDirs)) {
            return detectedResult();
          }
          currentWorkdir = resolveAsKernel(joinedCd);
        }
      }
      continue;
    }

    for (let i = 0; i < tokens.length; i += 1) {
      const token = tokens[i] ?? "";
      // Track `tar -C <dir>` / `--directory <dir>` so following members resolve against `<dir>`.
      if (verb === "tar" && (token === "-C" || token === "--directory") && i + 1 < tokens.length) {
        const nextRaw = expandKnownPathPrefixes(tokens[i + 1] ?? "", stateDir, homeDir, segmentWorkdir);
        const joinedDir = resolveCandidateFromBase(nextRaw, segmentWorkdir);
        if (joinedDir) {
          if (
            isInsideAnyProtectedRoot(joinedDir, protectedRoots) ||
            (hasGlobOrBraceSyntax(joinedDir) &&
              globTokenReachesProtectedDiagnostics(joinedDir, protectedRoots, stateDirs)) ||
            directoryContainsDiagnosticsSymlink(resolveAsKernel(joinedDir), protectedRoots)
          ) {
            return detectedResult();
          }
          segmentWorkdir = resolveAsKernel(joinedDir);
        }
        continue;
      }

      const candidates = extractTokenPathCandidates(token);
      for (const raw of candidates) {
        const expanded = expandKnownPathPrefixes(raw, stateDir, homeDir, segmentWorkdir);
        const joined = resolveCandidateFromBase(expanded, segmentWorkdir);
        if (!joined) {
          continue;
        }

        if (hasGlobOrBraceSyntax(joined) && globTokenReachesProtectedDiagnostics(joined, protectedRoots, stateDirs)) {
          return detectedResult();
        }

        const pathsToCheck = [joined];
        const globParent = stripGlobTail(joined);
        if (globParent) {
          pathsToCheck.push(globParent);
        }

        for (const item of pathsToCheck) {
          if (isInsideAnyProtectedRoot(item, protectedRoots)) {
            return detectedResult();
          }
          if (commandHasSubstitution && isSamePathAsStateDir(item, stateDirs)) {
            return detectedResult();
          }
          const resolved = resolveAsKernel(item);
          if (verb === "tar" && (token.startsWith("-C") || token.startsWith("--directory="))) {
            segmentWorkdir = resolved;
          }
          if (
            isArchiveOrRecursive &&
            (isSamePathAsStateDir(resolved, stateDirs) || directoryContainsDiagnosticsSymlink(resolved, protectedRoots))
          ) {
            return detectedResult();
          }
        }
      }
    }
  }

  return { detected: false, reasons: [], matchedPatterns: [] };
}
