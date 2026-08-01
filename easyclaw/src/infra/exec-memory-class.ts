import { analyzeShellCommand, resolvePlannedSegmentArgv } from "./exec-approvals-analysis.js";
import { normalizeExecutableToken } from "./exec-wrapper-tokens.js";

export type ExecMemoryClass = "standard" | "lightweight";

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

export function resolveExecMemoryClass(params: {
  requested?: ExecMemoryClass;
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
