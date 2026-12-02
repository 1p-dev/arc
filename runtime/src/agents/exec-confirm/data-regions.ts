import { isDynamicProgramWord, programNameOf } from "../../canon/exec-permission-modes.js";
import { bare, lexLine, type Piece } from "./line-pieces.js";
import { ATTACHED_REDIRECT, BARE_REDIRECT, programPlaces } from "./program-places.js";
import { isPythonDataBody } from "./python-data-body.js";

/**
 * The parts of a line that are only data to the shell, blanked so that the
 * recursive-delete scans do not read them as code (T-8048b4f2041e, 20 to 23
 * Nov 2026; T-5e1f0c7a9b24, 2 Dec 2026). Until then the text scan dropped
 * every quote, so `grep -rn "rm -rf" src` read as `grep -rn rm -rf src`, and
 * the loose scan read a here-document fed to python or `cat > file <<'EOF'` as
 * shell, so prose mentioning `rm -rf` was held as a recursive forced delete.
 *
 * Three kinds of region are data, and only through strict allow-lists:
 *
 * - A quoted argument of grep, egrep, fgrep or rg (without `--pre`): the
 *   pattern is matched, never run. The whole word must be one single-quoted
 *   string, or one double-quoted string with no `$`, backquote or backslash.
 * - The body of a here-document fed to python, when every statement in it
 *   only binds literals or writes them (`isPythonDataBody`, an allow-list;
 *   the review of #180 found standard-library routes to a command that a list
 *   of ways to run one missed), and, for an unquoted delimiter, no `$`,
 *   backquote or backslash-newline. No other language: node, perl, ruby, php
 *   and lua bodies are read as code, as before.
 * - The body of a quoted, closed here-document (`<<'EOF'`, `<<"EOF"`,
 *   `<<-'EOF'`) fed to unpiped `cat` or `tee` with allow-listed flags, either
 *   on a line whose other commands are all `INERT_PROGRAMS`, or alongside
 *   strictly allow-listed `git` record-keeping commands (`add`, `commit` with
 *   `-m`/`--no-edit`, `push`, `status`, `log`, `rev-parse`) when every write
 *   target and `cd` target is statically outside `.git/` and git hook/config
 *   names, no bare assignments appear, and no other inert command writes a file.
 *
 * Any `$(...)`, backquote or process substitution outside the regions, or any
 * `alias`/`function`/`enable`/`hash`/`PATH` redefinition outside bodies, leaves
 * the whole line as it is.
 *
 * Blanking keeps the length and every newline and quote, so a segment's raw
 * text is found at the same place, and the scans see a quoted string or an
 * empty line where the data was. This only ever stops a scan reading data:
 * the parsed rm segments are judged as before, from the parse.
 */

const GREP_PROGRAMS = new Set(["grep", "egrep", "fgrep", "rg"]);
/** Programs that only copy their stdin here-document verbatim to stdout or files. */
const DATA_WRITER_PROGRAMS = new Set(["cat", "tee"]);
/**
 * The only programs another command on the line may run for its data to be
 * blanked: they read, filter or print, and run nothing they are handed. An
 * allow-list, because the ways to run text are open-ended (awk's `system`,
 * sed's `e`, `make`, a script the line wrote run by its path); any other
 * program keeps the whole line as it is.
 */
