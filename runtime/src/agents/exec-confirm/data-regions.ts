import { INTERPRETER_PROGRAMS, isDynamicProgramWord, programNameOf } from "../../canon/exec-permission-modes.js";
import { bare, lexLine, type Piece } from "./line-pieces.js";
import { ATTACHED_REDIRECT, BARE_REDIRECT, programPlaces } from "./program-places.js";

/**
 * The parts of a line that are only data to the shell, blanked so that the
 * recursive-delete scans do not read them as code (T-8048b4f2041e, 20 to 23
 * Nov 2026). Until then the text scan dropped every quote, so `grep -rn "rm
 * -rf" src` read as `grep -rn rm -rf src`, and the loose scan read a
 * here-document fed to python as shell, so a script that only wrote "rm -rf
 * build" into a JSON file was a recursive forced delete.
 *
 * Two kinds of region are data, and only on a line that runs no other code:
 *
 * - A quoted argument of grep, egrep, fgrep or rg (without `--pre`): the
 *   pattern is matched, never run. The whole word must be one single-quoted
 *   string, or one double-quoted string with no `$`, backquote or backslash.
 * - The body of a here-document fed to an interpreter that is not a command
 *   shell (python, node, perl, ruby, php, lua and the like; not tclsh or
 *   pwsh, whose statements run programs), when the body holds none of the ways
 *   those languages run a command or call a function by a built name
 *   (`RUNS_A_COMMAND`), and, for an unquoted delimiter, no `$` or backquote.
 *
 * The line runs no other code when every other simple command runs only
 * programs that read, filter or print (`INERT_PROGRAMS`), none of them built
 * at run time; it defines no function or alias and sets no `PATH`; and, for a
 * here-document, nothing is piped and the interpreter takes no argument but
 * `-`, so it runs the body itself rather than handing it to `-c` code or a
 * script. Any `$(...)`, backquote or process
 * substitution outside the regions leaves the whole line as it is, since the
 * shell's reading of what follows is then too hard to follow here.
 *
 * Blanking keeps the length and every newline and quote, so a segment's raw
 * text is found at the same place, and the scans see a quoted string or an
 * empty line where the data was. This only ever stops a scan reading data:
 * the parsed rm segments are judged as before, from the parse.
 */

const GREP_PROGRAMS = new Set(["grep", "egrep", "fgrep", "rg"]);
/** Interpreters whose statements are commands: their here-document is code to the end. */
const COMMAND_INTERPRETERS = new Set(["tclsh", "pwsh", "powershell", "osascript"]);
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
/**
 * The ways the interpreters run a command or call a function by a built name,
 * pooled over the languages; any of them in a body keeps it code. This is a
 * reading for keeping a body, so it is wide on purpose (`system` also matches
 * `filesystem`).
 */
const RUNS_A_COMMAND =
  /system|exec|popen|pipe|spawn|subprocess|child_process|shell|passthru|proc_open|getoutput|eval|getattr|getter|caller|import_module|importlib|loadstring|dofile|assert|readpipe|qx|%x|open3|\bpty\b|\bvm\b|deno|bun\b|kernel|send|call|array_map|array_walk|vars\s*\(|globals|locals|chr\s*\(|fromcharcode|decode|unhexlify|reverse|\[::-1\]|do\s+script|['"]\s*(?:\+|\.\.?)\s*['"]|\[\s*['"]|function\s*\(|__\w+__|`|\$\(|\]\s*\(|\$\w+\s*\(|&\s*[{$]/iu;
/** A function or alias definition, or any mention of `PATH` (`PATH=`, `printf -v PATH`), anywhere in the line's text. */
const REDEFINES = /\b(?:alias|function|enable|hash)\b|\w\s*\(\s*\)|\bPATH\b/u;
/** A quoted grep argument, with an option glued in front (`--regexp='rm -rf'`). */
const QUOTED_ARGUMENT = /^(-[\w-]*=)?('[^']*'|"[^"$`\\]*")$/u;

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

function isDataInterpreter(name: string): boolean {
  return (INTERPRETER_PROGRAMS.has(name) || /^python\d/u.test(name)) && !COMMAND_INTERPRETERS.has(name);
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

function heredocDataRanges(text: string, piece: Piece): [number, number][] {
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
    .filter(({ heredoc, body }) => {
      const content = text.slice(body[0], body[1]);
      return (
        !RUNS_A_COMMAND.test(content) &&
        !(/open/iu.test(content) && content.includes("|")) &&
        (heredoc.quoted || !/[$`]/u.test(content))
      );
    })
    .map(({ body }) => body);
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
    if (others.some(runsOtherCode)) {
      continue;
    }
    ranges.push(...grepDataRanges(piece), ...heredocDataRanges(command, piece));
  }
  if (ranges.length === 0) {
    return command;
  }
  return blank(command, ranges);
}
