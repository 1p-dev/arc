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
 * Beside `exec-obfuscation-detect.ts`, and deliberately the same shape: a pure
 * function of the command text with no configuration and no I/O.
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
