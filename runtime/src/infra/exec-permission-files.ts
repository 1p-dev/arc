import os from "node:os";
import path from "node:path";
import { describePermissionChange, LAUNCHER_WRAPPERS } from "../canon/exec-permission-modes.js";
import {
  easyStatePath,
  isSamePath,
  relativeWithin,
  resolveEasyAgentsDir,
  resolveEasyConfigPath,
} from "../canon/paths.js";
import { resolveExecApprovalsPath } from "./exec-approvals.js";
import { parseShellCommand } from "./exec-shell-parser.js";
import {
  readShellCommand as readShellCommandLenient,
  type ShellReading,
  type ShellSimpleCommand,
  type ShellWord,
} from "./exec-shell-reading.js";
import { normalizeExecutableToken } from "./exec-wrapper-tokens.js";

export type { ShellSimpleCommand, ShellWord };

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
 * Only a write is refused; reading one of these files is not a change. The
 * command is read the way the shell would split it, and a write is one of:
 * an output redirection onto one of the files; a program that writes the
 * files it is given (`tee`, `mv`, `rm`, `cp` onto one, `sed -i` and the like);
 * a script (`python3 -c`, `node -e`, a here-document, SQL for `sqlite3`) that
 * calls a write, in a command that names one of the files; and the Easy CLI's
 * own config and approvals writes (`easy config set`, `easy approvals set`),
 * which name no file. Where the command hides what it writes (a redirection
 * or `rm` onto `$var`, a script file) it is refused if it names one of the
 * files anywhere, so the guard still errs toward refusing for these files
 * and nothing else. mai, 2026-09-28: a read-only `python3 -c` that loaded the
 * config with `json.load(open(p))` was refused, because every program but a
 * short list of viewers counted as a write.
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
  const commands: ShellSimpleCommand[] = parsed.commands.map((command) => ({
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
    input: command.redirections.flatMap((redirection) => (redirection.kind === "heredoc" ? redirection.body : [])),
  }));
  // The strict parser returns every command a substitution runs in `commands`,
  // so nothing is left to re-read.
  return { commands, nested: [], complete: true };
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

