import { INTERPRETER_PROGRAMS, isDynamicProgramWord, programNameOf, runsCode } from "../../canon/exec-permission-modes.js";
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
 * The line runs no other code when no other simple command runs a shell, an
 * interpreter, `eval`, `source`, `xargs` or the like, or a program word built
 * at run time; it defines no function or alias and sets no `PATH`; and, for a
 * here-document, nothing is piped. Any `$(...)`, backquote or process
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
const COMMAND_INTERPRETERS = new Set(["tclsh", "pwsh", "powershell"]);
/** Programs that run text they are handed, besides shells and interpreters (`runsCode`). */
const RUNS_TEXT = new Set([
  "eval",
  "source",
  ".",
  "exec",
  "xargs",
  "ssh",
  "su",
  "sudo",
  "doas",
  "at",
  "batch",
  "watch",
  "parallel",
  "script",
  "tmux",
  "screen",
  "crontab",
]);
/**
 * The ways the interpreters run a command or call a function by a built name,
 * pooled over the languages; any of them in a body keeps it code. This is a
 * reading for keeping a body, so it is wide on purpose (`system` also matches
 * `filesystem`).
 */
const RUNS_A_COMMAND =
  /system|exec|popen|pipe|spawn|subprocess|child_process|shell|passthru|proc_open|getoutput|eval|getattr|getter|caller|import_module|importlib|loadstring|dofile|assert|readpipe|qx|%x|open3|\bpty\b|\bvm\b|deno|bun\b|kernel|\bsend\b|call_user_func|function\s*\(|__\w+__|`|\$\(|\]\s*\(|\$\w+\s*\(|&\s*[{$]/iu;
/** A function or alias definition, or a `PATH` change, anywhere in the line's text. */
const REDEFINES = /\b(?:alias|function|enable|hash)\b|\w\s*\(\s*\)|\bPATH\+?=/u;
/** A quoted grep argument, with an option glued in front (`--regexp='rm -rf'`). */
const QUOTED_ARGUMENT = /^(-[\w-]*=)?('[^']*'|"[^"$`\\]*")$/u;

type Word = { text: string; start: number };
type Heredoc = { delimiter: string; quoted: boolean; strip: boolean };
type Pending = { heredoc: Heredoc; owner: Piece };
type Piece = { words: Word[]; heredocs: { heredoc: Heredoc; body: [number, number] }[]; pipedTo: boolean; pipedFrom: boolean };

