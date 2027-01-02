import fs from "node:fs";
import path from "node:path";
import { CLI_COMMAND_NAME, PLAYER_ONE_CLI_LAUNCHER } from "../canon/cli-launcher.js";
import { LAUNCHER_WRAPPERS, launcherOptionWords, programNameOf } from "../canon/exec-permission-modes.js";
import {
  isSamePath,
  relativeWithin,
  resolvePlayerOneAgentsDir,
  resolvePlayerOneConfigPath,
  resolvePlayerOneStateDir,
} from "../canon/paths.js";
import { sharedInstructionFileAt } from "../instructions/locations.js";
import { resolveExecApprovalsPath } from "./exec-approvals.js";
import {
  afterDirectoryCommand,
  candidatePaths,
  isDirectoryCommand,
  type WorkingFolders,
} from "./exec-permission-targets.js";
import { parseShellCommand } from "./exec-shell-parser.js";
import {
  readShellCommand as readShellCommandLenient,
  type ShellReading,
  type ShellSimpleCommand,
  type ShellWord,
} from "./exec-shell-reading.js";
import { normalizeExecutableToken } from "./exec-wrapper-tokens.js";

/**
 * Simple check for plain, direct shell writes to an approval or permission
 * file (a redirect, `tee`, `cp`, `mv`, `install`, `sed -i`, `rm`, `unlink`,
 * `truncate`, `shred`, `dd of=`, or `1p approvals/config set`), and for a
 * `1p gateway call` that writes the config, a scheduled job or an approvals file.
 *
 * This is not a security boundary (Frank, 2 Dec 2026): it is a lightweight
 * speed bump to stop agents from idly making a mess, answered with a one-time
 * confirm rather than a refusal. Plain reads, scripts, heredoc prose and
 * indirect routes are left alone.
 */

export type PermissionFileWriteHit = {
  label: string;
  target: string;
};

const OUTPUT_REDIRECT_OPS = new Set([">", ">>", ">|", "<>", "&>", "&>>", ">&"]);
const SQLITE_SIDE_SUFFIXES = ["", "-wal", "-shm", "-journal"] as const;
const ASSIGNMENT_WORD = /^[A-Za-z_][A-Za-z0-9_]*=/u;

const CP_MV_VALUED_FLAGS = new Set([
  "-S",
  "--suffix",
  "-b",
  "--backup",
  "-m",
  "-o",
  "-g",
  "--mode",
  "--owner",
  "--group",
]);
/** The gateway methods whose `1p gateway call` is confirmed once, as a direct write is. */
const CONFIG_WRITE_METHODS: ReadonlySet<string> = new Set(["config.set", "config.patch", "config.apply"]);
const SCHEDULE_WRITE_METHODS: ReadonlySet<string> = new Set(["cron.add", "cron.update"]);
const UPDATES_OWNER_METHODS: ReadonlySet<string> = new Set([
  "updates.setPolicy",
  "updates.dismissChoicePrompt",
  "updates.checkNow",
  "updates.previewModels",
  "updates.applyModels",
]);
const TRUNCATE_VALUED_FLAGS = new Set(["-s", "--size", "-r", "--reference"]);