const INERT_PROGRAMS = new Set([
  ...GREP_PROGRAMS,
  "head",
  "tail",
  "wc",
  "cut",
  "cat",
  "tee",
  "tac",
  "tr",
  "nl",
  "uniq",
  "sort",
  "column",
  "echo",
  "printf",
  "true",
  "false",
  "test",
  "[",
  "pwd",
  "cd",
  "ls",
]);
/** The inert programs' options that run a program: sort's compressor (any abbreviation getopt takes), ripgrep's preprocessor. */
const OPTION_RUNS_A_PROGRAM: Readonly<Record<string, RegExp>> = { sort: /^--co/u, rg: /^--pre/u };
/** A function or alias definition, or any mention of `PATH` (`PATH=`, `printf -v PATH`), anywhere in the line's text. */
const REDEFINES = /\b(?:alias|function|enable|hash)\b|\w\s*\(\s*\)|\bPATH\b/u;
/** A quoted grep argument, with an option glued in front (`--regexp='rm -rf'`). */
const QUOTED_ARGUMENT = /^(-[\w-]*=)?('[^']*'|"[^"$`\\]*")$/u;
const BARE_OUTPUT_REDIRECT = /^\d*(?:>>?|>\||&>>?)$/u;
const ATTACHED_OUTPUT_REDIRECT = /^\d*(?:>>?|>\||&>>?)(.+)$/u;
const HARMLESS_FD_REDIRECT = /^[12]>&[12]$/u;
const DEV_NULL_REDIRECT = /^[12]?>\/dev\/null$/u;
const GIT_ADD_FLAGS = new Set([
  "-A",
  "--all",
  "-u",
  "--update",
  "-N",
  "--intent-to-add",
  "-v",
  "--verbose",
  "-f",
  "--force",
  "-n",
  "--dry-run",
]);
const GIT_COMMIT_FLAGS = new Set([
  "-a",
  "--all",
  "--amend",
  "--no-edit",
  "--no-verify",
  "-s",
  "--signoff",
  "-q",
  "--quiet",
  "-v",
  "--verbose",
  "--allow-empty",
  "--only",
  "-o",
]);
const GIT_PUSH_FLAGS = new Set([
  "-u",
  "--set-upstream",
  "-q",
  "--quiet",
  "-v",
  "--verbose",
  "--no-verify",
  "-n",
  "--dry-run",
  "--force-with-lease",
]);
const GIT_STATUS_FLAGS = new Set([
  "-s",
  "--short",
  "-b",
  "--branch",
  "-sb",
  "-bs",
  "--porcelain",
  "-u",
  "-uno",
  "-unormal",
  "-uall",
  "--untracked-files",
]);
const GIT_LOG_FLAGS = new Set(["--oneline", "--stat", "--name-only", "--no-merges"]);
const GIT_REV_PARSE_FLAGS = new Set(["--short", "--abbrev-ref", "--verify", "--show-toplevel"]);

/** The names of the programs a simple command runs, past launchers and `find -exec`. */
function programsOf(piece: Piece): { name: string; dynamic: boolean; index: number }[] {
  const words = piece.words.map((word) => word.text);
  return programPlaces(words).map((index) => ({
    name: programNameOf(bare(words[index] ?? "")),
    dynamic: isDynamicProgramWord(words[index] ?? ""),
    index,
  }));
}

/** A word that only sets a name (`p=notes.md`). */
const ASSIGNMENT = /^[A-Za-z_]\w*=/u;

/**
 * A simple command that may run code: one whose first word is not its program
 * (a launcher such as `watch`, `env -S` or `xargs env` runs its words or its
 * input, and a prefix assignment may change how the program runs), a program
 * outside the inert list, or one built at run time. A command of assignments
 * alone runs nothing.
 */
function runsOtherCode(piece: Piece): boolean {
  const programs = programsOf(piece);
  if (programs.length === 0) {
    return !piece.words.every((word) => ASSIGNMENT.test(word.text));
  }
  return programs.some(
    ({ name, dynamic, index }) =>
      dynamic ||
      index !== 0 ||
      !INERT_PROGRAMS.has(name) ||
      piece.words.slice(index + 1).some((word) => OPTION_RUNS_A_PROGRAM[name]?.test(bare(word.text)) === true),
  );
}

/**
 * True when the interpreter reads its here-document as its own program: no
 * word after it but `-`, `--` and redirections. A `-c` or `-e` argument, a
 * script or a module may read the body as input and run it (`python3 -c
 * "os.system(sys.stdin.read())" <<EOF`), so the body is code then.
 */
