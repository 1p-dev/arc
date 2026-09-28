import path from "node:path";
import { isEverydayInvocation, isEverydayProgram } from "../canon/exec-permission-modes.js";
import {
  allowAlwaysEntryPattern,
  analyzeShellCommand,
  isAssignmentOnlySegment,
  isDirectoryBuiltinSegment,
  isLookupBuiltinSegment,
  isWindowsPlatform,
  matchAllowlist,
  resolveExecutionTargetCandidatePath,
  resolveExecutionTargetResolution,
  resolveCommandResolutionFromArgv,
  resolvePolicyTargetCandidatePath,
  resolvePolicyTargetResolution,
  writesFileByRedirect,
  type ExecCommandAnalysis,
  type ExecCommandSegment,
  type ExecutableResolution,
} from "./exec-approvals-analysis.js";
import type { ExecAllowlistEntry, ExecAsk, ExecSecurity } from "./exec-approvals.js";
import { splitAllowAlwaysPatterns } from "./exec-inline-eval.js";
import {
  DEFAULT_SAFE_BINS,
  SAFE_BIN_PROFILES,
  type SafeBinProfile,
  validateSafeBinArgv,
} from "./exec-safe-bin-policy.js";
import { isTrustedSafeBinPath } from "./exec-safe-bin-trust.js";
import {
  extractShellWrapperInlineCommand,
  isShellWrapperExecutable,
  normalizeExecutableToken,
} from "./exec-wrapper-resolution.js";
import { resolveExecWrapperTrustPlan } from "./exec-wrapper-trust-plan.js";
import { expandHomePrefix } from "./home-dir.js";
import { isExecAffectingEnvVarName } from "./host-env-security.js";
import { POSIX_INLINE_COMMAND_FLAGS, resolveInlineCommandMatch } from "./shell-inline-command.js";

export function normalizeSafeBins(entries?: readonly string[]): Set<string> {
  if (!Array.isArray(entries)) {
    return new Set();
  }
  const normalized = entries.map((entry) => entry.trim().toLowerCase()).filter((entry) => entry.length > 0);
  return new Set(normalized);
}

export function resolveSafeBins(entries?: readonly string[] | null): Set<string> {
  if (entries === undefined) {
    return normalizeSafeBins(DEFAULT_SAFE_BINS);
  }
  return normalizeSafeBins(entries ?? []);
}

export function isSafeBinUsage(params: {
  argv: string[];
  resolution: ExecutableResolution | null;
  safeBins: Set<string>;
  platform?: string | null;
  trustedSafeBinDirs?: ReadonlySet<string>;
  safeBinProfiles?: Readonly<Record<string, SafeBinProfile>>;
  isTrustedSafeBinPathFn?: typeof isTrustedSafeBinPath;
}): boolean {
  // Windows host exec uses PowerShell, which has different parsing/expansion rules.
  // Keep safeBins conservative there (require explicit allowlist entries).
  if (isWindowsPlatform(params.platform ?? process.platform)) {
    return false;
  }
  if (params.safeBins.size === 0) {
    return false;
  }
  const resolution = params.resolution;
  const execName = resolution?.executableName?.toLowerCase();
  if (!execName) {
    return false;
  }
  const matchesSafeBin = params.safeBins.has(execName);
  if (!matchesSafeBin) {
    return false;
  }
  if (!resolution?.resolvedPath) {
    return false;
  }
  const isTrustedPath = params.isTrustedSafeBinPathFn ?? isTrustedSafeBinPath;
  if (
    !isTrustedPath({
      resolvedPath: resolution.resolvedPath,
      trustedDirs: params.trustedSafeBinDirs,
    })
  ) {
    return false;
  }
  const argv = params.argv.slice(1);
  const safeBinProfiles = params.safeBinProfiles ?? SAFE_BIN_PROFILES;
  const profile = safeBinProfiles[execName];
  if (!profile) {
    return false;
  }
  return validateSafeBinArgv(argv, profile, { binName: execName });
}

function isPathScopedExecutableToken(token: string): boolean {
  return token.includes("/") || token.includes("\\");
}

