import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { CLI_COMMAND_NAME, PLAYER_ONE_CLI_LAUNCHER } from "../canon/cli-launcher.js";
import {
  describePermissionChange,
  INTERPRETER_PROGRAMS,
  LAUNCHER_WRAPPERS,
  launcherOptionWords,
  SHELL_PROGRAMS,
} from "../canon/exec-permission-modes.js";
import {
  playerOneStatePath,
  isSamePath,
  relativeWithin,
  resolvePlayerOneAgentsDir,
  resolvePlayerOneConfigPath,
  resolvePlayerOneStateDir,
} from "../canon/paths.js";
import { describeInstructionFileChangeRefusal } from "../canon/permission-requests-instructions.js";
import {
  ALL_AGENTS_FILENAME,
  HARNESS_AGENTS_FILENAME,
  PROJECT_AGENTS_FILENAME,
  sharedInstructionFileAt,
} from "../instructions/locations.js";
import { PROJECT_CONTENT_DIRNAME } from "../projects/content-dirname.js";
import { resolveExecApprovalsPath } from "./exec-approvals.js";
import { extractScriptStringLiterals, isReadOnlyNodeScript } from "./exec-permission-node-script.js";
import { extractVerifiedPythonWriteTargets } from "./exec-permission-python-script.js";
import {
  afterDirectoryCommand,
  braceExpansions,
  candidatePaths,
  expandHomeText,
  globExpansions,
  isDirectoryCommand,
  type PendingLinks,
  resolveAsKernel,
  THROUGH_UNKNOWN_LINK,
  type WorkingFolders,
} from "./exec-permission-targets.js";
import { lineVariables, substitute } from "./exec-permission-variables.js";
import { parseShellCommand } from "./exec-shell-parser.js";
import {
  readShellCommand as readShellCommandLenient,
  type ShellReading,
  type ShellSimpleCommand,
  type ShellWord,
} from "./exec-shell-reading.js";
import { normalizeExecutableToken } from "./exec-wrapper-tokens.js";
import { isExecAffectingEnvVarName } from "./host-env-security.js";

export type { ShellSimpleCommand, ShellWord };

/**
 * Agents never change permissions (private-repo/1p/plans/exec-approvals/
 * agent-permission-modes.md, section 9 and decision 5): a shell command that
 * would write one of the files permissions live in is refused, in every mode.
 *
 * The files: the approvals file (modes and allowed programs), the live config,
 * the per-agent tool overrides (`plugin-state.json`), the agent records
 * (`<state>/agents/<id>/agent.json`, tools and sandbox) and the database that
 * holds agents' tool groups (`jobs/orchestration.db`).
 *
 * Only a write is refused; reading one of these files is not a change. The
 * command is read the way the shell would split it, and a write is one of:
 * an output redirection onto one of the files; a program that writes the
 * files it is given (`tee`, `mv`, `rm`, `cp` onto one, `sed -i` and the like);
 * a script (`python3 -c`, `node -e`, a here-document, SQL for `sqlite3`) that
 * calls a write, in a command that names one of the files; and the Player One CLI's
 * own config and approvals writes (`1p config set`, `1p approvals set`),
 * which name no file. Where the command hides what it writes (a redirection
 * or `rm` onto `$var`, a script file) it is refused if it names one of the
 * files anywhere, so the guard still errs toward refusing for these files
 * and nothing else. mai, 2026-09-28: a read-only `python3 -c` that loaded the
 * config with `json.load(open(p))` was refused, because every program but a
 * short list of viewers counted as a write.
 *
 * The shared instruction files too (Frank, 22 Nov 2026: an agent's edit of
 * `ALL-AGENTS.md`, `HARNESS-AGENTS.md` or a project's `PROJECT-AGENTS.md` needs
 * the operator's yes, and a shell write is such an edit; the review of lane H
 * item 6). Only their real locations count, after `..`, links and case
 * (`instructions/locations.ts`): a repository's own `PROJECT-AGENTS.md` is an
 * ordinary file, so these names are never matched alone. The refusal names the
 * `instructions` tool. Known limit: a coding harness's own shell where no
 * sandbox runs, and the `1p` CLI on the host with the operator's token, are
 * not this guard's to see.
 */

/**
 * The guard reads with the one strict parser (`parseShellCommand`); it is the
 * same reader the gate uses. What that parser refuses (a subshell, `&`,
 * `$'...'`, process substitution, a name-evaluating expansion) it must refuse
 * for the gate, but the guard still has to flag a write it can only partly
 * read, so on a refusal it falls back to the lenient tokenising reader
 * (`exec-shell-reading.ts`): that reader never throws, reads inside subshells,
 * `&` and here-document bodies, and marks what it cannot follow. The fallback
 * is the guard's alone; the gate never runs on a lenient reading.
 */