function readsBodyAsProgram(piece: Piece, programIndex: number): boolean {
  const words = piece.words.slice(programIndex + 1).map((word) => word.text);
  for (let index = 0; index < words.length; index += 1) {
    const word = words[index] ?? "";
    if (BARE_REDIRECT.test(word) || word === "<<-") {
      index += 1;
    } else if (!ATTACHED_REDIRECT.test(word) && word !== "-" && word !== "--") {
      return false;
    }
  }
  return true;
}

/** Python under its usual names (`python`, `python3`, `python3.12`): the one interpreter whose bodies are read as data. */
function isDataInterpreter(name: string): boolean {
  return /^python(?:\d+(?:\.\d+)?)?$/u.test(name);
}

/** Where a grep's quoted pattern words sit, as `[start, end)` ranges of their text inside the quotes. */
function grepDataRanges(piece: Piece): [number, number][] {
  const program = programsOf(piece)[0];
  if (!program || program.dynamic || program.index !== 0 || !GREP_PROGRAMS.has(program.name)) {
    return [];
  }
  const words = piece.words.slice(program.index + 1);
  if (program.name === "rg" && words.some((word) => bare(word.text).startsWith("--pre"))) {
    return [];
  }
  const ranges: [number, number][] = [];
  for (let index = 0; index < words.length; index += 1) {
    const word = words[index];
    if (!word) {
      continue;
    }
    if (BARE_REDIRECT.test(word.text)) {
      index += 1;
      continue;
    }
    if (ATTACHED_REDIRECT.test(word.text)) {
      continue;
    }
    const quoted = QUOTED_ARGUMENT.exec(word.text);
    if (quoted) {
      const open = word.start + (quoted[1]?.length ?? 0) + 1;
      ranges.push([open, word.start + word.text.length - 1]);
    }
  }
  return ranges;
}