export type ExecAllowlistEvaluation = {
  allowlistSatisfied: boolean;
  allowlistMatches: ExecAllowlistEntry[];
  segmentSatisfiedBy: ExecSegmentSatisfiedBy[];
};

export type ExecSegmentSatisfiedBy = "allowlist" | "safeBins" | "skills" | null;
export type SkillBinTrustEntry = {
  name: string;
  resolvedPath: string;
};
type ExecAllowlistContext = {
  allowlist: ExecAllowlistEntry[];
  safeBins: Set<string>;
  safeBinProfiles?: Readonly<Record<string, SafeBinProfile>>;
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  platform?: string | null;
  trustedSafeBinDirs?: ReadonlySet<string>;
  skillBins?: readonly SkillBinTrustEntry[];
  autoAllowSkills?: boolean;
  /**
   * The everyday programs (`EVERYDAY_PROGRAMS`) satisfy the allowlist by name,
   * when a PATH lookup found them. Set under the Most things permission mode.
   */
  everydayPrograms?: boolean;
  /**
   * A redirection that writes a file (`> out.txt`, `2>>err.log`) is part of an
   * allowed program's ordinary work, as `cp` and `sed -i` writing files are.
   * Set where the strict gates are off (Most things); elsewhere the part asks.
   */
  fileWrites?: boolean;
};

function pickExecAllowlistContext(params: ExecAllowlistContext): ExecAllowlistContext {
  return {
    allowlist: params.allowlist,
    safeBins: params.safeBins,
    safeBinProfiles: params.safeBinProfiles,
    cwd: params.cwd,
    env: params.env,
    platform: params.platform,
    trustedSafeBinDirs: params.trustedSafeBinDirs,
    skillBins: params.skillBins,
    autoAllowSkills: params.autoAllowSkills,
    everydayPrograms: params.everydayPrograms,
    fileWrites: params.fileWrites,
  };
}

/**
 * An everyday program reached by name, as a PATH lookup found it. A path the
 * command spelled out (`./git`, `/tmp/python3`) is not the everyday program
 * of that name, and is left to the list and the question. A few everyday
 * programs count only in a form that runs no code named in their arguments
 * (`isEverydayInvocation`: no `pandoc --filter`, no `mutool run`).
 */
function isEverydaySegment(segment: ExecCommandSegment): boolean {
  const execution = resolveExecutionTargetResolution(segment.resolution);
  const rawExecutable = execution?.rawExecutable?.trim() ?? "";
  if (!execution?.resolvedPath || !rawExecutable || isPathScopedExecutableToken(rawExecutable)) {
    return false;
  }
  const argv =
    segment.resolution?.effectiveArgv && segment.resolution.effectiveArgv.length > 0
      ? segment.resolution.effectiveArgv
      : segment.argv;
  return (
    isEverydayProgram(execution.executableName) && isEverydayInvocation([execution.executableName, ...argv.slice(1)])
  );
}

/**
 * Whether a line has moved its working directory (`cd`) by the segment being
 * judged. After that, a program named by a relative path (`./build.sh`) is not
 * the file the resolution found from the starting directory, so it is judged
 * unknown and asks.
 */
type DirectoryState = { moved: boolean };

function normalizeSkillBinName(value: string | undefined): string | null {
  const trimmed = value?.trim().toLowerCase();
  return trimmed && trimmed.length > 0 ? trimmed : null;
}

function normalizeSkillBinResolvedPath(value: string | undefined): string | null {
  const trimmed = value?.trim();
  if (!trimmed) {
    return null;
  }
  const resolved = path.resolve(trimmed);
  if (process.platform === "win32") {
    return resolved.replace(/\\/g, "/").toLowerCase();
  }
  return resolved;
}

function buildSkillBinTrustIndex(entries: readonly SkillBinTrustEntry[] | undefined): Map<string, Set<string>> {
  const trustByName = new Map<string, Set<string>>();
  if (!entries || entries.length === 0) {
    return trustByName;
  }
  for (const entry of entries) {
    const name = normalizeSkillBinName(entry.name);
    const resolvedPath = normalizeSkillBinResolvedPath(entry.resolvedPath);
    if (!name || !resolvedPath) {
      continue;
    }
    const paths = trustByName.get(name) ?? new Set<string>();
    paths.add(resolvedPath);
    trustByName.set(name, paths);
  }
  return trustByName;
}

