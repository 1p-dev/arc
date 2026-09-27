import fs from "node:fs";
import path from "node:path";
import { isEnvAssignment } from "./dispatch-wrapper-resolution.js";
import { matchesExecAllowlistPattern } from "./exec-allowlist-pattern.js";
import type { ExecAllowlistEntry } from "./exec-approvals.js";
import { resolveExecWrapperTrustPlan } from "./exec-wrapper-trust-plan.js";
import { resolveExecutablePath as resolveExecutableCandidatePath } from "./executable-path.js";
import { expandHomePrefix } from "./home-dir.js";
import { isExecAffectingEnvVarName } from "./host-env-security.js";

export type ExecutableResolution = {
  rawExecutable: string;
  resolvedPath?: string;
  resolvedRealPath?: string;
  executableName: string;
};

export type CommandResolution = {
  execution: ExecutableResolution;
  policy: ExecutableResolution;
  effectiveArgv?: string[];
  wrapperChain?: string[];
  policyBlocked?: boolean;
  blockedWrapper?: string;
  /**
   * The leading `NAME=value` words of a shell segment, as written: the shell
   * sets them for the program and they are not the program. Absent for argv
   * commands, which have no such syntax.
   */
  envAssignments?: string[];
  /** The first leading assignment that can change what runs (`LD_PRELOAD=...`); the segment is then a miss. */
  blockedEnvAssignment?: string;
};

function isCommandResolution(
  resolution: CommandResolution | ExecutableResolution | null,
): resolution is CommandResolution {
  return Boolean(resolution && "execution" in resolution && "policy" in resolution);
}

function parseFirstToken(command: string): string | null {
  const trimmed = command.trim();
  if (!trimmed) {
    return null;
  }
  const first = trimmed[0];
  if (first === '"' || first === "'") {
    const end = trimmed.indexOf(first, 1);
    if (end > 1) {
      return trimmed.slice(1, end);
    }
    return trimmed.slice(1);
  }
  const match = /^[^\s]+/.exec(trimmed);
  return match ? match[0] : null;
}

function tryResolveRealpath(filePath: string | undefined): string | undefined {
  if (!filePath) {
    return undefined;
  }
  try {
    return fs.realpathSync(filePath);
  } catch {
    return undefined;
  }
}

function buildExecutableResolution(
  rawExecutable: string,
  params: {
    cwd?: string;
    env?: NodeJS.ProcessEnv;
  },
): ExecutableResolution {
  const resolvedPath = resolveExecutableCandidatePath(rawExecutable, {
    cwd: params.cwd,
    env: params.env,
  });
  const resolvedRealPath = tryResolveRealpath(resolvedPath);
  const executableName = resolvedPath ? path.basename(resolvedPath) : rawExecutable;
  return {
    rawExecutable,
    resolvedPath,
    resolvedRealPath,
    executableName,
  };
}

function buildCommandResolution(params: {
  rawExecutable: string;
  policyRawExecutable?: string;
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  effectiveArgv: string[];
  wrapperChain: string[];
  policyBlocked: boolean;
  blockedWrapper?: string;
  envAssignments?: string[];
  blockedEnvAssignment?: string;
}): CommandResolution {
  const execution = buildExecutableResolution(params.rawExecutable, params);
  const policy = params.policyRawExecutable ? buildExecutableResolution(params.policyRawExecutable, params) : execution;
  const resolution: CommandResolution = {
    execution,
    policy,
    effectiveArgv: params.effectiveArgv,
    wrapperChain: params.wrapperChain,
    policyBlocked: params.policyBlocked,
    blockedWrapper: params.blockedWrapper,
    ...(params.envAssignments && params.envAssignments.length > 0 ? { envAssignments: params.envAssignments } : {}),
    ...(params.blockedEnvAssignment ? { blockedEnvAssignment: params.blockedEnvAssignment } : {}),
  };
  // Compatibility getters for JS/tests while TS callers migrate to explicit targets.
  return Object.defineProperties(resolution, {
    rawExecutable: {
      get: () => execution.rawExecutable,
    },
    resolvedPath: {
      get: () => execution.resolvedPath,
    },
    resolvedRealPath: {
      get: () => execution.resolvedRealPath,
    },
    executableName: {
      get: () => execution.executableName,
    },
    policyResolution: {
      get: () => (policy === execution ? undefined : policy),
    },
  });
}

