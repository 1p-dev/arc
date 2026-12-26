import {
  isDynamicProgramWord,
  isRecursiveForceDelete,
  programNameOf,
  runsCode,
  SHELL_PROGRAMS,
} from "../../canon/exec-permission-modes.js";
import { linePinsNames, plainDelete, quotedNamesAreOneWord, removesOneQuotedName } from "./pinned-arguments.js";
import { COMPOUND_KEYWORDS, programPlaces, wordsWithoutRedirects } from "./program-places.js";
import { isRmSubcommand } from "./rm-subcommand.js";
import { lexShellPieces, scanBacktick, scanBalanced, scanSingle, type ShellPiece } from "./shell-lex.js";

/**
 * The loose reading of a line for a recursive forced delete, for the shapes the
 * parse cannot judge: a line it refused, a program word an expansion builds, a
 * here-document fed to a shell or an interpreter, code handed to one in an
 * argument (`bash -c "..."`).
 *
 * Each simple command is judged on its own, and only one that runs `rm` or
 * could run it counts. A literal `rm` anywhere in it (`sudo rm`, `xargs rm`,
 * `find -exec rm`) counts unless its words are a plain delete with the names
 * the line pins, read as strictly as for a parsed line (`pinned-arguments.ts`),
 * or it is another program's subcommand (`git rm`, `rm-subcommand.ts`).
 * Only the line's top level pins a name: inside a quoted string or a `$(...)`,
 * any expansion counts. Until 2026-10-30 this scan cleared an rm argument
 * through its own values, which a review found unfit for that (`read f`,
 * `f+=r`, `f=x &`, `(f=x)`, a redirect's `&`).
 *
 * A program word that comes from an expansion or a brace list, in the
 * program's place or after `find -exec`, counts when the line can make it `rm`
 * or when its own flags would make rm recursive and forced, with the values
 * the line gives its variables (`f=-rf; $c $f`, a `${f:--rf}` default,
 * `read c f <<< 'rm -rf'`, a `for` list, `f+=r`). These values are pooled over
 * the whole line, which is fine for finding a delete and never used to clear
 * one. Until 2026-10-20 the scan pooled every flag on the line, so `curl -fsS
 * ... | jq -r` with a `$q` anywhere read as a forced delete (mai, a read-only
 * lookup).
 *
 * A quoted string with spaces in it, and the inside of a `$(...)` or
 * backquotes, is read as code too, since that is how code reaches a shell or
 * an interpreter (`sh -c '...'`, `os.execute('...')` in a here-document). The
 * quote and escape characters inside a word are dropped before its program
 * name is judged, so `r""m`, `\rm` and `$'\x72m'` still read as `rm`.
 */

const ASSIGNMENT = /^([A-Za-z_]\w*)(\+?)=(.*)$/su;
const DECLARATIONS = new Set(["export", "local", "declare", "typeset", "readonly"]);
const CODE_ARG_PROGRAMS = new Set(["eval", "flock", "runuser", "ssh", "su"]);
const REDIRECT = /^\d*(?:>>?|<<?<?|>\||&>>?|>&|<&)/u;
const VARIABLE = /\$\{([A-Za-z_]\w*)(?::?[-=+?]([^{}]*))?\}|\$([A-Za-z_]\w*)/gu;
/** Bounds the combinations one word can expand to. */
const MAX_EXPANSIONS = 16;
/** How deep quoted code inside quoted code is read. */
const MAX_DEPTH = 3;

type Values = Map<string, Set<string>>;

/** What the line's top level says for an rm: its text, whether it can pin names, and whether `"$f"` is one word. */
type Pinning = { text: string; pins: boolean; oneWord: boolean };