function bare(word: string): string {
  return word.replace(/['"\\]/gu, "");
}

/**
 * The line's top-level simple commands with each word's place, and where each
 * here-document body sits. Null when the line has a substitution outside a
 * body, or a quote that does not close.
 */
function lexLine(text: string): Piece[] | null {
  const pieces: Piece[] = [];
  let piece: Piece = { words: [], heredocs: [], pipedTo: false, pipedFrom: false };
  let word = "";
  let wordStart = -1;
  let pending: Pending[] = [];
  let expectDelimiter: { strip: boolean } | null = null;
  const endWord = () => {
    if (wordStart >= 0) {
      if (expectDelimiter) {
        pending.push({
          heredoc: { delimiter: bare(word), quoted: /['"\\]/u.test(word), strip: expectDelimiter.strip },
          owner: piece,
        });
        expectDelimiter = null;
      }
      piece.words.push({ text: word, start: wordStart });
    }
    word = "";
    wordStart = -1;
  };
  const endPiece = (pipe: boolean) => {
    endWord();
    if (piece.words.length > 0 || piece.heredocs.length > 0) {
      piece.pipedTo = pipe;
      pieces.push(piece);
      piece = { words: [], heredocs: [], pipedTo: false, pipedFrom: pipe };
    } else if (pipe) {
      piece.pipedFrom = true;
    }
  };
  const take = (from: number, to: number) => {
    if (wordStart < 0) {
      wordStart = from;
    }
    word += text.slice(from, to + 1);
  };
  let index = 0;
  while (index < text.length) {
    const ch = text[index] ?? "";
    const next = text[index + 1];
    if (ch === "\\") {
      if (next === "\n") {
        index += 2;
        continue;
      }
      take(index, index + 1);
      index += 2;
      continue;
    }
    if (ch === "'") {
      const end = text.indexOf("'", index + 1);
      if (end < 0) {
        return null;
      }
      take(index, end);
      index = end + 1;
      continue;
    }
    if (ch === '"') {
      let end = index + 1;
      while (end < text.length && text[end] !== '"') {
        if (text[end] === "\\") {
          end += 1;
        } else if (text[end] === "`" || (text[end] === "$" && text[end + 1] === "(")) {
          return null;
        }
        end += 1;
      }
      if (end >= text.length) {
        return null;
      }
      take(index, end);
      index = end + 1;
      continue;
    }
    if (ch === "`" || (ch === "$" && next === "(") || ((ch === "<" || ch === ">") && next === "(")) {
      return null;
    }
    if (ch === "$" && next === "{") {
      const end = text.indexOf("}", index);
      if (end < 0 || /['"`\\]/u.test(text.slice(index, end))) {
        return null;
      }
      take(index, end);
      index = end + 1;
      continue;
    }
    if (ch === "#" && wordStart < 0) {
      const end = text.indexOf("\n", index);
      index = end < 0 ? text.length : end;
      continue;
    }
    if (ch === "<" && next === "<" && text[index + 2] !== "<") {
      endWord();
      const strip = text[index + 2] === "-";
      take(index, index + (strip ? 2 : 1));
      endWord();
      expectDelimiter = { strip };
      index += strip ? 3 : 2;
      continue;
    }
    if (ch === "\n") {
      endWord();
      // The bodies of the here-documents this line opened start on the next line.
      let at = index + 1;
      for (const { heredoc, owner } of pending) {
        const bodyStart = at;
        let bodyEnd = text.length;
        while (at <= text.length) {
          const lineEnd = text.indexOf("\n", at);
          const stop = lineEnd < 0 ? text.length : lineEnd;
          const line = text.slice(at, stop);
          if ((heredoc.strip ? line.replace(/^\t+/u, "") : line) === heredoc.delimiter) {
            bodyEnd = at;
            at = stop;
            break;
          }
          if (lineEnd < 0) {
            at = text.length;
            break;
          }
          at = lineEnd + 1;
        }
        owner.heredocs.push({ heredoc, body: [bodyStart, Math.max(bodyStart, bodyEnd)] });
      }
      if (pending.length > 0) {
        pending = [];
        index = at;
        endPiece(false);
        continue;
      }
      endPiece(false);
      index += 1;
      continue;
    }
    if (/\s/u.test(ch)) {
      endWord();
      index += 1;
      continue;
    }
    // The `&` or `|` of a redirection (`2>&1`, `>|log`) ends no command.
    if ((ch === "&" && /[<>]$/u.test(word)) || (ch === "|" && word.endsWith(">"))) {
      take(index, index);
      index += 1;
      continue;
    }
    if (ch === "&" && next === ">") {
      endWord();
      take(index, index);
      index += 1;
      continue;
    }
    if (";&|()".includes(ch)) {
      endPiece(ch === "|" && next !== "|");
      index += ch === next && (ch === "|" || ch === "&" || ch === ";") ? 2 : 1;
      continue;
    }
    take(index, index);
    index += 1;
  }
  endWord();
  if (piece.words.length > 0 || piece.heredocs.length > 0) {
    pieces.push(piece);
  }
  return pieces;
}

/** The names of the programs a simple command runs, past launchers and `find -exec`. */
function programsOf(piece: Piece): { name: string; dynamic: boolean; index: number }[] {
  const words = piece.words.map((word) => word.text);
  return programPlaces(words).map((index) => ({
    name: programNameOf(bare(words[index] ?? "")),
    dynamic: isDynamicProgramWord(words[index] ?? ""),
    index,
  }));
}

function runsOtherCode(piece: Piece): boolean {
  return programsOf(piece).some(({ name, dynamic }) => dynamic || runsCode(name) || RUNS_TEXT.has(name));
}

function isDataInterpreter(name: string): boolean {
  return (INTERPRETER_PROGRAMS.has(name) || /^python\d/u.test(name)) && !COMMAND_INTERPRETERS.has(name);
}

/** Where a grep's quoted pattern words sit, as `[start, end)` ranges of their text inside the quotes. */
function grepDataRanges(piece: Piece): [number, number][] {
  const program = programsOf(piece)[0];
  if (!program || program.dynamic || !GREP_PROGRAMS.has(program.name)) {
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
  if (!program || program.dynamic || !isDataInterpreter(program.name) || piece.pipedTo || piece.pipedFrom) {
    return [];
  }
  return piece.heredocs
    .filter(({ heredoc, body }) => {
      const content = text.slice(body[0], body[1]);
      return !RUNS_A_COMMAND.test(content) && !(/open/iu.test(content) && content.includes("|")) && (heredoc.quoted || !/[$`]/u.test(content));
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