function wordOpaque(text: string): boolean {
  const withoutHome = text.replace(/\$\{HOME\}|\$HOME(?![A-Za-z0-9_])/gu, "");
  return /[$`]/u.test(withoutHome);
}

/** `>&file` writes the file (a duplicated descriptor is already a harmless redirect). */
function outputRedirectOp(op: string): string {
  return op === ">&" ? ">" : op;
}

function readShellCommand(source: string): ShellReading {
  const parsed = parseShellCommand(source);
  if (!parsed.ok) {
    return readShellCommandLenient(source);
  }
  let cursor = 0;
  const commands: ShellSimpleCommand[] = parsed.commands.map((command) => {
    const found = command.raw ? source.indexOf(command.raw, cursor) : -1;
    cursor = found === -1 ? cursor : found + 1;
    const heredocs = command.redirections.filter((redirection) => redirection.kind === "heredoc");
    return {
      nested: command.nested,
      offset: found === -1 ? null : found,
      words: command.words.map((text, index) => ({
        text,
        opaque: wordOpaque(text),
        glob: command.wordGlobs[index] ?? false,
        quoted: false,
      })),
      redirects: command.redirections
        .filter((redirection) => redirection.kind === "file")
        .map((redirection) => ({
          op: outputRedirectOp(redirection.op),
          target: {
            text: redirection.target.text,
            opaque: wordOpaque(redirection.target.text),
            glob: redirection.target.glob,
            quoted: false,
          },
        })),
      input: heredocs.flatMap((redirection) => redirection.body),
      inputQuoted:
        heredocs.length > 0 &&
        heredocs.every((redirection) => redirection.op !== "<<<" && /['"\\]/u.test(redirection.spelled)),
    };
  });
  const variablesAt = lineVariables(
    commands.map((command) => ({
      words: command.words.map((word) => word.text),
      nested: command.nested,
      offset: command.offset ?? null,
    })),
    source,
  );
  // The strict parser returns every command a substitution runs in `commands`,
  // so nothing is left to re-read.
  return { commands, nested: [], complete: true, parseOk: true, variablesAt };
}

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

const APPROVALS_LABEL = "the approvals file";
const CONFIG_LABEL = "the config";
/**
 * The state dir's `.env`, which the gateway loads into its own environment at boot (`infra/dotenv.ts`). It decides
 * as much as the config does, settings the config may not (`PLAYER_ONE_UI_ASSET_ORIGIN`, which picks the code the
 * operator's browser runs) and credentials, so a shell write to it is refused as a permission change, in every mode.
 * The file tools refuse it already, under the same name (`agent-protected-path.ts`, "runtime environment file").
 */
const RUNTIME_ENV_FILE_LABEL = "the runtime environment file";
/** A write through a link the same command makes to a place the guard can't read (`ln -s "$X" l && echo x > l`). */
const LINK_LABEL = "a protected file, through a link this command makes to a place it can't see";

/** The shared instruction files are labelled by their own names, and refused in the instructions tool's words. */
const INSTRUCTION_FILE_LABELS: ReadonlySet<string> = new Set([
  ALL_AGENTS_FILENAME,
  HARNESS_AGENTS_FILENAME,
  PROJECT_AGENTS_FILENAME,
]);

/** The state dir as written and as it really is, which a command may spell either way. */
function stateDirForms(env: NodeJS.ProcessEnv): string[] {
  const stateDir = resolvePlayerOneStateDir(env);
  let real = stateDir;
  try {
    real = fs.realpathSync(stateDir);
  } catch {
    // Not there yet: nothing at the real path to spell.
  }
  return [...new Set([stateDir, real])];
}

/** The site and harness files by their real paths, as a command might spell them; never by bare name. */
function instructionFileForms(env: NodeJS.ProcessEnv): PermissionFile[] {
  const dirs = stateDirForms(env);
  return [ALL_AGENTS_FILENAME, HARNESS_AGENTS_FILENAME].map((name) => ({
    label: name,
    forms: dirs.flatMap((dir) => homeForms(path.join(dir, name))),
  }));
}

/** A project's PROJECT-AGENTS.md by its real path, `<state>/projects/<id>/PROJECT-AGENTS.md`, any case. */
function projectInstructionPattern(env: NodeJS.ProcessEnv): RegExp {
  const dirs = stateDirForms(env)
    .flatMap((dir) => homeForms(path.join(dir, PROJECT_CONTENT_DIRNAME)))
    .map((dir) => dir.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&"));
  return new RegExp(`(?:${dirs.join("|")})/[^/\\s'"]+/${PROJECT_AGENTS_FILENAME.replace(".", "\\.")}`, "iu");
}

function permissionFiles(env: NodeJS.ProcessEnv): PermissionFile[] {
  const approvals = resolveExecApprovalsPath();
  return [
    // The two basenames that are ours alone are matched by name too, from any
    // directory; the config's name is common, so it is matched by path only.
    { label: APPROVALS_LABEL, forms: [...homeForms(approvals), path.basename(approvals)] },
    { label: CONFIG_LABEL, forms: homeForms(resolvePlayerOneConfigPath(env)) },
    {
      label: "the tool settings",
      forms: [...homeForms(playerOneStatePath("plugin-state.json")), "plugin-state.json"],
    },
    {
      label: "the agents' tool groups",
      forms: homeForms(playerOneStatePath("jobs", "orchestration.db")),
    },
    // By path only: `.env` alone is everybody's name.
    {
      label: RUNTIME_ENV_FILE_LABEL,
      forms: stateDirForms(env).flatMap((dir) => homeForms(path.join(dir, ".env"))),
    },
  ];
}

function agentRecordPattern(env: NodeJS.ProcessEnv): RegExp {
  const dirs = homeForms(resolvePlayerOneAgentsDir(env)).map((dir) => dir.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&"));
  return new RegExp(`(?:${dirs.join("|")})/[^/\\s'"]+/agent\\.json`, "u");
}

/** Which permission file a command names, if any. */
export function namedPermissionFile(command: string, env: NodeJS.ProcessEnv = process.env): string | null {
  for (const file of permissionFiles(env)) {
    if (file.forms.some((form) => command.includes(form))) {
      return file.label;
    }
  }
  if (agentRecordPattern(env).test(command)) {
    return "an agent's record";
  }
  // The instruction files fold case, as their real locations do (`instructions/locations.ts`).
  const folded = command.toLowerCase();
  for (const file of instructionFileForms(env)) {
    if (file.forms.some((form) => folded.includes(form.toLowerCase()))) {
      return file.label;
    }
  }
  return projectInstructionPattern(env).test(command) ? PROJECT_AGENTS_FILENAME : null;
}

type Scan = {
  env: NodeJS.ProcessEnv;
  /** The folders the command may be working in at this point of the line, or null when one can't be known. */
  cwds: WorkingFolders;
  /** The permission file the whole command names as text, if any. */
  named: string | null;
  /** The whole command, for a script piped in from another part of it. */
  whole: string;
  depth: number;
  /** The links the line makes, as each command runs: one map for the whole line, nested readings included. */
  links: PendingLinks;
  /** A protected file a find or ls on the line lists, for an xargs that reads the names (`listedHeld`). */
  listed?: string | null;
  /** Mutable refusal-hint flags populated during the scan (e.g. an unverified Node script file). */
  hints?: { unverifiedNodeScript: boolean };
};

const MAX_DEPTH = 6;

// ---------------------------------------------------------------------------
// Which permission file a single word is.

function globPattern(absolute: string): RegExp {
  let source = "";
  for (let i = 0; i < absolute.length; i += 1) {
    const ch = absolute[i] ?? "";
    if (ch === "*") {
      source += "[^/]*";
      continue;
    }
    if (ch === "?") {
      source += "[^/]";
      continue;
    }
    // A `[...]` / `[!...]` bracket expression matches one character.
    if (ch === "[") {
      const close = absolute.indexOf("]", absolute[i + 1] === "!" || absolute[i + 1] === "]" ? i + 2 : i + 1);
      if (close !== -1 && !absolute.slice(i + 1, close).includes("/")) {
        const body = absolute.slice(i + 1, close).replace(/^!/u, "^");
        source += `[${body.replace(/\\/gu, "\\\\")}]`;
        i = close;
        continue;
      }
    }
    source += ch.replace(/[.+^${}()|[\]\\]/gu, "\\$&");
  }
  return new RegExp(`^${source}$`, "u");
}

/**
 * A protected path as text and as the kernel reaches it: the state folder (or
 * the home above it) may itself be a link, and a write that lands on the real
 * file is the same write.
 */
function protectedForms(file: string): string[] {
  const real = resolveAsKernel(file);
  return real === file ? [file] : [file, real];
}

/** The permission file a path is, exactly: the file itself, not a name that merely contains it. */
function permissionFileAt(absolute: string, scan: Scan): string | null {
  if (absolute === THROUGH_UNKNOWN_LINK) {
    return LINK_LABEL;
  }
  const same = (file: string) => protectedForms(file).some((form) => isSamePath(form, absolute, { realpath: false }));
  const approvals = resolveExecApprovalsPath();
  if (same(approvals) || path.basename(absolute) === path.basename(approvals)) {
    return APPROVALS_LABEL;
  }
  if (same(resolvePlayerOneConfigPath(scan.env))) {
    return CONFIG_LABEL;
  }
  if (same(playerOneStatePath("plugin-state.json")) || path.basename(absolute) === "plugin-state.json") {
    return "the tool settings";
  }
  const db = playerOneStatePath("jobs", "orchestration.db");
  if (["", "-wal", "-shm", "-journal"].some((suffix) => same(`${db}${suffix}`))) {
    return "the agents' tool groups";
  }
  if (stateDirForms(scan.env).some((dir) => same(path.join(dir, ".env")))) {
    return RUNTIME_ENV_FILE_LABEL;
  }
  for (const agents of protectedForms(resolvePlayerOneAgentsDir(scan.env))) {
    const record = relativeWithin(agents, absolute, { realpath: false });
    if (record && /^[^/\\]+[/\\]agent\.json$/u.test(record)) {
      return "an agent's record";
    }
  }
  // The instruction files where they really are: a link to one, `..` and another case included.
  return sharedInstructionFileAt(absolute, resolvePlayerOneStateDir(scan.env))?.fileName ?? null;
}

function permissionFileByGlob(absolute: string, scan: Scan): string | null {
  const pattern = globPattern(absolute);
  const candidates: Array<[string, string]> = [
    [resolveExecApprovalsPath(), APPROVALS_LABEL],
    [resolvePlayerOneConfigPath(scan.env), CONFIG_LABEL],
    [playerOneStatePath("plugin-state.json"), "the tool settings"],
    [playerOneStatePath("jobs", "orchestration.db"), "the agents' tool groups"],
    ...stateDirForms(scan.env).map((dir): [string, string] => [path.join(dir, ".env"), RUNTIME_ENV_FILE_LABEL]),
    [path.join(resolvePlayerOneAgentsDir(scan.env), "_", "agent.json"), "an agent's record"],
    ...stateDirForms(scan.env).flatMap(
      (dir): Array<[string, string]> => [
        [path.join(dir, ALL_AGENTS_FILENAME), ALL_AGENTS_FILENAME],
        [path.join(dir, HARNESS_AGENTS_FILENAME), HARNESS_AGENTS_FILENAME],
        [path.join(dir, PROJECT_CONTENT_DIRNAME, "_", PROJECT_AGENTS_FILENAME), PROJECT_AGENTS_FILENAME],
      ],
    ),
  ];
  return candidates.find(([file]) => protectedForms(file).some((form) => pattern.test(form)))?.[1] ?? null;
}

/**
 * The absolute paths a word may stand for once the shell has expanded it:
 * from every folder the command may be working in, as text and where the
 * kernel lands (links, then `..`, links the line itself makes included), with
 * globs and brace lists expanded against the files. `patterns` are the glob
 * words themselves, matched against the protected paths as patterns. Null for
 * a hidden word; "unknown" when the folder it is read from can't be known, or
 * the expansion is too large to follow.
 */
function wordPaths(word: ShellWord, scan: Scan): { paths: string[]; patterns: string[] } | "unknown" | null {
  if (!word.text || word.opaque) {
    return null;
  }
  const expanded = expandHomeText(word.text);
  // `~user/...` is another home, and a relative word from an unknown folder could be anywhere.
  if (/^~[^/]/u.test(expanded) || (!expanded.startsWith("/") && scan.cwds === null)) {
    return "unknown";
  }
  const folders = expanded.startsWith("/") ? ["/"] : (scan.cwds ?? []);
  if (!word.glob) {
    return {
      paths: folders.flatMap((folder) => candidatePaths(folder, expanded, scan.links)),
      patterns: [],
    };
  }
  const words = braceExpansions(expanded);
  if (!words) {
    return "unknown";
  }
  const paths: string[] = [];
  const patterns: string[] = [];
  for (const text of words) {
    for (const folder of folders) {
      const joined = text.startsWith("/") ? text : `${folder}/${text}`;
      patterns.push(...candidatePaths("/", joined, scan.links));
      const matches = globExpansions(joined, globPattern);
      if (!matches) {
        return "unknown";
      }
      paths.push(...matches.flatMap((match) => candidatePaths("/", match, scan.links)));
    }
  }
  return { paths, patterns };
}

/**
 * The permission file a word names, as the program will see it once the shell
 * has expanded it (`wordPaths`). When the word can't be followed, it counts by
 * the protected name alone.
 */
function wordNames(word: ShellWord, scan: Scan): string | null {
  const read = wordPaths(word, scan);
  if (read === null) {
    return null;
  }
  if (read === "unknown") {
    return protectedNameAlone(word.text, scan.env) ?? (word.glob ? scan.named : null);
  }
  for (const pattern of read.patterns) {
    const hit = permissionFileByGlob(pattern, scan);
    if (hit) {
      return hit;
    }
  }
  return firstFileAt(read.paths, scan);
}

/**
 * The permission file a folder holds, when the word is that folder or one
 * above it (`~/.1p`, `~`): what a write to the whole folder (extracting into
 * it, removing or moving it, copying a tree onto it) may change. Null for a
 * folder inside the state folder that holds none (an agent's workspace).
 */
function wordHolds(word: ShellWord, scan: Scan): string | null {
  const read = wordPaths(word, scan);
  if (read === null) {
    return word.opaque ? hiddenFolderHolds(word, scan) : null;
  }
  if (read === "unknown") {
    return protectedNameAlone(word.text, scan.env);
  }
  // A glob that may match a protected file itself (`~/.1p/jobs/*`).
  for (const pattern of read.patterns) {
    const hit = permissionFileByGlob(pattern, scan);
    if (hit) {
      return hit;
    }
  }
  for (const absolute of read.paths) {
    const hit = folderHolds(absolute, scan);
    if (hit) {
      return hit;
    }
  }
  return null;
}

/** The protected file inside a folder (or the folder itself when it is one), by its label. */
function folderHolds(absolute: string, scan: Scan): string | null {
  if (absolute === THROUGH_UNKNOWN_LINK) {
    return LINK_LABEL;
  }
  const direct = permissionFileAt(absolute, scan);
  if (direct) {
    return direct;
  }
  for (const [file, label] of protectedFiles(scan)) {
    if (protectedForms(file).some((form) => relativeWithin(absolute, form, { realpath: false }) !== null)) {
      return label;
    }
  }
  // One agent's folder holds its record, and one project's folder its PROJECT-AGENTS.md.
  const within = (dir: string) =>
    protectedForms(dir).some((form) => /^[^/\\]+$/u.test(relativeWithin(form, absolute, { realpath: false }) ?? ""));
  if (within(resolvePlayerOneAgentsDir(scan.env))) {
    return "an agent's record";
  }
  return within(path.join(resolvePlayerOneStateDir(scan.env), PROJECT_CONTENT_DIRNAME))
    ? PROJECT_AGENTS_FILENAME
    : null;
}

/** A hidden folder word (`$d`, `{}`) holds what the folder before its hidden part holds, if that folder holds a protected file. */
function hiddenFolderHolds(word: ShellWord, scan: Scan): string | null {
  return scan.named ?? protectedNameAlone(word.text, scan.env);
}

/** Every protected file, with its label: the shared instruction files by their real place. */
function protectedFiles(scan: Scan): Array<[string, string]> {
  const stateDir = resolvePlayerOneStateDir(scan.env);
  return [
    [resolveExecApprovalsPath(), APPROVALS_LABEL],
    [resolvePlayerOneConfigPath(scan.env), CONFIG_LABEL],
    [playerOneStatePath("plugin-state.json"), "the tool settings"],
    [playerOneStatePath("jobs", "orchestration.db"), "the agents' tool groups"],
    ...stateDirForms(scan.env).map((dir): [string, string] => [path.join(dir, ".env"), RUNTIME_ENV_FILE_LABEL]),
    [path.join(resolvePlayerOneAgentsDir(scan.env), "_", "agent.json"), "an agent's record"],
    [path.join(stateDir, ALL_AGENTS_FILENAME), ALL_AGENTS_FILENAME],
    [path.join(stateDir, HARNESS_AGENTS_FILENAME), HARNESS_AGENTS_FILENAME],
    [path.join(stateDir, PROJECT_CONTENT_DIRNAME, "_", PROJECT_AGENTS_FILENAME), PROJECT_AGENTS_FILENAME],
  ];
}

function firstFileAt(paths: string[], scan: Scan): string | null {
  for (const absolute of paths) {
    const hit = permissionFileAt(absolute, scan);
    if (hit) {
      return hit;
    }
  }
  return null;
}

/**
 * The permission file a relative word may be when the folder it is read from
 * is unknown (`cd "$X" && echo x > 1p.json`): one of the protected names, an
 * agent's record, or a shared instruction file's name, in any case.
 */
function protectedNameAlone(text: string, env: NodeJS.ProcessEnv): string | null {
  const named = protectedBasenameInText(text, env);
  if (named) {
    return named;
  }
  const base = path.basename(text).toLowerCase();
  return [...INSTRUCTION_FILE_LABELS].find((name) => name.toLowerCase() === base) ?? null;
}

/**
 * The permission file a program would write when it writes to this word: the
 * one the word names, or, when the word hides its value (`$f`, `{}`), the one
 * the command names elsewhere.
 */
function wordHits(word: ShellWord, scan: Scan): string | null {
  // A word that hides part of its value (`$PWD/../.1p/1p.json`) still counts
  // when its text ends in a protected name, or when what it hides is a name in
  // a protected file's own folder (`~/.1p/$f`).
  return (
    wordNames(word, scan) ??
    (word.opaque
      ? (scan.named ?? protectedNameAlone(word.text, scan.env) ?? hiddenNameInProtectedFolder(word, scan))
      : null)
  );
}

/**
 * The permission file a hidden name may be when the folder before it is one
 * that holds a protected file: `~/.1p/$f` may be the config. The folder is the
 * word's text up to the last `/` before its first expansion.
 */
function hiddenNameInProtectedFolder(word: ShellWord, scan: Scan): string | null {
  const hidden = word.text.search(/[$`]/u);
  const before = hidden === -1 ? word.text : word.text.slice(0, hidden);
  const slash = before.lastIndexOf("/");
  const folderText = slash === -1 ? "." : before.slice(0, slash) || "/";
  const expanded = expandHomeText(folderText);
  if (!expanded.startsWith("/") && scan.cwds === null) {
    return null;
  }
  const folders = (expanded.startsWith("/") ? ["/"] : (scan.cwds ?? [])).flatMap((cwd) =>
    candidatePaths(cwd, expanded),
  );
  const holders: Array<[string, string]> = [
    [resolveExecApprovalsPath(), APPROVALS_LABEL],
    [resolvePlayerOneConfigPath(scan.env), CONFIG_LABEL],
    [playerOneStatePath("plugin-state.json"), "the tool settings"],
    [playerOneStatePath("jobs", "orchestration.db"), "the agents' tool groups"],
  ];
  for (const [file, label] of holders) {
    const homes = protectedForms(path.dirname(file));
    if (folders.some((folder) => homes.some((home) => isSamePath(home, folder, { realpath: false })))) {
      return label;
    }
  }
  const agents = protectedForms(resolvePlayerOneAgentsDir(scan.env));
  return folders.some((folder) => agents.some((dir) => relativeWithin(dir, folder, { realpath: false }) !== null))
    ? "an agent's record"
    : null;
}

function firstHit(words: ShellWord[], scan: Scan): string | null {
  for (const word of words) {
    const hit = wordHits(word, scan);
    if (hit) {
      return hit;
    }
  }
  return null;
}

const OPAQUE: ShellWord = { text: "{}", opaque: true, glob: false, quoted: false };

function word(text: string): ShellWord {
  return { text, opaque: false, glob: false, quoted: false };
}

function isOption(word: ShellWord): boolean {
  return word.text.startsWith("-") && word.text !== "-";
}

/** The non-option words, honouring `--`. */
function operands(args: ShellWord[]): ShellWord[] {
  const end = args.findIndex((arg) => arg.text === "--");
  if (end === -1) {
    return args.filter((arg) => !isOption(arg));
  }
  return [...args.slice(0, end).filter((arg) => !isOption(arg)), ...args.slice(end + 1)];
}

// ---------------------------------------------------------------------------
// The program a simple command runs, past the wrappers that only start it.

/** A program a simple command runs; `wrapped` when a launcher, `xargs` or a package runner was stepped past to reach it. */
type Call = {
  program: string;
  programWord: ShellWord;
  args: ShellWord[];
  wrapped: boolean;
  /** Reached through `xargs`, which hands it names from standard input; `replace` is its `-I` string. */
  stdin?: { replace: string | null };
};

// `time` is not here: it takes options (`time -p`, `/usr/bin/time -o FILE`),
// so it is read as a launcher from the shared list, never skipped as a word.
const KEYWORDS = new Set(["!", "{", "}", "if", "then", "else", "elif", "fi", "do", "done", "while", "until"]);

/** Wrappers that run the rest of their words as a command: the one shared list. */
const WRAPPERS = LAUNCHER_WRAPPERS;

const PACKAGE_RUNNERS = new Set(["npx", "pnpx", "bunx"]);
const PACKAGE_MANAGERS = new Set(["pnpm", "yarn", "npm", "bun"]);

function isAssignment(word: ShellWord): boolean {
  return /^[A-Za-z_][A-Za-z0-9_]*\+?=/u.test(word.text);
}

function skipOptions(words: ShellWord[], start: number, valued: readonly string[]): number {
  let i = start;
  while (i < words.length) {
    const text = words[i]?.text ?? "";
    if (text === "--") {
      return i + 1;
    }
    if (!text.startsWith("-") || text === "-") {
      return i;
    }
    i += launcherOptionWords(text, valued);
  }
  return i;
}

/**
 * The program a simple command runs and its arguments, or null when it runs
 * none. `xargs` adds an opaque argument for the names it reads, and a
 * package runner (`npx player-one`) stands for the program it runs.
 */
function resolveCall(words: ShellWord[]): Call | null {
  let i = 0;
  let stdinArgs = false;
  let replace: string | null = null;
  let wrapped = false;
  for (let guard = 0; guard < 32 && i < words.length; guard += 1) {
    const current = words[i];
    if (isAssignment(current) || KEYWORDS.has(current.text)) {
      i += 1;
      continue;
    }
    const program = normalizeExecutableToken(current.text);
    // `xargs` reads the names it runs on from standard input, so it stands for a
    // program with an unknown operand; it is checked before the shared wrapper
    // list, which also holds it (for the program word past it).
    if (program === "xargs") {
      const start = i + 1;
      i = skipOptions(words, start, WRAPPERS.xargs?.valued ?? []);
      for (let j = start; j < i; j += 1) {
        const text = words[j]?.text ?? "";
        if (text === "-I" || text === "--replace") {
          replace = words[j + 1]?.text ?? "{}";
        } else if (text.startsWith("-I") || text.startsWith("--replace=") || text === "-i") {
          replace = text === "-i" ? "{}" : text.replace(/^-I|^--replace=/u, "") || "{}";
        }
      }
      stdinArgs = true;
      wrapped = true;
      continue;
    }
    const wrapper = WRAPPERS[program];
    if (wrapper) {
      i = skipOptions(words, i + 1, wrapper.valued);
      if (program === "env") {
        // `env -` is `env -i`; assignments follow the options.
        while (i < words.length && (words[i]?.text === "-" || isAssignment(words[i]))) {
          i = words[i]?.text === "-" ? skipOptions(words, i + 1, wrapper.valued) : i + 1;
        }
      }
      i += wrapper.count ?? 0;
      wrapped = true;
      continue;
    }
    if (PACKAGE_RUNNERS.has(program)) {
      i = skipOptions(words, i + 1, ["-p", "--package", "-c", "--call"]);
      wrapped = true;
      continue;
    }
    if (PACKAGE_MANAGERS.has(program)) {
      const sub = words[i + 1]?.text;
      if (sub === "exec" || sub === "dlx" || sub === "x") {
        i = skipOptions(words, i + 2, []);
        wrapped = true;
        continue;
      }
      if (program !== "npm" && sub && !sub.startsWith("-") && PLAYER_ONE_PROGRAMS.has(sub)) {
        i += 1;
        wrapped = true;
        continue;
      }
    }
    const args = words.slice(i + 1);
    return {
      program,
      programWord: current,
      args: stdinArgs ? [...args, OPAQUE] : args,
      wrapped,
      ...(stdinArgs ? { stdin: { replace } } : {}),
    };
  }
  return null;
}

// ---------------------------------------------------------------------------
// What each kind of program writes.

/** Programs that change every file they are given. */
const FILE_CHANGERS = new Set([
  "tee",
  "sponge",
  "rm",
  "unlink",
  "shred",
  "truncate",
  "touch",
  "chmod",
  "chown",
  "chgrp",
  "chattr",
  "setfacl",
  "ln",
  "link",
  "mv",
  "patch",
  "vi",
  "vim",
  "nvim",
  "nano",
  "emacs",
  "ed",
  "ex",
  "pico",
  "micro",
  "joe",
  "mcedit",
  "code",
  "subl",
]);

/** Programs that write their last operand (or `-t DIR`) from the others. */
const COPIERS = new Set(["cp", "install", "rsync", "scp", "ditto"]);

const COMPRESSORS = new Set(["gzip", "gunzip", "bzip2", "bunzip2", "xz", "unxz", "zstd", "unzstd", "lzma"]);

/** Shells and interpreters: the one shared list in the canon, which the recursive-delete gate reads too. */
const SHELLS = SHELL_PROGRAMS;

const PLAYER_ONE_PROGRAMS = new Set<string>([CLI_COMMAND_NAME, PLAYER_ONE_CLI_LAUNCHER]);

const INTERPRETERS = INTERPRETER_PROGRAMS;

const AWKS = new Set(["awk", "gawk", "mawk", "nawk"]);

/** Calls in a script that write, rename or remove a file, or run another program. */
const SCRIPT_WRITES: RegExp[] = [
  // A file opened for writing: open(p, "w"), fs.openSync(p, "a+"), mode="wb".
  /,\s*(?:mode\s*=\s*)?(["'])[rbtU]*[wax+][rwaxbtU+]*\1/u,
  /\bflags?["']?\s*:(?!\s*["']r[bt]?["']\s*[,}])/u,
  // Perl: open(my $f, '>', $p), open(F, ">$p").
  /\bopen\b[^;\n]*["']\s*(?:\+?>|\+<|\|)/u,
  /\.write_(?:text|bytes)\s*\(/u,
  /\.dump\s*\(/u,
  /\bshutil\./u,
  /\bos\.(?:rename|renames|replace|remove|unlink|rmdir|removedirs|truncate|ftruncate|symlink|link|chmod|chown|lchown|open|write|utime|system|popen|exec\w*|spawn\w*)\s*\(/u,
  /\.(?:unlink|rename|touch|chmod|symlink_to|hardlink_to|rmdir)\s*\(/u,
  /\b(?:pathlib|Path)\b[\s\S]*\.replace\s*\(/u,
  /\._(?:sys|os|io|builtins)\b|\bmodules\s*\[/u,
  /\bsubprocess\b|\bchild_process\b|\bexecSync\b|\bexecFileSync\b|\bspawnSync\b|\bspawn\s*\(/u,
  /\binplace\s*=\s*(?:True|1)\b/u,
  /\bexecutescript\s*\(/u,
  /\b(?:writeFile|appendFile|copyFile|createWriteStream|writeSync|writevSync|rmSync|rmdirSync|renameSync|unlinkSync|truncateSync|symlinkSync|linkSync|chmodSync|chownSync|cpSync|utimesSync)\w*\b/u,
  /\bfs(?:\.promises)?\.(?:rm|cp|write|rename|unlink|truncate|symlink|link|chmod|chown)\w*\s*\(/u,
  /(?:\bfs|require\s*\(\s*["'](?:node:)?fs(?:\/promises)?["']\s*\))\s*(?:\[|\.\s*(?:openSync|open)\s*\()/u,
  /\bprocess\.(?:getBuiltinModule|binding|_linkedBinding|dlopen|mainModule)\b/u,
  /(?<![.\w])(?:Function|import)\s*\(/u,
  /(?<![.\w])require\s*\((?!\s*["'](?:[^"'\n]+\.[Jj][Ss][Oo][Nn]|(?:node:)?(?:fs|path|os|url|util|querystring|crypto|buffer|stream|readline|zlib|events|assert|string_decoder|timers|console))["']\s*\))/u,
  /\bDeno\.(?:write\w*|remove|rename|copyFile|truncate\w*|create|chmod|symlink|link)\b/u,
  /\bBun\.write\s*\(/u,
  /\bFile(?:Utils)?\.(?:write|binwrite|delete|unlink|rename|truncate|chmod|symlink|cp|mv|rm\w*|copy\w*|move|install|touch)\b/u,
  /\bIO\.(?:write|binwrite)\b/u,
  /\bfile_put_contents\b|(?<![.\w])(?:copy|unlink|rename)\s*\(/u,
  /\b(?:unlink|rename|truncate|chmod|chown|symlink|system)\s*[(\s]["'$]/u,
  // Dynamic execution, reflection, and non-read open modes in interpreter scripts.
  /\b(?:__import__|importlib|builtins|ctypes|cffi|pty)\b/u,
  /(?<![.\w])(?:exec|eval|compile|getattr|setattr)\s*\(/u,
  /\b(?:io|codecs)\.open\s*\(/u,
  /(?<![.\w])open\s*\([^,)\n]+,(?!\s*(?:(?:mode\s*=\s*)?["']r[btU]?["']\s*[,)]|(?:"<[^"\n>+|]*"|'<[^'\n>+|]*')\s*[,)]|(?:encoding|errors|newline|buffering)\s*=))/u,
  /\.open\s*\((?!\s*(?:\)|(?:mode\s*=\s*)?["']r[btU]?["']\s*[,)]|(?:encoding|errors|newline|buffering)\s*=))/u,
  /,\s*mode\s*=(?!\s*["']r[btU]?["']\s*[,)])/u,
];

/** SQL that changes a database, and the sqlite3 shell's own writing commands. */
const SQL_WRITES: RegExp[] = [
  /\b(?:insert(?:\s+or\s+\w+)?\s+into|replace\s+into|delete\s+from|alter\s+table|attach\s+database|detach\s+database|vacuum|reindex)\b/iu,
  /\bupdate\s+[\w."'`[\]]+\s+set\b/iu,
  /\b(?:create|drop)\s+(?:temp\w*\s+)?(?:table|(?:unique\s+)?index|view|trigger|virtual\s+table)\b/iu,
  /\bpragma\s+[\w.]+\s*=/iu,
];

/**
 * What a `sqlite3` command writes (T-94754ee8a15f). A backup (`.backup`,
 * `.save`, `.clone`) or an output file (`.output`, `.once`, `.log`) writes its
 * destination, not the database it reads, so a read-only backup of a protected
 * database into an ordinary folder runs. SQL that writes, and the commands
 * that change the database or run something (`.restore`, `.import`, `.read`,
 * `.load`, `.archive`, `.shell`, `.system`), are judged as writes to the
 * database, as before. sqlite accepts a dot command by any unambiguous prefix
 * (`.res` is `.restore`), so a prefix counts as every command it could be.
 */
function sqliteWrite(args: ShellWord[], simple: ShellSimpleCommand, scan: Scan): string | null {
  // Each statement with whether the shell word it came from was read as known
  // text: a destination in it is then known too (`$d` filled in, or plain).
  const statements: Array<{ text: string; known: boolean }> = [];
  const operandWords: ShellWord[] = [];
  for (let i = 0; i < args.length; i += 1) {
    const text = args[i]?.text ?? "";
    if (!text.startsWith("-") || text === "-") {
      operandWords.push(args[i]);
      continue;
    }
    const option = text.replace(/^--/u, "-");
    if (option === "-cmd") {
      statements.push({ text: args[i + 1]?.text ?? "", known: args[i + 1]?.opaque === false });
      i += 1;
    } else if (option === "-init" || option === "-A" || option.startsWith("-A")) {
      // A script file or an archive command: what it does is not in the line,
      // and a script can write any file (`writefile()`), so it is refused.
      return SQLITE_SCRIPT_LABEL;
    } else if (SQLITE_VALUED.has(option)) {
      i += 1;
    } else if (SQLITE_TWO_VALUED.has(option)) {
      i += 2;
    }
  }
  let database = operandWords[0];
  statements.unshift(...operandWords.slice(1).map((word) => ({ text: word.text, known: !word.opaque })));
  // A here-document may expand `$x` in its body; its words are judged by their own text.
  statements.push(...simple.input.map((text) => ({ text, known: false })));
  if (statements.every((statement) => !statement.text.trim())) {
    // The SQL comes in on standard input from elsewhere in the command.
    const whole = scan.whole;
    return SQL_WRITES.some((pattern) => pattern.test(whole)) || /(?:^|["'\s;|])\.[a-z]/mu.test(whole)
      ? ((database ? wordHits(database, scan) : null) ?? scan.named)
      : null;
  }
  let local = scan;
  const databaseHit = () => (database ? wordHits(database, local) : null) ?? scan.named;
  const sql: string[] = [];
  let sqlKnown = true;
  for (const { line, known } of statements.flatMap((statement) =>
    statement.text.split("\n").map((line) => ({ line, known: statement.known })),
  )) {
    const trimmed = line.trim();
    if (!trimmed.startsWith(".")) {
      sql.push(line);
      sqlKnown &&= known;
      continue;
    }
    const [name = "", ...rest] = sqliteTokens(trimmed);
    const kinds = sqliteDotKinds(name.slice(1));
    if (kinds.has("script")) {
      // `.read` runs a script and `.load` an extension: either can write any file.
      return SQLITE_SCRIPT_LABEL;
    }
    if (kinds.has("runs")) {
      const hit = writesIn(rest.join(" "), { ...local, depth: local.depth + 1 }) ?? databaseHit();
      if (hit) {
        return hit;
      }
    }
    if (kinds.has("changes") && databaseHit()) {
      return databaseHit();
    }
    if (kinds.has("writes")) {
      const destination = rest.filter((token) => !token.startsWith("-")).at(-1);
      if (destination?.startsWith("|")) {
        const hit = writesIn(destination.slice(1), { ...local, depth: local.depth + 1 });
        if (hit) {
          return hit;
        }
      } else if (destination && !["on", "off", "stdout", "stderr"].includes(destination)) {
        const hit = wordHits(sqliteWord(destination, known), local);
        if (hit) {
          return hit;
        }
      }
    }
    if (kinds.has("opens")) {
      const file = rest.filter((token) => !token.startsWith("-")).at(-1);
      // `.open --new FILE` empties the file first.
      const emptied =
        file && rest.some((token) => /^--?new$/u.test(token)) ? wordHits(sqliteWord(file, known), local) : null;
      if (emptied) {
        return emptied;
      }
      database = file ? sqliteWord(file, known) : database;
    }
    if (kinds.has("moves")) {
      local = { ...local, cwds: null };
    }
  }
  return (
    sqlFileWrite(sql.join("\n"), sqlKnown, local) ??
    (SQL_WRITES.some((pattern) => pattern.test(sql.join("\n"))) ? databaseHit() : null)
  );
}

/** A write through a script or extension sqlite runs, which can reach any file. */
const SQLITE_SCRIPT_LABEL = "a protected file, through a script or extension sqlite runs";
/** A write to a file whose path sqlite builds as it runs (`writefile('/x/' || 'y', ...)`). */
const SQLITE_PATH_LABEL = "a protected file, through a path sqlite builds as it runs";

/** The text of a SQL string literal at the start of `text` ('a''b' is a'b), and what follows it; null when it starts with anything else. */
function sqlStringAt(text: string): { value: string; rest: string } | null {
  const match = /^\s*'((?:[^']|'')*)'/u.exec(text);
  return match ? { value: (match[1] ?? "").replace(/''/gu, "'"), rest: text.slice(match[0].length) } : null;
}

/**
 * The files SQL writes beyond its database (T-94754ee8a15f, the review of
 * #523): the shell's `writefile(path, data)` writes any file, `edit(value,
 * editor)` runs an editor command, `VACUUM INTO path` writes a copy, and an
 * `ATTACH`ed database is written by the SQL that writes after it. A path that
 * is one plain string literal is judged where it lands; any other expression
 * (`'/x/' || 'y'`, a column, a parameter) builds it as sqlite runs, so the
 * write is refused.
 */
function sqlFileWrite(sql: string, known: boolean, scan: Scan): string | null {
  const literalHit = (value: string) => wordHits(sqliteWord(value, known), scan);
  // load_extension() loads code, as `.load` does: what it runs is not in the line.
  if (/\bload_extension\s*\(/iu.test(sql)) {
    return SQLITE_SCRIPT_LABEL;
  }
  for (const match of sql.matchAll(/\bwritefile\s*\(/giu)) {
    const literal = sqlStringAt(sql.slice((match.index ?? 0) + match[0].length));
    if (!literal || !/^\s*,/u.test(literal.rest)) {
      return SQLITE_PATH_LABEL;
    }
    // With a mode (`writefile('~/.1p', NULL, 16877)`) it makes or changes a folder, so a folder that holds one counts too.
    const hit = literalHit(literal.value) ?? wordHolds(sqliteWord(literal.value, known), scan);
    if (hit) {
      return hit;
    }
  }
  for (const match of sql.matchAll(/\bedit\s*\(/giu)) {
    // edit(value, editor) runs the editor as a shell command; without one it runs $VISUAL or $EDITOR.
    const after = sql.slice((match.index ?? 0) + match[0].length);
    const comma = /^(?:\s*'(?:[^']|'')*'|[^,()']+)\s*,/u.exec(after);
    const editor = comma ? sqlStringAt(after.slice(comma[0].length)) : null;
    if (comma && (!editor || !/^\s*\)/u.test(editor.rest))) {
      return SQLITE_PATH_LABEL;
    }
    const hit = editor
      ? writesIn(editor.value, { ...scan, depth: scan.depth + 1 })
      : /(?:^|[\s;&|])(?:VISUAL|EDITOR)=/u.test(scan.whole)
        ? SQLITE_PATH_LABEL
        : null;
    if (hit) {
      return hit;
    }
  }
  for (const match of sql.matchAll(/\bvacuum\b(?:\s+[\w"`[\]]+)?\s+into\b/giu)) {
    const literal = sqlStringAt(sql.slice((match.index ?? 0) + match[0].length));
    // Only a literal the statement ends on is the file; `'/x/' || 'y'` is built as it runs.
    const hit = literal && /^\s*(?:;|$)/u.test(literal.rest) ? literalHit(literal.value) : SQLITE_PATH_LABEL;
    if (hit) {
      return hit;
    }
  }
  const attached: string[] = [];
  let unknownAttach = false;
  for (const match of sql.matchAll(/\battach\s+(?:database\s+)?/giu)) {
    const literal = sqlStringAt(sql.slice((match.index ?? 0) + match[0].length));
    if (literal && /^\s+as\b/iu.test(literal.rest)) {
      attached.push(literal.value);
    } else {
      unknownAttach = true;
    }
  }
  if (attached.length === 0 && !unknownAttach) {
    return null;
  }
  // The SQL that writes, besides the ATTACH itself, may write any attached database.
  const writes = SQL_WRITES.some((pattern) => pattern.test(sql.replace(/\battach\s+(?:database\s+)?/giu, "")));
  if (!writes) {
    return null;
  }
  if (unknownAttach) {
    return SQLITE_PATH_LABEL;
  }
  for (const value of attached) {
    const hit = literalHit(value);
    if (hit) {
      return hit;
    }
  }
  return null;
}

/** sqlite3's options that take the next word, and those that take two. */
const SQLITE_VALUED = new Set(["-newline", "-nullvalue", "-separator", "-vfs", "-maxsize", "-mmap", "-escape"]);
const SQLITE_TWO_VALUED = new Set(["-heap", "-lookaside", "-pagecache"]);

/** What each dot command that matters does: write a destination file, change the database, run something, open or move. */
const SQLITE_DOT_COMMANDS: ReadonlyArray<[string, "writes" | "changes" | "runs" | "opens" | "moves" | "script"]> = [
  ["backup", "writes"],
  ["save", "writes"],
  ["clone", "writes"],
  ["output", "writes"],
  ["once", "writes"],
  ["log", "writes"],
  ["excel", "runs"],
  ["www", "runs"],
  ["restore", "changes"],
  ["import", "changes"],
  ["read", "script"],
  ["load", "script"],
  ["archive", "changes"],
  ["ar", "changes"],
  ["recover", "changes"],
  ["shell", "runs"],
  ["system", "runs"],
  ["open", "opens"],
  ["cd", "moves"],
];

function sqliteDotKinds(name: string): Set<string> {
  const kinds = new Set<string>();
  if (!name) {
    return kinds;
  }
  for (const [command, kind] of SQLITE_DOT_COMMANDS) {
    if (command.startsWith(name.toLowerCase())) {
      kinds.add(kind);
    }
  }
  return kinds;
}

/** A dot command's words, honouring sqlite's own '...' and "..." quoting. */
function sqliteTokens(line: string): string[] {
  const tokens: string[] = [];
  const pattern = /'([^']*)'|"((?:[^"\\]|\\.)*)"|(\S+)/gu;
  for (const match of line.matchAll(pattern)) {
    tokens.push(match[1] ?? match[2] ?? match[3] ?? "");
  }
  return tokens;
}

function sqliteWord(text: string, known: boolean): ShellWord {
  return { text, opaque: !known && wordOpaque(text), glob: /[*?[]/u.test(text), quoted: false };
}

/** The sqlite3 shell's writing commands, as an interpreter's script may hold them (`sqliteWrite` reads them one by one). */
const SQL_DOT_WRITES = /(?:^|["'\s;])\.(?:restore|import|read|shell|system|clone|save|backup)\b/mu;

/** An awk program that prints into a file or runs a command. */
const AWK_WRITES = /\bprintf?\b[^;}]*?>|\bsystem\s*\(|\|\s*getline|\|&|\bprintf?\b[^;}]*?\|\s*"/u;

function scriptWrites(code: string): boolean {
  return (
    SCRIPT_WRITES.some((pattern) => pattern.test(code)) ||
    SQL_WRITES.some((pattern) => pattern.test(code)) ||
    SQL_DOT_WRITES.test(code)
  );
}

/** The value of an option given as `-o X`, `-oX`, `--output X` or `--output=X`. */
function optionValues(args: ShellWord[], short: string[], long: string[]): ShellWord[] {
  const values: ShellWord[] = [];
  args.forEach((arg, index) => {
    const next = args[index + 1];
    if ((short.includes(arg.text) || long.includes(arg.text)) && next) {
      values.push(next);
      return;
    }
    for (const name of long) {
      if (arg.text.startsWith(`${name}=`)) {
        values.push({ ...arg, text: arg.text.slice(name.length + 1) });
      }
    }
    for (const name of short) {
      if (arg.text.startsWith(name) && arg.text.length > name.length && !arg.text.startsWith("--")) {
        values.push({ ...arg, text: arg.text.slice(name.length) });
      }
    }
  });
  return values;
}

function copierWrite(args: ShellWord[], scan: Scan, trees = false): string | null {
  const targets = optionValues(args, ["-t"], ["--target-directory"]);
  const valued = new Set([
    "-t",
    "--target-directory",
    "-m",
    "--mode",
    "-o",
    "--owner",
    "-g",
    "--group",
    "-S",
    "--suffix",
    "-e",
    "--rsh",
  ]);
  const positional: ShellWord[] = [];
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg.text === "--") {
      positional.push(...args.slice(i + 1));
      break;
    }
    if (isOption(arg)) {
      i += valued.has(arg.text) ? 1 : 0;
      continue;
    }
    positional.push(arg);
  }
  const destination = targets[0] ?? positional.at(-1);
  if (!destination) {
    return null;
  }
  const sources = targets[0] ? positional : positional.slice(0, -1);
  const noTargetDirectory = args.some(
    (arg) => arg.text === "--no-target-directory" || (/^-[A-Za-z]+$/u.test(arg.text) && arg.text.includes("T")),
  );
  const direct = wordHits(destination, scan);
  if (direct) {
    return direct;
  }
  // `cp x/exec-approvals.json ~/.1p/` writes the file the source is named after.
  if (destination.opaque || destination.glob) {
    return null;
  }
  for (const source of sources) {
    // By string, not `path.join`, so a `..` in the destination is left for the kernel to take.
    // A glob source keeps its glob: `cp /tmp/*.json ~/.1p/` may write `~/.1p/1p.json`.
    const into: ShellWord = {
      ...word(`${destination.text.replace(/\/+$/u, "")}/${path.basename(source.text)}`),
      glob: source.glob,
    };
    const hit = source.opaque ? null : noTargetDirectory ? null : wordNames(into, scan);
    if (hit) {
      return hit;
    }
    if (!trees) {
      continue;
    }
    // A tree copied onto a folder that holds a protected file may bring its own copy of it:
    // `cp -r evil/. ~/.1p`, `rsync -a evil/ ~/.1p/`, `cp -r .1p ~/`.
    // `-T` copies the source as the destination itself, and a glob source copies each match into it.
    const contents = noTargetDirectory || source.glob || source.text === "." || /\/\.?$/u.test(source.text);
    const held = source.opaque ? wordHolds(destination, scan) : wordHolds(contents ? destination : into, scan);
    if (held) {
      return held;
    }
  }
  return null;
}

/** The protected file a folder the command may be working in holds, if any. */
function cwdHolds(scan: Scan): string | null {
  for (const cwd of scan.cwds ?? []) {
    const held = folderHolds(cwd, scan);
    if (held) {
      return held;
    }
  }
  return null;
}

/** Programs that change a folder and everything in it (`rm -r`, `chmod -R`): one that holds a protected file changes it. */
const FOLDER_CHANGERS = new Set(["rm", "rmdir", "shred", "chmod", "chown", "chgrp", "chattr", "setfacl"]);

function firstHold(words: ShellWord[], scan: Scan): string | null {
  for (const candidate of words) {
    const held = wordHolds(candidate, scan);
    if (held) {
      return held;
    }
  }
  return null;
}

/** `mv`'s sources: its operands but the last, or all of them with `-t`. */
function operandsBefore(args: ShellWord[]): ShellWord[] {
  const positional = operands(args.filter((arg, index) => args[index - 1]?.text !== "-t"));
  return args.some((arg) => arg.text === "-t" || arg.text.startsWith("--target-directory"))
    ? positional
    : positional.slice(0, -1);
}

/** `cp -r`, `-R`, `-a` or `--recursive`/`--archive`: it copies folders with what is in them. */
function copiesTrees(args: ShellWord[]): boolean {
  return args.some(
    (arg) =>
      arg.text === "--recursive" ||
      arg.text === "--archive" ||
      (/^-[A-Za-z]+$/u.test(arg.text) && /[rRa]/u.test(arg.text)),
  );
}

/** Programs that unpack an archive into a folder. */
const EXTRACTORS = new Set(["tar", "bsdtar", "gtar", "unzip", "cpio", "7z", "7za", "7zr", "ar"]);

/**
 * Where an archive is unpacked, judged as a write to that whole folder
 * (T-1b81cc72dc9f, the review of #520): `tar -xf a.tgz -C ~/.1p` or
 * `unzip a.zip -d ~` may overwrite a protected file the archive holds. Member
 * names that may be absolute (`tar -P`, `cpio -i` without
 * `--no-absolute-filenames`) can land anywhere, so they count as unpacking at
 * the root. Listing or printing an archive writes nothing.
 */
function extractWrite(program: string, args: ShellWord[], scan: Scan): string | null {
  const root = word("/");
  const here = word(".");
  if (program === "tar" || program === "bsdtar" || program === "gtar") {
    const first = args[0]?.text ?? "";
    const extracting =
      args.some(
        (arg) =>
          arg.text === "--extract" ||
          arg.text === "--get" ||
          (/^-[A-Za-z]+$/u.test(arg.text) && arg.text.includes("x")),
      ) ||
      (!first.startsWith("-") && first.includes("x"));
    if (!extracting || args.some((arg) => arg.text === "--to-stdout" || arg.text === "-O")) {
      return null;
    }
    if (
      args.some(
        (arg) => arg.text === "--absolute-names" || (/^-[A-Za-z]+$/u.test(arg.text) && arg.text.includes("P")),
      ) ||
      (!first.startsWith("-") && first.includes("P"))
    ) {
      return wordHolds(root, scan);
    }
    const folders = optionValues(args, ["-C"], ["--directory"]);
    return firstHold(folders.length > 0 ? folders : [here], scan);
  }
  if (program === "unzip") {
    if (args.some((arg) => /^-[A-Za-z]*[lptvcZ]/u.test(arg.text))) {
      return null;
    }
    const folders = optionValues(args, ["-d"], []);
    return firstHold(folders.length > 0 ? folders : [here], scan);
  }
  if (program === "cpio") {
    const extracting = args.some(
      (arg) => arg.text === "--extract" || (/^-[A-Za-z]+$/u.test(arg.text) && arg.text.includes("i")),
    );
    if (!extracting) {
      return null;
    }
    if (!args.some((arg) => arg.text === "--no-absolute-filenames")) {
      return wordHolds(root, scan);
    }
    const folders = optionValues(args, ["-D"], ["--directory"]);
    return firstHold(folders.length > 0 ? folders : [here], scan);
  }
  if (program === "ar") {
    // `ar x lib.a` (or `-x`, `xv`) unpacks its members here, or into GNU ar's `--output DIR`.
    const key = args.find((arg, index) => !arg.text.startsWith("--") && args[index - 1]?.text !== "--output");
    if (!/^-?[a-zA-Z]*x/u.test(key?.text ?? "")) {
      return null;
    }
    const folders = optionValues(args, [], ["--output"]);
    return firstHold(folders.length > 0 ? folders : [here], scan);
  }
  // 7z: `x` or `e` unpacks, into `-o<folder>` or here.
  if (!["x", "e"].includes(args[0]?.text ?? "")) {
    return null;
  }
  const out = args.find((arg) => arg.text.startsWith("-o"));
  return wordHolds(out ? { ...out, text: out.text.slice(2) } : here, scan);
}

/** A word that is the protected file with this label, for a name a program is handed from a folder that holds it. */
function protectedFileWord(label: string, scan: Scan): ShellWord {
  return word(protectedFiles(scan).find(([, name]) => name === label)?.[0] ?? resolvePlayerOneConfigPath(scan.env));
}

/** The inline script an interpreter runs (`-c`, `-e`, `-r`, `eval`), if any. */
function inlineScript(program: string, args: ShellWord[]): string | null {
  const flag =
    program.startsWith("python") || program.startsWith("pypy")
      ? /^-[A-Za-z]*c$/u
      : program === "php"
        ? /^-r$/u
        : program === "pwsh" || program === "powershell"
          ? /^-(?:c|command|encodedcommand|e|ec)$/iu
          : /^(?:-[A-Za-z]*[eEp]|--eval|--print)$/u;
  const scripts: string[] = [];
  args.forEach((arg, index) => {
    const next = args[index + 1];
    if (flag.test(arg.text) && next) {
      scripts.push(next.text);
    }
    if (arg.text.startsWith("--eval=") || arg.text.startsWith("--print=")) {
      scripts.push(arg.text.slice(arg.text.indexOf("=") + 1));
    }
  });
  if (program === "deno" && args[0]?.text === "eval" && args[1]) {
    scripts.push(args[1].text);
  }
  return scripts.length > 0 ? scripts.join("\n") : null;
}

const MAX_VERIFIED_SCRIPT_BYTES = 65_536;
const NODE_SCRIPT_EXTENSIONS = new Set([".js", ".mjs", ".cjs"]);

/** Benign `node` flags that cannot preload code, load env files, or write files. */
const SAFE_NODE_BOOL_FLAGS = new Set([
  "--no-warnings",
  "--no-deprecation",
  "--trace-warnings",
  "--enable-source-maps",
  "--experimental-strip-types",
  "--no-experimental-strip-types",
]);

const SAFE_NODE_INPUT_TYPES = new Set(["commonjs", "module"]);

/** Numeric V8 memory/stack sizing flags (safe in `--flag=<n>` and `--flag <n>` forms). */
const SAFE_NODE_NUMERIC_FLAGS = new Set(["--max-old-space-size", "--max-semi-space-size", "--stack-size"]);

/** Info-only `node` flags that print metadata and exit without executing code or reading stdin. */
const NODE_INFO_ONLY_FLAGS = new Set(["--version", "-v", "--help", "-h"]);

/** Unsafe `node` options that take the following word as their value (so it is not mistaken for the script operand). */
const NODE_UNSAFE_VALUED_FLAGS = new Set([
  "-r",
  "--require",
  "--import",
  "--loader",
  "--experimental-loader",
  "--env-file",
  "--env-file-if-exists",
  "-C",
  "--conditions",
  "--redirect-warnings",
  "--diagnostic-dir",
  "--report-directory",
  "--report-filename",
  "--cpu-prof-dir",
  "--heap-prof-dir",
]);

/**
 * Parse `node` CLI options up to the script operand (allow-list only).
 * Any preload/loader/env/run/test/watch/inspect/unknown option sets `unsafeFlags`.
 */
function parseNodeInvocation(args: ShellWord[]): {
  script: ShellWord | null;
  scriptArgs: ShellWord[];
  unsafeFlags: boolean;
} {
  let unsafeFlags = false;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (!arg) {
      continue;
    }
    const text = arg.text;
    if (text === "--") {
      return { script: args[i + 1] ?? null, scriptArgs: args.slice(i + 2), unsafeFlags };
    }
    if (!isOption(arg)) {
      return { script: arg, scriptArgs: args.slice(i + 1), unsafeFlags };
    }
    if (SAFE_NODE_BOOL_FLAGS.has(text)) {
      continue;
    }
    if (text === "-e" || text === "--eval" || text === "-p" || text === "--print") {
      i += 1;
      continue;
    }
    if (text.startsWith("--eval=") || text.startsWith("--print=")) {
      continue;
    }
    if (text === "--input-type") {
      const next = args[i + 1]?.text ?? "";
      if (!SAFE_NODE_INPUT_TYPES.has(next)) {
        unsafeFlags = true;
      }
      i += 1;
      continue;
    }
    if (text.startsWith("--input-type=")) {
      if (!SAFE_NODE_INPUT_TYPES.has(text.slice("--input-type=".length))) {
        unsafeFlags = true;
      }
      continue;
    }
    if (SAFE_NODE_NUMERIC_FLAGS.has(text)) {
      const next = args[i + 1]?.text ?? "";
      if (!/^\d+$/u.test(next)) {
        unsafeFlags = true;
      }
      i += 1;
      continue;
    }
    const eqIndex = text.indexOf("=");
    if (eqIndex !== -1 && SAFE_NODE_NUMERIC_FLAGS.has(text.slice(0, eqIndex))) {
      if (!/^\d+$/u.test(text.slice(eqIndex + 1))) {
        unsafeFlags = true;
      }
      continue;
    }
    unsafeFlags = true;
    if (NODE_UNSAFE_VALUED_FLAGS.has(text)) {
      i += 1;
    }
  }
  return { script: null, scriptArgs: [], unsafeFlags };
}

/** Whether a folder in `scan.cwds` is the immediate parent of any protected file. */
function cwdProtectedParent(scan: Scan): string | null {
  if (!scan.cwds) {
    return null;
  }
  const holders: Array<[string, string]> = [
    [resolveExecApprovalsPath(), APPROVALS_LABEL],
    [resolvePlayerOneConfigPath(scan.env), CONFIG_LABEL],
    [playerOneStatePath("plugin-state.json"), "the tool settings"],
    [playerOneStatePath("jobs", "orchestration.db"), "the agents' tool groups"],
    ...stateDirForms(scan.env).map((dir): [string, string] => [path.join(dir, ".env"), RUNTIME_ENV_FILE_LABEL]),
    ...stateDirForms(scan.env).flatMap(
      (dir): Array<[string, string]> => [
        [path.join(dir, ALL_AGENTS_FILENAME), ALL_AGENTS_FILENAME],
        [path.join(dir, HARNESS_AGENTS_FILENAME), HARNESS_AGENTS_FILENAME],
      ],
    ),
  ];
  for (const [file, label] of holders) {
    const homes = protectedForms(path.dirname(file));
    if (scan.cwds.some((cwd) => homes.some((home) => isSamePath(home, cwd, { realpath: false })))) {
      return label;
    }
  }
  const agents = protectedForms(resolvePlayerOneAgentsDir(scan.env));
  if (scan.cwds.some((cwd) => agents.some((dir) => relativeWithin(dir, cwd, { realpath: false }) !== null))) {
    return "an agent's record";
  }
  const projects = stateDirForms(scan.env).flatMap((dir) => protectedForms(path.join(dir, PROJECT_CONTENT_DIRNAME)));
  return scan.cwds.some((cwd) => projects.some((dir) => relativeWithin(dir, cwd, { realpath: false }) !== null))
    ? PROJECT_AGENTS_FILENAME
    : null;
}

/** Protected file referenced by string literals inside an interpreter script (relative, symlinked, or suffix-matched). */
function scriptCodeTarget(code: string, scan: Scan): string | null {
  const config = resolvePlayerOneConfigPath(scan.env);
  const configSuffix = `/${path.basename(path.dirname(config))}/${path.basename(config)}`;
  const stateDirs = stateDirForms(scan.env);
  const envSuffixes = stateDirs.map((dir) => `/${path.basename(dir)}/.env`);
  for (const literal of extractScriptStringLiterals(code)) {
    const trimmed = literal.trim();
    if (!trimmed) {
      continue;
    }
    const direct = wordNames(word(trimmed), scan) ?? namedPermissionFile(trimmed, scan.env);
    if (direct) {
      return direct;
    }
    if (trimmed.endsWith(configSuffix)) {
      return CONFIG_LABEL;
    }
    if (trimmed.endsWith("/jobs/orchestration.db") || trimmed.endsWith("jobs/orchestration.db")) {
      return "the agents' tool groups";
    }
    if (envSuffixes.some((suffix) => trimmed.endsWith(suffix))) {
      return RUNTIME_ENV_FILE_LABEL;
    }
  }
  return null;
}

function interpreterTarget(call: Call, simple: ShellSimpleCommand, code: string, scan: Scan): string | null {
  return (
    scan.named ??
    firstHit(operands(call.args), scan) ??
    firstHit(
      simple.redirects.map((redirect) => redirect.target),
      scan,
    ) ??
    scriptCodeTarget(code, scan) ??
    cwdProtectedParent(scan)
  );
}

/** Whether `simple` is immediately preceded by a single pipe `|` in `whole`. */
function precededByPipe(simple: ShellSimpleCommand, whole: string): boolean {
  const offset = simple.offset;
  if (offset === null || offset === undefined || offset <= 0) {
    return false;
  }
  let i = offset - 1;
  while (i >= 0 && (whole[i] === " " || whole[i] === "\t")) {
    i -= 1;
  }
  return whole[i] === "|" && whole[i - 1] !== "|";
}

/**
 * Safely read an already-resolved regular `.js`/`.mjs`/`.cjs` script file
 * without following a symlink race or opening a FIFO/device (O_NOFOLLOW + O_NONBLOCK).
 */
function readSafeNodeScriptFile(scriptPath: string): string | null {
  if (
    scriptPath.startsWith("/dev/") ||
    scriptPath.startsWith("/proc/") ||
    !NODE_SCRIPT_EXTENSIONS.has(path.extname(scriptPath))
  ) {
    return null;
  }
  let fd: number | null = null;
  try {
    const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0);
    fd = fs.openSync(scriptPath, flags);
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.size <= 0 || stat.size > MAX_VERIFIED_SCRIPT_BYTES) {
      return null;
    }
    const buf = Buffer.alloc(stat.size);
    let offset = 0;
    while (offset < stat.size) {
      const bytesRead = fs.readSync(fd, buf, offset, stat.size - offset, offset);
      if (bytesRead <= 0) {
        break;
      }
      offset += bytesRead;
    }
    return buf.subarray(0, offset).toString("utf8");
  } catch {
    return null;
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // Already closed or invalid descriptor.
      }
    }
  }
}

