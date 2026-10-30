import {
  effectiveProgramIndex,
  isRecursiveForceDelete,
  programNameOf,
  segmentHasDynamicProgramWord,
} from "../../canon/exec-permission-modes.js";
import { isLookupBuiltinSegment, type ExecCommandSegment } from "../../infra/exec-approvals-analysis.js";
import { COMPOUND_KEYWORDS } from "./loose-delete-scan.js";
import { lexShellWords } from "./shell-lex.js";
import { resolveShellWord } from "./shell-words.js";

/**
 * Whether a parsed `rm` whose arguments come from expansions is a plain delete
 * all the same, because the line pins each of them (mai, 2026-10-30:
 * `TMPF=/tmp/x.jpg` ... `rm -f "$TMPF"` was asked about as a recursive forced
 * delete). Anything less than certain leaves the delete to be confirmed.
 *
 * A name is pinned only when its one mention on the line is a plain
 * `NAME=value` statement (no quote, expansion, glob or tilde in the value)
 * that runs in this shell before the `rm`: the text before it holds only
 * simple commands separated by `;` or newlines, with no `&&`, `||`, pipe,
 * background, group, subshell, substitution, quote, redirection, comment or
 * compound keyword that could skip it, hide it or run it in another shell.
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

export const ATTACHED_REDIRECT = /^\d*(?:>>?|<<?<?|>\||&>>?|>&|<&)./u;
export const BARE_REDIRECT = /^\d*(?:>>?|<<?<?|>\||&>>?|>&|<&)$/u;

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
/** `IFS` re-splits values; the text is read too, since a nested line may not be in the segments. */
const PINS_NOTHING_TEXT = /(?:^|[\s;&|(){}])(?:eval|source|\.)(?=\s)|\bIFS\b/u;
const PLAIN_ASSIGNMENT_TAIL = /^=([\w./:@%+,=-]*)[ \t]*(?:$|[;\n]|&&|\|\|)/u;
const SEQUENTIAL_TEXT = /^[^&|(){}`'"\\<>#]*$/u;
const COMPOUND_KEYWORD =
  /(?:^|[\s;])(?:if|then|else|elif|fi|do|done|while|until|for|select|case|esac|function|coproc)(?=[\s;]|$)/u;
/** A redirection or separator inside a word, which bash cuts at and the lexer keeps. */
const CUT_IN_WORD = /[<>&|;()]/u;

function bare(word: string): string {
  return word.replace(/['"\\]/gu, "");
}

function argvOf(segment: ExecCommandSegment): readonly string[] {
  return segment.resolution?.effectiveArgv ?? segment.argv;
}

/** Whether a segment could change a name without the name appearing: a builtin that assigns or runs code. */
function mayAssignUnseen(segment: ExecCommandSegment): boolean {
  const argv = argvOf(segment);
  // The parse keeps the `{` that opens a group in front of the program, so
  // every check reads past it (reviews five and six).
  let start = 0;
  while (start < argv.length && COMPOUND_KEYWORDS.has(argv[start] ?? "")) {
    start += 1;
  }
  const words = argv.slice(start);
  if (segmentHasDynamicProgramWord(words, segment.programDynamic)) {
    return true;
  }
  if (isLookupBuiltinSegment(segment)) {
    return false;
  }
  const at = effectiveProgramIndex(words);
  return [words[0], at < 0 ? undefined : words[at]].some((word) => {
    const name = programNameOf(word ?? "");
    if (INERT_BUILTINS.has(name)) {
      return false;
    }
    // `printf` assigns only with `-v`, the one option it takes before the format.
    if (name === "printf") {
      return (words[(at < 0 ? 0 : at) + 1] ?? "").startsWith("-");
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

function pinnedValue(command: string, rmStart: number, name: string): string | null {
  const mentions = nameMentions(command, name);
  if (
    SHELL_SET_NAME.test(name) ||
    mentions.length !== 1 ||
    new RegExp(`\\$\\{${name}(?:\\[[^\\]]*\\])?:?=`, "u").test(command)
  ) {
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
  return tail[1] ?? "";
}

export function pinnedToPlainDelete(
  command: string,
  segments: readonly ExecCommandSegment[],
  segment: ExecCommandSegment,
): boolean {
  const rmStart = command.indexOf(segment.raw);
  const words = lexShellWords(segment.raw)[0] ?? [];
  const program = words.findIndex((word) => programNameOf(bare(word)) === "rm");
  if (PINS_NOTHING_TEXT.test(command) || segments.some(mayAssignUnseen) || rmStart < 0 || program < 0) {
    return false;
  }
  const argv = ["rm"];
  for (let index = program + 1; index < words.length; index += 1) {
    const word = words[index] ?? "";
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
    const resolved = resolveShellWord(word, { variable: (name) => pinnedValue(command, rmStart, name) });
    if (resolved.kind === "literal") {
      argv.push(resolved.value);
    } else if (resolved.kind !== "none") {
      return false;
    }
  }
  return !isRecursiveForceDelete(argv);
}
