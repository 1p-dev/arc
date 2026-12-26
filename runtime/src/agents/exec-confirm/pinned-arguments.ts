import {
  effectiveProgramIndex,
  isDynamicProgramWord,
  isRecursiveForceDelete,
  programNameOf,
  segmentHasDynamicProgramWord,
} from "../../canon/exec-permission-modes.js";
import type { ExecCommandSegment } from "../../infra/exec-approvals-analysis.js";
import { blankQuotedHeredocBodies } from "./data-regions.js";
import {
  ATTACHED_REDIRECT,
  BARE_REDIRECT,
  COMPOUND_KEYWORDS,
  programPlaces,
  wordsWithoutRedirects,
} from "./program-places.js";
import { lexShellWords, scanBalanced } from "./shell-lex.js";
import { resolveShellWord } from "./shell-words.js";

/**
 * Whether a parsed `rm` whose arguments come from expansions is a plain delete
 * all the same, because the line pins each of them (mai, 2026-10-30:
 * `TMPF=/tmp/x.jpg` ... `rm -f "$TMPF"` was asked about as a recursive forced
 * delete). Anything less than certain leaves the delete to be confirmed.
 *
 * A name is pinned only when its one mention on the line is a plain
 * `NAME=value` statement (no quote, glob or tilde in the value, and no
 * expansion but `$NAME` or `${NAME}` of a name pinned before it to a value with
 * no expansion) that runs in this shell before the `rm`: the text before it
 * holds only simple commands separated by `;` or newlines, with no `&&`, `||`,
 * pipe, background, group, subshell, substitution, quote, redirection, comment
 * or compound keyword that could skip it, hide it or run it in another shell.
 *
 * Only the shell itself can change a name without naming it, so a line pins
 * nothing when it runs a builtin outside the short list that neither assigns
 * nor runs code, or a program word built at run time, which could be any of
 * them. That is the rule turned round: four reviews of a list of the builtins
 * that do assign kept finding one more (`read -aT`, `printf -"vT"`,
 * `jobs -x "$s"`, a quoted `"source"`). Earlier rounds found the loose scan's
 * values unfit for clearing (`read f`, `f+=r`, `f=x cmd`, a later `f=`,
 * here-document bodies), a pin in a comment, the names bash sets itself,
 * `${T[0]:=-r}` and a redirect stuck to the word (`$F>/dev/null`).
 */

/**
 * bash's builtins (`enable -a`, bash 5.2) in two parts. The inert ones assign
 * no name and run no code (`command` and `builtin` run the program after them,
 * which is judged in their place; `cd`, `pushd` and `popd` set only names
 * `SHELL_SET_NAME` never pins). Every other builtin can, and `printf` is judged
 * by its options. A program outside both is not the shell's, and cannot change
 * the shell's names.
 */
const INERT_BUILTINS = new Set(
  ":,[,break,builtin,cd,command,continue,dirs,echo,exit,false,hash,kill,popd,pushd,pwd,return,set,shift,shopt,test,times,true,type,ulimit,umask,unalias".split(
    ",",
  ),
);
const UNSEEN_ASSIGNING_BUILTINS = new Set(
  ".,alias,bg,bind,caller,compgen,complete,compopt,declare,disown,enable,eval,exec,export,fc,fg,getopts,help,history,jobs,let,local,logout,mapfile,read,readarray,readonly,source,suspend,trap,typeset,unset,wait".split(
    ",",
  ),
);
/** Names bash assigns itself as the line runs (`read` with no name sets `REPLY`, `cd` sets `PWD`). */
const SHELL_SET_NAME =
  /^(?:REPLY|MAPFILE|OPTARG|OPTIND|COPROC|PIPESTATUS|RANDOM|SRANDOM|SECONDS|LINENO|EPOCH\w*|PWD|OLDPWD|DIRSTACK|FUNCNAME|HISTCMD|BASH\w*)$/u;
/**
 * `IFS` re-splits values, and `${!r:=x}` assigns the name `r` holds; the text
 * is read too, since a nested line may not be in the segments.
 */