function isSkillAutoAllowedSegment(params: {
  segment: ExecCommandSegment;
  allowSkills: boolean;
  skillBinTrust: ReadonlyMap<string, ReadonlySet<string>>;
}): boolean {
  if (!params.allowSkills) {
    return false;
  }
  const resolution = params.segment.resolution;
  const execution = resolveExecutionTargetResolution(resolution);
  if (!execution?.resolvedPath) {
    return false;
  }
  const rawExecutable = execution.rawExecutable?.trim() ?? "";
  if (!rawExecutable || isPathScopedExecutableToken(rawExecutable)) {
    return false;
  }
  const executableName = normalizeSkillBinName(execution.executableName);
  const resolvedPath = normalizeSkillBinResolvedPath(execution.resolvedPath);
  if (!executableName || !resolvedPath) {
    return false;
  }
  return Boolean(params.skillBinTrust.get(executableName)?.has(resolvedPath));
}

function evaluateSegments(
  segments: ExecCommandSegment[],
  params: ExecAllowlistContext,
  directory: DirectoryState = { moved: false },
): {
  satisfied: boolean;
  matches: ExecAllowlistEntry[];
  segmentSatisfiedBy: ExecSegmentSatisfiedBy[];
} {
  const matches: ExecAllowlistEntry[] = [];
  const skillBinTrust = buildSkillBinTrustIndex(params.skillBins);
  const allowSkills = params.autoAllowSkills === true && skillBinTrust.size > 0;
  const segmentSatisfiedBy: ExecSegmentSatisfiedBy[] = [];

  const satisfied = segments.every((segment) => {
    if (segment.resolution?.policyBlocked === true) {
      segmentSatisfiedBy.push(null);
      return false;
    }
    // `cd dir && ...` runs no program of its own: the line is judged by the rest.
    if (isDirectoryBuiltinSegment(segment)) {
      directory.moved = true;
      segmentSatisfiedBy.push("allowlist");
      return true;
    }
    // `command -v gws` and `type gws` only look a name up, like `which`.
    if (isLookupBuiltinSegment(segment)) {
      segmentSatisfiedBy.push("allowlist");
      return true;
    }
    // `X=1` runs nothing; `PATH=/tmp/x` changes what every later part runs, so it asks.
    if (isAssignmentOnlySegment(segment)) {
      const harmless = segment.argv.every((word) => !isExecAffectingEnvVarName(word.slice(0, word.indexOf("="))));
      segmentSatisfiedBy.push(harmless ? "allowlist" : null);
      return harmless;
    }
    if (directory.moved) {
      const raw = resolveExecutionTargetResolution(segment.resolution)?.rawExecutable?.trim() ?? segment.argv[0] ?? "";
      if (isPathScopedExecutableToken(raw) && !path.isAbsolute(raw)) {
        segmentSatisfiedBy.push(null);
        return false;
      }
    }
    const effectiveArgv =
      segment.resolution?.effectiveArgv && segment.resolution.effectiveArgv.length > 0
        ? segment.resolution.effectiveArgv
        : segment.argv;
    const allowlistSegment = effectiveArgv === segment.argv ? segment : { ...segment, argv: effectiveArgv };
    const executableResolution = resolvePolicyTargetResolution(segment.resolution);
    const candidatePath = resolvePolicyTargetCandidatePath(segment.resolution, params.cwd);
    const candidateResolution =
      candidatePath && executableResolution
        ? { ...executableResolution, resolvedPath: candidatePath }
        : executableResolution;
    const executableMatch = matchAllowlist(params.allowlist, candidateResolution, { env: params.env });
    const inlineCommand = extractShellWrapperInlineCommand(allowlistSegment.argv);
    const shellPositionalArgvCandidatePath = resolveShellWrapperPositionalArgvCandidatePath({
      segment: allowlistSegment,
      cwd: params.cwd,
      env: params.env,
    });
    const shellPositionalArgvMatch = shellPositionalArgvCandidatePath
      ? matchAllowlist(params.allowlist, {
          rawExecutable: shellPositionalArgvCandidatePath,
          resolvedPath: shellPositionalArgvCandidatePath,
          executableName: path.basename(shellPositionalArgvCandidatePath),
        })
      : null;
    const shellScriptCandidatePath =
      inlineCommand === null
        ? resolveShellWrapperScriptCandidatePath({
            segment: allowlistSegment,
            cwd: params.cwd,
          })
        : undefined;
    const shellScriptMatch = shellScriptCandidatePath
      ? matchAllowlist(params.allowlist, {
          rawExecutable: shellScriptCandidatePath,
          resolvedPath: shellScriptCandidatePath,
          executableName: path.basename(shellScriptCandidatePath),
        })
      : null;
    const match = executableMatch ?? shellPositionalArgvMatch ?? shellScriptMatch;
    if (match) {
      matches.push(match);
    }
    const safe = isSafeBinUsage({
      argv: effectiveArgv,
      resolution: resolveExecutionTargetResolution(segment.resolution),
      safeBins: params.safeBins,
      safeBinProfiles: params.safeBinProfiles,
      platform: params.platform,
      trustedSafeBinDirs: params.trustedSafeBinDirs,
    });
    const skillAllow = isSkillAutoAllowedSegment({
      segment,
      allowSkills,
      skillBinTrust,
    });
    const everyday = params.everydayPrograms === true && isEverydaySegment(segment);
    // A safe bin reads its input and nothing else, so a file redirected into
    // or out of it (`sort < secrets`) is past what makes it safe.
    const safeWithoutFiles = safe && (segment.fileRedirects?.length ?? 0) === 0;
    const program: ExecSegmentSatisfiedBy =
      match || everyday ? "allowlist" : safeWithoutFiles ? "safeBins" : skillAllow ? "skills" : null;
    // Where the strict gates stand, writing a file through a redirection asks
    // however the program is allowed, as a heredoc does.
    const by = program && writesFileByRedirect(segment) && params.fileWrites !== true ? null : program;
    segmentSatisfiedBy.push(by);
    return Boolean(by);
  });

  return { satisfied, matches, segmentSatisfiedBy };
}

