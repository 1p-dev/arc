import os from "node:os";
import path from "node:path";
import { describePermissionChange } from "../canon/exec-permission-modes.js";
import { easyStatePath, relativeWithin, resolveEasyAgentsDir, resolveEasyConfigPath } from "../canon/paths.js";
import { analyzeShellCommand } from "./exec-approvals-analysis.js";
import { resolveExecApprovalsPath } from "./exec-approvals.js";
import { normalizeExecutableToken } from "./exec-wrapper-tokens.js";

/**
 * Agents never change permissions (planning/exec-approvals/
 * agent-permission-modes.md, section 9 and decision 5): a shell command that
 * would write one of the files permissions live in is refused, in every mode.
 *
 * The files: the approvals file (modes and allowed programs), the live config,
 * the per-agent tool overrides (`plugin-state.json`), the agent records
 * (`<state>/agents/<id>/agent.json`, tools and sandbox) and the database that
 * holds agents' tool groups (`jobs/orchestration.db`).
 *
 * A write is told from a read by what runs, not by guessing at a redirect: a
 * command that names one of these files may run only when it parses and every
 * program in it is a plain viewer. Anything else that names one is refused,
 * which errs toward refusing for exactly these files and nothing else.
 */

const READ_ONLY_VIEWERS = new Set([
  "cat",
  "head",
  "tail",
  "less",
  "more",
  "wc",
  "stat",
  "ls",
  "grep",
  "rg",
  "jq",
  "diff",
  "cmp",
  "file",
  "du",
  "md5sum",
  "sha1sum",
  "sha256sum",
]);

type PermissionFile = { label: string; forms: string[] };

function homeForms(absolute: string): string[] {
  // The same file as a shell command might spell it: lexical only, since
  // these forms are matched as text in the command line.
  const rest = relativeWithin(os.homedir(), absolute, { realpath: false });
  if (!rest) {
    return [absolute];
  }
  return [absolute, `~/${rest}`, `$HOME/${rest}`, `\${HOME}/${rest}`];
}

function permissionFiles(env: NodeJS.ProcessEnv): PermissionFile[] {
  const approvals = resolveExecApprovalsPath();
  return [
    // The two basenames that are ours alone are matched by name too, from any
    // directory; the config's name is common, so it is matched by path only.
    { label: "the approvals file", forms: [...homeForms(approvals), path.basename(approvals)] },
    { label: "the config", forms: homeForms(resolveEasyConfigPath(env)) },
    { label: "the tool settings", forms: [...homeForms(easyStatePath("plugin-state.json")), "plugin-state.json"] },
    { label: "the agents' tool groups", forms: homeForms(easyStatePath("jobs", "orchestration.db")) },
  ];
}

function agentRecordPattern(env: NodeJS.ProcessEnv): RegExp {
  const dirs = homeForms(resolveEasyAgentsDir(env)).map((dir) => dir.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&"));
  return new RegExp(`(?:${dirs.join("|")})/[^/\\s'"]+/agent\\.json`, "u");
}

/** Which permission file a command names, if any. */
export function namedPermissionFile(command: string, env: NodeJS.ProcessEnv = process.env): string | null {
  for (const file of permissionFiles(env)) {
    if (file.forms.some((form) => command.includes(form))) {
      return file.label;
    }
  }
  return agentRecordPattern(env).test(command) ? "an agent's record" : null;
}

/**
 * The refusal for a command that would change a permission file, or null.
 * `cwd` and `env` are the command's own, for reading it the way it will run.
 */
export function describePermissionFileWrite(
  command: string,
  context: { cwd?: string; env?: NodeJS.ProcessEnv } = {},
): string | null {
  const env = context.env ?? process.env;
  const file = namedPermissionFile(command, env);
  if (!file) {
    return null;
  }
  const analysis = analyzeShellCommand({ command, cwd: context.cwd, env, platform: process.platform });
  const onlyViewers =
    analysis.ok &&
    analysis.segments.every((segment) => READ_ONLY_VIEWERS.has(normalizeExecutableToken(segment.argv[0] ?? "")));
  if (onlyViewers) {
    return null;
  }
  return `exec refused: ${describePermissionChange(file)}.`;
}