const PINS_NOTHING_TEXT = /(?:^|[\s;&|(){}])(?:eval|source|\.)(?=\s)|\bIFS\b|\$\{!/u;
const PLAIN_ASSIGNMENT_TAIL =
  /^=((?:[\w./:@%+,=-]|\$[A-Za-z_]\w*(?!\w)|\$\{[A-Za-z_]\w*\})*)[ \t]*(?:$|[;\n]|&&|\|\|)/u;
const NAME_IN_VALUE = /\$(?:([A-Za-z_]\w*)|\{([A-Za-z_]\w*)\})/gu;
/** How many names one value may be built from; more leaves the name unpinned. */
const MAX_NAMES_IN_VALUE = 8;
const SEQUENTIAL_TEXT = /^[^&|(){}`'"\\<>#]*$/u;
const COMPOUND_KEYWORD =
  /(?:^|[\s;])(?:if|then|else|elif|fi|do|done|while|until|for|select|case|esac|function|coproc)(?=[\s;]|$)/u;
/** A redirection or separator inside a word, which bash cuts at and the lexer keeps. */
const CUT_IN_WORD = /[<>&|;()]/u;
/**
 * A glob pattern whose expansion can never start with `-` (and therefore can
 * never supply a flag to `rm`): its first character is a fixed literal `/`,
 * `.`, ASCII letter, digit or `_`. Patterns starting with `-`, a glob
 * character (`*`, `?`, `[`), an extglob prefix (`!`, `+`, `@`), or anything
 * else stay uncertified so `rm -f *`, `rm -f -*`, `rm -f -[r]f` and
 * `rm -f !(foo)*` stay held.
 */
const NON_FLAG_GLOB_START = /^[/.A-Za-z0-9_]/u;
/** Characters allowed in an unquoted word whose only expansion is `$$`. */
const SAFE_PID_WORD_LITERAL = /^[/.A-Za-z0-9_][\w./:@%+,=-]*$/u;
/** A brace list and what follows it, with no quote, expansion or glob in it. */
const PLAIN_BRACE_TAIL = /^\{[\w./:@%+,={}-]*$/u;
/** Words that can declare a name reference, or run text that does (`trap`, `mapfile -C`, `jobs -x`). */
const MAY_DECLARE_REFERENCE =
  /(?:^|[\s;&|(){}])(?:\.|alias|bind|compgen|complete|declare|enable|eval|fc|function|jobs|local|mapfile|readarray|source|trap|typeset)(?=[\s;&|)]|$)/u;
/** Opens a here-document whose body the shell passes on as it is (`<<'EOF'`, `<<"EOF"`, `<<\EOF`); no here-string. */
const QUOTED_HEREDOC_OPENER = /(?<!<)<<-?[ \t]*(?:'[^'\n]*'|"[^"\n]*"|\\\w+)/gu;
/** One double-quoted name and nothing else. */
const ONE_QUOTED_NAME = /^"\$(?:[A-Za-z_]\w*|\{[A-Za-z_]\w*\})"$/u;

/**
 * Whether `word` is a single closed double-quoted word whose first character
 * is a literal other than `-` and whose expansions cannot word-split or run
 * command substitutions (e.g. `"/tmp/x-$T.sh"`, `"/tmp/x-$$.sh"`). Standing
 * decisions (`"$HOME/x"`, `"$T"`, `"$VAR"`, `$(...)`) stay rejected because
 * their first character is `$` or they contain a substitution.
 */
function isSafeQuotedNonFlagWord(word: string): boolean {
  if (!word.startsWith('"') || word.length < 3) {
    return false;
  }
  const first = word[1] ?? "";
  if (/^[-$`\\"\r\n]/u.test(first)) {
    return false;
  }
  let index = 1;
  while (index < word.length) {
    const ch = word[index];
    if (ch === '"') {
      return index === word.length - 1;
    }
    if (ch === "\\") {
      index += 2;
      continue;
    }
    if (ch === "`") {
      return false;
    }
    if (ch === "$") {
      const next = word[index + 1];
      if (next === "(" || next === "@") {
        return false;
      }
      if (next === "{") {
        const end = scanBalanced(word, index + 1, "{", "}");
        if (word[end] !== "}") {
          return false;
        }
        const inner = word.slice(index + 2, end);
        // Reject `@` (splits even in quotes: `"${@}"`, `"${arr[@]}"`),
        // substitutions, subscripts, indirects, assignments, and nested quotes/escapes.
        if (/[@[`!=\\"]|\$\(/u.test(inner)) {
          return false;
        }
        index = end + 1;
        continue;
      }
    }
    index += 1;
  }
  return false;
}

/**
 * Whether `word` is an unquoted word whose only expansion is `$$` (always
 * ASCII digits) and whose first character is a literal other than `-`
 * (e.g. `/tmp/boh-$$.sh`). Only an `IFS` with digits in it can split such a
 * word, and only inside the digits, so a piece can start with `-` only where a
 * `-` follows the `$$` (`/tmp/$$-r`). That shape also needs a line that pins
 * names and sets no `IFS`; any other is a filename whatever else the line runs.
 */
function isSafePidWord(command: string, word: string, pins: boolean): boolean {
  return (
    word.includes("$$") &&
    NON_FLAG_GLOB_START.test(word) &&
    SAFE_PID_WORD_LITERAL.test(word.replace(/\$\$/gu, "")) &&
    (!word.includes("$$-") || (pins && !/\bIFS\b/u.test(command)))
  );
}

/**
 * Whether `word` is a home-relative path (`~/...`) whose tail after `~`
 * resolves to a single literal path under `variable` (e.g.
 * `~/run-logs/hold-check.marker`, `~/"my file.txt"`, or `~/run-logs/$ID` when
 * `ID` is pinned). Tilde expansion does not word-split or glob and the leading
 * `/` after `~` keeps the word from becoming an `rm` option. Bare `~`,
 * `~user/...`, globs, `$$`, brace lists, and unpinned expansions stay rejected.
 */
function isSafeHomeRelativePath(word: string, variable: (name: string) => string | undefined | null): boolean {
  if (!word.startsWith("~/")) {
    return false;
  }
  return resolveShellWord(word.slice(1), { variable }).kind === "literal";
}

/**
 * Whether `word` is a brace list behind a fixed path (`/tmp/{a,b}.txt`,
 * `$D/{a,b}` with `D` pinned). Every word it makes starts with that path, so
 * none is a flag. The path must end in `/`: bash expands braces before names,
 * so `$D{a,b}` is `$Da $Db`.
 */
function isSafeBraceList(word: string, variable: (name: string) => string | undefined | null): boolean {
  const open = word.indexOf("{");
  if (open < 1 || word[open - 1] !== "/" || !PLAIN_BRACE_TAIL.test(word.slice(open))) {
    return false;
  }
  const path = resolveShellWord(word.slice(0, open), { variable });
  return path.kind === "literal" && NON_FLAG_GLOB_START.test(path.value);
}

/**
 * Whether `"$f"` is always one word on this line. It is several only when `f`
 * is a reference to `a[@]` (`declare -n f='a[@]'`), so a line that declares, or
 * runs text or a built program that could, does not count. Nor does one with an
 * unquoted here-document or a here-string: the shell fills in `$f` before
 * another shell may read the text as code, so its value can end the quotes. A
 * quoted here-document (`<<'EOF'`) is passed on as it is.
 */
export function quotedNamesAreOneWord(
  command: string,
  commands: readonly { argv: readonly string[]; programDynamic?: boolean }[],
): boolean {
  return (
    !command.replace(QUOTED_HEREDOC_OPENER, " ").includes("<<") &&
    !MAY_DECLARE_REFERENCE.test(blankQuotedHeredocBodies(command).replace(/\\\r?\n|['"\\]/gu, "")) &&
    !commands.some(
      ({ argv, programDynamic }) =>
        programDynamic === true || programPlaces(argv).some((place) => isDynamicProgramWord(argv[place] ?? "")),
    )
  );
}

/**
 * Whether the simple command is exactly `rm "$f"`, past a leading `do` or
 * `then`: where `"$f"` is one word, it is never both a flag and something to
 * delete. A launcher can add words (`xargs rm "$f"`) or split this one again
 * (`ssh h rm "$f"`), so neither counts. `rm -f "$f"` still asks (operator
 * decision, 2026-10-30).
 */
export function removesOneQuotedName(words: readonly string[], place: number): boolean {
  return (
    words.length === place + 2 &&
    words.slice(0, place).every((word) => COMPOUND_KEYWORDS.has(word)) &&
    ONE_QUOTED_NAME.test(words[place + 1] ?? "")
  );
}

function bare(word: string): string {
  return word.replace(/['"\\]/gu, "");
}

function argvOf(segment: ExecCommandSegment): readonly string[] {
  return segment.resolution?.effectiveArgv ?? segment.argv;
}

/**
 * Whether one simple command could change a name without the name appearing:
 * a builtin that assigns or runs code, or a program word built at run time.
 * `argv` is a parsed argv or lexed words, quotes and all.
 */
function mayAssignUnseen(argv: readonly string[], programDynamic?: boolean): boolean {
  // The parse keeps the `{` that opens a group in front of the program, so
  // every check reads past it (reviews five and six), and a lexed command
  // keeps its redirections, wherever they sit.
  const kept = wordsWithoutRedirects(argv).map((index) => argv[index] ?? "");
  let start = 0;
  while (start < kept.length && COMPOUND_KEYWORDS.has(kept[start] ?? "")) {
    start += 1;
  }
  const words = kept.slice(start).map((word) => bare(word));
  // A function body runs wherever the function is called (`function g { read -aT; }; g`).
  if (words[0] === "function" || segmentHasDynamicProgramWord(words, programDynamic)) {
    return true;
  }
  // A lookup (`command -v x`, `type x`) has no program past its first word.
  const at = effectiveProgramIndex(words);
  return [words[0], at < 0 ? undefined : words[at]].some((word) => {
    const name = programNameOf(word ?? "");
    if (INERT_BUILTINS.has(name)) {
      return false;
    }
    // `printf` assigns only with `-v`, the one option it takes before the
    // format, which an expansion can spell too (`o=-vT; printf $o`).
    if (name === "printf") {
      return /^-|[$`]/u.test(words[(at < 0 ? 0 : at) + 1] ?? "");
    }
    return UNSEEN_ASSIGNING_BUILTINS.has(name);
  });
}

/**
 * Where the line names `name` other than to read it (`$NAME`, `${NAME`): as a
 * word of its own or after `=`. A name joined to an option (`read -aT`) is
 * left to `mayAssignUnseen`, since only a builtin can assign that way, so
 * `tar -cf` is no mention of `f`.
 */
function nameMentions(command: string, name: string): number[] {
  return [...command.matchAll(new RegExp(`(?<![\\w\${-])${name}(?!\\w)`, "gu"))].map((match) => match.index ?? -1);
}

/**
 * `mentionText` is `command` with its quoted here-document bodies blanked
 * (`blankQuotedHeredocBodies`), same length: a name in such a body is data,
 * not a mention. Everything else is read from `command` itself.
 */
function pinnedValue(
  command: string,
  mentionText: string,
  rmStart: number,
  name: string,
  inValue = false,
): string | null {
  const mentions = nameMentions(mentionText, name);
  if (SHELL_SET_NAME.test(name) || mentions.length !== 1 || new RegExp(`\\$\\{${name}(?:\\[|:?=)`, "u").test(command)) {
    return null;
  }
  const at = mentions[0] ?? -1;
  const before = command.slice(0, at);
  const tail = PLAIN_ASSIGNMENT_TAIL.exec(command.slice(at + name.length));
  if (
    !tail ||
    at > rmStart ||
    !SEQUENTIAL_TEXT.test(before) ||
    COMPOUND_KEYWORD.test(before) ||
    !/(?:^|[;\n])[ \t]*$/u.test(before)
  ) {
    return null;
  }
  const value = tail[1] ?? "";
  if (!value.includes("$")) {
    return value;
  }
  // A value built from other names is known only when each is pinned before it,
  // to a value with no expansion: one level, so no chain of names can grow.
  if (inValue || [...value.matchAll(NAME_IN_VALUE)].length > MAX_NAMES_IN_VALUE) {
    return null;
  }
  let known = true;
  const filled = value.replace(NAME_IN_VALUE, (_whole, plain?: string, braced?: string) => {
    const inner = pinnedValue(command, mentionText, at - 1, plain ?? braced ?? "", true);
    known &&= inner !== null;
    return inner ?? "";
  });
  return known ? filled : null;
}

/**
 * Whether a line can pin a name at all: it holds no `eval`, `source`, `.` or
 * `IFS`, and none of its simple commands could set a name unseen. `commands`
 * are the parsed segments, or the lexed simple commands of a line the parse
 * refused. The text is read without its quoted here-document bodies, which are
 * data (a sentence ending `printed).` in one is no `.` command).
 */
export function linePinsNames(
  command: string,
  commands: readonly { argv: readonly string[]; programDynamic?: boolean }[],
): boolean {
  return (
    !PINS_NOTHING_TEXT.test(blankQuotedHeredocBodies(command)) &&
    !commands.some((entry) => mayAssignUnseen(entry.argv, entry.programDynamic))
  );
}

/**
 * Whether `rm` with these words after it, as written, is a plain delete once
 * the names the line pins are filled in: each word resolves to one known word,
 * and together they are not recursive and forced. `rmStart` is where the rm's
 * simple command starts in `command`, or any earlier place; with `pins` false
 * or `rmStart` below 0, any expansion leaves the delete to be confirmed.
 */
export function plainDelete(command: string, rmStart: number, args: readonly string[], pins: boolean): boolean {
  const argv = ["rm"];
  let afterDoubleDash = false;
  let mentionText: string | undefined;
  const variable = (name: string) =>
    pins && rmStart >= 0
      ? pinnedValue(command, (mentionText ??= blankQuotedHeredocBodies(command)), rmStart, name)
      : null;
  for (let index = 0; index < args.length; index += 1) {
    const word = args[index] ?? "";
    if (BARE_REDIRECT.test(word)) {
      index += 1;
      continue;
    }
    if (ATTACHED_REDIRECT.test(word)) {
      continue;
    }
    if (CUT_IN_WORD.test(word.replace(/'[^']*'|"(?:[^"\\]|\\.)*"|\\./gsu, ""))) {
      return false;
    }
    // After a literal `--`, rm takes every word as an operand, whatever it
    // expands to (`rm -r -- "$g"`, `rm -- $X`): none can add a flag.
    if (afterDoubleDash) {
      continue;
    }
    const resolved = resolveShellWord(word, { variable });
    if (resolved.kind === "literal") {
      argv.push(resolved.value);
      if (resolved.value === "--") {
        afterDoubleDash = true;
      }
    } else if (
      (resolved.kind === "glob" && NON_FLAG_GLOB_START.test(resolved.pattern)) ||
      isSafeQuotedNonFlagWord(word) ||
      isSafePidWord(command, word, pins) ||
      isSafeHomeRelativePath(word, variable) ||
      isSafeBraceList(word, variable)
    ) {
      // Every match of this pattern (or any glob after `--`), a quoted / `$$`
      // word starting with a literal non-`-` that cannot split, a literal
      // `~/...` home-relative path, or a brace list behind a fixed path, is a
      // filename, never a flag.
      continue;
    } else if (resolved.kind !== "none") {
      return false;
    }
  }
  return !isRecursiveForceDelete(argv);
}

/**
 * `plainDelete` for a parsed segment that runs `rm`, wherever in its words:
 * every word named `rm` must start a plain delete, as in the loose scan. A
 * launcher's option value can be named `rm` too (`env -u rm -- rm -f "$X"`),
 * and its `--` is not rm's.
 */
export function pinnedToPlainDelete(
  command: string,
  segments: readonly ExecCommandSegment[],
  segment: ExecCommandSegment,
): boolean {
  const rmStart = command.indexOf(segment.raw);
  const words = lexShellWords(segment.raw)[0] ?? [];
  const places = words.flatMap((word, index) => (programNameOf(bare(word)) === "rm" ? [index] : []));
  if (rmStart < 0 || places.length === 0) {
    return false;
  }
  const commands = segments.map((entry) => ({ argv: argvOf(entry), programDynamic: entry.programDynamic }));
  const pins = linePinsNames(command, commands);
  const oneWord = quotedNamesAreOneWord(command, commands);
  return places.every(
    (place) =>
      (oneWord && removesOneQuotedName(words, place)) || plainDelete(command, rmStart, words.slice(place + 1), pins),
  );
}