function resolveAnalysisSegmentGroups(analysis: ExecCommandAnalysis): ExecCommandSegment[][] {
  if (analysis.chains) {
    return analysis.chains;
  }
  return [analysis.segments];
}

export function evaluateExecAllowlist(
  params: {
    analysis: ExecCommandAnalysis;
    /** Carried across the parts of one line, so a `cd` in one part counts in the next. */
    directory?: DirectoryState;
  } & ExecAllowlistContext,
): ExecAllowlistEvaluation {
  const allowlistMatches: ExecAllowlistEntry[] = [];
  const segmentSatisfiedBy: ExecSegmentSatisfiedBy[] = [];
  if (!params.analysis.ok || params.analysis.segments.length === 0) {
    return { allowlistSatisfied: false, allowlistMatches, segmentSatisfiedBy };
  }

  const allowlistContext = pickExecAllowlistContext(params);
  const hasChains = Boolean(params.analysis.chains);
  const directory = params.directory ?? { moved: false };
  for (const group of resolveAnalysisSegmentGroups(params.analysis)) {
    const result = evaluateSegments(group, allowlistContext, directory);
    if (!result.satisfied) {
      if (!hasChains) {
        return {
          allowlistSatisfied: false,
          allowlistMatches: result.matches,
          segmentSatisfiedBy: result.segmentSatisfiedBy,
        };
      }
      return { allowlistSatisfied: false, allowlistMatches: [], segmentSatisfiedBy: [] };
    }
    allowlistMatches.push(...result.matches);
    segmentSatisfiedBy.push(...result.segmentSatisfiedBy);
  }
  return { allowlistSatisfied: true, allowlistMatches, segmentSatisfiedBy };
}