function pythonHeredocDataRanges(text: string, piece: Piece): [number, number][] {
  const program = programsOf(piece)[0];
  if (
    !program ||
    program.dynamic ||
    program.index !== 0 ||
    !isDataInterpreter(program.name) ||
    piece.pipedTo ||
    piece.pipedFrom ||
    !readsBodyAsProgram(piece, program.index)
  ) {
    return [];
  }
  return piece.heredocs
    .filter(({ heredoc, body, closed }) => {
      if (!closed) {
        return false;
      }
      const content = text.slice(body[0], body[1]);
      return isPythonDataBody(content) && (heredoc.quoted || !/[$`]|\\\n/u.test(content));
    })
    .map(({ body }) => body);
}

/**
 * Verify a `cat` or `tee` command only reads its here-document as plain data
 * (allow-listed options and redirections) and collect every path it writes to.
 * Null when any option, redirect or positional argument falls outside the allow-list.
 */
function extractWriterTargets(piece: Piece, programName: string): string[] | null {
  const words = piece.words.slice(1).map((word) => word.text);
  const targets: string[] = [];
  let afterDoubleDash = false;
  for (let index = 0; index < words.length; index += 1) {
    const word = words[index] ?? "";
    if (word === "<<" || word === "<<-") {
      index += 1;
      continue;
    }
    if (HARMLESS_FD_REDIRECT.test(word) || DEV_NULL_REDIRECT.test(word)) {
      continue;
    }
    if (BARE_OUTPUT_REDIRECT.test(word)) {
      const target = words[index + 1];
      if (!target) {
        return null;
      }
      targets.push(target);
      index += 1;
      continue;
    }
    const attached = ATTACHED_OUTPUT_REDIRECT.exec(word);
    if (attached) {
      targets.push(attached[1] ?? "");
      continue;
    }
    if (BARE_REDIRECT.test(word) || ATTACHED_REDIRECT.test(word)) {
      return null;
    }
    const plain = bare(word);
    if (programName === "cat") {
      if (plain === "-" || plain === "--" || /^-[AbeEnstTuv]+$/u.test(plain)) {
        continue;
      }
      return null;
    }
    if (!afterDoubleDash && plain === "--") {
      afterDoubleDash = true;
      continue;
    }
    if (!afterDoubleDash && plain.startsWith("-")) {
      if (plain === "--append" || plain === "--ignore-interrupts" || /^-[aip]+$/u.test(plain)) {
        continue;
      }
      return null;
    }
    targets.push(word);
  }
  return targets;
}

/** Quoted, properly closed here-document bodies of an unpiped `cat` or `tee` writer. */
function writerHeredocData(piece: Piece): { ranges: [number, number][]; targets: string[] } | null {
  const programs = programsOf(piece);
  const program = programs[0];
  if (
    programs.length !== 1 ||
    !program ||
    program.dynamic ||
    program.index !== 0 ||
    !DATA_WRITER_PROGRAMS.has(program.name) ||
    piece.pipedTo ||
    piece.pipedFrom ||
    piece.heredocs.length === 0
  ) {
    return null;
  }
  const targets = extractWriterTargets(piece, program.name);
  if (targets === null || !piece.heredocs.every(({ heredoc, closed }) => heredoc.quoted && closed)) {
    return null;
  }
  return { ranges: piece.heredocs.map(({ body }) => body), targets };
}

/** Git hook and config basenames that must never be written on a line that also invokes `git`. */
const GIT_EXEC_BASENAMES = new Set([
  "config",
  "pre-commit",
  "prepare-commit-msg",
  "commit-msg",
  "post-commit",
  "pre-push",
  "pre-merge-commit",
  "post-merge",
  "post-checkout",
  "post-rewrite",
  "pre-rebase",
  "applypatch-msg",
  "pre-applypatch",
  "post-applypatch",
  "fsmonitor-watchman",
]);

/**
 * A static path that cannot point into `.git/` (hooks, config), `.gitattributes`,
 * `.gitmodules`, `.gitconfig`, `git/config`, `git/hooks`, `/etc`, `~`, git hook
 * basenames, or climb via `..` or shell expansions/globs. Used when `git` runs
 * on the same line.
 */
function isSafeNonGitPath(raw: string): boolean {
  if (raw.includes("\0") || /[$`*?[\r\n]/u.test(raw)) {
    return false;
  }
  const plain = bare(raw);
  if (plain === "" || plain.startsWith("-") || plain.startsWith("~") || plain === "/etc" || plain.startsWith("/etc/")) {
    return false;
  }
  const segments = plain.split("/").filter((segment) => segment !== "");
  const last = segments.at(-1)?.toLowerCase() ?? "";
  if (GIT_EXEC_BASENAMES.has(last)) {
    return false;
  }
  for (let index = 0; index < segments.length; index += 1) {
    const seg = segments[index] ?? "";
    if (seg === ".." || /^\.git(?:$|attributes$|modules$|ignore$|config$)/iu.test(seg)) {
      return false;
    }
    const prev = segments[index - 1] ?? "";
    if (prev.toLowerCase() === "git" && /^(?:config|hooks|attributes|ignore)$/iu.test(seg)) {
      return false;
    }
  }
  return true;
}

/** True when a piece has no file-writing redirects other than `/dev/null` or `2>&1`. */
function hasNoFileWriteRedirect(piece: Piece): boolean {
  const words = piece.words.map((word) => word.text);
  for (let index = 0; index < words.length; index += 1) {
    const word = words[index] ?? "";
    if (HARMLESS_FD_REDIRECT.test(word) || DEV_NULL_REDIRECT.test(word)) {
      continue;
    }
    if (BARE_OUTPUT_REDIRECT.test(word)) {
      const target = words[index + 1] ?? "";
      if (bare(target) === "/dev/null") {
        index += 1;
        continue;
      }
      return false;
    }
    if (ATTACHED_OUTPUT_REDIRECT.test(word)) {
      return false;
    }
  }
  return true;
}

/** True when `cd` moves to a single static non-git directory (never `cd -`, bare `cd`, or `cd .git/...`). */
function isSafeCdPiece(piece: Piece): boolean {
  if (piece.heredocs.length > 0 || !hasNoFileWriteRedirect(piece)) {
    return false;
  }
  const words = piece.words.slice(1).map((word) => word.text);
  let target: string | null = null;
  let afterDoubleDash = false;
  for (const word of words) {
    if (HARMLESS_FD_REDIRECT.test(word) || DEV_NULL_REDIRECT.test(word)) {
      continue;
    }
    if (BARE_REDIRECT.test(word) || ATTACHED_REDIRECT.test(word)) {
      return false;
    }
    const plain = bare(word);
    if (!afterDoubleDash && plain === "--") {
      afterDoubleDash = true;
      continue;
    }
    if (!afterDoubleDash && plain.startsWith("-")) {
      return false;
    }
    if (target !== null) {
      return false;
    }
    target = word;
  }
  return target !== null && isSafeNonGitPath(target);
}

/**
 * Strict allow-list for routine `git` record-keeping commands on the same line
 * as a quoted `cat`/`tee` here-document: `add`, `commit` (with `-m`/`--no-edit`),
 * `push`, `status`, `log`, `rev-parse`, with `-C <safe-dir>` and `--no-pager` as
 * the only global options (rejecting `-c`, `--config-env`, `--exec-path`,
 * `--git-dir`, `--work-tree`, `--receive-pack`, `--upload-pack`, editors, etc.).
 */
function isSafeGitPiece(piece: Piece): boolean {
  const programs = programsOf(piece);
  const program = programs[0];
  if (
    programs.length !== 1 ||
    !program ||
    program.dynamic ||
    program.index !== 0 ||
    program.name !== "git" ||
    piece.pipedFrom ||
    piece.heredocs.length > 0
  ) {
    return false;
  }
  const rawWords = piece.words.slice(1).map((word) => word.text);
  const words: string[] = [];
  for (let index = 0; index < rawWords.length; index += 1) {
    const word = rawWords[index] ?? "";
    if (HARMLESS_FD_REDIRECT.test(word) || DEV_NULL_REDIRECT.test(word)) {
      continue;
    }
    if (BARE_OUTPUT_REDIRECT.test(word) && bare(rawWords[index + 1] ?? "") === "/dev/null") {
      index += 1;
      continue;
    }
    if (BARE_REDIRECT.test(word) || ATTACHED_REDIRECT.test(word)) {
      return false;
    }
    words.push(word);
  }
  let at = 0;
  while (at < words.length) {
    const plain = bare(words[at] ?? "");
    if (plain === "-C") {
      const dir = words[at + 1];
      if (!dir || !isSafeNonGitPath(dir)) {
        return false;
      }
      at += 2;
      continue;
    }
    if (plain === "--no-pager") {
      at += 1;
      continue;
    }
    if (plain.startsWith("-")) {
      return false;
    }
    break;
  }
  const subcommand = bare(words[at] ?? "");
  const rest = words.slice(at + 1);
  let afterDoubleDash = false;
  let hasCommitMessage = false;
  for (let index = 0; index < rest.length; index += 1) {
    const plain = bare(rest[index] ?? "");
    if (!afterDoubleDash && plain === "--") {
      afterDoubleDash = true;
      continue;
    }
    if (afterDoubleDash || !plain.startsWith("-")) {
      // Reject remote-helper specs like `ext::sh -c ...` or spaces in `git push` targets.
      if (subcommand === "push" && (plain.includes("::") || !/^[A-Za-z0-9._/@:+-]+$/u.test(plain))) {
        return false;
      }
      continue;
    }
    if (subcommand === "add") {
      if (!GIT_ADD_FLAGS.has(plain)) {
        return false;
      }
    } else if (subcommand === "commit") {
      if (plain === "-m" || plain === "-am" || plain === "--message") {
        if (rest[index + 1] === undefined) {
          return false;
        }
        hasCommitMessage = true;
        index += 1;
      } else if (plain.startsWith("--message=")) {
        hasCommitMessage = true;
      } else if (plain === "--no-edit") {
        hasCommitMessage = true;
      } else if (!GIT_COMMIT_FLAGS.has(plain)) {
        return false;
      }
    } else if (subcommand === "push") {
      if (!GIT_PUSH_FLAGS.has(plain)) {
        return false;
      }
    } else if (subcommand === "status") {
      if (!GIT_STATUS_FLAGS.has(plain)) {
        return false;
      }
    } else if (subcommand === "log") {
      if (plain === "-n") {
        if (!/^\d+$/u.test(bare(rest[index + 1] ?? ""))) {
          return false;
        }
        index += 1;
      } else if (!GIT_LOG_FLAGS.has(plain) && !/^-\d+$/u.test(plain) && !/^--(?:format|pretty)=[^\s]*$/u.test(plain)) {
        return false;
      }
    } else if (subcommand === "rev-parse") {
      if (!GIT_REV_PARSE_FLAGS.has(plain)) {
        return false;
      }
    } else {
      return false;
    }
  }
  if (subcommand === "commit") {
    return hasCommitMessage;
  }
  return (
    subcommand === "add" ||
    subcommand === "push" ||
    subcommand === "status" ||
    subcommand === "log" ||
    subcommand === "rev-parse"
  );
}

/**
 * True when a quoted `cat`/`tee` here-document shares a line only with
 * allow-listed `git` record-keeping commands and safe inert commands: every
 * write target and `cd` target is verified outside `.git/`, no bare variable
 * assignments can override `GIT_*` or `EDITOR`, and no other inert command
 * writes a file.
 */
function canBlankWriterAlongsideGit(targets: readonly string[], others: readonly Piece[]): boolean {
  if (!targets.every(isSafeNonGitPath)) {
    return false;
  }
  let sawGit = false;
  for (const other of others) {
    if (isSafeGitPiece(other)) {
      sawGit = true;
      continue;
    }
    const programs = programsOf(other);
    const program = programs[0];
    if (programs.length !== 1 || !program || runsOtherCode(other)) {
      return false;
    }
    if (program.name === "cd") {
      if (!isSafeCdPiece(other)) {
        return false;
      }
      continue;
    }
    if (DATA_WRITER_PROGRAMS.has(program.name)) {
      const otherTargets = extractWriterTargets(other, program.name);
      if (otherTargets === null || !otherTargets.every(isSafeNonGitPath)) {
        return false;
      }
      continue;
    }
    if (!hasNoFileWriteRedirect(other)) {
      return false;
    }
  }
  return sawGit;
}

/** `text` with each `[start, end)` range turned to spaces, newlines kept; by UTF-16 unit, so the length stays. */
function blank(text: string, ranges: readonly [number, number][]): string {
  const units = text.split("");
  for (const [start, end] of ranges) {
    for (let at = start; at < end; at += 1) {
      if (units[at] !== "\n") {
        units[at] = " ";
      }
    }
  }
  return units.join("");
}

/** The line with its data regions blanked to spaces (newlines kept), or the line itself when it has none. */
export function blankShellData(command: string): string {
  const pieces = lexLine(command);
  if (!pieces) {
    return command;
  }
  // Judged on the shell's own text: a body's `main()` defines nothing.
  const bodies = pieces.flatMap((piece) => piece.heredocs.map(({ body }) => body));
  if (REDEFINES.test(blank(command, bodies).replace(/['"\\]/gu, ""))) {
    return command;
  }
  const ranges: [number, number][] = [];
  for (const [index, piece] of pieces.entries()) {
    const others = pieces.filter((_, at) => at !== index);
    const writer = writerHeredocData(piece);
    if (!others.some(runsOtherCode)) {
      ranges.push(...grepDataRanges(piece), ...pythonHeredocDataRanges(command, piece), ...(writer?.ranges ?? []));
    } else if (writer && canBlankWriterAlongsideGit(writer.targets, others)) {
      ranges.push(...writer.ranges);
    }
  }
  if (ranges.length === 0) {
    return command;
  }
  return blank(command, ranges);
}