function bare(word: string): string {
  return word.replace(/['"\\]/gu, "");
}

const ANSI_C_ESCAPES: Record<string, string> = {
  a: "\x07",
  b: "\b",
  e: "\x1b",
  E: "\x1b",
  f: "\f",
  n: "\n",
  r: "\r",
  t: "\t",
  v: "\v",
};

/** A word with its `$'\x72m'` and `$"rm"` quotes decoded as the shell decodes them, for judging a program name. */
function decodeDollarQuotes(word: string): string {
  return word
    .replace(/\$'((?:[^'\\]|\\.)*)'/gsu, (_whole, body: string) =>
      body.replace(
        /\\(x[0-9a-fA-F]{1,2}|u[0-9a-fA-F]{1,4}|U[0-9a-fA-F]{1,8}|[0-7]{1,3}|c.|.)/gsu,
        (_escape, code: string) => {
          if (/^[xuU]/u.test(code)) {
            return String.fromCodePoint(Number.parseInt(code.slice(1), 16));
          }
          if (/^[0-7]/u.test(code)) {
            return String.fromCodePoint(Number.parseInt(code, 8));
          }
          if (code.startsWith("c") && code.length === 2) {
            return String.fromCodePoint(code.toUpperCase().charCodeAt(1) & 0x1f);
          }
          return ANSI_C_ESCAPES[code] ?? code;
        },
      ),
    )
    .replace(/\$"/gu, '"');
}

function addValue(values: Values, name: string, value: string): void {
  const known = values.get(name) ?? new Set<string>();
  known.add(value);
  values.set(name, known);
}

/** What one word can expand to with the line's own values, pooled. */
function expand(word: string, values: Values): string[] {
  const plain = bare(word);
  let results = [""];
  let last = 0;
  for (const match of plain.matchAll(VARIABLE)) {
    const literal = plain.slice(last, match.index);
    const name = match[1] ?? match[3] ?? "";
    const options = new Set(values.get(name) ?? []);
    if (match[2] !== undefined) {
      options.add(match[2]);
    }
    if (options.size === 0) {
      options.add("");
    }
    results = results
      .flatMap((prefix) => [...options].map((option) => `${prefix}${literal}${option}`))
      .slice(0, MAX_EXPANSIONS);
    last = (match.index ?? 0) + match[0].length;
  }
  const brace = /^\{([^{}]*,[^{}]*)\}$/u.exec(plain);
  if (brace) {
    return (brace[1] ?? "").split(",");
  }
  return results.map((prefix) => `${prefix}${plain.slice(last)}`);
}

/** The values the line assigns, wherever it assigns them: leading assignments, declarations, `+=`, `for` lists, `read <<<`. */
function collectValues(pieces: readonly (readonly string[])[]): Values {
  const values: Values = new Map();
  for (const words of pieces) {
    let at = 0;
    while (at < words.length && COMPOUND_KEYWORDS.has(words[at] ?? "")) {
      at += 1;
    }
    const first = bare(words[at] ?? "");
    if (first === "for" && bare(words[at + 2] ?? "") === "in") {
      for (const item of words.slice(at + 3)) {
        addValue(values, bare(words[at + 1] ?? ""), bare(item));
      }
      continue;
    }
    if (first === "read") {
      const here = words.indexOf("<<<");
      const names = words.slice(at + 1, here < 0 ? undefined : here).filter((word) => !word.startsWith("-"));
      const said = here < 0 ? [] : bare(words[here + 1] ?? "").split(/\s+/u);
      names.forEach((name, index) => {
        const value = index === names.length - 1 ? said.slice(index).join(" ") : (said[index] ?? "");
        addValue(values, bare(name), value);
      });
      continue;
    }
    const start = DECLARATIONS.has(first) ? at + 1 : at;
    for (const word of words.slice(start)) {
      // Strip `$(...)` and backtick spans so inner command tokens (e.g. `find -printf`)
      // are not stored as literal values of the assigned variable.
      const stripped = stripSubstitutions(word);
      const assignment = ASSIGNMENT.exec(bare(stripped));
      if (!assignment) {
        break;
      }
      const [, name = "", append, value = ""] = assignment;
      if (stripped !== word && value === "") {
        continue;
      }
      // `f+=r` adds to whatever `f` held, or to nothing.
      const prefixes = append ? ["", ...(values.get(name) ?? [])] : [""];
      for (const prefix of prefixes) {
        addValue(values, name, `${prefix}${value}`);
      }
    }
  }
  return values;
}

/** The words after a program, expanded with the pooled values and split, without redirections. */
function argumentsAfter(words: readonly string[], from: number, values: Values): string[] {
  const args: string[] = [];
  for (let index = from; index < words.length; index += 1) {
    const word = words[index] ?? "";
    if (REDIRECT.test(word)) {
      // A bare `>` takes the next word as its target.
      if (/^\d*(?:>>?|<<?<?|>\||&>>?)$/u.test(word)) {
        index += 1;
      }
      continue;
    }
    // Inner `$(...)` and backtick commands are scanned on their own; their source
    // tokens (e.g. `find -printf`, `ls -r`, `grep -f`) are not arguments to this command.
    const literal = stripSubstitutions(word);
    if (literal === "") {
      continue;
    }
    args.push(...expand(literal, values).flatMap((value) => value.split(/\s+/u).filter(Boolean)));
  }
  return args;
}