export type ExecAllowlistAnalysis = {
  analysisOk: boolean;
  allowlistSatisfied: boolean;
  allowlistMatches: ExecAllowlistEntry[];
  segments: ExecCommandSegment[];
  segmentSatisfiedBy: ExecSegmentSatisfiedBy[];
};

function hasSegmentExecutableMatch(segment: ExecCommandSegment, predicate: (token: string) => boolean): boolean {
  const execution = resolveExecutionTargetResolution(segment.resolution);
  const candidates = [execution?.executableName, execution?.rawExecutable, segment.argv[0]];
  for (const candidate of candidates) {
    const trimmed = candidate?.trim();
    if (!trimmed) {
      continue;
    }
    if (predicate(trimmed)) {
      return true;
    }
  }
  return false;
}

function isShellWrapperSegment(segment: ExecCommandSegment): boolean {
  return hasSegmentExecutableMatch(segment, isShellWrapperExecutable);
}

const SHELL_WRAPPER_OPTIONS_WITH_VALUE = new Set([
  "-c",
  "--command",
  "-o",
  "-O",
  "+O",
  "--rcfile",
  "--init-file",
  "--startup-file",
]);

function resolveShellWrapperScriptCandidatePath(params: {
  segment: ExecCommandSegment;
  cwd?: string;
}): string | undefined {
  if (!isShellWrapperSegment(params.segment)) {
    return undefined;
  }

  const argv = params.segment.argv;
  if (!Array.isArray(argv) || argv.length < 2) {
    return undefined;
  }

  let idx = 1;
  while (idx < argv.length) {
    const token = argv[idx]?.trim() ?? "";
    if (!token) {
      idx += 1;
      continue;
    }
    if (token === "--") {
      idx += 1;
      break;
    }
    if (token === "-c" || token === "--command") {
      return undefined;
    }
    if (/^-[^-]*c[^-]*$/i.test(token)) {
      return undefined;
    }
    if (token === "-s" || /^-[^-]*s[^-]*$/i.test(token)) {
      return undefined;
    }
    if (SHELL_WRAPPER_OPTIONS_WITH_VALUE.has(token)) {
      idx += 2;
      continue;
    }
    if (token.startsWith("-") || token.startsWith("+")) {
      idx += 1;
      continue;
    }
    break;
  }

  const scriptToken = argv[idx]?.trim();
  if (!scriptToken) {
    return undefined;
  }
  if (path.isAbsolute(scriptToken)) {
    return scriptToken;
  }

  const expanded = scriptToken.startsWith("~") ? expandHomePrefix(scriptToken) : scriptToken;
  const base = params.cwd && params.cwd.trim().length > 0 ? params.cwd : process.cwd();
  return path.resolve(base, expanded);
}

function resolveShellWrapperPositionalArgvCandidatePath(params: {
  segment: ExecCommandSegment;
  cwd?: string;
  env?: NodeJS.ProcessEnv;
}): string | undefined {
  if (!isShellWrapperSegment(params.segment)) {
    return undefined;
  }

  const argv = params.segment.argv;
  if (!Array.isArray(argv) || argv.length < 4) {
    return undefined;
  }

  const wrapper = normalizeExecutableToken(argv[0] ?? "");
  if (!["ash", "bash", "dash", "fish", "ksh", "sh", "zsh"].includes(wrapper)) {
    return undefined;
  }

  const inlineMatch = resolveInlineCommandMatch(argv, POSIX_INLINE_COMMAND_FLAGS, {
    allowCombinedC: true,
  });
  if (inlineMatch.valueTokenIndex === null || !inlineMatch.command) {
    return undefined;
  }
  if (!isDirectShellPositionalCarrierInvocation(inlineMatch.command)) {
    return undefined;
  }

  const carriedExecutable = argv
    .slice(inlineMatch.valueTokenIndex + 1)
    .map((token) => token.trim())
    .find((token) => token.length > 0);
  if (!carriedExecutable) {
    return undefined;
  }

  const resolution = resolveCommandResolutionFromArgv([carriedExecutable], params.cwd, params.env);
  return resolveExecutionTargetCandidatePath(resolution, params.cwd);
}