function wordOpaque(text: string): boolean {
  const withoutHome = text.replace(/\$\{HOME\}|\$HOME(?![A-Za-z0-9_])/gu, "");
  return /[$`]/u.test(withoutHome);
}

function readShellCommand(source: string): ShellReading {
  const parsed = parseShellCommand(source);
  if (!parsed.ok) {
    return readShellCommandLenient(source);
  }
  const commands: ShellSimpleCommand[] = parsed.commands.map((command) => ({
    nested: command.nested,
    words: command.words.map((text, index) => ({
      text,
      opaque: wordOpaque(text),
      glob: command.wordGlobs[index] ?? false,
      quoted: false,
    })),
    redirects: command.redirections
      .filter((redirection) => redirection.kind === "file")
      .map((redirection) => ({
        op: redirection.op,
        target: {
          text: redirection.target.text,
          opaque: wordOpaque(redirection.target.text),
          glob: redirection.target.glob,
          quoted: false,
        },
      })),
    input: [],
  }));
  return { commands, nested: [], complete: true, parseOk: true };
}

type ProtectedMatcher = {
  matchPath: (candidate: string) => PermissionFileWriteHit | null;
  approvalsPath: string;
  configPath: string;
};

function buildProtectedMatcher(env: NodeJS.ProcessEnv): ProtectedMatcher {
  const approvalsPath = resolveExecApprovalsPath({ env });
  const configPath = resolvePlayerOneConfigPath(env);
  const stateDir = resolvePlayerOneStateDir(env);
  const agentsDir = resolvePlayerOneAgentsDir(env);
  const pluginStatePath = path.join(stateDir, "plugin-state.json");
  const pendingPermissionRequestsPath = path.join(stateDir, "permission-requests-pending.json");
  const takeOnCardsPath = path.join(stateDir, "take-on-cards.json");
  const updatesDir = path.join(stateDir, "updates");
  const orchestrationDb = path.join(stateDir, "jobs", "orchestration.db");
  const exact: Array<{ path: string; label: string }> = [
    { path: approvalsPath, label: "the approvals file" },
    { path: configPath, label: "the config" },
    { path: pluginStatePath, label: "the tool settings" },
    { path: pendingPermissionRequestsPath, label: "the pending permission requests" },
    { path: takeOnCardsPath, label: "the waiting take-on cards" },
    ...SQLITE_SIDE_SUFFIXES.map((suffix) => ({
      path: `${orchestrationDb}${suffix}`,
      label: "the agents' tool groups",
    })),
    { path: path.join(stateDir, ".env"), label: "the runtime environment file" },
  ];

  const matchPath = (candidate: string): PermissionFileWriteHit | null => {
    for (const entry of exact) {
      if (isSamePath(candidate, entry.path)) {
        return { label: entry.label, target: entry.path };
      }
    }
    const relState = relativeWithin(stateDir, candidate);
    if (
      relState &&
      !relState.includes(path.sep) &&
      (relState.startsWith("permission-requests-pending.json.") ||
        relState.startsWith(".permission-requests-pending.json."))
    ) {
      return { label: "the pending permission requests", target: candidate };
    }
    if (
      relState &&
      !relState.includes(path.sep) &&
      (relState.startsWith("take-on-cards.json.") || relState.startsWith(".take-on-cards.json."))
    ) {
      return { label: "the waiting take-on cards", target: candidate };
    }
    if (isSamePath(candidate, updatesDir) || relativeWithin(updatesDir, candidate) !== null) {
      return { label: "the updates state", target: candidate };
    }
    const relAgent = relativeWithin(agentsDir, candidate);
    if (relAgent) {
      const parts = relAgent.split(path.sep);
      if (parts.length === 2 && parts[0].length > 0 && parts[1] === "agent.json") {
        return { label: "an agent's record", target: candidate };
      }
    }
    const instruction = sharedInstructionFileAt(candidate, stateDir);
    if (instruction) {
      return { label: instruction.fileName, target: candidate };
    }
    return null;
  };

  return { matchPath, approvalsPath, configPath };
}

function matchWordPath(
  word: ShellWord | undefined,
  folders: readonly string[],
  matcher: ProtectedMatcher,
): PermissionFileWriteHit | null {
  if (!word || !word.text || word.opaque || word.glob) {
    return null;
  }
  for (const folder of folders) {
    for (const candidate of candidatePaths(folder, word.text)) {
      const hit = matcher.matchPath(candidate);
      if (hit) {
        return hit;
      }
    }
  }
  return null;
}

function matchJoinedPath(
  dirText: string,
  baseName: string,
  folders: readonly string[],
  matcher: ProtectedMatcher,
): PermissionFileWriteHit | null {
  if (!baseName || baseName === "." || baseName === "..") {
    return null;
  }
  const combined: ShellWord = {
    text: path.join(dirText, baseName),
    opaque: wordOpaque(dirText) || wordOpaque(baseName),
    glob: false,
    quoted: false,
  };
  return matchWordPath(combined, folders, matcher);
}

function isExistingDir(dirText: string, folders: readonly string[]): boolean {
  if (dirText.endsWith("/")) {
    return true;
  }
  for (const folder of folders) {
    for (const candidate of candidatePaths(folder, dirText)) {
      try {
        if (fs.statSync(candidate).isDirectory()) {
          return true;
        }
      } catch {
        // Absent or unreadable; treat as non-directory.
      }
    }
  }
  return false;
}

/** Skip leading `VAR=val` assignments and thin launcher wrappers (`env`, `sudo`, `nohup`, ...). */
function unwrapCommandWords(words: readonly ShellWord[]): ShellWord[] {
  let index = 0;
  while (index < words.length) {
    while (index < words.length && ASSIGNMENT_WORD.test(words[index]?.text ?? "")) {
      index += 1;
    }
    const head = words[index];
    if (!head || head.opaque) {
      break;
    }
    const program = normalizeExecutableToken(head.text);
    if (!Object.hasOwn(LAUNCHER_WRAPPERS, program)) {
      break;
    }
    const spec = LAUNCHER_WRAPPERS[program];
    if (!spec) {
      break;
    }
    index += 1;
    while (index < words.length) {
      const arg = words[index];
      if (!arg) {
        break;
      }
      if (arg.text === "--") {
        index += 1;
        break;
      }
      if (arg.text.startsWith("-") && arg.text.length > 1) {
        index += launcherOptionWords(arg.text, spec.valued);
        continue;
      }
      break;
    }
    if (spec.count) {
      index += spec.count;
    }
  }
  return words.slice(index);
}

function nonOptionOperands(args: readonly ShellWord[], valuedFlags: ReadonlySet<string>): ShellWord[] {
  const out: ShellWord[] = [];
  let afterDoubleDash = false;
  for (let i = 0; i < args.length; i += 1) {
    const word = args[i];
    if (!word) {
      continue;
    }
    if (!afterDoubleDash && word.text === "--") {
      afterDoubleDash = true;
      continue;
    }
    if (!afterDoubleDash && word.text.startsWith("-") && word.text.length > 1) {
      if (valuedFlags.has(word.text)) {
        i += 1;
      }
      continue;
    }
    out.push(word);
  }
  return out;
}

function checkCopyOrMove(
  args: readonly ShellWord[],
  folders: readonly string[],
  matcher: ProtectedMatcher,
): PermissionFileWriteHit | null {
  let targetDir: ShellWord | null = null;
  const operands: ShellWord[] = [];
  let afterDoubleDash = false;
  for (let i = 0; i < args.length; i += 1) {
    const word = args[i];
    if (!word) {
      continue;
    }
    if (!afterDoubleDash && word.text === "--") {
      afterDoubleDash = true;
      continue;
    }
    if (!afterDoubleDash && (word.text === "-t" || word.text === "--target-directory")) {
      targetDir = args[i + 1] ?? null;
      i += 1;
      continue;
    }
    if (!afterDoubleDash && word.text.startsWith("--target-directory=")) {
      const dirText = word.text.slice("--target-directory=".length);
      targetDir = { text: dirText, opaque: wordOpaque(dirText), glob: false, quoted: false };
      continue;
    }
    if (!afterDoubleDash && word.text.startsWith("-") && word.text.length > 1) {
      if (CP_MV_VALUED_FLAGS.has(word.text)) {
        i += 1;
      }
      continue;
    }
    operands.push(word);
  }
  if (targetDir) {
    if (targetDir.opaque) {
      return null;
    }
    for (const source of operands) {
      const hit = matchJoinedPath(targetDir.text, path.basename(source.text), folders, matcher);
      if (hit) {
        return hit;
      }
    }
    return null;
  }
  if (operands.length < 2) {
    return null;
  }
  const dest = operands[operands.length - 1];
  const direct = matchWordPath(dest, folders, matcher);
  if (direct) {
    return direct;
  }
  if (dest && !dest.opaque && isExistingDir(dest.text, folders)) {
    for (const source of operands.slice(0, -1)) {
      const hit = matchJoinedPath(dest.text, path.basename(source.text), folders, matcher);
      if (hit) {
        return hit;
      }
    }
  }
  return null;
}

function checkSedInPlace(
  args: readonly ShellWord[],
  folders: readonly string[],
  matcher: ProtectedMatcher,
): PermissionFileWriteHit | null {
  let inPlace = false;
  let hasExplicitScript = false;
  const operands: ShellWord[] = [];
  let afterDoubleDash = false;
  for (let i = 0; i < args.length; i += 1) {
    const word = args[i];
    if (!word) {
      continue;
    }
    if (!afterDoubleDash && word.text === "--") {
      afterDoubleDash = true;
      continue;
    }
    if (!afterDoubleDash && word.text.startsWith("-") && word.text.length > 1) {
      if (
        word.text === "-i" ||
        word.text.startsWith("-i") ||
        word.text === "--in-place" ||
        word.text.startsWith("--in-place=")
      ) {
        inPlace = true;
        continue;
      }
      if (!word.text.startsWith("--") && word.text.includes("i")) {
        inPlace = true;
      }
      if (word.text === "-e" || word.text === "-f" || word.text === "--expression" || word.text === "--file") {
        hasExplicitScript = true;
        i += 1;
        continue;
      }
      if (word.text.startsWith("--expression=") || word.text.startsWith("--file=")) {
        hasExplicitScript = true;
      }
      continue;
    }
    operands.push(word);
  }
  if (!inPlace) {
    return null;
  }
  const files = hasExplicitScript ? operands : operands.slice(1);
  for (const file of files) {
    const hit = matchWordPath(file, folders, matcher);
    if (hit) {
      return hit;
    }
  }
  return null;
}

function checkDirectCliWrite(
  program: string,
  args: readonly ShellWord[],
  matcher: ProtectedMatcher,
): PermissionFileWriteHit | null {
  if (program !== CLI_COMMAND_NAME && program !== PLAYER_ONE_CLI_LAUNCHER && program !== "player-one") {
    return null;
  }
  const subcommands = args.filter((word) => !word.text.startsWith("-")).map((word) => word.text);
  const [first, second] = subcommands;
  if ((first === "approvals" || first === "exec-approvals") && (second === "set" || second === "allowlist")) {
    return { label: "the approvals file", target: matcher.approvalsPath };
  }
  if (first === "config" && (second === "set" || second === "unset")) {
    return { label: "the config", target: matcher.configPath };
  }
  if (first === "gateway" && subcommands.includes("call")) {
    if (subcommands.some((word) => CONFIG_WRITE_METHODS.has(word))) {
      return { label: "the config", target: matcher.configPath };
    }
    const scheduleWrite = subcommands.find((word) => SCHEDULE_WRITE_METHODS.has(word));
    if (scheduleWrite) {
      return { label: "the scheduled jobs", target: scheduleWrite };
    }
    const updatesWrite = subcommands.find((word) => UPDATES_OWNER_METHODS.has(word));
    if (updatesWrite) {
      return { label: "the updates state", target: updatesWrite };
    }
    if (subcommands.includes("exec.approvals.set")) {
      return { label: "the approvals file", target: matcher.approvalsPath };
    }
    if (subcommands.includes("exec.approvals.node.set")) {
      return { label: "a paired computer's approvals file", target: "exec.approvals.node.set" };
    }
  }
  return null;
}

function checkSimpleCommand(
  command: ShellSimpleCommand,
  folders: readonly string[],
  matcher: ProtectedMatcher,
): PermissionFileWriteHit | null {
  for (const redirect of command.redirects) {
    if (!OUTPUT_REDIRECT_OPS.has(redirect.op)) {
      continue;
    }
    if (redirect.op === ">&" && /^(?:\d+|-)$/u.test(redirect.target.text)) {
      continue;
    }
    const hit = matchWordPath(redirect.target, folders, matcher);
    if (hit) {
      return hit;
    }
  }
  const unwrapped = unwrapCommandWords(command.words);
  const head = unwrapped[0];
  if (!head || head.opaque) {
    return null;
  }
  const program = programNameOf(head.text);
  const args = unwrapped.slice(1);

  if (program === "tee") {
    for (const operand of nonOptionOperands(args, new Set())) {
      const hit = matchWordPath(operand, folders, matcher);
      if (hit) {
        return hit;
      }
    }
    return null;
  }
  if (program === "cp" || program === "mv" || program === "install") {
    return checkCopyOrMove(args, folders, matcher);
  }
  if (program === "sed") {
    return checkSedInPlace(args, folders, matcher);
  }
  if (program === "rm" || program === "unlink" || program === "shred") {
    for (const operand of nonOptionOperands(args, new Set())) {
      const hit = matchWordPath(operand, folders, matcher);
      if (hit) {
        return hit;
      }
    }
    return null;
  }
  if (program === "truncate") {
    for (const operand of nonOptionOperands(args, TRUNCATE_VALUED_FLAGS)) {
      const hit = matchWordPath(operand, folders, matcher);
      if (hit) {
        return hit;
      }
    }
    return null;
  }
  if (program === "dd") {
    for (const arg of args) {
      if (arg.text.startsWith("of=")) {
        const outText = arg.text.slice(3);
        const hit = matchWordPath(
          { text: outText, opaque: wordOpaque(outText), glob: false, quoted: arg.quoted },
          folders,
          matcher,
        );
        if (hit) {
          return hit;
        }
      }
    }
    return null;
  }
  return checkDirectCliWrite(program, args, matcher);
}

/**
 * Return the approval or permission file a shell command writes to directly,
 * or null for reads, prose, scripts and ordinary file work.
 */
export function findDirectPermissionFileWrite(
  command: string,
  options: { cwd?: string; env?: NodeJS.ProcessEnv } = {},
): PermissionFileWriteHit | null {
  const env = options.env ?? process.env;
  const startCwd = options.cwd ? path.resolve(options.cwd) : process.cwd();
  const matcher = buildProtectedMatcher(env);
  const reading = readShellCommand(command);
  let folders: WorkingFolders = [startCwd];

  for (const simple of reading.commands) {
    const activeFolders = folders ?? [startCwd];
    const hit = checkSimpleCommand(simple, activeFolders, matcher);
    if (hit) {
      return hit;
    }
    const unwrapped = unwrapCommandWords(simple.words);
    const first = unwrapped[0];
    if (first && !first.opaque && isDirectoryCommand(programNameOf(first.text))) {
      folders = afterDirectoryCommand(folders, unwrapped, Boolean(env.CDPATH));
    }
  }
  return null;
}