/** Whether the words make `rm` recursive and forced; a glob in a flag can expand to one (`-[r]f`). */
function forcesRecursively(args: readonly string[]): boolean {
  const end = args.indexOf("--");
  const flags = (end < 0 ? args : args.slice(0, end))
    .filter((arg) => arg.startsWith("-") && arg !== "-")
    .map((flag) => flag.replace(/[[\]*?]/gu, ""));
  return isRecursiveForceDelete(["rm", ...flags]);
}

/** One simple command; `start` is where it starts in the pinning text, or -1 inside quoted code. */
function pieceDeletes(words: readonly string[], values: Values, pinning: Pinning, start: number): boolean {
  // A literal rm anywhere in the command (`sudo rm`, `find -exec rm`): its
  // words must be a plain delete with the names the line pins.
  for (const [index, word] of words.entries()) {
    if (
      programNameOf(bare(decodeDollarQuotes(word))) === "rm" &&
      !isRmSubcommand(words, index) &&
      !(start >= 0 && pinning.oneWord && removesOneQuotedName(words, index)) &&
      !plainDelete(pinning.text, start, words.slice(index + 1), pinning.pins)
    ) {
      return true;
    }
  }
  // A program the line builds: rm when the line can make it rm, or a program
  // of unknown name whose own flags would make rm recursive and forced.
  return programPlaces(words).some((program) => {
    const word = words[program] ?? "";
    if (!isDynamicProgramWord(word)) {
      return false;
    }
    const names = expand(word, values).map((value) => programNameOf(value.trim().split(/\s+/u)[0] ?? ""));
    return names.includes("rm") || forcesRecursively(argumentsAfter(words, program + 1, values));
  });
}

/** Remove `$(...)` and backtick spans from a word so inner command tokens are not read as outer arguments or values. */
function stripSubstitutions(word: string): string {
  let out = "";
  let quoted = false;
  for (let index = 0; index < word.length; index += 1) {
    const ch = word[index] ?? "";
    if (ch === "\\") {
      out += word.slice(index, index + 2);
      index += 1;
    } else if (ch === "$" && word[index + 1] === "'" && !quoted) {
      let end = index + 2;
      while (end < word.length && word[end] !== "'") {
        end += word[end] === "\\" ? 2 : 1;
      }
      out += word.slice(index, Math.min(end + 1, word.length));
      index = end;
    } else if (ch === "'" && !quoted) {
      const end = scanSingle(word, index);
      out += word.slice(index, end + 1);
      index = end;
    } else if (ch === '"') {
      quoted = !quoted;
      out += ch;
    } else if (ch === "$" && word[index + 1] === "(") {
      index = scanBalanced(word, index + 1, "(", ")");
    } else if (ch === "`") {
      index = scanBacktick(word, index);
    } else {
      out += ch;
    }
  }
  return out;
}