export function resolveCommandResolution(
  command: string,
  cwd?: string,
  env?: NodeJS.ProcessEnv,
): CommandResolution | null {
  const rawExecutable = parseFirstToken(command);
  if (!rawExecutable) {
    return null;
  }
  return buildCommandResolution({
    rawExecutable,
    effectiveArgv: [rawExecutable],
    wrapperChain: [],
    policyBlocked: false,
    cwd,
    env,
  });
}

/**
 * A POSIX shell segment's leading `NAME=value` words, split from the program
 * they are set for: `TZ=Europe/Malta date` runs `date`.
 */
function splitLeadingShellAssignments(argv: string[]): { assignments: string[]; argv: string[] } {
  let index = 0;
  while (index < argv.length && isEnvAssignment(argv[index] ?? "")) {
    index += 1;
  }
  return index === 0 ? { assignments: [], argv } : { assignments: argv.slice(0, index), argv: argv.slice(index) };
}

/**
 * The program an argv runs, through the wrappers the trust plan sees past.
 *
 * `shellAssignments` is for a segment a POSIX shell will read: its leading
 * `NAME=value` words set the program's environment and are not the program,
 * so `TZ=Europe/Malta date` is judged as `date` (mai asked about exactly that,
 * 2026-09-27). An assignment that can change what runs -- `PATH`, `LD_PRELOAD`,
 * `NODE_OPTIONS`, everything the host environment policy refuses
 * (`isExecAffectingEnvVarName`) -- blocks the segment, so it is a miss and
 * asks. An argv command (the node host's `system.run`) has no such syntax: a
 * first word with `=` in it is what it would try to execute, and stays so.
 */
export function resolveCommandResolutionFromArgv(
  argv: string[],
  cwd?: string,
  env?: NodeJS.ProcessEnv,
  options?: { shellAssignments?: boolean },
): CommandResolution | null {
  const split = options?.shellAssignments === true ? splitLeadingShellAssignments(argv) : { assignments: [], argv };
  const blockedEnvAssignment = split.assignments.find((assignment) =>
    isExecAffectingEnvVarName(assignment.slice(0, assignment.indexOf("="))),
  );
  const plan = resolveExecWrapperTrustPlan(split.argv);
  const effectiveArgv = plan.argv;
  const rawExecutable = effectiveArgv[0]?.trim();
  if (!rawExecutable) {
    return null;
  }
  return buildCommandResolution({
    rawExecutable,
    policyRawExecutable: plan.policyArgv[0]?.trim(),
    effectiveArgv,
    wrapperChain: plan.wrapperChain,
    policyBlocked: plan.policyBlocked || blockedEnvAssignment !== undefined,
    blockedWrapper: plan.blockedWrapper,
    envAssignments: split.assignments,
    blockedEnvAssignment,
    cwd,
    env,
  });
}

function resolveExecutableCandidatePathFromResolution(
  resolution: ExecutableResolution | null | undefined,
  cwd?: string,
): string | undefined {
  if (!resolution) {
    return undefined;
  }
  if (resolution.resolvedPath) {
    return resolution.resolvedPath;
  }
  const raw = resolution.rawExecutable?.trim();
  if (!raw) {
    return undefined;
  }
  const expanded = raw.startsWith("~") ? expandHomePrefix(raw) : raw;
  if (!expanded.includes("/") && !expanded.includes("\\")) {
    return undefined;
  }
  if (path.isAbsolute(expanded)) {
    return expanded;
  }
  const base = cwd && cwd.trim() ? cwd.trim() : process.cwd();
  return path.resolve(base, expanded);
}

export function resolveExecutionTargetResolution(
  resolution: CommandResolution | ExecutableResolution | null,
): ExecutableResolution | null {
  if (!resolution) {
    return null;
  }
  return isCommandResolution(resolution) ? resolution.execution : resolution;
}

export function resolvePolicyTargetResolution(
  resolution: CommandResolution | ExecutableResolution | null,
): ExecutableResolution | null {
  if (!resolution) {
    return null;
  }
  return isCommandResolution(resolution) ? resolution.policy : resolution;
}

export function resolveExecutionTargetCandidatePath(
  resolution: CommandResolution | ExecutableResolution | null,
  cwd?: string,
): string | undefined {
  return resolveExecutableCandidatePathFromResolution(
    isCommandResolution(resolution) ? resolution.execution : resolution,
    cwd,
  );
}

