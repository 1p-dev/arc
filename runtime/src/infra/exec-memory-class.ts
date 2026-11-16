import { analyzeShellCommand, resolvePlannedSegmentArgv } from "./exec-approvals-analysis.js";
import { normalizeExecutableToken } from "./exec-wrapper-tokens.js";

/**
 * The resolved class of a command. `explicit` is never asked for by name: it
 * is what a caller-supplied `memoryMiB` cap resolves to.
 */
export type ExecMemoryClass = "standard" | "lightweight" | "explicit";

/** The classes a caller may name in `memoryClass`. */
export type RequestableExecMemoryClass = Exclude<ExecMemoryClass, "explicit">;

const AUTO_LIGHTWEIGHT_EXECUTABLES = new Set([
  "[",
  ":",
  "basename",
  "cat",
  "cd",
  "chmod",
  "chown",
  "cksum",
  "cmp",
  "cp",
  "curl",
  "cut",
  "date",
  "df",
  "dirname",
  "du",
  "echo",
  "false",
  "file",
  "free",
  "getent",
  "grep",
  "groups",
  "head",
  "hostname",
  "id",
  "ip",
  "journalctl",
  "kill",
  "ln",
  "ls",
  "mkdir",
  "mktemp",
  "mv",
  "od",
  "paste",
  "pgrep",
  "pidof",
  "ping",
  "pkill",
  "printenv",
  "printf",
  "ps",
  "pwd",
  "readlink",
  "realpath",
  "rm",
  "rmdir",
  "scp",
  "sed",
  "seq",
  "sftp",
  "sleep",
  "ss",
  "ssh",
  "stat",
  "systemctl",
  "tail",
  "tee",
  "test",
  "touch",
  "tr",
  "true",
  "umask",
  "uname",
  "uniq",
  "uptime",
  "wc",
  "wget",
  "which",
  "who",
  "whoami",
]);

const AUTO_LIGHTWEIGHT_SUBCOMMANDS = new Map<string, ReadonlySet<string>>([
  ["zfs", new Set(["get", "groupspace", "holds", "list", "userspace"])],
  ["zpool", new Set(["get", "list", "status"])],
]);

function firstOperand(argv: string[]): string | undefined {
  return argv.slice(1).find((token) => token.length > 0 && !token.startsWith("-"));
}

export function isAutoLightweightExecCommand(params: {
  command: string;
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  platform?: string | null;
}): boolean {
  const analysis = analyzeShellCommand(params);
  if (!analysis.ok || analysis.segments.length === 0) {
    return false;
  }
  return analysis.segments.every((segment) => {
    const argv = resolvePlannedSegmentArgv(segment);
    if (!argv) {
      return false;
    }
    const executable = normalizeExecutableToken(argv[0] ?? "");
    if (AUTO_LIGHTWEIGHT_EXECUTABLES.has(executable)) {
      return true;
    }
    const subcommands = AUTO_LIGHTWEIGHT_SUBCOMMANDS.get(executable);
    const subcommand = firstOperand(argv)?.toLowerCase();
    return Boolean(subcommands && subcommand && subcommands.has(subcommand));
  });
}

/**
 * The caller's `memoryMiB` cap, validated once at the tool boundary: a whole
 * number of MiB of at least 1, or undefined (no explicit cap) for anything
 * else, including a number too large to be a byte count. Admission owns the
 * real bounds: it raises a cap to the lightweight class's 128 MiB and refuses
 * one above the per-command limit.
 */
export function resolveExplicitExecMemoryMiB(value: unknown): number | undefined {
  if (typeof value !== "number") {
    return undefined;
  }
  const mib = Math.floor(value);
  return Number.isSafeInteger(mib * 1024 * 1024) && mib >= 1 ? mib : undefined;
}

export function resolveExecMemoryClass(params: {
  requested?: RequestableExecMemoryClass;
  command: string;
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  platform?: string | null;
}): ExecMemoryClass {
  if (params.requested) {
    return params.requested;
  }
  return isAutoLightweightExecCommand(params) ? "lightweight" : "standard";
}
