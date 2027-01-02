import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { resolveStateDir } from "../canon/config-path.js";
import { braceExpansions, resolveAsKernel, type PendingLinks } from "./exec-permission-targets.js";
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

const ARCHIVE_OR_COPY_TOOLS = new Set(["tar", "cp", "rsync", "zip", "7z", "7za", "pax", "cpio"]);
const RECURSIVE_SEARCH_TOOLS = new Set(["grep", "egrep", "fgrep", "rg"]);
const SHELL_INTERPRETERS = new Set(["sh", "bash", "zsh", "dash", "ash", "ksh"]);

const HEAP_SNAPSHOT_MENTION = /(?:\.heapsnapshot(?![\w-])|(?:^|[/\s"'`$=:(,])heapsnapshots(?=$|[/\s"'`;|&)>]))/u;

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

function isInsideAnyProtectedRoot(
  candidate: string,
  protectedRoots: readonly string[],
  pendingLinks?: PendingLinks,
): boolean {
  const lexical = path.resolve(candidate);
  const kernel = resolveAsKernel(candidate, pendingLinks);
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

function hasBraceSyntax(value: string): boolean {
  return /\{[^{}]*(?:,|\.\.)[^{}]*\}/u.test(value);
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

/**
 * True when `joined` directly lands inside `<stateDir>/diagnostics`, including
 * brace expansions like `~/.1p/{diagnostics,other}/...` or a glob rooted inside
 * `<stateDir>/diagnostics` (e.g. `diag-link/heapsnapshots/*`). Does not match
 * unrelated wildcards rooted at `<stateDir>` itself (such as `-not -path`
 * filter patterns).
 */
function candidateTargetsProtectedDiagnostics(
  joined: string,
  protectedRoots: readonly string[],
  pendingLinks?: PendingLinks,
): boolean {
  const candidates = hasBraceSyntax(joined) ? (braceExpansions(joined) ?? [joined]) : [joined];
  for (const candidate of candidates) {
    if (isInsideAnyProtectedRoot(candidate, protectedRoots, pendingLinks)) {
      return true;
    }
    const literalPrefix = stripGlobTail(candidate);
    if (literalPrefix && isInsideAnyProtectedRoot(literalPrefix, protectedRoots, pendingLinks)) {
      return true;
    }
  }
  return false;
}

function isSafeNonDiagnosticsStateDirSuffix(tail: string): boolean {
  if (!tail.startsWith("/")) {
    return false;
  }
  if (tail.includes("..") || tail.includes("$(") || tail.includes("`")) {
    return false;
  }
  return /^\/(?:workspace|projects|workspaces\/[^/\s"'`;|&)>]+|agents\/[^/\s"'`;|&)>]+\/workspace)(?:\/|$)/u.test(tail);
}

/**
 * Extracts raw references to the gateway state directory (outside workspace and
 * project subtrees), used only when the command also explicitly mentions heap
 * snapshots.
 */
function findRawStateDirReferences(
  command: string,
  stateDir: string,
  homeDir: string | null,
  stateDirs: readonly string[],
): string[] {
  const hits: string[] = [];
  const homeBase = homeDir ?? "";
  const homeStatePatterns: Array<{ regex: RegExp; baseFor: (dotDir: string) => string }> = [
    {
      regex:
        /(?:^|[\s"'`=:(,<]|file:\/\/)(?:~\/|~[A-Za-z0-9._-]+\/|\$HOME\/|\$\{HOME[^}\s]*\}\/)(\.1p|\.player-one)([^\s"'`;|&)>]*)/gu,
      baseFor: (dotDir) => (homeBase ? `${homeBase.replace(/\/+$/u, "")}/${dotDir}` : stateDir),
    },
    {
      regex:
        /(?:^|[\s"'`=:(,<]|file:\/\/)(?:\$PLAYER_ONE_STATE_DIR|\$\{PLAYER_ONE_STATE_DIR[^}\s]*\})([^\s"'`;|&)>]*)/gu,
      baseFor: () => stateDir.replace(/\/+$/u, ""),
    },
  ];

  for (const entry of homeStatePatterns) {
    for (const match of command.matchAll(entry.regex)) {
      const hasDotDir = match.length >= 3;
      const dotDir = hasDotDir ? (match[1] ?? ".1p") : "";
      const tail = (hasDotDir ? match[2] : match[1]) ?? "";
      if (tail.length > 0 && !tail.startsWith("/")) {
        continue;
      }
      if (!isSafeNonDiagnosticsStateDirSuffix(tail)) {
        hits.push(`${entry.baseFor(dotDir)}${tail}`);
      }
    }
  }

  for (const dir of stateDirs) {
    const normalized = dir.replace(/[/\\]+$/u, "");
    if (!normalized) {
      continue;
    }
    const regex = new RegExp(
      String.raw`(?:^|[\s"'` +
        "`" +
        String.raw`=:(,<]|file://)${escapeRegexLiteral(normalized)}([^\s"'` +
        "`" +
        String.raw`;|&)>]*)`,
      "gu",
    );
    for (const match of command.matchAll(regex)) {
      const tail = match[1] ?? "";
      if (tail.length > 0 && !tail.startsWith("/")) {
        continue;
      }
      if (!isSafeNonDiagnosticsStateDirSuffix(tail)) {
        hits.push(`${normalized}${tail}`);
      }
    }
  }

  return hits;
}

function matchesRawDiagnosticsLexical(command: string, protectedRoots: readonly string[]): boolean {
  // Catch home-shorthand, parameter-expansion, file://, and env-var spellings
  // of `<stateDir>/diagnostics` even inside quotes, scripts, or unparseable lines.
  const envOrHomePatterns = [
    /(?:^|[\s"'`=:(,<]|file:\/\/)(?:~\/|~[A-Za-z0-9._-]+\/|\$HOME\/|\$\{HOME[^}\s]*\}\/|\$[A-Za-z_]\w*\/|\$\{[A-Za-z_]\w*[^}\s]*\}\/)(?:\.1p|\.player-one)\/diagnostics(?=$|[\s/"'`;|&)>?*[\\])/u,
    /(?:^|[\s"'`=:(,<]|file:\/\/)(?:\$PLAYER_ONE_STATE_DIR|\$\{PLAYER_ONE_STATE_DIR[^}\s]*\})\/diagnostics(?=$|[\s/"'`;|&)>?*[\\])/u,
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
      String.raw`(?:^|[\s"'` + "`" + String.raw`=:(,<]|file://)${escaped}(?=$|[\s/"'` + "`" + String.raw`;|&)>?*[\\])`,
      "u",
    );
    if (pattern.test(command)) {
      return true;
    }
  }
  return false;
}

function matchesFileUrlTargetingDiagnostics(
  command: string,
  stateDir: string,
  homeDir: string | null,
  protectedRoots: readonly string[],
): boolean {
  const urlRegex = /file:\/\/([^\s"'`;|&)>]+)/giu;
  for (const match of command.matchAll(urlRegex)) {
    let raw = match[1] ?? "";
    if (raw.toLowerCase().startsWith("localhost/")) {
      raw = raw.slice("localhost".length);
    }
    let decoded = raw;
    try {
      decoded = decodeURIComponent(raw);
    } catch {
      // Keep raw string if percent-encoding is malformed.
    }
    const expanded = expandKnownPathPrefixes(decoded, stateDir, homeDir);
    if (candidateTargetsProtectedDiagnostics(expanded, protectedRoots)) {
      return true;
    }
  }
  return false;
}

type ShellSegment = {
  tokens: string[];
  pipedFromPrev: boolean;
};

/**
 * Splits a shell command into command segments and tokens without bailing out
 * on unclosed quotes. Redirections (`<file`, `0<file`) yield their file target
 * as a token so `cat<link` is inspected identically to `cat link`.
 */
function tokenizeShellSegments(command: string): ShellSegment[] {
  const segments: ShellSegment[] = [];
  let current: string[] = [];
  let currentPiped = false;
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
  const pushSegment = (nextPiped: boolean) => {
    pushWord();
    if (current.length > 0) {
      segments.push({ tokens: current, pipedFromPrev: currentPiped });
      current = [];
    }
    currentPiped = nextPiped;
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
      pushSegment(false);
      continue;
    }
    if (ch === "|") {
      const next = command[i + 1];
      if (next === "|") {
        pushSegment(false);
        i += 1;
      } else if (next === "&") {
        pushSegment(true);
        i += 1;
      } else {
        pushSegment(true);
      }
      continue;
    }
    if (ch === ";" || ch === "&" || ch === "\n" || ch === "\r" || ch === "(" || ch === ")" || ch === "`") {
      pushSegment(false);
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
  pushSegment(false);
  return segments;
}

function joinPrefixPreservingDotDot(base: string, tail: string): string {
  const cleanBase = base.endsWith("/") ? base.slice(0, -1) : base;
  return tail ? `${cleanBase}/${tail}` : base;
}

function expandKnownPathPrefixes(
  token: string,
  stateDir: string,
  homeDir: string | null,
  currentWorkdir?: string,
  lineVars?: ReadonlyMap<string, string>,
  previousWorkdir?: string,
): string {
  let value = token;
  if (lineVars && lineVars.size > 0) {
    const varMatch = value.match(/^\$(?:\{([A-Za-z_]\w*|[1-9])\}|([A-Za-z_]\w*|[1-9]))(\/.*)?$/u);
    if (varMatch) {
      const name = varMatch[1] ?? varMatch[2] ?? "";
      const rest = varMatch[3] ?? "";
      const bound = lineVars.get(name);
      if (bound !== undefined) {
        value = rest ? joinPrefixPreservingDotDot(bound, rest.slice(1)) : bound;
      }
    }
  }
  if (previousWorkdir) {
    if (value === "~-" || value === "$OLDPWD" || /^\$\{OLDPWD[^}\s]*\}$/u.test(value)) {
      return previousWorkdir;
    }
    if (value.startsWith("~-/")) {
      return joinPrefixPreservingDotDot(previousWorkdir, value.slice(3));
    }
    if (value.startsWith("$OLDPWD/")) {
      return joinPrefixPreservingDotDot(previousWorkdir, value.slice("$OLDPWD/".length));
    }
    const oldPwdBrace = value.match(/^\$\{OLDPWD[^}\s]*\}\/(.*)$/u);
    if (oldPwdBrace) {
      return joinPrefixPreservingDotDot(previousWorkdir, oldPwdBrace[1] ?? "");
    }
  }
  if (currentWorkdir) {
    if (value === "~+" || value === "$PWD" || /^\$\{PWD[^}\s]*\}$/u.test(value)) {
      return currentWorkdir;
    }
    if (value.startsWith("~+/")) {
      return joinPrefixPreservingDotDot(currentWorkdir, value.slice(3));
    }
    if (value.startsWith("$PWD/")) {
      return joinPrefixPreservingDotDot(currentWorkdir, value.slice("$PWD/".length));
    }
    const pwdBrace = value.match(/^\$\{PWD[^}\s]*\}\/(.*)$/u);
    if (pwdBrace) {
      return joinPrefixPreservingDotDot(currentWorkdir, pwdBrace[1] ?? "");
    }
  }
  if (homeDir) {
    if (value === "~" || value === "$HOME" || /^\$\{HOME[^}\s]*\}$/u.test(value)) {
      return homeDir;
    }
    if (value.startsWith("~/")) {
      return joinPrefixPreservingDotDot(homeDir, value.slice(2));
    }
    if (value.startsWith("$HOME/")) {
      return joinPrefixPreservingDotDot(homeDir, value.slice("$HOME/".length));
    }
    const homeBrace = value.match(/^\$\{HOME[^}\s]*\}\/(.*)$/u);
    if (homeBrace) {
      return joinPrefixPreservingDotDot(homeDir, homeBrace[1] ?? "");
    }
  }
  if (value === "$PLAYER_ONE_STATE_DIR" || /^\$\{PLAYER_ONE_STATE_DIR[^}\s]*\}$/u.test(value)) {
    return stateDir;
  }
  if (value.startsWith("$PLAYER_ONE_STATE_DIR/")) {
    return joinPrefixPreservingDotDot(stateDir, value.slice("$PLAYER_ONE_STATE_DIR/".length));
  }
  const stateBrace = value.match(/^\$\{PLAYER_ONE_STATE_DIR[^}\s]*\}\/(.*)$/u);
  if (stateBrace) {
    return joinPrefixPreservingDotDot(stateDir, stateBrace[1] ?? "");
  }
  return value;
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

function cpRecursiveSourceIndices(tokens: readonly string[], argStart: number): Set<number> | null {
  let recursive = false;
  let hasTargetDirFlag = false;
  let afterDashDash = false;
  const operandIndices: number[] = [];
  for (let i = argStart; i < tokens.length; i += 1) {
    const tok = tokens[i] ?? "";
    if (!afterDashDash && tok === "--") {
      afterDashDash = true;
      continue;
    }
    if (!afterDashDash && tok.startsWith("-") && tok.length > 1) {
      if (tok === "--recursive" || tok === "--archive") {
        recursive = true;
      } else if (tok === "--target-directory") {
        hasTargetDirFlag = true;
        i += 1;
      } else if (tok.startsWith("--target-directory=")) {
        hasTargetDirFlag = true;
      } else if (tok === "--suffix") {
        i += 1;
      } else if (!tok.startsWith("--")) {
        const shortFlags = tok.slice(1);
        const tIdx = shortFlags.indexOf("t");
        const sIdx = shortFlags.indexOf("S");
        let flagPartEnd = shortFlags.length;
        if (tIdx >= 0 && sIdx >= 0) {
          flagPartEnd = Math.min(tIdx, sIdx) + 1;
        } else if (tIdx >= 0) {
          flagPartEnd = tIdx + 1;
        } else if (sIdx >= 0) {
          flagPartEnd = sIdx + 1;
        }
        const flagPart = shortFlags.slice(0, flagPartEnd);
        if (/[rRa]/u.test(flagPart)) {
          recursive = true;
        }
        if (tIdx >= 0 && (sIdx < 0 || tIdx < sIdx)) {
          hasTargetDirFlag = true;
          if (tIdx === shortFlags.length - 1) {
            i += 1;
          }
        } else if (sIdx >= 0 && sIdx === shortFlags.length - 1) {
          i += 1;
        }
      }
      continue;
    }
    operandIndices.push(i);
  }
  if (!recursive) {
    return null;
  }
  const sourceIndices = hasTargetDirFlag || operandIndices.length < 2 ? operandIndices : operandIndices.slice(0, -1);
  return new Set(sourceIndices);
}

function rsyncSourceOperandIndices(tokens: readonly string[], argStart: number): Set<number> {
  let afterDashDash = false;
  const operandIndices: number[] = [];
  for (let i = argStart; i < tokens.length; i += 1) {
    const tok = tokens[i] ?? "";
    if (!afterDashDash && tok === "--") {
      afterDashDash = true;
      continue;
    }
    if (!afterDashDash && tok.startsWith("-") && tok.length > 1) {
      if (tok === "-e" || tok === "--rsh" || tok === "--exclude" || tok === "--include" || tok === "--files-from") {
        i += 1;
      }
      continue;
    }
    operandIndices.push(i);
  }
  const sourceIndices = operandIndices.length >= 2 ? operandIndices.slice(0, -1) : operandIndices;
  return new Set(sourceIndices);
}

const TAR_VALUED_FLAGS = new Set([
  "-C",
  "--directory",
  "-f",
  "--file",
  "--exclude",
  "-X",
  "--exclude-from",
  "-T",
  "--files-from",
  "-I",
  "--use-compress-program",
  "-L",
  "--tape-length",
  "-b",
  "--blocking-factor",
  "-V",
  "--label",
  "-N",
  "--newer",
  "--after-date",
]);

function tarSourceOperandIndices(tokens: readonly string[], argStart: number): Set<number> {
  let afterDashDash = false;
  const sourceIndices: number[] = [];
  for (let i = argStart; i < tokens.length; i += 1) {
    const tok = tokens[i] ?? "";
    if (!afterDashDash && tok === "--") {
      afterDashDash = true;
      continue;
    }
    if (!afterDashDash && i === argStart && /^[A-Za-z]+$/u.test(tok)) {
      if (tok.includes("f")) {
        i += 1;
      }
      continue;
    }
    if (!afterDashDash && tok.startsWith("-") && tok.length > 1) {
      if (TAR_VALUED_FLAGS.has(tok)) {
        i += 1;
      } else if (
        !tok.startsWith("--") &&
        (tok.endsWith("f") || tok.endsWith("C") || tok.endsWith("X") || tok.endsWith("T"))
      ) {
        i += 1;
      }
      continue;
    }
    sourceIndices.push(i);
  }
  return new Set(sourceIndices);
}

const ZIP_VALUED_FLAGS = new Set(["-b", "-n", "-t", "-tt", "-P"]);

function zipSourceOperandIndices(tokens: readonly string[], argStart: number): Set<number> {
  let afterDashDash = false;
  const operandIndices: number[] = [];
  for (let i = argStart; i < tokens.length; i += 1) {
    const tok = tokens[i] ?? "";
    if (!afterDashDash && tok === "--") {
      afterDashDash = true;
      continue;
    }
    if (!afterDashDash && (tok === "-x" || tok === "--exclude")) {
      while (i + 1 < tokens.length && !(tokens[i + 1] ?? "").startsWith("-")) {
        i += 1;
      }
      continue;
    }
    if (!afterDashDash && tok.startsWith("-") && tok.length > 1) {
      if (ZIP_VALUED_FLAGS.has(tok)) {
        i += 1;
      }
      continue;
    }
    operandIndices.push(i);
  }
  const sourceIndices = operandIndices.length >= 2 ? operandIndices.slice(1) : operandIndices;
  return new Set(sourceIndices);
}

const GREP_VALUED_FLAGS = new Set([
  "-e",
  "--regexp",
  "-f",
  "--file",
  "-m",
  "--max-count",
  "-A",
  "--after-context",
  "-B",
  "--before-context",
  "-C",
  "--context",
  "--include",
  "--exclude",
  "--exclude-dir",
  "--exclude-from",
  "--label",
]);

const RG_VALUED_FLAGS = new Set([
  "-e",
  "--regexp",
  "-f",
  "--file",
  "-g",
  "--glob",
  "--iglob",
  "-t",
  "--type",
  "-T",
  "--type-not",
  "-m",
  "--max-count",
  "--max-depth",
  "-A",
  "--after-context",
  "-B",
  "--before-context",
  "-C",
  "--context",
  "-j",
  "--threads",
  "-M",
  "--max-columns",
  "-r",
  "--replace",
  "--color",
  "-E",
  "--encoding",
  "--ignore-file",
  "--pre",
  "--pre-glob",
]);

type WholeTreeSourceSelection = {
  indices: Set<number>;
  checkImplicitWorkdir: boolean;
};

function grepOrRgRecursiveSources(
  verb: string,
  tokens: readonly string[],
  argStart: number,
  pipedFromPrev: boolean,
): WholeTreeSourceSelection | null {
  const isRg = verb === "rg";
  const valuedFlags = isRg ? RG_VALUED_FLAGS : GREP_VALUED_FLAGS;
  let recursive = isRg;
  let hasExplicitPattern = false;
  let afterDashDash = false;
  const operandIndices: number[] = [];

  for (let i = argStart; i < tokens.length; i += 1) {
    const tok = tokens[i] ?? "";
    if (!afterDashDash && tok === "--") {
      afterDashDash = true;
      continue;
    }
    if (!afterDashDash && tok.startsWith("-") && tok.length > 1) {
      if (!isRg && (tok === "--recursive" || tok === "--dereference-recursive")) {
        recursive = true;
      }
      if (tok === "-e" || tok === "--regexp" || tok === "-f" || tok === "--file") {
        hasExplicitPattern = true;
        i += 1;
        continue;
      }
      if (tok.startsWith("--regexp=") || tok.startsWith("--file=")) {
        hasExplicitPattern = true;
        continue;
      }
      if (valuedFlags.has(tok)) {
        i += 1;
        continue;
      }
      if (!tok.startsWith("--")) {
        const shortFlags = tok.slice(1);
        const valuedChars = isRg ? /[efgmABCjtTrEM]/u : /[efmABC]/u;
        const valuedIdx = shortFlags.search(valuedChars);
        const flagPart = valuedIdx >= 0 ? shortFlags.slice(0, valuedIdx + 1) : shortFlags;
        if (!isRg && /[rR]/u.test(flagPart)) {
          recursive = true;
        }
        if (/[ef]/u.test(flagPart)) {
          hasExplicitPattern = true;
        }
        if (valuedIdx >= 0 && valuedIdx === shortFlags.length - 1) {
          i += 1;
        }
      }
      continue;
    }
    operandIndices.push(i);
  }

  if (!recursive) {
    return null;
  }
  const pathIndices = hasExplicitPattern ? operandIndices : operandIndices.slice(1);
  return {
    indices: new Set(pathIndices),
    checkImplicitWorkdir: pathIndices.length === 0 && !pipedFromPrev,
  };
}

const FIND_EXEC_ACTIONS = new Set(["-exec", "-execdir", "-ok", "-okdir"]);

function findExecSources(tokens: readonly string[], argStart: number): WholeTreeSourceSelection | null {
  let hasExec = false;
  for (let i = argStart; i < tokens.length; i += 1) {
    if (FIND_EXEC_ACTIONS.has(tokens[i] ?? "")) {
      hasExec = true;
      break;
    }
  }
  if (!hasExec) {
    return null;
  }

  let i = argStart;
  while (i < tokens.length) {
    const tok = tokens[i] ?? "";
    if (tok === "-H" || tok === "-L" || tok === "-P" || /^-O\d+$/u.test(tok)) {
      i += 1;
      continue;
    }
    if (tok === "-D") {
      i += 2;
      continue;
    }
    break;
  }

  const rootIndices: number[] = [];
  while (i < tokens.length) {
    const tok = tokens[i] ?? "";
    if (!tok || tok.startsWith("-") || tok === "(" || tok === ")" || tok === "!" || tok === ",") {
      break;
    }
    rootIndices.push(i);
    i += 1;
  }

  return {
    indices: new Set(rootIndices),
    checkImplicitWorkdir: rootIndices.length === 0,
  };
}

function selectWholeTreeSources(
  verb: string,
  tokens: readonly string[],
  argStart: number,
  pipedFromPrev: boolean,
): WholeTreeSourceSelection | null {
  if (verb === "cp") {
    const indices = cpRecursiveSourceIndices(tokens, argStart);
    return indices ? { indices, checkImplicitWorkdir: false } : null;
  }
  if (verb === "rsync") {
    return { indices: rsyncSourceOperandIndices(tokens, argStart), checkImplicitWorkdir: false };
  }
  if (verb === "tar") {
    return { indices: tarSourceOperandIndices(tokens, argStart), checkImplicitWorkdir: false };
  }
  if (verb === "zip") {
    return { indices: zipSourceOperandIndices(tokens, argStart), checkImplicitWorkdir: false };
  }
  if (ARCHIVE_OR_COPY_TOOLS.has(verb)) {
    const indices = new Set<number>();
    for (let i = argStart; i < tokens.length; i += 1) {
      if (!(tokens[i] ?? "").startsWith("-")) {
        indices.add(i);
      }
    }
    return { indices, checkImplicitWorkdir: false };
  }
  if (RECURSIVE_SEARCH_TOOLS.has(verb)) {
    return grepOrRgRecursiveSources(verb, tokens, argStart, pipedFromPrev);
  }
  if (verb === "find") {
    return findExecSources(tokens, argStart);
  }
  return null;
}

function wildcardExpandsStateDirEntries(
  joined: string,
  stateDirs: readonly string[],
  pendingLinks?: PendingLinks,
): boolean {
  const prefix = stripGlobTail(joined);
  if (!prefix) {
    return false;
  }
  const resolvedPrefix = resolveAsKernel(prefix, pendingLinks);
  if (!isSamePathAsStateDir(resolvedPrefix, stateDirs)) {
    return false;
  }
  const globIndex = joined.search(/[*?[]/u);
  const slashBeforeGlob = Math.max(joined.lastIndexOf("/", globIndex), joined.lastIndexOf("\\", globIndex));
  const afterStateDir = slashBeforeGlob >= 0 ? joined.slice(slashBeforeGlob + 1) : joined;
  const firstSegment = afterStateDir.split("/")[0] ?? "";
  return firstSegment === "*" || firstSegment === "**";
}

function isStateDirOrAncestor(candidate: string, stateDirs: readonly string[], pendingLinks?: PendingLinks): boolean {
  const lexical = path.resolve(candidate);
  const kernel = resolveAsKernel(candidate, pendingLinks);
  const canonical = resolveRealPathFollowingDanglingSymlinks(lexical);
  const canonicalKernel = kernel === lexical ? canonical : resolveRealPathFollowingDanglingSymlinks(kernel);
  const forms = [lexical, kernel, canonical, canonicalKernel];
  for (const form of forms) {
    for (const dir of stateDirs) {
      if (isPathInside(form, dir)) {
        return true;
      }
    }
  }
  return false;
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
 * Detects exec commands that directly read, copy, or archive
 * `<stateDir>/diagnostics` or gateway heap snapshots (including via `cd`,
 * relative paths, symlinks from `workdir`, `tar -C`, `sh -c`/`eval`, simple
 * `VAR=val` / `OLDPWD` / `PWD` expansion, or `file://` URLs).
 *
 * Gateway heap snapshots hold the gateway process's memory, so unsandboxed
 * exec access to `<stateDir>/diagnostics` is gated under the same Process
 * inspection Vault grant as `/proc/<pid>/mem`.
 *
 * Like `detectProcessInspection`, this is a speed bump rather than a hard
 * security boundary: ordinary reads, listings, searches, loops, variables, and
 * `find` filters under the state directory (workspaces, projects, databases,
 * config) are allowed unless they plainly target `<stateDir>/diagnostics` or
 * heap snapshots. The lasting boundaries are 1-hour snapshot retention,
 * admin-only creation, and sandbox jails.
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

  if (matchesFileUrlTargetingDiagnostics(command, stateDir, homeDir, protectedRoots)) {
    return detectedResult();
  }

  // Catch explicit heap-snapshot reads/searches directed at the state directory
  // or its ancestors (e.g. `cat ~/.1p/*/*/*.heapsnapshot`, `cd .. && cat */*/*.heapsnapshot`,
  // or `find ~ -name '*.heapsnapshot'`), while leaving `.heapsnapshot` files inside
  // workspaces or projects alone.
  const hasHeapSnapshotMention = HEAP_SNAPSHOT_MENTION.test(command);
  if (hasHeapSnapshotMention) {
    const rawStateDirRefs = findRawStateDirReferences(command, stateDir, homeDir, stateDirs);
    if (
      rawStateDirRefs.length > 0 ||
      (params.workdir !== undefined && isSamePathAsStateDir(params.workdir, stateDirs))
    ) {
      return detectedResult();
    }
  }

  let currentWorkdir = params.workdir ? path.resolve(params.workdir) : undefined;
  let previousWorkdir = env.OLDPWD?.trim() ? path.resolve(env.OLDPWD.trim()) : undefined;
  const pendingLinks: PendingLinks = new Map();
  const lineVars = new Map<string, string>();
  const segments = tokenizeShellSegments(command);

  for (const { tokens, pipedFromPrev } of segments) {
    // Track inline `VAR=value` assignments so `$VAR/diagnostics/...` resolves.
    for (const tok of tokens) {
      const assign = tok.match(/^([A-Za-z_]\w*)=(.+)$/u);
      if (assign) {
        const varName = assign[1] ?? "";
        const rawVal = assign[2] ?? "";
        const expandedVal = expandKnownPathPrefixes(
          rawVal,
          stateDir,
          homeDir,
          currentWorkdir,
          lineVars,
          previousWorkdir,
        );
        lineVars.set(varName, expandedVal);
      }
    }

    const { verb, argStart } = resolveSegmentCommandVerb(tokens);
    const wholeTreeSources = selectWholeTreeSources(verb, tokens, argStart, pipedFromPrev);
    let segmentWorkdir = currentWorkdir;

    // Track `set -- arg1 arg2` positional params for subsequent tokens in the same line.
    if (verb === "set") {
      const dashDash = tokens.indexOf("--", argStart);
      if (dashDash >= 0) {
        for (let idx = dashDash + 1; idx < tokens.length; idx += 1) {
          const val = expandKnownPathPrefixes(
            tokens[idx] ?? "",
            stateDir,
            homeDir,
            currentWorkdir,
            lineVars,
            previousWorkdir,
          );
          lineVars.set(String(idx - dashDash), val);
        }
      }
    }

    // Recurse on `eval <string>`.
    if (verb === "eval" && argStart < tokens.length) {
      const innerEval = tokens.slice(argStart).join(" ");
      const inner = detectGatewayDiagnosticsAccess(
        {
          command: innerEval,
          workdir: currentWorkdir,
          env,
          homedir: params.homedir,
        },
        recursionDepth + 1,
      );
      if (inner.detected) {
        return inner;
      }
    }

    // Recurse on `sh -c <string>` / `bash -c <string>`.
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

    // Track `ln -s <target> <link>` created in the same command line so subsequent
    // reads through `<link>` resolve to `<target>`.
    if (verb === "ln") {
      const operands: string[] = [];
      let isSymbolic = false;
      let afterDashDash = false;
      for (let i = argStart; i < tokens.length; i += 1) {
        const tok = tokens[i] ?? "";
        if (!afterDashDash && tok === "--") {
          afterDashDash = true;
          continue;
        }
        if (!afterDashDash && tok.startsWith("-")) {
          if (tok.includes("s") || tok === "--symbolic") {
            isSymbolic = true;
          }
          continue;
        }
        operands.push(tok);
      }
      if (operands.length >= 1) {
        const rawTarget = expandKnownPathPrefixes(
          operands[0] ?? "",
          stateDir,
          homeDir,
          segmentWorkdir,
          lineVars,
          previousWorkdir,
        );
        const joinedTarget = resolveCandidateFromBase(rawTarget, segmentWorkdir);
        if (joinedTarget) {
          if (candidateTargetsProtectedDiagnostics(joinedTarget, protectedRoots, pendingLinks)) {
            return detectedResult();
          }
          if (isSymbolic) {
            const rawLink =
              operands.length >= 2
                ? expandKnownPathPrefixes(
                    operands[1] ?? "",
                    stateDir,
                    homeDir,
                    segmentWorkdir,
                    lineVars,
                    previousWorkdir,
                  )
                : path.basename(joinedTarget);
            const joinedLink = resolveCandidateFromBase(rawLink, segmentWorkdir);
            if (joinedLink) {
              const resolvedTarget = resolveAsKernel(joinedTarget, pendingLinks);
              const linkDir = resolveAsKernel(path.dirname(joinedLink), pendingLinks);
              const linkPath = path.join(linkDir, path.basename(joinedLink));
              pendingLinks.set(linkPath, resolvedTarget);
            }
          }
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
      const rawTarget =
        targetArg === "-"
          ? previousWorkdir
          : targetArg
            ? expandKnownPathPrefixes(targetArg, stateDir, homeDir, currentWorkdir, lineVars, previousWorkdir)
            : (homeDir ?? undefined);
      if (rawTarget) {
        const joinedCd = resolveCandidateFromBase(rawTarget, currentWorkdir);
        if (joinedCd) {
          if (candidateTargetsProtectedDiagnostics(joinedCd, protectedRoots, pendingLinks)) {
            return detectedResult();
          }
          const nextWorkdir = resolveAsKernel(joinedCd, pendingLinks);
          if (hasHeapSnapshotMention && isStateDirOrAncestor(nextWorkdir, stateDirs, pendingLinks)) {
            return detectedResult();
          }
          previousWorkdir = currentWorkdir;
          currentWorkdir = nextWorkdir;
        }
      }
      continue;
    }

    if (wholeTreeSources?.checkImplicitWorkdir && segmentWorkdir) {
      const resolvedWorkdir = resolveAsKernel(segmentWorkdir, pendingLinks);
      if (
        isSamePathAsStateDir(resolvedWorkdir, stateDirs) ||
        directoryContainsDiagnosticsSymlink(resolvedWorkdir, protectedRoots)
      ) {
        return detectedResult();
      }
    }

    for (let i = 0; i < tokens.length; i += 1) {
      const token = tokens[i] ?? "";
      // Track `tar -C <dir>` / `--directory <dir>` so following members resolve against `<dir>`.
      if (verb === "tar" && (token === "-C" || token === "--directory") && i + 1 < tokens.length) {
        const nextRaw = expandKnownPathPrefixes(
          tokens[i + 1] ?? "",
          stateDir,
          homeDir,
          segmentWorkdir,
          lineVars,
          previousWorkdir,
        );
        const joinedDir = resolveCandidateFromBase(nextRaw, segmentWorkdir);
        if (joinedDir) {
          if (candidateTargetsProtectedDiagnostics(joinedDir, protectedRoots, pendingLinks)) {
            return detectedResult();
          }
          const nextTarDir = resolveAsKernel(joinedDir, pendingLinks);
          if (hasHeapSnapshotMention && isStateDirOrAncestor(nextTarDir, stateDirs, pendingLinks)) {
            return detectedResult();
          }
          segmentWorkdir = nextTarDir;
        }
        i += 1;
        continue;
      }
      if (verb === "tar" && (token.startsWith("-C") || token.startsWith("--directory="))) {
        const dirArg = token.startsWith("-C") ? token.slice(2) : token.slice("--directory=".length);
        const nextRaw = expandKnownPathPrefixes(dirArg, stateDir, homeDir, segmentWorkdir, lineVars, previousWorkdir);
        const joinedDir = resolveCandidateFromBase(nextRaw, segmentWorkdir);
        if (joinedDir) {
          if (candidateTargetsProtectedDiagnostics(joinedDir, protectedRoots, pendingLinks)) {
            return detectedResult();
          }
          const nextTarDir = resolveAsKernel(joinedDir, pendingLinks);
          if (hasHeapSnapshotMention && isStateDirOrAncestor(nextTarDir, stateDirs, pendingLinks)) {
            return detectedResult();
          }
          segmentWorkdir = nextTarDir;
        }
        continue;
      }

      const checkWholeTreeSource = wholeTreeSources?.indices.has(i) ?? false;

      const candidates = extractTokenPathCandidates(token);
      for (const raw of candidates) {
        const expanded = expandKnownPathPrefixes(raw, stateDir, homeDir, segmentWorkdir, lineVars, previousWorkdir);
        const joined = resolveCandidateFromBase(expanded, segmentWorkdir);
        if (!joined) {
          continue;
        }

        if (candidateTargetsProtectedDiagnostics(joined, protectedRoots, pendingLinks)) {
          return detectedResult();
        }

        if (hasHeapSnapshotMention && i >= argStart && !token.startsWith("-")) {
          const prefixToCheck = stripGlobTail(joined) ?? joined;
          if (isStateDirOrAncestor(prefixToCheck, stateDirs, pendingLinks)) {
            return detectedResult();
          }
        }

        if (checkWholeTreeSource) {
          if (/[*?[]/u.test(joined)) {
            if (wildcardExpandsStateDirEntries(joined, stateDirs, pendingLinks)) {
              return detectedResult();
            }
          } else {
            const resolved = resolveAsKernel(joined, pendingLinks);
            if (
              isSamePathAsStateDir(resolved, stateDirs) ||
              directoryContainsDiagnosticsSymlink(resolved, protectedRoots)
            ) {
              return detectedResult();
            }
          }
        }
      }
    }
  }

  return { detected: false, reasons: [], matchedPatterns: [] };
}