export function resolvePolicyTargetCandidatePath(
  resolution: CommandResolution | ExecutableResolution | null,
  cwd?: string,
): string | undefined {
  return resolveExecutableCandidatePathFromResolution(
    isCommandResolution(resolution) ? resolution.policy : resolution,
    cwd,
  );
}

export function resolveApprovalAuditCandidatePath(
  resolution: CommandResolution | null,
  cwd?: string,
): string | undefined {
  return resolvePolicyTargetCandidatePath(resolution, cwd);
}

// Legacy alias kept while callers migrate to explicit target naming.
export function resolveAllowlistCandidatePath(
  resolution: CommandResolution | ExecutableResolution | null,
  cwd?: string,
): string | undefined {
  return resolveExecutionTargetCandidatePath(resolution, cwd);
}

export function resolvePolicyAllowlistCandidatePath(
  resolution: CommandResolution | ExecutableResolution | null,
  cwd?: string,
): string | undefined {
  return resolvePolicyTargetCandidatePath(resolution, cwd);
}

function tryRealpath(value: string): string | null {
  try {
    return fs.realpathSync(value);
  } catch {
    return null;
  }
}

/** `/usr/bin/Python3.exe` -> `python3`, as program names are compared. */
function programName(value: string): string {
  const base = value.split(/[\\/]/u).pop() ?? value;
  const lower = base.toLowerCase();
  return lower.endsWith(".exe") ? lower.slice(0, -4) : lower;
}

/** The directories a PATH lookup searches, with their real paths as well. */
function pathLookupDirs(env: NodeJS.ProcessEnv | undefined): Set<string> {
  const raw = env?.PATH ?? env?.Path ?? process.env.PATH ?? "";
  const dirs = new Set<string>();
  for (const entry of raw.split(path.delimiter)) {
    const trimmed = entry.trim();
    if (!trimmed || !path.isAbsolute(trimmed)) {
      continue;
    }
    dirs.add(path.resolve(trimmed));
    const real = tryRealpath(trimmed);
    if (real) {
      dirs.add(real);
    }
  }
  return dirs;
}

/**
 * Whether the command reached this program the way a PATH lookup would: by
 * bare name, or by a path in one of PATH's directories. A same-named file
 * anywhere else (`./rsync`, a script in a workspace) is a different program.
 */
function isFoundByPathLookup(resolution: ExecutableResolution, env: NodeJS.ProcessEnv | undefined): boolean {
  const resolvedPath = resolution.resolvedPath;
  if (!resolvedPath) {
    return false;
  }
  const dirs = pathLookupDirs(env);
  if (dirs.has(path.dirname(path.resolve(resolvedPath)))) {
    return true;
  }
  const real = resolution.resolvedRealPath ?? tryRealpath(resolvedPath);
  return Boolean(real && dirs.has(path.dirname(real)));
}

function hasPathSyntax(pattern: string): boolean {
  return pattern.includes("/") || pattern.includes("\\") || pattern.includes("~");
}

/**
 * Whether one allow entry covers the program this command runs.
 *
 * "Can this computer use Python?" is per program (operator ruling,
 * 2026-09-24). A bare program name (`rsync`) covers that program wherever a
 * PATH lookup finds it. A path entry, which every entry written before that
 * ruling is, covers what its glob matches, and a plain path also covers the
 * same program reached another way: the same file through a symlinked alias
 * (`/bin/ssh` for a stored `/usr/bin/ssh`) and a program of the same name that
 * a PATH lookup finds elsewhere (a `node` that moved to `/usr/local/bin`).
 */
function allowEntryCovers(
  pattern: string,
  resolution: ExecutableResolution,
  env: NodeJS.ProcessEnv | undefined,
): boolean {
  const resolvedPath = resolution.resolvedPath;
  if (!resolvedPath) {
    return false;
  }
  if (!hasPathSyntax(pattern)) {
    return programName(pattern) === programName(resolvedPath) && isFoundByPathLookup(resolution, env);
  }
  if (matchesExecAllowlistPattern(pattern, resolvedPath)) {
    return true;
  }
  const expanded = pattern.startsWith("~") ? expandHomePrefix(pattern) : pattern;
  if (/[*?[\]{}]/u.test(expanded) || !path.isAbsolute(expanded)) {
    return false;
  }
  const storedReal = tryRealpath(expanded);
  const invokedReal = resolution.resolvedRealPath ?? tryRealpath(resolvedPath);
  if (storedReal && invokedReal && storedReal === invokedReal) {
    return true;
  }
  return programName(expanded) === programName(resolvedPath) && isFoundByPathLookup(resolution, env);
}