function isDirectShellPositionalCarrierInvocation(command: string): boolean {
  const trimmed = command.trim();
  if (trimmed.length === 0) {
    return false;
  }

  // Keep carrier matching strict: only allow direct `$0` execution with positional arguments.
  // This prevents payloads like `echo blocked; $0 "$1"` from satisfying allowlist checks.
  const shellWhitespace = String.raw`[^\S\r\n]+`;
  const positionalZero = String.raw`(?:\$(?:0|\{0\})|"\$(?:0|\{0\})")`;
  const positionalArg = String.raw`(?:\$(?:[@*]|[1-9]|\{[@*1-9]\})|"\$(?:[@*]|[1-9]|\{[@*1-9]\})")`;
  return new RegExp(
    `^(?:exec${shellWhitespace}(?:--${shellWhitespace})?)?${positionalZero}(?:${shellWhitespace}${positionalArg})*$`,
    "u",
  ).test(trimmed);
}

function collectAllowAlwaysPatterns(params: {
  segment: ExecCommandSegment;
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  platform?: string | null;
  depth: number;
  out: Set<string>;
}) {
  if (params.depth >= 3) {
    return;
  }

  // A segment the resolution already blocked (a wrapper, or an assignment that
  // changes what runs) stores nothing: an entry would not stop it asking.
  if (params.segment.resolution?.policyBlocked === true) {
    return;
  }
  // Leading `NAME=value` words are not the program: `TZ=UTC bash -c "ls"` keeps
  // `ls`, as the plain line does, not `bash`.
  const assignmentCount = params.segment.resolution?.envAssignments?.length ?? 0;
  const programArgv = assignmentCount > 0 ? params.segment.argv.slice(assignmentCount) : params.segment.argv;
  const trustPlan = resolveExecWrapperTrustPlan(programArgv);
  if (trustPlan.policyBlocked) {
    return;
  }
  const segment =
    trustPlan.argv === programArgv
      ? { ...params.segment, argv: programArgv }
      : {
          raw: trustPlan.argv.join(" "),
          argv: trustPlan.argv,
          resolution: resolveCommandResolutionFromArgv(trustPlan.argv, params.cwd, params.env),
        };

  const candidatePath = resolveExecutionTargetCandidatePath(segment.resolution, params.cwd);
  if (!candidatePath) {
    return;
  }
  if (!trustPlan.shellWrapperExecutable) {
    params.out.add(candidatePath);
    return;
  }
  const positionalArgvPath = resolveShellWrapperPositionalArgvCandidatePath({
    segment,
    cwd: params.cwd,
    env: params.env,
  });
  if (positionalArgvPath) {
    params.out.add(positionalArgvPath);
    return;
  }
  const inlineCommand = trustPlan.shellInlineCommand ?? extractShellWrapperInlineCommand(segment.argv);
  if (!inlineCommand) {
    const scriptPath = resolveShellWrapperScriptCandidatePath({
      segment,
      cwd: params.cwd,
    });
    if (scriptPath) {
      params.out.add(scriptPath);
    }
    return;
  }
  const nested = analyzeShellCommand({
    command: inlineCommand,
    cwd: params.cwd,
    env: params.env,
    platform: params.platform,
  });
  if (!nested.ok) {
    return;
  }
  for (const nestedSegment of nested.segments) {
    collectAllowAlwaysPatterns({
      segment: nestedSegment,
      cwd: params.cwd,
      env: params.env,
      platform: params.platform,
      depth: params.depth + 1,
      out: params.out,
    });
  }
}

/**
 * Derive persisted allowlist patterns for an "allow always" decision.
 * When a command is wrapped in a shell (for example `zsh -lc "<cmd>"`),
 * persist the inner executable(s) rather than the shell binary.
 */
export function resolveAllowAlwaysPatterns(params: {
  segments: ExecCommandSegment[];
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  platform?: string | null;
}): string[] {
  const patterns = new Set<string>();
  for (const segment of params.segments) {
    collectAllowAlwaysPatterns({
      segment,
      cwd: params.cwd,
      env: params.env,
      platform: params.platform,
      depth: 0,
      out: patterns,
    });
  }
  return Array.from(patterns);
}