/** Whether a simple command may execute a quoted string argument as code. */
function pieceRunsCodeOrShell(words: readonly string[], places: readonly number[]): boolean {
  if (places.length === 0) {
    return true;
  }
  if (
    places.some((place) => {
      const word = words[place] ?? "";
      if (isDynamicProgramWord(word)) {
        return true;
      }
      const name = programNameOf(bare(word));
      return runsCode(name) || CODE_ARG_PROGRAMS.has(name);
    })
  ) {
    return true;
  }
  // Container/remote wrappers such as `docker exec -i c sh -c '...'` or `kubectl exec ... -- sh -c '...'`.
  return wordsWithoutRedirects(words).some((idx) => {
    const word = words[idx] ?? "";
    if (/^\$?['"]/u.test(word)) {
      return false;
    }
    const name = programNameOf(bare(word));
    return SHELL_PROGRAMS.has(name) || name === "pwsh" || name === "powershell" || name === "eval" || name === "ssh";
  });
}

/** Whether a piece's stdout flows through pipes into a shell, code runner, or dynamic program. */
function pipedToCodeRunner(pieces: readonly ShellPiece[], index: number): boolean {
  let at = index;
  while (pieces[at]?.pipedTo && at + 1 < pieces.length) {
    at += 1;
    const downstream = pieces[at];
    if (downstream && pieceRunsCodeOrShell(downstream.words, programPlaces(downstream.words))) {
      return true;
    }
  }
  return false;
}

/** The code inside each `$(...)` and backquote of a word. */
function substitutions(word: string): string[] {
  const found: string[] = [];
  let quoted = false;
  for (let index = 0; index < word.length; index += 1) {
    const ch = word[index];
    if (ch === "\\") {
      index += 1;
    } else if (ch === "'" && !quoted) {
      index = scanSingle(word, index);
    } else if (ch === '"') {
      quoted = !quoted;
    } else if (ch === "$" && word[index + 1] === "(") {
      const end = scanBalanced(word, index + 1, "(", ")");
      found.push(word.slice(index + 2, end));
      index = end;
    } else if (ch === "`") {
      const end = scanBacktick(word, index);
      found.push(word.slice(index + 1, end));
      index = end;
    }
  }
  return found;
}

/**
 * Where each simple command starts in `text`, or earlier: its words are
 * slices of the text, found in order. -1 once one is not found.
 */
function pieceStarts(text: string, pieces: readonly (readonly string[])[]): number[] {
  let cursor = 0;
  return pieces.map((words) => {
    let start = -1;
    for (const word of words) {
      const at = cursor < 0 ? -1 : text.indexOf(word, cursor);
      cursor = at < 0 ? -1 : at + word.length;
      start = start < 0 ? at : start;
    }
    return cursor < 0 ? -1 : start;
  });
}

/** The inner code string of a quoted argument (`'...'`, `"..."`, `--command='...'`, `-c'...'`), or null. */
function quotedCodeBody(word: string): { body: string; doubleQuoted: boolean } | null {
  let quoted = word;
  if (!/^\$?['"]/u.test(word)) {
    const attached = /^(?:--[a-z-]+=|-[a-zA-Z]*c)(\$?['"][\s\S]*['"])$/u.exec(word);
    if (!attached) {
      return null;
    }
    quoted = attached[1] ?? "";
  }
  if (!/\s/u.test(quoted)) {
    return null;
  }
  return {
    body: quoted.replace(/^\$?['"]|['"]$/gu, ""),
    doubleQuoted: /^\$?"/u.test(quoted),
  };
}

/**
 * Unescape the four characters bash unescapes inside `"..."` (`\$`, `` \` ``,
 * `\"`, `\\`), so code handed to an inner shell (`bash -c "rm -f ~/\$X zz"`,
 * `echo "rm -f /tmp/\$X zz" | bash`, `ssh h "rm -f ~/\$X zz"`) is also scanned
 * as the inner shell receives it.
 */
function unescapeDoubleQuoted(body: string): string {
  return body.replace(/\\([$`"\\])/gu, "$1");
}

/**
 * Extract unescaped bodies of unquoted heredocs (`<<EOF`, `<<-EOF`) feeding a
 * shell or code runner. In bash, an unquoted heredoc unescapes `\$`, `` \` ``,
 * and `\\` before passing the body to the command (unlike `<<'EOF'`, `<<"EOF"`,
 * or `<<\EOF`). Only bodies whose unescaping actually changes the text are
 * returned, since the raw body is already scanned at the top level.
 */
function unescapedUnquotedHeredocBodies(text: string): string[] {
  if (!text.includes("<<")) {
    return [];
  }
  const lines = text.split(/\r?\n/u);
  const found: string[] = [];
  for (let lineIndex = 0; lineIndex < lines.length; lineIndex += 1) {
    const line = lines[lineIndex] ?? "";
    if (!line.includes("<<")) {
      continue;
    }
    const linePieces = lexShellPieces(line);
    const pending: Array<{ delimiter: string; strip: boolean; unquoted: boolean; runsAsCode: boolean }> = [];
    for (const [pieceIndex, piece] of linePieces.entries()) {
      const runsAsCode =
        pieceRunsCodeOrShell(piece.words, programPlaces(piece.words)) || pipedToCodeRunner(linePieces, pieceIndex);
      for (let wordIndex = 0; wordIndex < piece.words.length; wordIndex += 1) {
        const word = piece.words[wordIndex] ?? "";
        // Skip here-strings (`<<<`).
        const match = /^(?:\d*)<<(-?)(.*)$/u.exec(word);
        if (!match || (match[1] === "" && (match[2] ?? "").startsWith("<"))) {
          continue;
        }
        const strip = match[1] === "-";
        let rawDelim = match[2] ?? "";
        if (!rawDelim) {
          wordIndex += 1;
          rawDelim = piece.words[wordIndex] ?? "";
        }
        // Strip any trailing unquoted redirection glued to the delimiter (e.g. `<<EOF>out.txt`).
        const redirAt = rawDelim.search(/[<>]/u);
        if (redirAt >= 0) {
          rawDelim = rawDelim.slice(0, redirAt);
        }
        if (!rawDelim) {
          continue;
        }
        const unquoted = !/['"\\$]/u.test(rawDelim);
        const delimiter = bare(rawDelim);
        if (delimiter) {
          pending.push({ delimiter, strip, unquoted, runsAsCode });
        }
      }
    }
    for (const heredoc of pending) {
      const bodyLines: string[] = [];
      lineIndex += 1;
      while (lineIndex < lines.length) {
        const bodyLine = lines[lineIndex] ?? "";
        if ((heredoc.strip ? bodyLine.replace(/^\t+/u, "") : bodyLine) === heredoc.delimiter) {
          break;
        }
        bodyLines.push(bodyLine);
        lineIndex += 1;
      }
      if (heredoc.unquoted && heredoc.runsAsCode && bodyLines.length > 0) {
        const body = bodyLines.join("\n");
        const unescaped = body.replace(/\\([$`\\])/gu, "$1");
        if (unescaped !== body) {
          found.push(unescaped);
        }
      }
    }
  }
  return found;
}

function scan(text: string, outer: Values, depth: number, outputRunsAsCode = false): boolean {
  const joined = text.replace(/\\\r?\n/gu, "");
  const shellPieces = lexShellPieces(joined);
  const pieces = shellPieces.map((piece) => piece.words);
  // Code inside a string sees the line's values and its own.
  const known = collectValues(pieces);
  for (const [name, values] of outer) {
    for (const value of values) {
      addValue(known, name, value);
    }
  }
  const commands = pieces.map((words) => ({ argv: words }));
  const pinning: Pinning = {
    text: joined,
    pins: depth === 0 && linePinsNames(joined, commands),
    oneWord: depth === 0 && quotedNamesAreOneWord(joined, commands),
  };
  const starts = depth === 0 ? pieceStarts(joined, pieces) : [];
  for (const [index, words] of pieces.entries()) {
    if (pieceDeletes(words, known, pinning, starts[index] ?? -1)) {
      return true;
    }
    if (depth < MAX_DEPTH) {
      const places = programPlaces(words);
      const rescanQuotedArgs =
        outputRunsAsCode || pieceRunsCodeOrShell(words, places) || pipedToCodeRunner(shellPieces, index);
      for (const [wordIndex, word] of words.entries()) {
        const quotedBody = quotedCodeBody(word);
        const atProgramPlace = places.includes(wordIndex);
        const scanWordAsCode = quotedBody !== null && (rescanQuotedArgs || atProgramPlace);
        // When a `$(...)` or backtick feeds a code runner, dynamic program, or program position,
        // its stdout runs as code (like `echo '...' | sh`), so quoted args inside it are rescanned.
        const subOutputRunsAsCode = rescanQuotedArgs || atProgramPlace;
        if (substitutions(word).some((inner) => scan(inner, known, depth + 1, subOutputRunsAsCode))) {
          return true;
        }
        if (scanWordAsCode) {
          if (scan(quotedBody.body, known, depth + 1, false)) {
            return true;
          }
          if (quotedBody.doubleQuoted) {
            const unescaped = unescapeDoubleQuoted(quotedBody.body);
            if (unescaped !== quotedBody.body && scan(unescaped, known, depth + 1, false)) {
              return true;
            }
          }
        }
      }
    }
  }
  if (depth < MAX_DEPTH) {
    for (const body of unescapedUnquotedHeredocBodies(joined)) {
      if (scan(body, known, depth + 1, false)) {
        return true;
      }
    }
  }
  return false;
}

/** Whether some simple command in the line is, or could be, a recursive forced `rm`. */
export function looselyDeletesRecursively(command: string): boolean {
  return scan(command, new Map(), 0);
}