function permissionFiles(env: NodeJS.ProcessEnv): PermissionFile[] {
  const approvals = resolveExecApprovalsPath();
  return [
    // The two basenames that are ours alone are matched by name too, from any
    // directory; the config's name is common, so it is matched by path only.
    { label: APPROVALS_LABEL, forms: [...homeForms(approvals), path.basename(approvals)] },
    { label: CONFIG_LABEL, forms: homeForms(resolveEasyConfigPath(env)) },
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

type Scan = {
  env: NodeJS.ProcessEnv;
  cwd: string;
  /** The permission file the whole command names as text, if any. */
  named: string | null;
  /** The whole command, for a script piped in from another part of it. */
  whole: string;
  depth: number;
};

const MAX_DEPTH = 6;

// ---------------------------------------------------------------------------
// Which permission file a single word is.

function expandHome(text: string): string {
  const home = os.homedir();
  if (text === "~" || text === "$HOME" || text === "${HOME}") {
    return home;
  }
  for (const prefix of ["~/", "$HOME/", "${HOME}/"]) {
    if (text.startsWith(prefix)) {
      return path.join(home, text.slice(prefix.length));
    }
  }
  return text;
}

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

/** The permission file a path is, exactly: the file itself, not a name that merely contains it. */
function permissionFileAt(absolute: string, scan: Scan): string | null {
  const same = (file: string) => isSamePath(file, absolute, { env: scan.env, realpath: false });
  const approvals = resolveExecApprovalsPath();
  if (same(approvals) || path.basename(absolute) === path.basename(approvals)) {
    return APPROVALS_LABEL;
  }
  if (same(resolveEasyConfigPath(scan.env))) {
    return CONFIG_LABEL;
  }
  if (same(easyStatePath("plugin-state.json")) || path.basename(absolute) === "plugin-state.json") {
    return "the tool settings";
  }
  const db = easyStatePath("jobs", "orchestration.db");
  if (["", "-wal", "-shm", "-journal"].some((suffix) => same(`${db}${suffix}`))) {
    return "the agents' tool groups";
  }
  const record = relativeWithin(resolveEasyAgentsDir(scan.env), absolute, { env: scan.env, realpath: false });
  if (record && /^[^/\\]+[/\\]agent\.json$/u.test(record)) {
    return "an agent's record";
  }
  return null;
}

function permissionFileByGlob(absolute: string, scan: Scan): string | null {
  const pattern = globPattern(absolute);
  const candidates: Array<[string, string]> = [
    [resolveExecApprovalsPath(), APPROVALS_LABEL],
    [resolveEasyConfigPath(scan.env), CONFIG_LABEL],
    [easyStatePath("plugin-state.json"), "the tool settings"],
    [easyStatePath("jobs", "orchestration.db"), "the agents' tool groups"],
    [path.join(resolveEasyAgentsDir(scan.env), "_", "agent.json"), "an agent's record"],
  ];
  return candidates.find(([file]) => pattern.test(file))?.[1] ?? null;
}

/** The permission file a word names, as the program will see it once the shell has expanded it. */
function wordNames(word: ShellWord, scan: Scan): string | null {
  if (!word.text || word.opaque) {
    return null;
  }
  const absolute = path.resolve(scan.cwd, expandHome(word.text));
  return word.glob ? permissionFileByGlob(absolute, scan) : permissionFileAt(absolute, scan);
}

/**
 * The permission file a program would write when it writes to this word: the
 * one the word names, or, when the word hides its value (`$f`, `{}`), the one
 * the command names elsewhere.
 */
function wordHits(word: ShellWord, scan: Scan): string | null {
  return wordNames(word, scan) ?? (word.opaque ? scan.named : null);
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

type Call = { program: string; programWord: ShellWord; args: ShellWord[] };

const KEYWORDS = new Set(["!", "{", "}", "if", "then", "else", "elif", "fi", "do", "done", "while", "until", "time"]);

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
    i += valued.includes(text) ? 2 : 1;
  }
  return i;
}

/**
 * The program a simple command runs and its arguments, or null when it runs
 * none. `xargs` adds an opaque argument for the names it reads, and a
 * package runner (`npx easy`) stands for the program it runs.
 */
function resolveCall(words: ShellWord[]): Call | null {
  let i = 0;
  let stdinArgs = false;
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
      i = skipOptions(words, i + 1, WRAPPERS.xargs?.valued ?? []);
      stdinArgs = true;
      continue;
    }
    const wrapper = WRAPPERS[program];
    if (wrapper) {
      i = skipOptions(words, i + 1, wrapper.valued);
      if (program === "env") {
        while (i < words.length && isAssignment(words[i])) {
          i += 1;
        }
      }
      i += wrapper.count ?? 0;
      continue;
    }
    if (PACKAGE_RUNNERS.has(program)) {
      i = skipOptions(words, i + 1, ["-p", "--package", "-c", "--call"]);
      continue;
    }
    if (PACKAGE_MANAGERS.has(program)) {
      const sub = words[i + 1]?.text;
      if (sub === "exec" || sub === "dlx" || sub === "x") {
        i = skipOptions(words, i + 2, []);
        continue;
      }
      if (program !== "npm" && sub && !sub.startsWith("-") && EASY_PROGRAMS.has(sub)) {
        i += 1;
        continue;
      }
    }
    const args = words.slice(i + 1);
    return { program, programWord: current, args: stdinArgs ? [...args, OPAQUE] : args };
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

const SHELLS = new Set(["sh", "bash", "zsh", "dash", "ksh", "mksh", "ash", "fish", "busybox"]);

const EASY_PROGRAMS = new Set(["easy", "openclaw", "easy.mjs", "openclaw.mjs"]);

const INTERPRETERS = new Set([
  "python",
  "python2",
  "python3",
  "pypy",
  "pypy3",
  "node",
  "nodejs",
  "bun",
  "deno",
  "perl",
  "ruby",
  "php",
  "lua",
  "luajit",
  "rscript",
  "osascript",
  "tclsh",
  "pwsh",
  "powershell",
]);

const AWKS = new Set(["awk", "gawk", "mawk", "nawk"]);

/** Calls in a script that write, rename or remove a file, or run another program. */
const SCRIPT_WRITES: RegExp[] = [
  // A file opened for writing: open(p, "w"), fs.openSync(p, "a+"), mode="wb".
  /,\s*(?:mode\s*=\s*)?(["'])[rbtU]*[wax+][rwaxbtU+]*\1/u,
  /\bflags?\s*:\s*(["'])[rbt]*[wax+][rwaxbt+]*\1/u,
  // Perl: open(my $f, '>', $p), open(F, ">$p").
  /\bopen\b[^;\n]*["']\s*(?:\+?>|\+<|\|)/u,
  /\.write_(?:text|bytes)\s*\(/u,
  /\.dump\s*\(/u,
  /\bshutil\./u,
  /\bos\.(?:rename|renames|replace|remove|unlink|rmdir|removedirs|truncate|ftruncate|symlink|link|chmod|chown|lchown|open|write|utime|system|popen|exec\w*|spawn\w*)\s*\(/u,
  /\.(?:unlink|rename|touch|chmod|symlink_to|hardlink_to|rmdir)\s*\(/u,
  /\bsubprocess\b|\bchild_process\b|\bexecSync\b|\bexecFileSync\b|\bspawnSync\b|\bspawn\s*\(/u,
  /\binplace\s*=\s*(?:True|1)\b/u,
  /\bexecutescript\s*\(/u,
  /\b(?:writeFile|appendFile|copyFile|createWriteStream|writeSync|writevSync|rmSync|rmdirSync|renameSync|unlinkSync|truncateSync|symlinkSync|linkSync|chmodSync|chownSync|cpSync|utimesSync)\w*\s*\(/u,
  /\bfs(?:\.promises)?\.(?:rm|cp|write|rename|unlink|truncate|symlink|link|chmod|chown)\w*\s*\(/u,
  /\bDeno\.(?:write\w*|remove|rename|copyFile|truncate\w*|create|chmod|symlink|link)\b/u,
  /\bBun\.write\s*\(/u,
  /\bFile(?:Utils)?\.(?:write|binwrite|delete|unlink|rename|truncate|chmod|symlink|cp|mv|rm\w*|copy\w*|move|install|touch)\b/u,
  /\bIO\.(?:write|binwrite)\b/u,
  /\bfile_put_contents\b|(?<![.\w])(?:copy|unlink|rename)\s*\(/u,
  /\b(?:unlink|rename|truncate|chmod|chown|symlink|system)\s*[(\s]["'$]/u,
];

/** SQL that changes a database, and the sqlite3 shell's own writing commands. */
const SQL_WRITES: RegExp[] = [
  /\b(?:insert(?:\s+or\s+\w+)?\s+into|replace\s+into|delete\s+from|alter\s+table|attach\s+database|detach\s+database|vacuum|reindex)\b/iu,
  /\bupdate\s+[\w."'`[\]]+\s+set\b/iu,
  /\b(?:create|drop)\s+(?:temp\w*\s+)?(?:table|(?:unique\s+)?index|view|trigger|virtual\s+table)\b/iu,
  /\bpragma\s+[\w.]+\s*=/iu,
  /(?:^|["'\s;])\.(?:restore|import|read|shell|system|clone|save|backup)\b/mu,
];

/** An awk program that prints into a file or runs a command. */
const AWK_WRITES = /\bprintf?\b[^;}]*?>|\bsystem\s*\(|\|\s*getline|\|&|\bprintf?\b[^;}]*?\|\s*"/u;

function scriptWrites(code: string): boolean {
  return SCRIPT_WRITES.some((pattern) => pattern.test(code)) || SQL_WRITES.some((pattern) => pattern.test(code));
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

function copierWrite(args: ShellWord[], scan: Scan): string | null {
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
  const direct = wordHits(destination, scan);
  if (direct) {
    return direct;
  }
  // `cp x/exec-approvals.json ~/.openclaw/` writes the file the source is named after.
  if (destination.opaque || destination.glob) {
    return null;
  }
  for (const source of sources) {
    const into = word(path.join(destination.text, path.basename(source.text)));
    const hit = source.opaque ? null : wordNames(into, scan);
    if (hit) {
      return hit;
    }
  }
  return null;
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

function interpreterWrite(call: Call, simple: ShellSimpleCommand, scan: Scan): string | null {
  const { program, args } = call;
  if ((program === "perl" || program === "ruby") && args.some((arg) => /^-[npalwsTtWXSu0-9]*i/u.test(arg.text))) {
    return firstHit(operands(args), scan) ?? scan.named;
  }
  const inline = inlineScript(program, args);
  const fed = simple.input.join("\n");
  if (inline !== null || fed) {
    return scriptWrites(`${inline ?? ""}\n${fed}`) ? scan.named : null;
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
  const positional = operands(args);
  if (positional.length === 0 || positional[0]?.text === "-") {
    // The script comes in on standard input, from elsewhere in the command.
    return scan.named && scriptWrites(scan.whole) ? scan.named : null;
  }
  // A script file: what it does is not in the command, so it counts as a
  // write when it is handed one of the files.
  return firstHit(positional, scan);
}

/** A write through the Easy CLI, which names no file: `easy config set`, `easy approvals set`. */
function easyCliWrite(args: ShellWord[]): string | null {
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

function findWrite(args: ShellWord[], scan: Scan): string | null {
  for (const flag of ["-fprint", "-fprint0", "-fprintf", "-fls"]) {
    const index = args.findIndex((arg) => arg.text === flag);
    const target = index === -1 ? undefined : args[index + 1];
    const hit = target ? wordHits(target, scan) : null;
    if (hit) {
      return hit;
    }
  }
  if (args.some((arg) => arg.text === "-delete") && scan.named) {
    return scan.named;
  }
  for (let i = 0; i < args.length; i += 1) {
    if (!["-exec", "-execdir", "-ok", "-okdir"].includes(args[i]?.text ?? "")) {
      continue;
    }
    const end = args.findIndex((arg, index) => index > i && (arg.text === ";" || arg.text === "+"));
    const inner = args
      .slice(i + 1, end === -1 ? args.length : end)
      .map((arg) => (arg.text.includes("{}") ? OPAQUE : arg));
    const hit = callWrite(inner, { words: inner, redirects: [], input: [] }, scan);
    if (hit) {
      return hit;
    }
  }
  return null;
}

/** The permission file one simple command writes, or null. */
function callWrite(words: ShellWord[], simple: ShellSimpleCommand, scan: Scan): string | null {
  const call = resolveCall(words);
  if (!call) {
    return null;
  }
  const { program, args } = call;
  const positional = operands(args);

  if (call.programWord.opaque) {
    // `$EDITOR ~/.easy/easy.json`: an unknown program handed one of the files.
    return firstHit(args, scan);
  }
  if (EASY_PROGRAMS.has(program)) {
    return easyCliWrite(args);
  }
  if (
    (program === "node" || program === "bun") &&
    EASY_PROGRAMS.has(normalizeExecutableToken(positional[0]?.text ?? ""))
  ) {
    return easyCliWrite(args.slice(args.indexOf(positional[0]) + 1));
  }
  if (FILE_CHANGERS.has(program)) {
    return firstHit(positional, scan);
  }
  if (COPIERS.has(program)) {
    return copierWrite(args, scan);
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
    const sql = [...positional.slice(1).map((arg) => arg.text), ...simple.input].join("\n");
    const text = sql.trim() ? sql : scan.whole;
    return SQL_WRITES.some((pattern) => pattern.test(text))
      ? (firstHit(positional.slice(0, 1), scan) ?? scan.named)
      : null;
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
  if (INTERPRETERS.has(program) || /^python\d/u.test(program)) {
    return interpreterWrite(call, simple, scan);
  }
  return null;
}

const OUTPUT_REDIRECTS = new Set([">", ">>", ">|", "&>", "&>>", "<>"]);

function writesIn(command: string, scan: Scan): string | null {
  if (scan.depth > MAX_DEPTH) {
    return scan.named;
  }
  const reading = readShellCommand(command);
  if (!reading.complete && scan.named) {
    return scan.named;
  }
  for (const nested of reading.nested) {
    const hit = writesIn(nested, { ...scan, depth: scan.depth + 1 });
    if (hit) {
      return hit;
    }
  }
  for (const simple of reading.commands) {
    for (const redirect of simple.redirects) {
      const hit = OUTPUT_REDIRECTS.has(redirect.op) ? wordHits(redirect.target, scan) : null;
      if (hit) {
        return hit;
      }
    }
    const hit = callWrite(simple.words, simple, scan);
    if (hit) {
      return hit;
    }
  }
  return null;
}

/**
 * The permission file a protected basename in the command's de-quoted text
 * names, or null: a last resort for a command the strict parser refuses and the
 * lenient reading cannot pin a write in. Quote and escape characters are
 * removed (so `easy.js'on'` reads as `easy.json`) and the text is split into
 * path segments, so a whole filename must match, not a name that merely
 * contains one (`easy.json.bak` is not the config).
 */
function protectedBasenameInText(command: string, env: NodeJS.ProcessEnv): string | null {
  const bases: Array<[string, string]> = [
    [path.basename(resolveExecApprovalsPath()), APPROVALS_LABEL],
    [path.basename(resolveEasyConfigPath(env)), CONFIG_LABEL],
    ["plugin-state.json", "the tool settings"],
    ["orchestration.db", "the agents' tool groups"],
    ["agent.json", "an agent's record"],
  ];
  const segments = new Set(command.replace(/['"\\]/gu, "").split(/[\s/;&|()<>{},=]+/u).filter(Boolean));
  return bases.find(([base]) => segments.has(base))?.[1] ?? null;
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
  let file: string | null;
  try {
    file = writesIn(command, { env, cwd: context.cwd ?? process.cwd(), named, whole: command, depth: 0 });
  } catch {
    // A command the reading cannot follow is refused only when it names one of the files.
    file = named;
  }
  // A shape the strict parser refuses may still hide a write the lenient
  // reading cannot pin; if it names one of the files anywhere, refuse.
  if (!file && !parseShellCommand(command).ok) {
    file = named ?? protectedBasenameInText(command, env);
  }
  return file ? `exec refused: ${describePermissionChange(file)}.` : null;
}