/**
 * Evaluates allowlist for shell commands (including &&, ||, ;) and returns analysis metadata.
 */
export function evaluateShellAllowlist(
  params: {
    command: string;
    env?: NodeJS.ProcessEnv;
  } & ExecAllowlistContext,
): ExecAllowlistAnalysis {
  const allowlistContext = pickExecAllowlistContext(params);
  const analysisFailure = (): ExecAllowlistAnalysis => ({
    analysisOk: false,
    allowlistSatisfied: false,
    allowlistMatches: [],
    segments: [],
    segmentSatisfiedBy: [],
  });

  // One reading of the whole line; its parts (split at `;`, `&&`, `||` and
  // line breaks) are judged in order, carrying a `cd` from one to the next,
  // and the verdict stops at the first part nothing lets through.
  const analysis = analyzeShellCommand({
    command: params.command,
    cwd: params.cwd,
    env: params.env,
    platform: params.platform,
  });
  if (!analysis.ok) {
    return analysisFailure();
  }

  const allowlistMatches: ExecAllowlistEntry[] = [];
  const segments: ExecCommandSegment[] = [];
  const segmentSatisfiedBy: ExecSegmentSatisfiedBy[] = [];
  const directory: DirectoryState = { moved: false };

  for (const part of analysis.chains ?? [analysis.segments]) {
    segments.push(...part);
    const evaluation = evaluateExecAllowlist({
      analysis: { ok: true, segments: part },
      ...allowlistContext,
      directory,
    });
    allowlistMatches.push(...evaluation.allowlistMatches);
    segmentSatisfiedBy.push(...evaluation.segmentSatisfiedBy);
    if (!evaluation.allowlistSatisfied) {
      return {
        analysisOk: true,
        allowlistSatisfied: false,
        allowlistMatches,
        segments,
        segmentSatisfiedBy,
      };
    }
  }

  return {
    analysisOk: true,
    allowlistSatisfied: true,
    allowlistMatches,
    segments,
    segmentSatisfiedBy,
  };
}

/**
 * Every segment of a command, or null when any part of it cannot be read.
 *
 * `evaluateShellAllowlist` stops at the first unsatisfied part of an `&&` / `;`
 * chain, which is right for a verdict and wrong for anything that needs the
 * whole command: an Always allow that read its segments stored `git` for
 * `git status && ls -la`, so the identical chain asked again (#792). This
 * reads the same parts the same way, without stopping.
 */
export function analyzeCompleteShellCommand(params: {
  command: string;
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  platform?: string | null;
}): ExecCommandSegment[] | null {
  const analysis = analyzeShellCommand({
    command: params.command,
    cwd: params.cwd,
    env: params.env,
    platform: params.platform,
  });
  return analysis.ok ? analysis.segments : null;
}

/**
 * Every segment of a command and what lets each run, judged one by one without
 * stopping at the first that nothing does; null when any part cannot be read.
 *
 * `evaluateShellAllowlist` stops at the first unsatisfied part, so a card that
 * named its programs from it asked mai's operator about `cd` alone for
 * `cd dir && weasyprint ... | tail -5; pdfinfo ... | grep ...; pdftoppm ... && ls`
 * (2026-09-28). The card names what this finds instead.
 */
export function evaluateCompleteShellAllowlist(
  params: {
    command: string;
    env?: NodeJS.ProcessEnv;
  } & ExecAllowlistContext,
): { segments: ExecCommandSegment[]; segmentSatisfiedBy: ExecSegmentSatisfiedBy[] } | null {
  const segments = analyzeCompleteShellCommand(params);
  if (!segments) {
    return null;
  }
  const context = pickExecAllowlistContext(params);
  const directory: DirectoryState = { moved: false };
  const segmentSatisfiedBy = segments.map(
    (segment) => evaluateSegments([segment], context, directory).segmentSatisfiedBy[0] ?? null,
  );
  return { segments, segmentSatisfiedBy };
}

