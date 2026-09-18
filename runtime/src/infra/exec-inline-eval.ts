import { normalizeExecutableToken } from "./exec-wrapper-resolution.js";

export type InterpreterInlineEvalHit = {
  executable: string;
  normalizedExecutable: string;
  flag: string;
  argv: string[];
};

type InterpreterFlagSpec = {
  names: readonly string[];
  exactFlags: ReadonlySet<string>;
  prefixFlags?: readonly string[];
};

const INTERPRETER_INLINE_EVAL_SPECS: readonly InterpreterFlagSpec[] = [
  { names: ["python", "python2", "python3", "pypy", "pypy3"], exactFlags: new Set(["-c"]) },
  {
    names: ["node", "nodejs", "bun", "deno"],
    exactFlags: new Set(["-e", "--eval", "-p", "--print"]),
  },
  { names: ["ruby"], exactFlags: new Set(["-e"]) },
  { names: ["perl"], exactFlags: new Set(["-e", "-E"]) },
  { names: ["php"], exactFlags: new Set(["-r"]) },
  { names: ["lua"], exactFlags: new Set(["-e"]) },
  { names: ["osascript"], exactFlags: new Set(["-e"]) },
];

const INTERPRETER_INLINE_EVAL_NAMES = new Set(INTERPRETER_INLINE_EVAL_SPECS.flatMap((entry) => entry.names));

function findInterpreterSpec(executable: string): InterpreterFlagSpec | null {
  const normalized = normalizeExecutableToken(executable);
  for (const spec of INTERPRETER_INLINE_EVAL_SPECS) {
    if (spec.names.includes(normalized)) {
      return spec;
    }
  }
  return null;
}

export function detectInterpreterInlineEvalArgv(argv: string[] | undefined | null): InterpreterInlineEvalHit | null {
  if (!Array.isArray(argv) || argv.length === 0) {
    return null;
  }
  const executable = argv[0]?.trim();
  if (!executable) {
    return null;
  }
  const spec = findInterpreterSpec(executable);
  if (!spec) {
    return null;
  }
  for (let idx = 1; idx < argv.length; idx += 1) {
    const token = argv[idx]?.trim();
    if (!token) {
      continue;
    }
    if (token === "--") {
      break;
    }
    const lower = token.toLowerCase();
    if (spec.exactFlags.has(lower)) {
      return {
        executable,
        normalizedExecutable: normalizeExecutableToken(executable),
        flag: lower,
        argv,
      };
    }
    if (spec.prefixFlags?.some((prefix) => lower.startsWith(prefix))) {
      return {
        executable,
        normalizedExecutable: normalizeExecutableToken(executable),
        flag: lower,
        argv,
      };
    }
  }
  return null;
}

export function describeInterpreterInlineEval(hit: InterpreterInlineEvalHit): string {
  return `${hit.normalizedExecutable} ${hit.flag}`;
}

/**
 * Keep the patterns an "always allow" answer may persist, and name the ones it
 * may not.
 *
 * An always-allow answer persists the PROGRAM, and the allowlist matches on the
 * program alone, so a standing entry for an interpreter is a standing grant to
 * run whatever that interpreter will evaluate. Nobody answering one
 * `python3 -c 'print(1)'` card agreed to that, and `security audit` already
 * reports such an entry as a finding. So the entry is never written, and the
 * answer stands for that run alone.
 */
export function splitAllowAlwaysPatterns(patterns: readonly (string | undefined | null)[]): {
  persist: string[];
  interpreters: string[];
} {
  const persist: string[] = [];
  const interpreters: string[] = [];
  for (const pattern of patterns) {
    const trimmed = pattern?.trim();
    if (!trimmed) {
      continue;
    }
    (isInterpreterLikeAllowlistPattern(trimmed) ? interpreters : persist).push(trimmed);
  }
  return { persist, interpreters };
}

/**
 * Whether an "always allow" answer to this request would leave anything behind.
 * The card asks the gateway rather than repeating the rule, so the button and
 * the write it promises can never disagree.
 */
export function allowAlwaysPersistsFor(params: { security?: string | null; resolvedPath?: string | null }): boolean {
  const security = typeof params.security === "string" ? params.security.trim() : "";
  if (security && security !== "allowlist") {
    return false;
  }
  return !isInterpreterLikeAllowlistPattern(params.resolvedPath);
}

export function isInterpreterLikeAllowlistPattern(pattern: string | undefined | null): boolean {
  const trimmed = pattern?.trim().toLowerCase() ?? "";
  if (!trimmed) {
    return false;
  }
  const normalized = normalizeExecutableToken(trimmed);
  if (INTERPRETER_INLINE_EVAL_NAMES.has(normalized)) {
    return true;
  }
  const basename = trimmed.replace(/\\/g, "/").split("/").pop() ?? trimmed;
  const withoutExe = basename.endsWith(".exe") ? basename.slice(0, -4) : basename;
  const strippedWildcards = withoutExe.replace(/[*?[\]{}()]/g, "");
  return INTERPRETER_INLINE_EVAL_NAMES.has(strippedWildcards);
}