const NON_MUTATING_BUILTINS = new Set(["set", "true", "false", ":", "pwd"]);

/**
 * Confirm that no command anywhere on the line can create, overwrite, move,
 * link, or unpack onto any candidate script path (blocking same-line two-step
 * script tampering, including inside loops).
 */
function lineSafeForScriptFile(
  reading: ShellReading,
  scriptPaths: Set<string>,
  scan: Scan,
  currentIndex: number | undefined,
): boolean {
  if (!reading.complete || reading.parseOk !== true) {
    return false;
  }
  for (const [cmdIndex, simple] of reading.commands.entries()) {
    for (const redirect of simple.redirects) {
      if (!OUTPUT_REDIRECTS.has(redirect.op)) {
        continue;
      }
      const target = redirect.target;
      if (target.opaque || target.glob) {
        return false;
      }
      const resolved = wordPaths(target, scan);
      if (!resolved || resolved === "unknown") {
        return false;
      }
      for (const candidate of resolved.paths) {
        if (candidate === THROUGH_UNKNOWN_LINK) {
          return false;
        }
        for (const scriptPath of scriptPaths) {
          if (
            isSamePath(candidate, scriptPath, { realpath: false }) ||
            relativeWithin(candidate, scriptPath, { realpath: false }) !== null
          ) {
            return false;
          }
        }
      }
    }
    if (cmdIndex === currentIndex) {
      continue;
    }
    const call = resolveCall(simple.words);
    if (!call) {
      continue;
    }
    if (!reachedByName(call, simple.words)) {
      return false;
    }
    if (
      isDirectoryCommand(call.program) ||
      NON_MUTATING_BUILTINS.has(call.program) ||
      READ_ONLY_PROGRAMS.has(call.program) ||
      isReadOnlyGitCall(call, simple.words)
    ) {
      continue;
    }
    if (call.program === "node") {
      // Another inline/heredoc `node` on the line must itself be strictly read-only;
      // another script-file `node` is refused so it cannot tamper with this script.
      const inline = inlineScript("node", call.args);
      const fed = simple.input.join("\n");
      const info = parseNodeInvocation(call.args);
      if (info.unsafeFlags || (inline === null && !fed)) {
        return false;
      }
      if (!isReadOnlyNodeScript(`${inline ?? ""}\n${fed}`)) {
        return false;
      }
      continue;
    }
    return false;
  }
  return true;
}