/**
 * Why the identical command would still ask after an Always allow.
 *
 * - `policy`: the agent's exec security is not `allowlist`, so there is no list to add to.
 * - `ask-always`: the agent asks before every command, whatever its list holds.
 * - `gate`: a heredoc, a redirect that writes a file (where the strict gates stand), inline code or an obfuscated command always asks.
 * - `unreadable`: the allowlist cannot read the command's shell syntax (a subshell, `&`, `$'...'`), so it has no programs to name.
 * - `interpreter`: a program that runs whatever code it is given gets no standing entry.
 * - `unnamed-part`: a part of it is no program a rule can name (`export`, `read`, a program that is not installed).
 */
export type AllowAlwaysShortfall = "policy" | "ask-always" | "gate" | "unreadable" | "interpreter" | "unnamed-part";

export type AllowAlwaysPlan = {
  /** The patterns an Always allow adds to the agent's allowlist. */
  keep: string[];
  /** Programs left out of `keep`, because an entry for one admits any code it is given. */
  interpreters: string[];
  /** Why the identical command would still ask afterwards; absent when it would run without a card. */
  shortfall?: AllowAlwaysShortfall;
};

/**
 * What an Always allow on this command keeps, and whether the identical
 * command then runs without asking (#792).
 *
 * The card offers the button, the host writes the entries and the follow-up
 * tells the agent what it got, all from this one answer. Before it, the card
 * judged by the first program alone and read an unparsed command (no first
 * program) as "will persist", so an operator on mai answered Always allow four
 * times to a command that stored nothing and asked every time.
 */
export function planAllowAlways(
  params: {
    command: string;
    security: ExecSecurity;
    ask: ExecAsk;
    /** A gate that asks whatever the list holds. Inline code also stores nothing. */
    gate?: "heredoc" | "file-redirect" | "inline-eval" | "obfuscation" | "recursive-force-delete";
    /**
     * Under a permission mode, Always saves an interpreter like any program
     * (the operator's decision 5 of 2026-09-24, undoing f52ffdd6e): inline
     * code is gated by the mode instead.
     */
    interpretersAllowed?: boolean;
    /**
     * Under a mode an Always answer is stored by program name when PATH finds
     * the program (`allowAlwaysEntryPattern`), so the plan keeps that form.
     */
    storeProgramNames?: boolean;
  } & ExecAllowlistContext,
): AllowAlwaysPlan {
  if (params.security !== "allowlist") {
    return { keep: [], interpreters: [], shortfall: "policy" };
  }
  const evaluation = evaluateCompleteShellAllowlist(params);
  if (!evaluation) {
    return { keep: [], interpreters: [], shortfall: "unreadable" };
  }
  // What runs without asking already (a `cd`, an everyday program under Most
  // things, a program on the list) is not kept again: Always adds only the
  // programs the card asked about.
  const asked = evaluation.segments.filter((_, index) => !evaluation.segmentSatisfiedBy[index]);
  const patterns =
    params.gate === "inline-eval" || params.gate === "recursive-force-delete"
      ? []
      : resolveAllowAlwaysPatterns({ segments: asked, cwd: params.cwd, env: params.env, platform: params.platform });
  const split = params.interpretersAllowed
    ? { persist: patterns, interpreters: [] }
    : splitAllowAlwaysPatterns(patterns);
  const interpreters = split.interpreters;
  const persist = params.storeProgramNames
    ? [...new Set(split.persist.map((pattern) => allowAlwaysEntryPattern(pattern, params.env)))]
    : split.persist;
  const planned = (shortfall?: AllowAlwaysShortfall): AllowAlwaysPlan =>
    shortfall ? { keep: persist, interpreters, shortfall } : { keep: persist, interpreters };
  if (params.ask === "always") {
    return planned("ask-always");
  }
  if (params.gate) {
    return planned("gate");
  }
  if (interpreters.length > 0) {
    return planned("interpreter");
  }
  const repeat = evaluateShellAllowlist({
    ...pickExecAllowlistContext(params),
    command: params.command,
    allowlist: [...params.allowlist, ...persist.map((pattern) => ({ pattern }))],
  });
  if (!repeat.analysisOk) {
    return planned("unreadable");
  }
  return planned(repeat.allowlistSatisfied ? undefined : "unnamed-part");
}
