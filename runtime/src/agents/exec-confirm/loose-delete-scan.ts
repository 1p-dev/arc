import {
  effectiveProgramIndex,
  isDynamicProgramWord,
  isRecursiveForceDelete,
  programNameOf,
} from "../../canon/exec-permission-modes.js";
import { lexShellWords } from "./shell-lex.js";

/**
 * The loose reading of a line for a recursive forced delete, for the shapes the
 * parse cannot judge: a line it refused, a program word an expansion builds, a
 * here-document fed to a shell or an interpreter.
 *
 * Each simple command is judged on its own, and only one whose program is `rm`
 * or could be `rm` counts: a literal `rm` word, or a program word that comes
 * from an expansion or a brace list. Its flags are its own words after that
 * program, with the values the line gives its variables (`f=-rf; $c $f`, a
 * `${f:--rf}` default, `read c f <<< 'rm -rf'`, a `for` list). Until
 * 2026-10-20 the scan pooled every flag on the line, so `curl -fsS ... | jq -r`
 * with a `$q` anywhere read as a forced delete (mai, a read-only lookup).
 *
 * A literal `rm` also counts when one of its arguments could be any flag: a
 * name the line never sets, `$1`, `$@` or `${a[@]}`, a value that is itself an
 * expansion or a glob, or a glob in the word (`rm -f *` beside a file named
 * `-rf`). These values are a loose reading, for the whole line and not in
 * order, which is fine for finding a delete but never for clearing one: a
 * parsed `rm` is cleared only by the strict reading in
 * `recursive-force-delete.ts`.
 *
 * A quoted string with spaces in it is read as code too, since that is how
 * code reaches a shell or an interpreter (`sh -c '...'`, `os.execute('...')`
 * in a here-document); a string that holds no `rm` and no dynamic program with
 * forcing flags adds nothing. The quote and escape characters inside a word
 * are dropped before it is judged, so `r""m` and `\rm` still read as `rm`.
 */

/** Words that open or close a compound command; the program comes after them. */
export const COMPOUND_KEYWORDS = new Set([
  "if",
  "then",
  "else",
  "elif",
  "fi",
  "do",
  "done",
  "while",
  "until",
  "!",
  "{",
  "}",
]);
const DECLARATIONS = new Set(["export", "local", "declare", "typeset", "readonly"]);
const ASSIGNMENT = /^([A-Za-z_]\w*)\+?=(.*)$/su;
const REDIRECT = /^\d*(?:>>?|<<?<?|>\||&>>?|>&|<&)/u;
const VARIABLE = /\$\{([A-Za-z_]\w*)(?::?[-=+?]([^{}]*))?\}|\$([A-Za-z_]\w*)/gu;
/** Bounds the combinations one word can expand to. */
const MAX_EXPANSIONS = 16;
/** How deep quoted code inside quoted code is read. */
const MAX_DEPTH = 3;

type Values = Map<string, Set<string>>;