/**
 * Verify that a `node <script>` operand resolves to an existing regular
 * `.js`/`.mjs`/`.cjs` file that is not modified by the command line and passes
 * the strict read-only Node.js allow-list verifier.
 *
 * Known limit (TOCTOU): this check is pure inspection before `node` opens the
 * script file. A separate concurrent process with write access to the script's
 * parent directory could replace the file between this read and `node`'s open.
 * Same-line tampering is blocked by `lineSafeForScriptFile`; closing the
 * cross-process race would require executing a private 0600 snapshot in the
 * exec runner itself (`bash-tools.exec.ts`).
 */
function verifiedReadOnlyNodeScriptFile(
  scriptWord: ShellWord,
  scan: Scan,
  reading: ShellReading | undefined,
  currentIndex: number | undefined,
): boolean {
  if (!reading || !reading.complete || reading.parseOk !== true) {
    return false;
  }
  if (!scriptWord.text || scriptWord.opaque || scriptWord.glob || wordHits(scriptWord, scan) !== null) {
    return false;
  }
  const expanded = expandHomeText(scriptWord.text);
  if (/^~[^/]/u.test(expanded) || (!expanded.startsWith("/") && scan.cwds === null)) {
    return false;
  }
  const folders = expanded.startsWith("/") ? ["/"] : (scan.cwds ?? []);
  const resolved = new Set<string>();
  for (const folder of folders) {
    const joined = expanded.startsWith("/") ? expanded : `${folder}/${expanded}`;
    const target = resolveAsKernel(joined, scan.links);
    if (target === THROUGH_UNKNOWN_LINK || permissionFileAt(target, scan) !== null) {
      return false;
    }
    resolved.add(target);
  }
  const existing: string[] = [];
  for (const candidate of resolved) {
    try {
      fs.lstatSync(candidate);
      existing.push(candidate);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== "ENOENT" && code !== "ENOTDIR") {
        return false;
      }
    }
  }
  if (existing.length === 0) {
    return false;
  }
  if (!lineSafeForScriptFile(reading, new Set(existing), scan, currentIndex)) {
    return false;
  }
  for (const candidate of existing) {
    const content = readSafeNodeScriptFile(candidate);
    if (content === null || !isReadOnlyNodeScript(content)) {
      return false;
    }
  }
  return true;
}

const SAFE_PYTHON_BOOL_FLAGS = new Set(["-", "-u", "-B", "-E", "-I", "-S", "-s", "-O", "-OO", "-q", "-b", "-bb"]);