export type MatchAllowlistOptions = {
  /** The command's environment, for the PATH a lookup would search. */
  env?: NodeJS.ProcessEnv;
};

export function matchAllowlist(
  entries: ExecAllowlistEntry[],
  resolution: ExecutableResolution | null,
  options: MatchAllowlistOptions = {},
): ExecAllowlistEntry | null {
  // A blocked entry never allows anything; `matchBlockedProgram` reads those.
  const allowEntries = entries.filter((entry) => entry.blocked !== true);
  if (!allowEntries.length) {
    return null;
  }
  // A bare "*" wildcard allows any parsed executable command.
  // Check it before the resolvedPath guard so unresolved PATH lookups still
  // match (for example platform-specific executables without known extensions).
  const bareWild = allowEntries.find((e) => e.pattern?.trim() === "*");
  if (bareWild && resolution) {
    return bareWild;
  }
  if (!resolution?.resolvedPath) {
    return null;
  }
  for (const entry of allowEntries) {
    const pattern = entry.pattern?.trim();
    if (!pattern || pattern === "*") {
      continue;
    }
    if (allowEntryCovers(pattern, resolution, options.env)) {
      return entry;
    }
  }
  return null;
}

/**
 * The blocked entry that names the program this command runs, or null.
 * Blocking errs broad: a blocked name, or a blocked path's program name, stops
 * that program however it is invoked, on PATH or not.
 */
export function matchBlockedProgram(
  entries: ExecAllowlistEntry[],
  resolution: ExecutableResolution | null,
): ExecAllowlistEntry | null {
  const invoked = resolution?.resolvedPath ?? resolution?.rawExecutable ?? "";
  if (!invoked) {
    return null;
  }
  const name = programName(invoked);
  return (
    entries.find((entry) => {
      const pattern = entry.pattern?.trim();
      return entry.blocked === true && Boolean(pattern) && programName(pattern) === name;
    }) ?? null
  );
}

/** How an Always answer is stored under a permission mode: the bare program name when a PATH lookup finds it, else the path. */
export function allowAlwaysEntryPattern(pattern: string, env: NodeJS.ProcessEnv | undefined): string {
  if (!path.isAbsolute(pattern)) {
    return pattern;
  }
  const resolution: ExecutableResolution = {
    rawExecutable: programName(pattern),
    resolvedPath: pattern,
    executableName: programName(pattern),
  };
  return isFoundByPathLookup(resolution, env) ? path.basename(pattern) : pattern;
}

export type ExecArgvToken =
  | {
      kind: "empty";
      raw: string;
    }
  | {
      kind: "terminator";
      raw: string;
    }
  | {
      kind: "stdin";
      raw: string;
    }
  | {
      kind: "positional";
      raw: string;
    }
  | {
      kind: "option";
      raw: string;
      style: "long";
      flag: string;
      inlineValue?: string;
    }
  | {
      kind: "option";
      raw: string;
      style: "short-cluster";
      cluster: string;
      flags: string[];
    };

/**
 * Tokenizes a single argv entry into a normalized option/positional model.
 * Consumers can share this model to keep argv parsing behavior consistent.
 */
export function parseExecArgvToken(raw: string): ExecArgvToken {
  if (!raw) {
    return { kind: "empty", raw };
  }
  if (raw === "--") {
    return { kind: "terminator", raw };
  }
  if (raw === "-") {
    return { kind: "stdin", raw };
  }
  if (!raw.startsWith("-")) {
    return { kind: "positional", raw };
  }
  if (raw.startsWith("--")) {
    const eqIndex = raw.indexOf("=");
    if (eqIndex > 0) {
      return {
        kind: "option",
        raw,
        style: "long",
        flag: raw.slice(0, eqIndex),
        inlineValue: raw.slice(eqIndex + 1),
      };
    }
    return { kind: "option", raw, style: "long", flag: raw };
  }
  const cluster = raw.slice(1);
  return {
    kind: "option",
    raw,
    style: "short-cluster",
    cluster,
    flags: cluster.split("").map((entry) => `-${entry}`),
  };
}