function bare(word: string): string {
  return word.replace(/['"\\]/gu, "");
}

function addValue(values: Values, name: string, value: string): void {
  const known = values.get(name) ?? new Set<string>();
  known.add(value);
  values.set(name, known);
}

/** A glob outside quotes, which can match a file named like a flag (`rm -f *` beside `-rf`). */
function globs(word: string): boolean {
  return /[*?[]/u.test(word.replace(/'[^']*'|"(?:[^"\\]|\\.)*"|\\./gsu, ""));
}

/**
 * What one word can expand to with the line's own values; `unknown` unless the
 * line pins every part of it. A name the line never sets comes from the
 * environment, `$1`, `$@` and `${a[@]}` are not followed, and a value that is
 * itself an expansion or a glob is not pinned either.
 */
function expand(word: string, values: Values): { words: string[]; unknown: boolean } {
  const plain = bare(word);
  if (/\$\(|`/u.test(plain)) {
    return { words: [plain], unknown: true };
  }
  let unknown = globs(word) || plain.replace(VARIABLE, "").includes("$");
  let results = [""];
  let last = 0;
  for (const match of plain.matchAll(VARIABLE)) {
    const literal = plain.slice(last, match.index);
    const name = match[1] ?? match[3] ?? "";
    const known = values.get(name) ?? new Set<string>();
    unknown ||= known.size === 0 || [...known].some((value) => /[$`*?[]/u.test(value));
    const options = new Set(known);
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
    return { words: (brace[1] ?? "").split(","), unknown };
  }
  return { words: results.map((prefix) => `${prefix}${plain.slice(last)}`), unknown };
}

/** The values the line assigns, wherever it assigns them: leading assignments, declarations, `for` lists, `read <<<`. */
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
      const assignment = ASSIGNMENT.exec(bare(word));
      if (!assignment) {
        break;
      }
      addValue(values, assignment[1] ?? "", assignment[2] ?? "");
    }
  }
  return values;
}

/** The words after a program, expanded and split, without redirections; `unknown` when one could be anything. */
function argumentsAfter(words: readonly string[], from: number, values: Values): { args: string[]; unknown: boolean } {
  const args: string[] = [];
  let unknown = false;
  for (let index = from; index < words.length; index += 1) {
    const word = words[index] ?? "";
    if (REDIRECT.test(word)) {
      // A bare `>` takes the next word as its target.
      if (/^\d*(?:>>?|<<?<?|>\||&>>?)$/u.test(word)) {
        index += 1;
      }
      continue;
    }
    const expanded = expand(word, values);
    unknown ||= expanded.unknown;
    args.push(...expanded.words.flatMap((value) => value.split(/\s+/u).filter(Boolean)));
  }
  return { args, unknown };
}

/** Whether the words make `rm` recursive and forced; a glob in a flag can expand to one (`-[r]f`). */
function forcesRecursively(args: readonly string[]): boolean {
  const end = args.indexOf("--");
  const flags = (end < 0 ? args : args.slice(0, end))
    .filter((arg) => arg.startsWith("-") && arg !== "-")
    .map((flag) => flag.replace(/[[\]*?]/gu, ""));
  return isRecursiveForceDelete(["rm", ...flags]);
}

function pieceDeletes(words: readonly string[], values: Values): boolean {
  let at = 0;
  while (at < words.length && COMPOUND_KEYWORDS.has(words[at] ?? "")) {
    at += 1;
  }
  const rest = words.slice(at);
  // A literal rm anywhere in the command (`sudo rm`, `find -exec rm`): its own
  // flags, or an argument that could be any flag.
  for (const [index, word] of rest.entries()) {
    if (programNameOf(bare(word)) === "rm") {
      const after = argumentsAfter(rest, index + 1, values);
      if (forcesRecursively(after.args) || after.unknown) {
        return true;
      }
    }
  }
  const program = effectiveProgramIndex(rest.map((word) => bare(word)));
  const word = rest[program] ?? "";
  if (program < 0 || !isDynamicProgramWord(word)) {
    return false;
  }
  // A program the line builds: rm when the line can make it rm, or a program
  // of unknown name whose own flags would make rm recursive and forced.
  const names = expand(word, values).words.map((value) => programNameOf(value.trim().split(/\s+/u)[0] ?? ""));
  return names.includes("rm") || forcesRecursively(argumentsAfter(rest, program + 1, values).args);
}

function scan(text: string, outer: Values, depth: number): boolean {
  const pieces = lexShellWords(text.replace(/\\\r?\n/gu, ""), { pieces: true });
  // Code inside a string sees the line's values and its own.
  const known = collectValues(pieces);
  for (const [name, values] of outer) {
    for (const value of values) {
      addValue(known, name, value);
    }
  }
  for (const words of pieces) {
    if (pieceDeletes(words, known)) {
      return true;
    }
    if (depth < MAX_DEPTH) {
      for (const word of words) {
        const quoted = /^\$?['"]/u.test(word) && /\s/u.test(word);
        if (quoted && scan(word.replace(/^\$?['"]|['"]$/gu, ""), known, depth + 1)) {
          return true;
        }
      }
    }
  }
  return false;
}

/** Whether some simple command in the line is, or could be, a recursive forced `rm`. */
export function looselyDeletesRecursively(command: string): boolean {
  return scan(command, new Map(), 0);
}