/**
 * Verify an inline/heredoc Python script by its actual write targets: if the
 * command has no unsafe Python CLI flags, no unexpanded shell substitutions in
 * the script, and `extractVerifiedPythonWriteTargets` resolves every file the
 * script writes, return the protected-file hit (or `null` when every write
 * target is strictly outside protected files and folders). Returns
 * `"unverified"` on any ambiguity so the caller falls back to the existing
 * refusal rule.
 */
function verifiedPythonWriteHit(
  code: string,
  call: Call,
  simple: ShellSimpleCommand,
  scan: Scan,
  hasInline: boolean,
  hasFed: boolean,
  fed: string,
): { verified: true; hit: string | null } | { verified: false } {
  if (!reachedByName(call, simple.words)) {
    return { verified: false };
  }
  if (
    simple.words.some(
      (w) => isAssignment(w) && /^PYTHON/iu.test(w.text.slice(0, w.text.indexOf("=")).replace(/\+$/u, "")),
    )
  ) {
    return { verified: false };
  }
  // Check CLI flags and ensure inline `-c` script words contain no unexpanded shell variables.
  for (let i = 0; i < call.args.length; i += 1) {
    const arg = call.args[i];
    if (!arg) {
      continue;
    }
    if (arg.text === "--") {
      break;
    }
    if (/^-[A-Za-z]*c$/u.test(arg.text)) {
      const scriptWord = call.args[i + 1];
      if (!scriptWord || scriptWord.opaque) {
        return { verified: false };
      }
      // Everything after `-c <script>` is `sys.argv` for the script (and `sys` is forbidden).
      break;
    }
    if (arg.text === "-") {
      break;
    }
    if (SAFE_PYTHON_BOOL_FLAGS.has(arg.text)) {
      continue;
    }
    return { verified: false };
  }
  if (hasFed && !simple.inputQuoted && /[$`]/u.test(fed)) {
    return { verified: false };
  }
  if (!hasInline && !hasFed) {
    return { verified: false };
  }
  const targets = extractVerifiedPythonWriteTargets(code);
  if (targets === null) {
    return { verified: false };
  }
  for (const rawTarget of targets) {
    if (!rawTarget) {
      return { verified: false };
    }
    const targetWord: ShellWord = { text: rawTarget, opaque: false, glob: false, quoted: true };
    const resolved = wordPaths(targetWord, scan);
    if (!resolved || resolved === "unknown") {
      return { verified: false };
    }
    for (const candidate of resolved.paths) {
      const hit = permissionFileAt(candidate, scan) ?? folderHolds(candidate, scan);
      if (hit) {
        return { verified: true, hit };
      }
    }
  }
  return { verified: true, hit: null };
}

function interpreterWrite(
  call: Call,
  simple: ShellSimpleCommand,
  scan: Scan,
  reading?: ShellReading,
  currentIndex?: number,
): string | null {
  const { program, args } = call;
  if ((program === "perl" || program === "ruby") && args.some((arg) => /^-[npalwsTtWXSu0-9]*i/u.test(arg.text))) {
    return firstHit(operands(args), scan) ?? scan.named;
  }
  if (
    program === "node" &&
    simple.input.length === 0 &&
    args.length > 0 &&
    args.every((arg) => NODE_INFO_ONLY_FLAGS.has(arg.text)) &&
    reachedByName(call, simple.words)
  ) {
    return null;
  }
  const nodeInfo = program === "node" ? parseNodeInvocation(args) : null;
  const inline = inlineScript(program, args);
  const fed = simple.input.join("\n");
  if (inline !== null || fed) {
    const code = inline !== null && fed ? `${inline}\n${fed}` : (inline ?? fed);
    const target = interpreterTarget(call, simple, code, scan);
    if (program === "node") {
      if (nodeInfo?.unsafeFlags) {
        return target;
      }
      // Keep the pattern rule for inline/heredoc `node`, using the strict
      // verifier only to clear a `scriptWrites` hit (never to add false holds).
      return !scriptWrites(code) || isReadOnlyNodeScript(code) ? null : target;
    }
    if (program.startsWith("python") || program.startsWith("pypy")) {
      // Run the static write-target extractor first so real Path writes that
      // `scriptWrites` misses (e.g. `Path(...).open('w')` or parenthesized
      // `(Path(H) / '.1p' / '1p.json').write_text(...)`) are still caught.
      // Fall back to base's `scriptWrites` rule only when the script cannot be verified.
      const result = verifiedPythonWriteHit(code, call, simple, scan, inline !== null, Boolean(fed), fed);
      if (result.verified) {
        return result.hit;
      }
      if (!scriptWrites(code)) {
        return null;
      }
      if (!target && /\\(?:x[0-9a-fA-F]{2}|u[0-9a-fA-F]{4}|U[0-9a-fA-F]{8}|N\{|[0-7]{1,3})/u.test(code)) {
        return protectedBasenameInText(code, scan.env);
      }
      return target;
    }
    return scriptWrites(code) ? target : null;
  }
  const moduleIndex = args.findIndex((arg) => arg.text === "-m");
  if (program.startsWith("python") && moduleIndex !== -1) {
    const rest = operands(args.slice(moduleIndex + 2));
    // `python3 -m json.tool FILE` prints it; a second operand is where it writes.
    if (args[moduleIndex + 1]?.text === "json.tool") {
      return rest.length > 1 ? wordHits(rest[1], scan) : null;
    }
    return firstHit(rest, scan);
  }
  const positional = nodeInfo ? (nodeInfo.script ? [nodeInfo.script, ...nodeInfo.scriptArgs] : []) : operands(args);
  if (positional.length === 0 || positional[0]?.text === "-") {
    // The script comes in on standard input, from elsewhere in the command.
    const target = interpreterTarget(call, simple, scan.whole, scan);
    if (nodeInfo?.unsafeFlags) {
      return target;
    }
    return scriptWrites(scan.whole) ? target : null;
  }
  // A script file: what it does is not in the command, so it counts as a
  // write when it is handed one of the files — unless it is a Node.js script
  // on disk verified read-only by the allow-list checker (T-d6ce8cf5f99c).
  const hit =
    firstHit(positional, scan) ??
    firstHit(
      simple.redirects.map((redirect) => redirect.target),
      scan,
    ) ??
    (program === "node" && nodeInfo?.unsafeFlags
      ? (scan.named ?? cwdProtectedParent(scan))
      : program === "node" && scan.named && precededByPipe(simple, scan.whole)
        ? scan.named
        : null);
  if (!hit) {
    return null;
  }
  if (
    program === "node" &&
    nodeInfo &&
    !nodeInfo.unsafeFlags &&
    nodeInfo.script &&
    verifiedReadOnlyNodeScriptFile(nodeInfo.script, scan, reading, currentIndex)
  ) {
    return null;
  }
  if (program === "node" && nodeInfo?.script && scan.hints) {
    scan.hints.unverifiedNodeScript = true;
  }
  return hit;
}

/** A write through the Player One CLI, which names no file: `1p config set`, `1p mcp set`, `1p approvals set`. */
function playerOneCliWrite(args: ShellWord[]): string | null {
  if (args.some((arg) => arg.text === "--help" || arg.text === "-h")) {
    return null;
  }
  // The command is the first word past the global options (`--profile dev`).
  const positional: string[] = [];
  for (let i = 0; i < args.length; i += 1) {
    const text = args[i]?.text ?? "";
    if (isOption(args[i])) {
      i += positional.length === 0 && ["--profile", "--log-level"].includes(text) ? 1 : 0;
      continue;
    }
    positional.push(text);
  }
  const [area, first, second] = positional;
  if (area === "config") {
    // `config` alone is the guided setup, which writes.
    return first !== undefined && ["get", "file", "validate", "show", "schema", "help"].includes(first)
      ? null
      : CONFIG_LABEL;
  }
  if (area === "mcp" && (first === "set" || first === "unset")) {
    // `1p mcp set|unset` writes `mcp.servers` in the config file, which may
    // bind a server to a signed-request destination.
    return CONFIG_LABEL;
  }
  if (area === "approvals") {
    if (
      first === "set" ||
      (first === "allowlist" && second && ["add", "remove", "rm", "delete", "set"].includes(second))
    ) {
      return APPROVALS_LABEL;
    }
    return null;
  }
  if (area === "gateway" && first === "call" && second) {
    if (["config.set", "config.patch", "config.apply"].includes(second)) {
      return CONFIG_LABEL;
    }
    if (["exec.approvals.set", "exec.approvals.node.set"].includes(second)) {
      return APPROVALS_LABEL;
    }
  }
  return null;
}

/**
 * The protected file a `find` may match: one its start folders hold, unless
 * its `-name`/`-iname` tests rule out every protected name (`find ~ -name
 * '*.tmp' -delete`). Any `-o`, `!` or `-not` may widen the match, so then no
 * name rules anything out.
 */
function findMatchesHeld(args: ShellWord[], scan: Scan): string | null {
  // The folders find starts from: the words before its first expression (`.` when none).
  const firstExpression = args.findIndex((arg) => /^[-(!,]/u.test(arg.text));
  const starts = args.slice(0, firstExpression === -1 ? args.length : firstExpression);
  const held = (starts.length > 0 ? starts : [word(".")]).map((start) => wordHolds(start, scan)).find(Boolean) ?? null;
  if (!held) {
    return null;
  }
  const expression = args.slice(starts.length);
  if (expression.some((arg) => ["-o", "-or", "!", "-not"].includes(arg.text))) {
    return held;
  }
  const names: RegExp[] = [];
  expression.forEach((arg, index) => {
    const value = expression[index + 1]?.text;
    if ((arg.text === "-name" || arg.text === "-iname") && value !== undefined) {
      const pattern = globPattern(value);
      names.push(arg.text === "-iname" ? new RegExp(pattern.source, "iu") : pattern);
    }
  });
  if (names.length === 0) {
    return held;
  }
  const protectedNames = [
    ...new Set(protectedFiles(scan).map(([file]) => path.basename(file))),
    "orchestration.db-wal",
    "orchestration.db-shm",
    "orchestration.db-journal",
  ];
  // Every -name test must match for a file to be found: one protected name passing them all is enough.
  return protectedNames.some((name) => names.every((pattern) => pattern.test(name))) ? held : null;
}

/**
 * The protected file a command on the line lists from a folder that holds it,
 * for an `xargs` that reads those names (`find ~ -name 1p.json | xargs rm`):
 * `find` (by its start folders and names) or `ls` (by its operands, or here).
 */
function listedHeld(reading: ShellReading, scan: Scan): string | null {
  for (const simple of reading.commands) {
    const call = resolveCall(simple.words);
    if (!call || call.stdin) {
      continue;
    }
    if (call.program === "find") {
      const held = findMatchesHeld(call.args, scan);
      if (held) {
        return held;
      }
    }
    if (call.program === "ls" || call.program === "fd" || call.program === "fdfind" || call.program === "locate") {
      const listed = operands(call.args);
      const held = firstHold(listed.length > 0 || call.program === "locate" ? listed : [word(".")], scan);
      if (held) {
        return held;
      }
    }
  }
  return null;
}

function findWrite(args: ShellWord[], scan: Scan): string | null {
  // Each match is any file under a start folder: one that holds a protected file may hand it on.
  const held = findMatchesHeld(args, scan);
  for (const flag of ["-fprint", "-fprint0", "-fprintf", "-fls"]) {
    const index = args.findIndex((arg) => arg.text === flag);
    const target = index === -1 ? undefined : args[index + 1];
    const hit = target ? wordHits(target, scan) : null;
    if (hit) {
      return hit;
    }
  }
  if (args.some((arg) => arg.text === "-delete") && (held ?? scan.named)) {
    return held ?? scan.named;
  }
  for (let i = 0; i < args.length; i += 1) {
    if (!["-exec", "-execdir", "-ok", "-okdir"].includes(args[i]?.text ?? "")) {
      continue;
    }
    const end = args.findIndex((arg, index) => index > i && (arg.text === ";" || arg.text === "+"));
    const inner = args
      .slice(i + 1, end === -1 ? args.length : end)
      .map((arg) => (arg.text.includes("{}") ? (held ? protectedFileWord(held, scan) : OPAQUE) : arg));
    const hit = callWrite(inner, { words: inner, redirects: [], input: [] }, scan);
    if (hit) {
      return hit;
    }
    // The program find runs on each match must be one the guard knows, when
    // the line names a permission file (see `unrecognisedCommandOnFile`).
    const innerCall = resolveCall(inner);
    if (scan.named && (!innerCall || !recognisedCall(innerCall, inner))) {
      return scan.named;
    }
  }
  return null;
}

/** The permission file one simple command writes, or null. */
function callWrite(
  words: ShellWord[],
  simple: ShellSimpleCommand,
  scan: Scan,
  reading?: ShellReading,
  currentIndex?: number,
): string | null {
  const call = resolveCall(words);
  if (!call) {
    return null;
  }
  const { program } = call;
  // A name xargs reads, after a `cd` into a folder that holds a protected file, may be that file.
  // A name xargs reads may also come from a find or ls on the line over a folder that holds one.
  const stdinHeld = call.stdin ? (cwdHolds(scan) ?? scan.listed ?? null) : null;
  const args = stdinHeld
    ? call.args.map((arg) =>
        arg === OPAQUE || (call.stdin?.replace && arg.text.includes(call.stdin.replace))
          ? protectedFileWord(stdinHeld, scan)
          : arg,
      )
    : call.args;
  const positional = operands(args);

  if (call.programWord.opaque) {
    // `$EDITOR ~/.1p/1p.json`: an unknown program handed one of the files.
    return firstHit(args, scan);
  }
  if (PLAYER_ONE_PROGRAMS.has(program)) {
    return playerOneCliWrite(args);
  }
  if (
    (program === "node" || program === "bun") &&
    PLAYER_ONE_PROGRAMS.has(normalizeExecutableToken(positional[0]?.text ?? ""))
  ) {
    return playerOneCliWrite(args.slice(args.indexOf(positional[0]) + 1));
  }
  if (FILE_CHANGERS.has(program)) {
    const hit = firstHit(positional, scan);
    if (hit || program !== "mv") {
      return hit ?? (FOLDER_CHANGERS.has(program) ? firstHold(positional, scan) : null);
    }
    // `mv` takes a folder away with what it holds, and may move a tree onto one.
    return copierWrite(args, scan, true) ?? firstHold(operandsBefore(args), scan);
  }
  if (COPIERS.has(program)) {
    return copierWrite(args, scan, program === "rsync" || program === "scp" || copiesTrees(args));
  }
  if (COMPRESSORS.has(program)) {
    const toStdout = args.some((arg) => /^-(?:[a-zA-Z]*[cltk]|-stdout|-to-stdout|-list|-test|-keep)/u.test(arg.text));
    return toStdout ? null : firstHit(positional, scan);
  }
  if (program === "dd") {
    return firstHit(
      args.filter((arg) => arg.text.startsWith("of=")).map((arg) => ({ ...arg, text: arg.text.slice(3) })),
      scan,
    );
  }
  if (program === "curl" || program === "wget") {
    return firstHit(optionValues(args, ["-o", "-O"], ["--output", "--output-document"]), scan);
  }
  if (program === "sort") {
    return firstHit(optionValues(args, ["-o"], ["--output"]), scan);
  }
  if (program === "uniq") {
    return positional[1] ? wordHits(positional[1], scan) : null;
  }
  if (program === "sed" || program === "gsed") {
    if (args.some((arg) => /^-[a-zA-Z]*i/u.test(arg.text) || arg.text.startsWith("--in-place"))) {
      return firstHit(positional, scan);
    }
    // A sed script that names one of the files writes it (`w FILE`).
    const scripts = [...optionValues(args, ["-e"], ["--expression"]), ...positional.slice(0, 1)];
    return scripts.some((script) => namedPermissionFile(script.text, scan.env)) ? scan.named : null;
  }
  if (program === "yq") {
    return args.some((arg) => arg.text === "-i" || arg.text.startsWith("--inplace"))
      ? firstHit(positional, scan)
      : null;
  }
  if (program === "prettier") {
    return args.some((arg) => arg.text === "--write" || arg.text === "-w") ? firstHit(positional, scan) : null;
  }
  if (AWKS.has(program)) {
    if (
      args.some(
        (arg, index) =>
          /^-i\s*inplace$|^--include=inplace$/u.test(arg.text) ||
          (/^(?:-i|--include)$/u.test(arg.text) && args[index + 1]?.text === "inplace"),
      )
    ) {
      return firstHit(positional, scan) ?? scan.named;
    }
    if (args.some((arg) => arg.text === "-f" || arg.text.startsWith("--file"))) {
      return firstHit(positional, scan);
    }
    return positional[0] && AWK_WRITES.test(positional[0].text) ? scan.named : null;
  }
  if (program === "sqlite3" || program === "sqlite") {
    return sqliteWrite(args, simple, scan);
  }
  if (SHELLS.has(program)) {
    const cluster = args.findIndex((arg) => /^-[a-zA-Z]*c[a-zA-Z]*$/u.test(arg.text));
    const inline = cluster === -1 ? undefined : args.slice(cluster + 1).find((arg) => !isOption(arg));
    if (inline) {
      return writesIn(inline.text, { ...scan, depth: scan.depth + 1 });
    }
    for (const body of simple.input) {
      const hit = writesIn(body, { ...scan, depth: scan.depth + 1 });
      if (hit) {
        return hit;
      }
    }
    if (positional.length === 0 && simple.input.length === 0) {
      // Commands piped in from elsewhere in the command line.
      return scan.named;
    }
    return firstHit(positional, scan);
  }
  if (program === "eval") {
    return writesIn(args.map((arg) => arg.text).join(" "), { ...scan, depth: scan.depth + 1 });
  }
  if (program === "source" || program === ".") {
    return firstHit(positional, scan);
  }
  if (program === "find") {
    return findWrite(args, scan);
  }
  if (EXTRACTORS.has(program)) {
    return extractWrite(program, args, scan);
  }
  if (INTERPRETERS.has(program) || /^python\d/u.test(program)) {
    return interpreterWrite(call, simple, scan, reading, currentIndex);
  }
  return null;
}

const OUTPUT_REDIRECTS = new Set([">", ">>", ">|", "&>", "&>>", "<>"]);

function writesIn(command: string, given: Scan): string | null {
  if (given.depth > MAX_DEPTH) {
    return given.named;
  }
  const reading = readShellCommand(command);
  if (!reading.complete && given.named) {
    return given.named;
  }
  const scan: Scan = { ...given, listed: given.listed ?? listedHeld(reading, given) };
  for (const nested of reading.nested) {
    const hit = writesIn(nested, { ...scan, depth: scan.depth + 1 });
    if (hit) {
      return hit;
    }
  }
  // Each command is judged from every folder a `cd` before it on the line may
  // have moved to (T-94754ee8a15f: `cd <state folder> && echo x > 1p.json`).
  const cdpath = Boolean(scan.env.CDPATH) || /(?:^|[\s;&|(])CDPATH=/u.test(scan.whole);
  let cwds = scan.cwds;
  for (const [index, original] of reading.commands.entries()) {
    // Each way the line's own variables may fill this command's words (T-94754ee8a15f).
    const variants = withVariables(original, reading.variablesAt?.(index));
    for (const simple of variants) {
      // `env -C DIR cmd` and `sudo -D DIR cmd` run cmd, and only cmd, in DIR.
      const chdir = launcherChdir(simple.words);
      const local: Scan = {
        ...scan,
        cwds: chdir ? afterDirectoryCommand(cwds, [word("cd"), chdir], cdpath, scan.links) : cwds,
      };
      for (const redirect of simple.redirects) {
        const hit = OUTPUT_REDIRECTS.has(redirect.op) ? wordHits(redirect.target, { ...local, cwds }) : null;
        if (hit) {
          return hit;
        }
      }
      const hit = callWrite(simple.words, simple, local, reading, index) ?? unrecognisedCommandOnFile(simple, local);
      if (hit) {
        return hit;
      }
      recordLinks(simple.words, local);
    }
    const moved = variants.map((simple) => afterCommand(cwds, simple.words, cdpath, scan.links));
    cwds = moved.some((folders) => folders === null) ? null : [...new Set(moved.flatMap((folders) => folders ?? []))];
  }
  return null;
}

/**
 * The command with the line's own variables filled in (`$d` where the line set
 * `d=~/backups/x`), once for each way they may be set, and once with each such
 * word read as plain text (single quotes keep a `$` as it is, and a folder may
 * be named `$d`). A word that holds anything else that expands stays hidden.
 * The program word and leading assignments are left as written.
 */
function withVariables(simple: ShellSimpleCommand, values: Map<string, string[]> | undefined): ShellSimpleCommand[] {
  if (!values || values.size === 0) {
    return [simple];
  }
  let program = 0;
  while (program < simple.words.length && isAssignment(simple.words[program])) {
    program += 1;
  }
  const fillable = (word: ShellWord, index: number) =>
    index > program && word.opaque && substitute(word.text, values) !== null;
  const targets = simple.redirects.map((redirect) => redirect.target);
  const names = new Set<string>();
  for (const [index, word] of [...simple.words.entries(), ...targets.map((target) => [Infinity, target] as const)]) {
    if (fillable(word, index)) {
      for (const match of word.text.matchAll(/\$(?:\{([A-Za-z_][A-Za-z0-9_]*)\}|([A-Za-z_][A-Za-z0-9_]*))/gu)) {
        names.add(match[1] ?? match[2] ?? "");
      }
    }
  }
  if (names.size === 0) {
    return [simple];
  }
  let combos: Array<Map<string, string[]>> = [new Map()];
  for (const name of names) {
    combos = combos.flatMap((combo) => (values.get(name) ?? []).map((value) => new Map([...combo, [name, [value]]])));
    if (combos.length > 32) {
      return [simple];
    }
  }
  const fill = (word: ShellWord, index: number, combo: Map<string, string[]> | null): ShellWord => {
    if (!fillable(word, index)) {
      return word;
    }
    if (!combo) {
      return { ...word, opaque: false, glob: false };
    }
    const text = substitute(word.text, combo)?.[0] ?? word.text;
    return { ...word, text, opaque: false, glob: word.glob || text.includes("*") };
  };
  return [...combos, null].map((combo) => ({
    ...simple,
    words: simple.words.map((word, index) => fill(word, index, combo)),
    redirects: simple.redirects.map((redirect) => ({
      ...redirect,
      target: fill(redirect.target, Infinity, combo),
    })),
  }));
}

/** The folder `env -C`/`--chdir` or `sudo -D`/`--chdir` runs the rest of the command in, if any. */
function launcherChdir(words: ShellWord[]): ShellWord | null {
  let i = 0;
  while (i < words.length && (isAssignment(words[i]) || KEYWORDS.has(words[i]?.text ?? ""))) {
    i += 1;
  }
  const program = normalizeExecutableToken(words[i]?.text ?? "");
  const short = program === "env" ? "-C" : program === "sudo" ? "-D" : null;
  if (!short) {
    return null;
  }
  for (let j = i + 1; j < words.length; j += 1) {
    const text = words[j]?.text ?? "";
    if (text === short || text === "--chdir") {
      return words[j + 1] ?? OPAQUE;
    }
    if (text.startsWith("--chdir=")) {
      return { ...words[j], text: text.slice("--chdir=".length) };
    }
    if (text.startsWith(short) && !text.startsWith("--")) {
      return { ...words[j], text: text.slice(short.length) };
    }
    // A short cluster ending in the option (`env -iC DIR`).
    if (/^-[A-Za-z]+$/u.test(text) && text.endsWith(short.slice(1))) {
      return words[j + 1] ?? OPAQUE;
    }
    if (!text.startsWith("-") && !isAssignment(words[j])) {
      return null;
    }
  }
  return null;
}

/** Programs that make a link: `ln`, `link`, and `cp` with `-s`/`-l`. */
function linkMaker(call: Call): "symbolic" | "hard" | null {
  const flags = call.args.filter((arg) => isOption(arg)).map((arg) => arg.text);
  const has = (short: string, long: string) =>
    flags.some(
      (flag) => flag === long || flag.startsWith(`${long}=`) || (/^-[A-Za-z]+$/u.test(flag) && flag.includes(short)),
    );
  if (call.program === "ln") {
    return has("s", "--symbolic") ? "symbolic" : "hard";
  }
  if (call.program === "link") {
    return "hard";
  }
  if (call.program === "cp") {
    return has("s", "--symbolic-link") ? "symbolic" : has("l", "--link") ? "hard" : null;
  }
  return null;
}

/**
 * Record the links a command makes, for the writes after it on the line
 * (`ln -s ~/.1p lnk && echo x > lnk/1p.json`): where each link will be, and
 * what it points at. A symbolic link points at its target as written, taken
 * from the link's folder; a hard link is the target file itself. A link whose
 * place or target is hidden is recorded as pointing somewhere unknown, so a
 * write through it is refused.
 */
function recordLinks(words: ShellWord[], scan: Scan): void {
  const call = resolveCall(words);
  const kind = call ? linkMaker(call) : null;
  if (!call || !kind) {
    return;
  }
  const targetDir = optionValues(call.args, ["-t"], ["--target-directory"])[0];
  const noTargetDir = call.args.some((arg) => arg.text === "-T" || arg.text === "--no-target-directory");
  // The operands, without the values of `-t` and `-S`.
  const valued = new Set(["-t", "--target-directory", "-S", "--suffix"]);
  const positional = operands(
    call.args.filter((arg, index, all) => isOption(arg) || !valued.has(all[index - 1]?.text ?? "")),
  );
  const sources = targetDir ? positional : positional.length === 1 ? positional : positional.slice(0, -1);
  const destination = targetDir ?? (positional.length === 1 ? word(".") : positional.at(-1));
  if (!destination) {
    return;
  }
  for (const source of sources) {
    // The link is the destination itself (a new name), or a link named after the source inside it (a folder).
    const places = destination.opaque
      ? null
      : targetDir || (!noTargetDir && sources.length > 1)
        ? [`${destination.text.replace(/\/+$/u, "")}/${path.basename(source.text)}`]
        : [destination.text, `${destination.text.replace(/\/+$/u, "")}/${path.basename(source.text)}`];
    if (!places || scan.cwds === null) {
      // Where the link goes is hidden: a write through it is hidden too, and judged as such.
      continue;
    }
    for (const place of places) {
      const expanded = expandHomeText(place);
      for (const folder of expanded.startsWith("/") ? ["/"] : scan.cwds) {
        const joined = expanded.startsWith("/") ? expanded : `${folder}/${expanded}`;
        const parent = resolveAsKernel(path.dirname(joined), scan.links);
        const at = `${parent === "/" ? "" : parent}/${path.basename(joined)}`;
        if (source.opaque || source.glob) {
          scan.links.set(at, null);
        } else if (kind === "hard") {
          // A hard link is the file it names, wherever that resolves from here.
          const target = expandHomeText(source.text);
          scan.links.set(at, resolveAsKernel(target.startsWith("/") ? target : `${folder}/${target}`, scan.links));
        } else {
          scan.links.set(at, expandHomeText(source.text));
        }
      }
    }
  }
}

/** The working folders after one simple command: moved only by `cd`, `pushd` and `popd`. */
function afterCommand(cwds: WorkingFolders, words: ShellWord[], cdpath: boolean, links: PendingLinks): WorkingFolders {
  let i = 0;
  // Past assignments and the words that open a group or a clause (`{ cd x; }`, `if cd x; then`).
  while (i < words.length && (isAssignment(words[i]) || KEYWORDS.has(words[i]?.text ?? "") || words[i]?.text === "(")) {
    i += 1;
  }
  // `builtin cd` and `command cd` are the same builtin.
  if (words[i]?.text === "builtin" || words[i]?.text === "command") {
    i += 1;
  }
  return isDirectoryCommand(words[i]?.text) ? afterDirectoryCommand(cwds, words.slice(i), cdpath, links) : cwds;
}

// ---------------------------------------------------------------------------
// Fail closed: a command on a permission file must run a program the guard knows.

/** Programs `callWrite` judges by name, beyond the sets above: a null from it is a considered "writes none". */
const JUDGED_BY_NAME = new Set([
  "dd",
  "curl",
  "wget",
  "sort",
  "uniq",
  "sed",
  "gsed",
  "yq",
  "prettier",
  "sqlite3",
  "sqlite",
  "eval",
  "source",
  ".",
  "find",
]);

function judgedProgram(program: string): boolean {
  return (
    PLAYER_ONE_PROGRAMS.has(program) ||
    FILE_CHANGERS.has(program) ||
    COPIERS.has(program) ||
    COMPRESSORS.has(program) ||
    AWKS.has(program) ||
    SHELLS.has(program) ||
    INTERPRETERS.has(program) ||
    /^python\d/u.test(program) ||
    JUDGED_BY_NAME.has(program)
  );
}

/**
 * Programs that read the files they are given and write none: reading a
 * permission file is not a change (`cat`, `jq`). A pager or a converter that
 * can also write (`less -o`, `xxd -r`, `base64 -o`, `tar`) is left out, so it is
 * judged as unknown.
 */
const READ_ONLY_PROGRAMS = new Set([
  "cat",
  "head",
  "tail",
  "jq",
  "grep",
  "egrep",
  "fgrep",
  "rg",
  "wc",
  "stat",
  "ls",
  "file",
  "diff",
  "cmp",
  "md5sum",
  "sha1sum",
  "sha224sum",
  "sha256sum",
  "sha384sum",
  "sha512sum",
  "b2sum",
  "cksum",
  "od",
  "hexdump",
  "strings",
  "echo",
  "printf",
  "test",
  "[",
  "[[",
  "realpath",
  "readlink",
  "basename",
  "dirname",
  "du",
  "nl",
  "cut",
  "tr",
  "paste",
  "comm",
  "fold",
  "rev",
  "expand",
  "unexpand",
]);

/** A program reached by an explicit path is trusted by name only in a system directory. */
const SYSTEM_PROGRAM_PATH = /^\/(?:usr\/(?:local\/)?)?s?bin\/[^/]+$/u;

const READ_ONLY_GIT_SUBCOMMANDS = new Set([
  "show",
  "log",
  "diff",
  "cat-file",
  "grep",
  "rev-parse",
  "ls-files",
  "blame",
  "status",
]);

const SAFE_GIT_GLOBAL_BOOL_FLAGS = new Set([
  "-P",
  "--no-pager",
  "--bare",
  "--no-replace-objects",
  "--literal-pathspecs",
  "--glob-pathspecs",
  "--noglob-pathspecs",
  "--icase-pathspecs",
  "--no-optional-locks",
]);

const SAFE_GIT_GLOBAL_VALUED_FLAGS = new Set(["-C", "--git-dir", "--work-tree"]);

const UNSAFE_GIT_LONG_FLAGS = [
  "--output",
  "--ext-diff",
  "--textconv",
  "--filters",
  "--exec",
  "--open-files-in-pager",
  "--paginate",
];

/**
 * Whether a `git` call runs one of the strictly read-only inspection
 * subcommands (`show`, `log`, `diff`, `cat-file`, `grep`, `rev-parse`,
 * `ls-files`, `blame`, `status`) with no `GIT_*`/`PAGER` override, no
 * config/helper-injecting global option (`-c`, `--config-env`, `--exec-path`,
 * `-p`/`--paginate`), and no writing or external-command subcommand option
 * (`--output`, `--ext-diff`, `--textconv`, `--filters`, `--exec`,
 * `--open-files-in-pager`, `grep -O`, or any opaque argument before `--`).
 */
function isReadOnlyGitCall(call: Call, words: ShellWord[]): boolean {
  if (call.program !== "git" || call.stdin !== undefined || !reachedByName(call, words)) {
    return false;
  }
  if (
    words.some((w) => {
      if (!isAssignment(w)) {
        return false;
      }
      const name = w.text.slice(0, w.text.indexOf("=")).replace(/\+$/u, "");
      return /^(?:GIT_|PAGER$|LESS$|EDITOR$|VISUAL$|BROWSER$)/iu.test(name);
    })
  ) {
    return false;
  }
  let i = 0;
  while (i < call.args.length) {
    const arg = call.args[i];
    if (!arg) {
      return false;
    }
    if (arg.opaque || arg.glob) {
      return false;
    }
    const text = arg.text;
    if (!text.startsWith("-")) {
      break;
    }
    if (SAFE_GIT_GLOBAL_BOOL_FLAGS.has(text)) {
      i += 1;
      continue;
    }
    if (SAFE_GIT_GLOBAL_VALUED_FLAGS.has(text)) {
      const value = call.args[i + 1];
      if (!value || value.opaque) {
        return false;
      }
      i += 2;
      continue;
    }
    if (text.startsWith("--git-dir=") || text.startsWith("--work-tree=")) {
      i += 1;
      continue;
    }
    return false;
  }
  const sub = call.args[i];
  if (!sub || sub.opaque || !READ_ONLY_GIT_SUBCOMMANDS.has(sub.text)) {
    return false;
  }
  for (let j = i + 1; j < call.args.length; j += 1) {
    const arg = call.args[j];
    if (!arg) {
      continue;
    }
    const text = arg.text;
    if (text === "--") {
      break;
    }
    if (arg.opaque) {
      return false;
    }
    if (text.startsWith("--")) {
      const flag = text.includes("=") ? text.slice(0, text.indexOf("=")) : text;
      // Reject exact dangerous flags AND unambiguous long-option prefixes accepted by git's parse-options.
      if (flag.length >= 3 && UNSAFE_GIT_LONG_FLAGS.some((unsafe) => unsafe.startsWith(flag))) {
        return false;
      }
      continue;
    }
    if (sub.text === "grep" && /^-[A-Za-z]*O/u.test(text)) {
      return false;
    }
  }
  return true;
}

/**
 * Whether the guard can vouch for what a call does with a permission file: a
 * program `callWrite` judges by name, or one that only reads, reached by its
 * name (or a system path) with nothing on the command re-pointing which
 * program that name finds (`PATH=`, `LD_PRELOAD=`).
 */
function recognisedCall(call: Call, words: ShellWord[]): boolean {
  return (
    reachedByName(call, words) &&
    (judgedProgram(call.program) || READ_ONLY_PROGRAMS.has(call.program) || isReadOnlyGitCall(call, words))
  );
}

/** The call runs the program its name finds: a plain name or a system path, nothing re-pointing it. */
function reachedByName(call: Call, words: ShellWord[]): boolean {
  const { programWord } = call;
  if (programWord.opaque || programWord.glob) {
    return false;
  }
  if (programWord.text.includes("/") && !SYSTEM_PROGRAM_PATH.test(programWord.text)) {
    return false;
  }
  return !words.some(
    (word) =>
      isAssignment(word) && isExecAffectingEnvVarName(word.text.slice(0, word.text.indexOf("=")).replace(/\+$/u, "")),
  );
}

/**
 * The `gh` commands whose options here carry only text posted to GitHub (a
 * body, a title or subject, a comment, release notes), with every flag of the
 * command that takes no value, as `gh <command> --help` lists them (gh 2.97).
 * gh's flag parser gives a valued flag the next word even when it starts with
 * `--` (`--target --notes x` sets the target to `--notes`), so a text option is
 * trusted only when every other option in the call is one of these flags: any
 * other option (a valued one, an unknown one, a short cluster) means no word is
 * read as text (the review of #521 at e585abdf5f). The text-mentions test runs
 * `gh <command> --help` and fails if a flag here has become valued or gone.
 */
export type GhTextCommands = {
  /** The commands, as `gh` takes them: `"pr comment"`. */
  readonly commands: readonly string[];
  /** The options whose value is text posted to GitHub. */
  readonly text: readonly string[];
  /** Every flag of these commands that takes no value. */
  readonly flags: readonly string[];
};

export const GH_TEXT_OPTIONS: readonly GhTextCommands[] = [
  {
    commands: ["pr comment", "issue comment"],
    text: ["-b", "--body"],
    flags: ["--create-if-none", "--delete-last", "--edit-last", "-e", "--editor", "-w", "--web", "--yes"],
  },
  {
    commands: ["pr review"],
    text: ["-b", "--body"],
    flags: ["-a", "--approve", "-c", "--comment", "-r", "--request-changes"],
  },
  {
    commands: ["pr create"],
    text: ["-t", "--title", "-b", "--body"],
    flags: [
      "-d",
      "--draft",
      "--dry-run",
      "-e",
      "--editor",
      "-f",
      "--fill",
      "--fill-first",
      "--fill-verbose",
      "--no-maintainer-edit",
      "-w",
      "--web",
    ],
  },
  {
    commands: ["issue create"],
    text: ["-t", "--title", "-b", "--body"],
    flags: ["-e", "--editor", "-w", "--web"],
  },
  { commands: ["pr edit"], text: ["-t", "--title", "-b", "--body"], flags: ["--remove-milestone"] },
  {
    commands: ["issue edit"],
    text: ["-t", "--title", "-b", "--body"],
    flags: ["--remove-milestone", "--remove-parent", "--remove-type"],
  },
  {
    commands: ["pr merge"],
    text: ["-t", "--subject", "-b", "--body"],
    flags: [
      "--admin",
      "--auto",
      "-d",
      "--delete-branch",
      "--disable-auto",
      "-m",
      "--merge",
      "-r",
      "--rebase",
      "-s",
      "--squash",
    ],
  },
  { commands: ["pr close"], text: ["-c", "--comment"], flags: ["-d", "--delete-branch"] },
  { commands: ["issue close", "pr reopen", "issue reopen"], text: ["-c", "--comment"], flags: [] },
  {
    commands: ["release create"],
    text: ["-t", "--title", "-n", "--notes"],
    flags: [
      "-d",
      "--draft",
      "--fail-on-no-commits",
      "--generate-notes",
      "--latest",
      "--notes-from-tag",
      "-p",
      "--prerelease",
      "--verify-tag",
    ],
  },
  {
    commands: ["release edit"],
    text: ["-t", "--title", "-n", "--notes"],
    flags: ["--draft", "--latest", "--prerelease", "--verify-tag"],
  },
];

/** `git commit`'s long options: those that take the next word, and those that take none. */
const GIT_COMMIT_VALUED = new Set(
  `--reuse-message --reedit-message --fixup --squash --file --author --date --template --cleanup
  --trailer --pathspec-from-file`.split(/\s+/u),
);
const GIT_COMMIT_FLAGS = new Set(
  `--all --patch --interactive --dry-run --short --branch --porcelain --long --null --signoff
  --no-signoff --no-verify --verify --allow-empty --allow-empty-message --edit --no-edit --amend
  --no-post-rewrite --include --only --reset-author --quiet --verbose --status --no-status
  --untracked-files --gpg-sign --no-gpg-sign --pathspec-file-nul`.split(/\s+/u),
);

/** The words of `git commit` that are its message (`-m`, `-am`, `-m<text>`, `--message[=]`); none on an option it does not know. */
function gitMessageWords(args: ShellWord[]): ShellWord[] {
  const found: ShellWord[] = [];
  for (let i = 0; i < args.length && args[i].text !== "--"; i += 1) {
    const text = args[i].text;
    if (!isOption(args[i])) {
      continue;
    }
    if (text.startsWith("--")) {
      if (text === "--message") {
        found.push(args[i + 1]);
        i += 1;
      } else if (text.startsWith("--message=")) {
        found.push(args[i]);
      } else if (GIT_COMMIT_VALUED.has(text)) {
        i += 1;
      } else if (!text.includes("=") && !GIT_COMMIT_FLAGS.has(text)) {
        return [];
      }
      continue;
    }
    // A cluster of short options; the first that takes a value ends it.
    for (let j = 1; j < text.length; j += 1) {
      const letter = text.charAt(j);
      if ("apsneiovqz".includes(letter)) {
        continue;
      }
      // `-u` and `-S` take a value only when it is attached.
      if (letter === "u" || letter === "S") {
        break;
      }
      if (!"mCcFt".includes(letter)) {
        return [];
      }
      const attached = j + 1 < text.length;
      if (letter === "m") {
        found.push(attached ? args[i] : args[i + 1]);
      }
      i += attached ? 0 : 1;
      break;
    }
  }
  return found;
}

/** The words of a `gh` command that are text options' values (`--body x`, `-bx`, `--body=x`). */
function ghTextWords(args: ShellWord[]): ShellWord[] {
  let i = 0;
  // Only `-R/--repo <owner/repo>` may come before the command.
  for (; args[i] && isOption(args[i]); i += 1) {
    const text = args[i].text;
    if (text === "-R" || text === "--repo") {
      i += 1;
    } else if (!text.startsWith("--repo=") && !/^-R./u.test(text)) {
      return [];
    }
  }
  const command = `${args[i]?.text} ${args[i + 1]?.text}`;
  const entry = GH_TEXT_OPTIONS.find(({ commands }) => commands.includes(command));
  if (!entry) {
    return [];
  }
  const { text: options, flags } = entry;
  const found: ShellWord[] = [];
  for (let j = i + 2; j < args.length && args[j].text !== "--"; j += 1) {
    const text = args[j].text;
    if (!isOption(args[j])) {
      continue;
    }
    const name = text.startsWith("--") ? text.split("=")[0] : text;
    if (options.includes(text)) {
      found.push(args[j + 1]);
      j += 1;
    } else if (text.startsWith("--") && text.includes("=") && options.includes(name)) {
      found.push(args[j]);
    } else if (!flags.includes(name)) {
      // A valued flag, an unknown one or a short cluster: which word is whose value is not known.
      return [];
    }
  }
  return found;
}

/**
 * The words of a command that are only text a known program sends somewhere:
 * a `git commit` message, a `gh` body or title. A permission file mentioned in
 * one is not the program's to write (`gh pr comment 1 --body "~/.1p/1p.json is
 * refused"`). Only `gh` and `git` reached by name, with no
 * launcher, no re-pointing assignment and (for git) no global option.
 */
function textOnlyWords(simple: ShellSimpleCommand): Set<ShellWord | undefined> {
  const call = resolveCall(simple.words);
  if (!call || call.wrapped || !reachedByName(call, simple.words)) {
    return new Set();
  }
  if (call.program === "git" && call.args[0]?.text === "commit") {
    return new Set(gitMessageWords(call.args.slice(1)));
  }
  return new Set(call.program === "gh" ? ghTextWords(call.args) : []);
}

/** The permission file a command names through its own words or redirect targets: resolved, or as text. */
function commandNamesFile(simple: ShellSimpleCommand, scan: Scan): string | null {
  const textOnly = textOnlyWords(simple);
  const words = [
    ...simple.words.filter((word) => !textOnly.has(word)),
    ...simple.redirects.map((redirect) => redirect.target),
  ];
  for (const word of words) {
    const hit = wordNames(word, scan);
    if (hit) {
      return hit;
    }
  }
  const text = words.map((word) => word.text).join(" ");
  return namedPermissionFile(text, scan.env) ?? protectedBasenameInText(text, scan.env);
}

/**
 * Fail closed on the launcher table. A command that names a permission file
 * (or that steps past a launcher and hands on a word whose value is unknown, on
 * a line that names one) is refused unless the program it lands on is one the
 * guard recognises. The table of launchers and their options cannot be
 * perfect: a flag read as taking a value, or a positional it did not know
 * about, lands `resolveCall` on the wrong word (`time -a rm FILE` once landed
 * on FILE, `taskset 0x1 rm FILE` on `0x1`), and then no write rule applied.
 * Such a landing (an option, a number or mask, the file itself, anything
 * unknown) is not recognised, so the command is refused. Plain reads (`cat`,
 * `jq`) of the file stay allowed.
 */
function unrecognisedCommandOnFile(simple: ShellSimpleCommand, scan: Scan): string | null {
  const call = resolveCall(simple.words);
  const handsOnUnknown =
    call?.wrapped === true &&
    scan.named !== null &&
    (call.stdin !== undefined || simple.words.some((word) => word.opaque));
  const file = commandNamesFile(simple, scan) ?? (handsOnUnknown ? scan.named : null);
  if (!file) {
    return null;
  }
  if (!call) {
    // Assignments alone run nothing; anything else that lands on no program does.
    return simple.words.every((word) => isAssignment(word) || KEYWORDS.has(word.text)) ? null : file;
  }
  return recognisedCall(call, simple.words) ? null : file;
}

/**
 * The permission file a protected basename in the command's de-quoted text
 * names, or null: a last resort for a command the strict parser refuses and the
 * lenient reading cannot pin a write in. Quote and escape characters are
 * removed (so `player-one.js'on'` reads as `1p.json`) and the text is split into
 * path segments, so a whole filename must match, not a name that merely
 * contains one (`1p.json.bak` is not the config).
 */
function protectedBasenameInText(command: string, env: NodeJS.ProcessEnv): string | null {
  const bases: Array<[string, string]> = [
    [path.basename(resolveExecApprovalsPath()), APPROVALS_LABEL],
    [path.basename(resolvePlayerOneConfigPath(env)), CONFIG_LABEL],
    ["plugin-state.json", "the tool settings"],
    ["orchestration.db", "the agents' tool groups"],
    ["orchestration.db-wal", "the agents' tool groups"],
    ["orchestration.db-shm", "the agents' tool groups"],
    ["orchestration.db-journal", "the agents' tool groups"],
  ];
  const dequoted = command.replace(/['"\\]/gu, "");
  const segments = new Set(dequoted.split(/[\s/;&|()<>{},=]+/u).filter(Boolean));
  const base = bases.find(([name]) => segments.has(name))?.[1];
  if (base) {
    return base;
  }
  // `agent.json` alone is a common name; an agent's record is `agents/<id>/agent.json`.
  return /(?:^|[\s/'"=])agents\/[^/\s]+\/agent\.json(?=$|[\s;&|)<>])/u.test(dequoted) ? "an agent's record" : null;
}

const ARITH_PLACEHOLDER = "${__p1_int}";

function isProvenIntGrepStage(words: string[], wantFlag: "n" | "c"): boolean {
  const prog = normalizeExecutableToken(words[0] ?? "");
  if (prog !== "grep" && prog !== "egrep" && prog !== "fgrep") {
    return false;
  }
  let hasWanted = false;
  let hasExplicitPattern = false;
  let positionalCount = 0;
  let afterEnd = false;
  for (let i = 1; i < words.length; i += 1) {
    const w = words[i] ?? "";
    if (!afterEnd && w === "--") {
      afterEnd = true;
      continue;
    }
    if (!afterEnd && w.startsWith("-") && w !== "-") {
      if (w === "--line-number" && wantFlag === "n") {
        hasWanted = true;
        continue;
      }
      if (w === "--count" && wantFlag === "c") {
        hasWanted = true;
        continue;
      }
      if (
        w === "-H" ||
        w === "--with-filename" ||
        w === "-r" ||
        w === "-R" ||
        w === "--recursive" ||
        w === "--dereference-recursive" ||
        w === "-Z" ||
        w === "--null"
      ) {
        return false;
      }
      if (w === "-e" || w === "--regexp" || w === "-f" || w === "--file") {
        hasExplicitPattern = true;
        i += 1;
        continue;
      }
      if (w.startsWith("--regexp=") || w.startsWith("--file=")) {
        hasExplicitPattern = true;
        continue;
      }
      if (w.startsWith("--")) {
        // Allow benign long flags that cannot print filenames.
        if (
          [
            "--extended-regexp",
            "--fixed-strings",
            "--ignore-case",
            "--word-regexp",
            "--line-regexp",
            "--invert-match",
            "--no-filename",
            "--text",
          ].includes(w)
        ) {
          continue;
        }
        return false;
      }
      // Short option cluster (e.g. `-nE`, `-niw`, `-cE`).
      for (let j = 1; j < w.length; j += 1) {
        const ch = w[j] ?? "";
        if (ch === wantFlag) {
          hasWanted = true;
        } else if (ch === "e" || ch === "f") {
          hasExplicitPattern = true;
          if (j === w.length - 1) {
            i += 1;
          }
          break;
        } else if (!"EFiwxvhasP".includes(ch)) {
          return false;
        }
      }
      continue;
    }
    positionalCount += 1;
  }
  if (!hasWanted) {
    return false;
  }
  // Reads stdin ONLY when there are no file operands (0 positional with -e/-f, or 1 positional pattern).
  return hasExplicitPattern ? positionalCount === 0 : positionalCount === 1;
}

function isHeadOrTailSingleLineStage(words: string[]): boolean {
  const prog = normalizeExecutableToken(words[0] ?? "");
  if (prog !== "head" && prog !== "tail") {
    return false;
  }
  const args = words.slice(1);
  if (args.length === 1 && (args[0] === "-1" || args[0] === "-n1")) {
    return true;
  }
  return args.length === 2 && args[0] === "-n" && args[1] === "1";
}

function isCutColonFieldOneStage(words: string[]): boolean {
  const prog = normalizeExecutableToken(words[0] ?? "");
  if (prog !== "cut") {
    return false;
  }
  let hasColonDelim = false;
  let hasFieldOne = false;
  for (let i = 1; i < words.length; i += 1) {
    const w = words[i] ?? "";
    if (w === "-d:" || w === "--delimiter=:") {
      hasColonDelim = true;
    } else if ((w === "-d" || w === "--delimiter") && words[i + 1] === ":") {
      hasColonDelim = true;
      i += 1;
    } else if (w === "-f1" || w === "--fields=1") {
      hasFieldOne = true;
    } else if ((w === "-f" || w === "--fields") && words[i + 1] === "1") {
      hasFieldOne = true;
      i += 1;
    } else {
      return false;
    }
  }
  return hasColonDelim && hasFieldOne;
}

function isWcLinesStdinStage(words: string[]): boolean {
  const prog = normalizeExecutableToken(words[0] ?? "");
  return prog === "wc" && words.length === 2 && (words[1] === "-l" || words[1] === "--lines");
}

function isTrDeleteSpacesStage(words: string[]): boolean {
  const prog = normalizeExecutableToken(words[0] ?? "");
  return prog === "tr" && words.length === 3 && words[1] === "-d" && /^\s+$/u.test(words[2] ?? "");
}

function isSinglePipelineText(body: string): boolean {
  let quote: "'" | '"' | null = null;
  for (let i = 0; i < body.length; i += 1) {
    const ch = body[i] ?? "";
    if (quote === "'") {
      if (ch === "'") {
        quote = null;
      }
      continue;
    }
    if (ch === "\\") {
      i += 1;
      continue;
    }
    if (quote === '"') {
      if (ch === '"') {
        quote = null;
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (ch === ";" || ch === "\n" || ch === "&" || (ch === "|" && body[i + 1] === "|")) {
      return false;
    }
  }
  return quote === null;
}

/**
 * Verify whether a `$(...)` command substitution is guaranteed to output only
 * ASCII decimal digits (optionally with leading/trailing whitespace) or empty
 * string, so bash arithmetic evaluation of the assigned variable can never
 * evaluate an array subscript or command substitution.
 */
function isProvenIntegerCommandSub(body: string): boolean {
  if (!body.trim() || !isSinglePipelineText(body)) {
    return false;
  }
  const parsed = parseShellCommand(body);
  if (!parsed.ok || parsed.commands.length === 0) {
    return false;
  }
  const stages = parsed.commands.filter((cmd) => !cmd.nested).map((cmd) => cmd.words);
  if (stages.length === 0 || stages.some((words) => words.length === 0)) {
    return false;
  }
  let lastIdx = stages.length - 1;
  if (lastIdx >= 1 && isTrDeleteSpacesStage(stages[lastIdx] ?? [])) {
    lastIdx -= 1;
  }
  const last = stages[lastIdx] ?? [];
  if (lastIdx >= 1 && (isWcLinesStdinStage(last) || isProvenIntGrepStage(last, "c"))) {
    return true;
  }
  if (lastIdx >= 2 && isCutColonFieldOneStage(last)) {
    let grepIdx = lastIdx - 1;
    if (grepIdx >= 2 && isHeadOrTailSingleLineStage(stages[grepIdx] ?? [])) {
      grepIdx -= 1;
    }
    if (grepIdx >= 1 && isProvenIntGrepStage(stages[grepIdx] ?? [], "n")) {
      return true;
    }
  }
  return false;
}

type ArithSpan = {
  start: number;
  end: number;
  body: string;
};

type VarAssignRecord = {
  name: string;
  offset: number;
  unconditional: boolean;
  kind: "int" | "arith" | "other";
  arithDeps: string[];
};

const ARITH_FORBIDDEN_WORDS = new Set([
  "eval",
  "source",
  "declare",
  "typeset",
  "local",
  "export",
  "unset",
  "read",
  "mapfile",
  "readarray",
]);

/**
 * Guard-only sanitizer for shell commands that fail `parseShellCommand` solely
 * because of plain integer arithmetic (`$((ln-25))`, `$((t+1))`, `$((n+1))`).
 * Never weakens `exec-shell-parser.ts` for the approval gate: instead, proves
 * every variable named inside `$((...))` is unconditionally initialized to a
 * guaranteed integer earlier on the line and only ever updated by integer
 * literals or proven-integer arithmetic, then replaces each verified `$((...))`
 * with an opaque placeholder `${__p1_int}` so read-only uses (`sed -n`, counter
 * updates) clear while any path/redirect/option use fails closed.
 */
function sanitizeProvenIntegerArithmetic(command: string): string | null {
  if (!command.includes("$((") || command.includes("__p1_int")) {
    return null;
  }
  const arithSpans: ArithSpan[] = [];
  const assignments: VarAssignRecord[] = [];
  const disqualified = new Set<string>();

  let i = 0;
  let inDoubleQuote = false;
  let blockDepth = 0;
  let conditional = false;
  let atCommandStart = true;
  let pendingHeredocs: Array<{ delim: string; stripTabs: boolean; quoted: boolean }> = [];

  const readBalancedParen = (openIdx: number): number => {
    let depth = 1;
    let q: "'" | '"' | null = null;
    for (let k = openIdx + 1; k < command.length; k += 1) {
      const c = command[k] ?? "";
      if (q === "'") {
        if (c === "'") {
          q = null;
        }
        continue;
      }
      if (c === "\\") {
        k += 1;
        continue;
      }
      if (q === '"') {
        if (c === '"') {
          q = null;
        }
        continue;
      }
      if (c === "'" || c === '"') {
        q = c;
        continue;
      }
      if (c === "(") {
        depth += 1;
      } else if (c === ")") {
        depth -= 1;
        if (depth === 0) {
          return k;
        }
      }
    }
    return -1;
  };

  const readArithClose = (openDollar: number): number => {
    let depth = 0;
    for (let k = openDollar + 3; k < command.length - 1; k += 1) {
      const c = command[k] ?? "";
      if (c === "(") {
        depth += 1;
      } else if (c === ")") {
        if (depth === 0 && command[k + 1] === ")") {
          return k;
        }
        depth -= 1;
      }
    }
    return -1;
  };

  const consumePendingHeredocs = (): boolean => {
    while (pendingHeredocs.length > 0) {
      const hd = pendingHeredocs.shift();
      if (!hd) {
        break;
      }
      let found = false;
      while (i < command.length) {
        const nl = command.indexOf("\n", i);
        const lineEnd = nl === -1 ? command.length : nl;
        const rawLine = command.slice(i, lineEnd);
        const cmpLine = hd.stripTabs ? rawLine.replace(/^\t+/u, "") : rawLine;
        i = nl === -1 ? command.length : nl + 1;
        if (cmpLine === hd.delim) {
          found = true;
          break;
        }
        if (!hd.quoted && rawLine.includes("$((")) {
          // Unquoted heredoc with arithmetic expansion: fail closed.
          return false;
        }
      }
      if (!found) {
        return false;
      }
    }
    return true;
  };

  let pendingCmdAssigns: VarAssignRecord[] = [];
  const markPrefixAssignsAsOther = (): void => {
    for (const rec of pendingCmdAssigns) {
      rec.unconditional = false;
      rec.kind = "other";
    }
    pendingCmdAssigns = [];
  };

  while (i < command.length) {
    const ch = command[i] ?? "";

    if (inDoubleQuote) {
      if (ch === "\\") {
        i += 2;
        continue;
      }
      if (ch === '"') {
        inDoubleQuote = false;
        i += 1;
        continue;
      }
      if (command.startsWith("$((", i)) {
        const close = readArithClose(i);
        if (close === -1) {
          return null;
        }
        arithSpans.push({ start: i, end: close + 2, body: command.slice(i + 3, close) });
        i = close + 2;
        continue;
      }
      if (command.startsWith("${", i)) {
        const close = command.indexOf("}", i + 2);
        if (close === -1) {
          return null;
        }
        const expr = command.slice(i + 2, close);
        const assignMatch = /^([A-Za-z_][A-Za-z0-9_]*):?=/u.exec(expr);
        if (assignMatch?.[1]) {
          disqualified.add(assignMatch[1]);
        }
        i = close + 1;
        continue;
      }
      if (command.startsWith("$(", i)) {
        const close = readBalancedParen(i + 1);
        if (close === -1) {
          return null;
        }
        if (command.slice(i + 2, close).includes("$((")) {
          return null;
        }
        i = close + 1;
        continue;
      }
      if (ch === "`") {
        return null;
      }
      i += 1;
      continue;
    }

    // Outside quotes:
    if (ch === "\n") {
      i += 1;
      if (pendingHeredocs.length > 0 && !consumePendingHeredocs()) {
        return null;
      }
      if (blockDepth === 0) {
        conditional = false;
      }
      pendingCmdAssigns = [];
      atCommandStart = true;
      continue;
    }
    if (ch === " " || ch === "\t") {
      i += 1;
      continue;
    }
    if (ch === "#" && atCommandStart) {
      while (i < command.length && command[i] !== "\n") {
        i += 1;
      }
      continue;
    }
    if (ch === "'") {
      const end = command.indexOf("'", i + 1);
      if (end === -1) {
        return null;
      }
      if (atCommandStart) {
        markPrefixAssignsAsOther();
      }
      atCommandStart = false;
      i = end + 1;
      continue;
    }
    if (ch === '"') {
      inDoubleQuote = true;
      if (atCommandStart) {
        markPrefixAssignsAsOther();
      }
      atCommandStart = false;
      i += 1;
      continue;
    }
    if (ch === "\\") {
      if (atCommandStart) {
        markPrefixAssignsAsOther();
      }
      atCommandStart = false;
      i += 2;
      continue;
    }
    if (ch === "`") {
      return null;
    }
    if (command.startsWith("<<<", i)) {
      if (atCommandStart) {
        markPrefixAssignsAsOther();
      }
      atCommandStart = false;
      i += 3;
      continue;
    }
    if (command.startsWith("<<", i)) {
      let j = i + 2;
      let stripTabs = false;
      if (command[j] === "-") {
        stripTabs = true;
        j += 1;
      }
      while (j < command.length && (command[j] === " " || command[j] === "\t")) {
        j += 1;
      }
      const delimStart = j;
      let quoted = false;
      let delim = "";
      while (j < command.length && !/[\s;|&<>()]/u.test(command[j] ?? "")) {
        const dc = command[j] ?? "";
        if (dc === "'" || dc === '"') {
          quoted = true;
          const qEnd = command.indexOf(dc, j + 1);
          if (qEnd === -1) {
            return null;
          }
          delim += command.slice(j + 1, qEnd);
          j = qEnd + 1;
        } else if (dc === "\\") {
          quoted = true;
          delim += command[j + 1] ?? "";
          j += 2;
        } else {
          delim += dc;
          j += 1;
        }
      }
      if (!delim || j === delimStart) {
        return null;
      }
      pendingHeredocs.push({ delim, stripTabs, quoted });
      if (atCommandStart) {
        markPrefixAssignsAsOther();
      }
      atCommandStart = false;
      i = j;
      continue;
    }
    if (command.startsWith("$((", i)) {
      const close = readArithClose(i);
      if (close === -1) {
        return null;
      }
      arithSpans.push({ start: i, end: close + 2, body: command.slice(i + 3, close) });
      if (atCommandStart) {
        markPrefixAssignsAsOther();
      }
      atCommandStart = false;
      i = close + 2;
      continue;
    }
    if (command.startsWith("${", i)) {
      const close = command.indexOf("}", i + 2);
      if (close === -1) {
        return null;
      }
      const expr = command.slice(i + 2, close);
      const assignMatch = /^([A-Za-z_][A-Za-z0-9_]*):?=/u.exec(expr);
      if (assignMatch?.[1]) {
        disqualified.add(assignMatch[1]);
      }
      if (atCommandStart) {
        markPrefixAssignsAsOther();
      }
      atCommandStart = false;
      i = close + 1;
      continue;
    }
    if (command.startsWith("$(", i)) {
      const close = readBalancedParen(i + 1);
      if (close === -1) {
        return null;
      }
      if (command.slice(i + 2, close).includes("$((")) {
        return null;
      }
      if (atCommandStart) {
        markPrefixAssignsAsOther();
      }
      atCommandStart = false;
      i = close + 1;
      continue;
    }
    if (command.startsWith("((", i)) {
      // Bare arithmetic command `((...))` can mutate arbitrary variables; fail closed.
      return null;
    }
    if (command.startsWith("&&", i) || command.startsWith("||", i)) {
      if (blockDepth === 0) {
        conditional = true;
      }
      pendingCmdAssigns = [];
      atCommandStart = true;
      i += 2;
      continue;
    }
    if (ch === "|") {
      if (blockDepth === 0) {
        conditional = true;
      }
      pendingCmdAssigns = [];
      atCommandStart = true;
      i += 1;
      continue;
    }
    if (ch === ";") {
      if (blockDepth === 0) {
        conditional = false;
      }
      pendingCmdAssigns = [];
      atCommandStart = true;
      i += 1;
      continue;
    }
    if (ch === "&") {
      return null;
    }
    if (ch === "(" || ch === "{") {
      blockDepth += 1;
      pendingCmdAssigns = [];
      atCommandStart = true;
      i += 1;
      continue;
    }
    if (ch === ")" || ch === "}") {
      blockDepth = Math.max(0, blockDepth - 1);
      pendingCmdAssigns = [];
      atCommandStart = false;
      i += 1;
      continue;
    }

    // Read a shell word / assignment at command position.
    if (atCommandStart) {
      const assignPrefix = /^([A-Za-z_][A-Za-z0-9_]*)(\+?=)/u.exec(command.slice(i));
      if (assignPrefix) {
        const varName = assignPrefix[1] ?? "";
        const op = assignPrefix[2] ?? "=";
        const assignOffset = i;
        const rhsStart = i + assignPrefix[0].length;
        if (op !== "=") {
          disqualified.add(varName);
          i = rhsStart;
          atCommandStart = false;
          continue;
        }
        const unconditional = blockDepth === 0 && !conditional;
        if (command.startsWith("$((", rhsStart)) {
          const close = readArithClose(rhsStart);
          if (close === -1) {
            return null;
          }
          const body = command.slice(rhsStart + 3, close);
          const after = command[close + 2] ?? "";
          arithSpans.push({ start: rhsStart, end: close + 2, body });
          const rec: VarAssignRecord =
            (after === "" || /[\s;|&)]/u.test(after)) && /^[0-9A-Za-z_+\-*/%()\s]+$/u.test(body)
              ? {
                  name: varName,
                  offset: assignOffset,
                  unconditional,
                  kind: "arith",
                  arithDeps: [...body.matchAll(/[A-Za-z_][A-Za-z0-9_]*/gu)].map((m) => m[0]),
                }
              : {
                  name: varName,
                  offset: assignOffset,
                  unconditional,
                  kind: "other",
                  arithDeps: [],
                };
          assignments.push(rec);
          pendingCmdAssigns.push(rec);
          i = close + 2;
          // Another assignment can follow after whitespace; stay atCommandStart if whitespace follows.
          continue;
        }
        if (command.startsWith("$(", rhsStart)) {
          const close = readBalancedParen(rhsStart + 1);
          if (close === -1) {
            return null;
          }
          const subBody = command.slice(rhsStart + 2, close);
          const after = command[close + 1] ?? "";
          if (subBody.includes("$((")) {
            return null;
          }
          const provenSub = (after === "" || /[\s;|&)]/u.test(after)) && isProvenIntegerCommandSub(subBody);
          const rec: VarAssignRecord = {
            name: varName,
            offset: assignOffset,
            unconditional,
            kind: provenSub ? "int" : "other",
            arithDeps: [],
          };
          assignments.push(rec);
          pendingCmdAssigns.push(rec);
          i = close + 1;
          continue;
        }
        // Scan simple RHS word (plain or single/double quoted literal).
        let j = rhsStart;
        while (j < command.length && !/[\s;|&<>()]/u.test(command[j] ?? "")) {
          const rc = command[j] ?? "";
          if (rc === "'" || rc === '"') {
            const qEnd = command.indexOf(rc, j + 1);
            if (qEnd === -1) {
              return null;
            }
            if (rc === '"' && command.slice(j + 1, qEnd).includes("$((")) {
              return null;
            }
            j = qEnd + 1;
          } else if (rc === "\\") {
            j += 2;
          } else {
            j += 1;
          }
        }
        const rhs = command.slice(rhsStart, j);
        const isIntLiteral = /^(?:[0-9]+|'[0-9]+'|"[0-9]+")$/u.test(rhs);
        const rec: VarAssignRecord = {
          name: varName,
          offset: assignOffset,
          unconditional,
          kind: isIntLiteral ? "int" : "other",
          arithDeps: [],
        };
        assignments.push(rec);
        pendingCmdAssigns.push(rec);
        i = j;
        continue;
      }

      const wordMatch = /^[^\s;|&<>()'"]+/u.exec(command.slice(i));
      if (wordMatch) {
        const w = wordMatch[0];
        if (ARITH_FORBIDDEN_WORDS.has(w) || w === ".") {
          return null;
        }
        if (w === "printf" && /\s-v\b/u.test(command.slice(i, i + 40))) {
          return null;
        }
        if (w === "if" || w === "while" || w === "until" || w === "case") {
          blockDepth += 1;
          pendingCmdAssigns = [];
          atCommandStart = true;
          i += w.length;
          continue;
        }
        if (w === "for") {
          blockDepth += 1;
          const afterFor = /^\s+([A-Za-z_][A-Za-z0-9_]*)\b/u.exec(command.slice(i + 3));
          if (afterFor?.[1]) {
            disqualified.add(afterFor[1]);
          }
          pendingCmdAssigns = [];
          atCommandStart = false;
          i += w.length;
          continue;
        }
        if (w === "then" || w === "do" || w === "else" || w === "elif") {
          pendingCmdAssigns = [];
          atCommandStart = true;
          i += w.length;
          continue;
        }
        if (w === "fi" || w === "done" || w === "esac") {
          blockDepth = Math.max(0, blockDepth - 1);
          pendingCmdAssigns = [];
          atCommandStart = false;
          i += w.length;
          continue;
        }
        // Any non-assignment command word turns preceding assignments on this
        // simple command into command-scoped env prefixes (`n=1 true;`), not shell vars.
        markPrefixAssignsAsOther();
        atCommandStart = false;
        i += w.length;
        continue;
      }
    }

    i += 1;
  }

  if (inDoubleQuote || pendingHeredocs.length > 0 || arithSpans.length === 0) {
    return null;
  }

  // Group assignments by variable name and compute the proven-integer set (fixed point).
  const byVar = new Map<string, VarAssignRecord[]>();
  for (const rec of assignments) {
    const list = byVar.get(rec.name) ?? [];
    list.push(rec);
    byVar.set(rec.name, list);
  }

  const provenInitOffset = new Map<string, number>();
  for (const [name, recs] of byVar) {
    if (disqualified.has(name) || recs.length === 0) {
      continue;
    }
    const first = recs[0];
    if (!first || !first.unconditional || first.kind !== "int") {
      continue;
    }
    if (recs.some((rec) => rec.kind === "other")) {
      continue;
    }
    provenInitOffset.set(name, first.offset);
  }

  let changed = true;
  while (changed) {
    changed = false;
    for (const [name] of provenInitOffset) {
      const recs = byVar.get(name) ?? [];
      for (const rec of recs) {
        if (rec.kind !== "arith") {
          continue;
        }
        const ok = rec.arithDeps.every((dep) => {
          const depInit = provenInitOffset.get(dep);
          return depInit !== undefined && depInit < rec.offset;
        });
        if (!ok) {
          provenInitOffset.delete(name);
          changed = true;
          break;
        }
      }
    }
  }

  // Every `$((...))` in the entire command must pass strict integer-only verification.
  for (const span of arithSpans) {
    if (!/^[0-9A-Za-z_+\-*/%()\s]+$/u.test(span.body) || !span.body.trim()) {
      return null;
    }
    for (const match of span.body.matchAll(/[A-Za-z_][A-Za-z0-9_]*/gu)) {
      const name = match[0];
      const initOffset = provenInitOffset.get(name);
      if (initOffset === undefined || initOffset >= span.start) {
        return null;
      }
    }
  }

  // Rebuild command replacing every verified `$((...))` with opaque `${__p1_int}`.
  let sanitized = "";
  let pos = 0;
  for (const span of arithSpans) {
    sanitized += command.slice(pos, span.start) + ARITH_PLACEHOLDER;
    pos = span.end;
  }
  sanitized += command.slice(pos);

  return parseShellCommand(sanitized).ok ? sanitized : null;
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
  const named = namedPermissionFile(command, env);
  const hints = { unverifiedNodeScript: false };
  const initialParseOk = parseShellCommand(command).ok;
  const effectiveCommand = initialParseOk ? command : (sanitizeProvenIntegerArithmetic(command) ?? command);
  let file: string | null;
  try {
    file = writesIn(effectiveCommand, {
      env,
      cwds: [context.cwd ?? process.cwd()],
      named,
      whole: effectiveCommand,
      depth: 0,
      links: new Map(),
      hints,
    });
  } catch {
    // A command the reading cannot follow is refused only when it names one of the files.
    file = named;
  }
  // A shape the strict parser refuses may still hide a write the lenient
  // reading cannot pin; if it names one of the files anywhere, refuse.
  if (!file && !parseShellCommand(effectiveCommand).ok) {
    file = named ?? protectedBasenameInText(command, env);
  }
  if (!file) {
    return null;
  }
  const base = INSTRUCTION_FILE_LABELS.has(file)
    ? `exec refused: ${describeInstructionFileChangeRefusal(file)}.`
    : `exec refused: ${describePermissionChange(file)}.`;
  return hints.unverifiedNodeScript
    ? `${base} The read-only checker could not verify this Node script; pass the file to jq or use the file tool to read it.`
    : base;
}
