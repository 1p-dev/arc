import { splitShellArgs } from "../utils/shell-argv.js";
import { isEnvAssignment } from "./dispatch-wrapper-resolution.js";
import { resolveCommandResolutionFromArgv, type CommandResolution } from "./exec-command-resolution.js";
import { parseShellCommand, type ShellSimpleCommand } from "./exec-shell-parser.js";
import { isExecAffectingEnvVarName } from "./host-env-security.js";
export { DEFAULT_SAFE_BINS } from "./exec-safe-bin-policy.js";

export {
  allowAlwaysEntryPattern,
  matchAllowlist,
  matchBlockedProgram,
  parseExecArgvToken,
  resolveAllowlistCandidatePath,
  resolveApprovalAuditCandidatePath,
  resolveCommandResolution,
  resolveCommandResolutionFromArgv,
  resolveExecutionTargetCandidatePath,
  resolveExecutionTargetResolution,
  resolvePolicyAllowlistCandidatePath,
  resolvePolicyTargetCandidatePath,
  resolvePolicyTargetResolution,
  type CommandResolution,
  type ExecutableResolution,
  type ExecArgvToken,
} from "./exec-command-resolution.js";

/** A redirection to or from a named file, lifted out of the words (`> out.txt`, `2>>err.log`, `< in.txt`). */
export type ExecFileRedirect = { spelled: string; writes: boolean };

export type ExecCommandSegment = {
  raw: string;
  argv: string[];
  resolution: CommandResolution | null;
  /**
   * Redirections that write no file, lifted out of the words (`2>&1`,
   * `>/dev/null`), in the order written. A rebuilt command puts them back.
   */
  redirects?: string[];
  /** Redirections that open a named file, lifted out of the words. */
  fileRedirects?: ExecFileRedirect[];
  /** It reads a here-document or here-string (`<<EOF`, `<<<word`). */
  heredoc?: boolean;
  /** Inside a `$(...)` or backquotes, or inside a loop or conditional; absent at the top of the line. */
  nested?: "substitution" | "compound";
  /** The program word came from an expansion or brace, so what runs is not known here. */
  programDynamic?: boolean;
  /** An argument word came from an expansion or an unquoted glob/brace, so it could form a flag. */
  argDynamic?: boolean;
};

/**
 * `cd`, `pushd` and `popd` run no program: they move the shell's own working
 * directory. A line that starts `cd dir && ...` is judged by the programs after
 * it, and a rebuilt command keeps the builtin by name, since a `cd` found on
 * PATH would move nothing.
 */
const DIRECTORY_BUILTINS = new Set(["cd", "pushd", "popd"]);

export function isDirectoryBuiltinSegment(segment: ExecCommandSegment): boolean {
  if ((segment.resolution?.envAssignments?.length ?? 0) > 0) {
    return false;
  }
  return DIRECTORY_BUILTINS.has(segment.argv[0] ?? "");
}

/**
 * `command -v X`, `command -V X` and `type X` only say what a name is, the
 * way `which` does: they run nothing (mai, 2026-09-28: `command -v gws; gws
 * --version` asked about `command`). `command X` without `-v` or `-V` runs X,
 * so it is not one of these.
 */
export function isLookupBuiltinSegment(segment: ExecCommandSegment): boolean {
  if ((segment.resolution?.envAssignments?.length ?? 0) > 0) {
    return false;
  }
  const [program, first] = segment.argv;
  if (program === "type") {
    return true;
  }
  return program === "command" && /^-[pvV]*[vV][pvV]*$/u.test(first ?? "");
}

/**
 * A builtin a rebuilt line keeps by name: `cd` and its kin, or a lookup like
 * `command -v`. The gate's wider question, whether a segment runs a program
 * at all, is `judgeShellStateSegment`.
 */
export function isShellOnlyBuiltinSegment(segment: ExecCommandSegment): boolean {
  return isDirectoryBuiltinSegment(segment) || isLookupBuiltinSegment(segment);
}

/**
 * `X=1` or `A=1 B=2` with no program after: it sets shell variables and runs
 * nothing (a `$(...)` in a value is a segment of its own).
 */
export function isAssignmentOnlySegment(segment: ExecCommandSegment): boolean {
  return segment.resolution === null && segment.argv.length > 0 && segment.argv.every(isEnvAssignment);
}

/** Builtins that do nothing but steer the shell itself: they run no program, whatever their arguments. */
const NO_PROGRAM_BUILTINS = new Set(["true", "false", ":", "break", "continue"]);

/**
 * Shell variables bash evaluates as arithmetic when they are assigned, so a
 * value that hides `a[$(cmd)]` runs the command on assignment (checked against
 * `bash -c 'declare -p'`: the writable `-i` names; `BASHPID` and the readonly
 * `EUID`/`UID`/`PPID` do not evaluate). An assignment to one is safe only when
 * the value is an integer literal.
 */
const ASSIGNMENT_EVALUATES = new Set(["RANDOM", "SRANDOM", "OPTIND", "HISTCMD"]);

const INTEGER_VALUE = /^[+-]?\d+$/u;

/** Whether `name` names an integer variable bash evaluates on assignment (`ASSIGNMENT_EVALUATES`). */
export function assignmentEvaluatesArithmetic(name: string): boolean {
  return ASSIGNMENT_EVALUATES.has(name);
}

/**
 * An assignment `NAME=value` that changes what later programs run
 * (`isExecAffectingEnvVarName`) or evaluates arithmetic on assignment
 * (`ASSIGNMENT_EVALUATES`). `value` is undefined when it is set at runtime
 * (`read`, `getopts`, a loop variable), which no integer literal can make safe.
 */
function dangerousAssignment(name: string, value: string | undefined): boolean {
  if (isExecAffectingEnvVarName(name)) {
    return true;
  }
  return ASSIGNMENT_EVALUATES.has(name) && (value === undefined || !INTEGER_VALUE.test(value));
}

/** A `NAME=value` word (or a bare name) is a safe assignment target. */
function assignmentWordSafe(word: string): boolean {
  const eq = word.indexOf("=");
  return eq < 0 ? !dangerousAssignment(word, undefined) : !dangerousAssignment(word.slice(0, eq), word.slice(eq + 1));
}

/**
 * Programs whose verdict depends on their argument words: a flag decides
 * whether they run code (`[`/`test` `-v`, `printf -v`, `find -exec`) or stay
 * everyday (`pandoc`, `exiftool`, `mutool`, `soffice`, `libreoffice`). A word
 * from an expansion or an unquoted glob/brace could be any of those flags and
 * the literal-word checks cannot see it, so such a command is unreadable.
 */
const ARGUMENT_DEPENDENT = new Set([
  "[",
  "test",
  "printf",
  "find",
  "pandoc",
  "exiftool",
  "mutool",
  "soffice",
  "libreoffice",
]);

/**
 * POSIX special builtins among those read here: an assignment in front of one
 * stays set in the shell afterwards (dash, and bash in POSIX mode), so
 * `PATH=/tmp/x :` changes what later parts run. In front of `true`, `false`
 * or `read` it lasts for that builtin alone.
 */
const SPECIAL_BUILTINS = new Set([":", "break", "continue"]);

/**
 * Builtins that set, export or clear shell variables. Each argument is an
 * assignment (`NAME=value`) or a bare name; any other form (`export -f`,
 * `declare -i`, `local "$name"=1`) is not read (`unreadableDeclaration`).
 */
const DECLARATION_BUILTINS = new Set(["export", "local", "declare", "readonly", "unset"]);

const SHELL_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/u;

/** `read`'s options that take a value, in the word or the next one (`-p prompt`, `-d:`). */
const READ_OPTIONS_WITH_VALUE = "padnNtui";
/** `read`'s options that stand alone (`-r`, `-rs`). */
const READ_FLAGS = "rse";

/** The names `read` with its usual options assigns (`read -r -p "Name: " a b`), or null for any other form. */
function readAssignedNames(args: readonly string[]): string[] | null {
  const names: string[] = [];
  let index = 0;
  while (index < args.length) {
    const word = args[index] ?? "";
    index += 1;
    if (word === "--") {
      break;
    }
    if (!word.startsWith("-") || word === "-") {
      index -= 1;
      break;
    }
    for (let at = 1; at < word.length; at += 1) {
      const option = word[at] ?? "";
      if (READ_FLAGS.includes(option)) {
        continue;
      }
      if (!READ_OPTIONS_WITH_VALUE.includes(option)) {
        return null;
      }
      const attached = word.slice(at + 1);
      const value = attached || args[index];
      if (value === undefined) {
        return null;
      }
      if (!attached) {
        index += 1;
      }
      if (option === "a") {
        names.push(value);
      }
      break;
    }
  }
  names.push(...args.slice(index));
  return names.every((name) => SHELL_NAME.test(name)) ? names : null;
}

/**
 * A segment that runs no program of its own: a builtin that only moves or
 * steers the shell (`cd`, `true`, `:`, `break`), looks a name up (`command -v`,
 * `type`), reads a line into variables (`read -r line`), or sets variables
 * (`X=1`, `export X=1`, `unset X`).
 *
 * `null` when the segment is a program to judge; `true` when it runs nothing;
 * `false` when it sets a variable that changes what later programs run
 * (`export PATH=...`, `read LD_PRELOAD`, as `isExecAffectingEnvVarName` names
 * them), which asks, with no program to name or keep. It decides on its own
 * whether a leading assignment matters, ahead of the resolution's
 * `policyBlocked`, which reads every such prefix as one set for a program.
 */
export function judgeShellStateSegment(segment: ExecCommandSegment): boolean | null {
  if (isDirectoryBuiltinSegment(segment) || isLookupBuiltinSegment(segment)) {
    return true;
  }
  if (isAssignmentOnlySegment(segment)) {
    return segment.argv.every(assignmentWordSafe);
  }
  // Leading assignments (`IFS= read -r line`) set the builtin's own
  // environment, and run nothing; see `SPECIAL_BUILTINS` for the ones that stay.
  const prefix = segment.resolution?.envAssignments ?? [];
  const [builtin = "", ...args] = segment.argv.slice(prefix.length);
  const prefixStays = SPECIAL_BUILTINS.has(builtin);
  const prefixSafe = !prefixStays || prefix.every(assignmentWordSafe);
  if (NO_PROGRAM_BUILTINS.has(builtin)) {
    return prefixSafe;
  }
  if (builtin === "read") {
    const names = readAssignedNames(args);
    return names === null ? null : names.every((name) => !dangerousAssignment(name, undefined));
  }
  if (DECLARATION_BUILTINS.has(builtin) && prefix.length === 0 && unreadableDeclaration(segment) === null) {
    // A bare name exports, declares or clears what is already there: it sets nothing new.
    return args.every((word) => !isEnvAssignment(word) || assignmentWordSafe(word));
  }
  return null;
}

/**
 * Why a declaration builtin cannot be read, or null when it can: every
 * argument must be a bare name or `NAME=value` (`unset` takes names only), and
 * nothing may be assigned in front of it.
 */
export function unreadableDeclaration(segment: ExecCommandSegment): string | null {
  const assignments = segment.resolution?.envAssignments?.length ?? 0;
  const [builtin = "", ...args] = segment.argv.slice(assignments);
  if (!DECLARATION_BUILTINS.has(builtin)) {
    return null;
  }
  if (assignments > 0) {
    return `an assignment before ${builtin}`;
  }
  const readable = args.every((word) => SHELL_NAME.test(word) || (builtin !== "unset" && isEnvAssignment(word)));
  return readable ? null : `unsupported ${builtin} form`;
}

/** `/usr/bin/[` -> `[`: the program's name, matched without importing the canon here. */
function builtinName(token: string): string {
  const base = token.split(/[\\/]/u).pop() ?? token;
  const lower = base.toLowerCase();
  return lower.endsWith(".exe") ? lower.slice(0, -4) : lower;
}

/** The arithmetic-test flags on `[` and `test`; unlike `[[`, the test builtin does not evaluate them. */
const TEST_PROGRAMS = new Set(["[", "test"]);

/**
 * Why a builtin runs a command the parse cannot see, or null. These evaluate
 * an argument as a variable name (whose value may hold `a[$(cmd)]`), so a
 * subscript or the `-v` test runs a hidden command:
 *
 * - `[ -v name ]` / `test -v name`: `-v` evaluates the name's subscript.
 * - `let`: it evaluates its arguments as arithmetic.
 * - `printf -v name`: a `name` with a subscript, or an integer variable, is evaluated.
 * - `mapfile -C cmd` / `readarray -C cmd`: the callback runs.
 * - a program from `ARGUMENT_DEPENDENT` with a word from an expansion, an
 *   unquoted glob or a brace: the word could be the deciding flag, unseen.
 *
 * `[[ ... ]]` is handled in the parser, which knows it from `[`.
 */
export function unreadableBuiltinForm(segment: ExecCommandSegment): string | null {
  const assignments = segment.resolution?.envAssignments?.length ?? 0;
  const [rawProgram = "", ...args] = segment.argv.slice(assignments);
  const program = builtinName(rawProgram);
  if (TEST_PROGRAMS.has(program) && args.includes("-v")) {
    return "unsupported test -v";
  }
  if (program === "let") {
    return "let evaluates arithmetic";
  }
  if (program === "printf") {
    const flag = args.findIndex((word) => word === "-v" || word.startsWith("-v"));
    const target = flag < 0 ? undefined : args[flag] === "-v" ? args[flag + 1] : args[flag].slice(2);
    if (target !== undefined && (target.includes("[") || assignmentEvaluatesArithmetic(target))) {
      return "printf -v into a subscript or integer variable";
    }
  }
  if (
    (program === "mapfile" || program === "readarray") &&
    args.some((word) => word === "-C" || word.startsWith("-C"))
  ) {
    return "mapfile -C runs a callback";
  }
  // A word from an expansion or an unquoted glob/brace could be the flag whose
  // presence the everyday and `-v` rules turn on, so it cannot be judged here.
  if (segment.argDynamic === true && ARGUMENT_DEPENDENT.has(program)) {
    return `a dynamic argument to ${program}`;
  }
  return null;
}

/** Whether the segment writes a named file through a redirection (`> out.txt`, `2>>err.log`). */
export function writesFileByRedirect(segment: ExecCommandSegment): boolean {
  return segment.fileRedirects?.some((redirect) => redirect.writes) === true;
}

/**
 * A redirection that writes no file, at the start of `text`: a descriptor
 * duplicated or closed (`>&2`, `<&-`), or output thrown away (`>/dev/null`,
 * `&>>/dev/null`). Returned without inner spaces, or null.
 */
function harmlessRedirectAt(text: string): { spelled: string; length: number } | null {
  const match = /^(?:[<>]&(?:\d+|-)|&?>>?[ \t]*\/dev\/null)(?=$|[\s|])/u.exec(text);
  return match ? { spelled: match[0].replace(/[ \t]+/gu, ""), length: match[0].length } : null;
}

export type ExecCommandAnalysis = {
  ok: boolean;
  reason?: string;
  segments: ExecCommandSegment[];
  chains?: ExecCommandSegment[][]; // Segments grouped by chain operator (&&, ||, ;)
};

export type ShellChainOperator = "&&" | "||" | ";";

export type ShellChainPart = {
  part: string;
  opToNext: ShellChainOperator | null;
};

const DISALLOWED_PIPELINE_TOKENS = new Set([">", "<", "`", "\n", "\r", "(", ")"]);
const DOUBLE_QUOTE_ESCAPES = new Set(["\\", '"', "$", "`"]);
const WINDOWS_UNSUPPORTED_TOKENS = new Set(["&", "|", "<", ">", "^", "(", ")", "%", "!", "\n", "\r"]);

function isDoubleQuoteEscape(next: string | undefined): next is string {
  return Boolean(next && DOUBLE_QUOTE_ESCAPES.has(next));
}

function isEscapedLineContinuation(next: string | undefined): next is string {
  return next === "\n" || next === "\r";
}

function isShellCommentStart(source: string, index: number): boolean {
  if (source[index] !== "#") {
    return false;
  }
  if (index === 0) {
    return true;
  }
  const prev = source[index - 1];
  return Boolean(prev && /\s/.test(prev));
}

/**
 * The word after `<<` or `<<-`, read as the shell reads it: the terminator is
 * the word with its quotes removed, and the body is literal when any part of
 * the word was quoted. Reading only a leading quoted run (`'EO'F` as `EO`)
 * would end the body where the shell does not, and let the analysis treat
 * commands the shell runs as body text.
 */
function readHeredocDelimiter(
  source: string,
  start: number,
): { delimiter: string; end: number; quoted: boolean } | null {
  let i = start;
  while (i < source.length && (source[i] === " " || source[i] === "\t")) {
    i += 1;
  }
  let delimiter = "";
  let quoted = false;
  while (i < source.length) {
    const ch = source[i] ?? "";
    if (ch === "'") {
      const close = source.indexOf("'", i + 1);
      if (close === -1 || /[\r\n]/u.test(source.slice(i + 1, close))) {
        return null;
      }
      delimiter += source.slice(i + 1, close);
      quoted = true;
      i = close + 1;
      continue;
    }
    if (ch === '"') {
      quoted = true;
      i += 1;
      let closed = false;
      while (i < source.length) {
        const inner = source[i] ?? "";
        if (inner === "\n" || inner === "\r") {
          return null;
        }
        if (inner === "\\" && '"\\$`'.includes(source[i + 1] ?? "\n")) {
          delimiter += source[i + 1];
          i += 2;
          continue;
        }
        i += 1;
        if (inner === '"') {
          closed = true;
          break;
        }
        delimiter += inner;
      }
      if (!closed) {
        return null;
      }
      continue;
    }
    if (ch === "\\") {
      const escapedChar = source[i + 1];
      if (escapedChar === undefined || escapedChar === "\n" || escapedChar === "\r") {
        return null;
      }
      delimiter += escapedChar;
      quoted = true;
      i += 2;
      continue;
    }
    if (/\s/u.test(ch) || "|&;<>()".includes(ch)) {
      break;
    }
    delimiter += ch;
    i += 1;
  }
  return delimiter || quoted ? { delimiter, end: i, quoted } : null;
}

/** Where a comment that starts at `start` ends: the line break after it, or the end. */
function commentEnd(source: string, start: number): number {
  const lineBreak = source.slice(start).search(/[\r\n]/u);
  return lineBreak === -1 ? source.length : start + lineBreak;
}

/**
 * The pipeline half of the old splitter, kept for the line-rebuild helpers
 * below (`buildSafeBinsShellCommand` and its kin). The gate reads commands
 * with `parseShellCommand` (`exec-shell-parser.ts`); nothing that decides
 * whether a command runs may use this.
 */
function splitShellPipeline(command: string): {
  ok: boolean;
  reason?: string;
  segments: string[];
  redirects?: string[][];
} {
  type HeredocSpec = {
    delimiter: string;
    stripTabs: boolean;
    quoted: boolean;
  };

  const segments: string[] = [];
  const redirects: string[][] = [];
  let partRedirects: string[] = [];
  let strayRedirect = false;
  let buf = "";
  let inSingle = false;
  let inDouble = false;
  let escaped = false;
  let emptySegment = false;
  const pendingHeredocs: HeredocSpec[] = [];
  let inHeredocBody = false;
  let heredocsDone = false;
  let heredocLine = "";

  const pushPart = () => {
    const trimmed = buf.trim();
    if (trimmed) {
      segments.push(trimmed);
      redirects.push(partRedirects);
    } else if (partRedirects.length > 0) {
      strayRedirect = true;
    }
    partRedirects = [];
    buf = "";
  };

  const isEscapedInHeredocLine = (line: string, index: number): boolean => {
    let slashes = 0;
    for (let i = index - 1; i >= 0 && line[i] === "\\"; i -= 1) {
      slashes += 1;
    }
    return slashes % 2 === 1;
  };

  const hasUnquotedHeredocExpansionToken = (line: string): boolean => {
    for (let i = 0; i < line.length; i += 1) {
      const ch = line[i];
      if (ch === "`" && !isEscapedInHeredocLine(line, i)) {
        return true;
      }
      if (ch === "$" && !isEscapedInHeredocLine(line, i)) {
        const next = line[i + 1];
        if (next === "(" || next === "{") {
          return true;
        }
      }
    }
    return false;
  };

  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i];
    const next = command[i + 1];

    if (inHeredocBody) {
      if (ch === "\n" || ch === "\r") {
        const current = pendingHeredocs[0];
        if (current) {
          const line = current.stripTabs ? heredocLine.replace(/^\t+/, "") : heredocLine;
          if (line === current.delimiter) {
            pendingHeredocs.shift();
          } else if (!current.quoted && hasUnquotedHeredocExpansionToken(heredocLine)) {
            return { ok: false, reason: "command substitution in unquoted heredoc", segments: [] };
          }
        }
        heredocLine = "";
        if (pendingHeredocs.length === 0) {
          inHeredocBody = false;
          heredocsDone = true;
        }
        if (ch === "\r" && next === "\n") {
          i += 1;
        }
      } else {
        heredocLine += ch;
      }
      continue;
    }
    // After the last terminator a new line is a new command. The chain split
    // separates it; one that reaches here is not read as more words of the
    // command before the heredoc (mai, 2026-09-28: an `rm` after `EOF` became
    // arguments to `python3`).
    if (heredocsDone && !/\s/u.test(ch ?? "")) {
      return { ok: false, reason: "a command after a heredoc", segments: [] };
    }

    if (escaped) {
      buf += ch;
      escaped = false;
      emptySegment = false;
      continue;
    }
    if (!inSingle && !inDouble && ch === "\\") {
      escaped = true;
      buf += ch;
      emptySegment = false;
      continue;
    }
    if (inSingle) {
      if (ch === "'") {
        inSingle = false;
      }
      buf += ch;
      emptySegment = false;
      continue;
    }
    if (inDouble) {
      if (ch === "\\" && isEscapedLineContinuation(next)) {
        return { ok: false, reason: "unsupported shell token: newline", segments: [] };
      }
      if (ch === "\\" && isDoubleQuoteEscape(next)) {
        buf += ch;
        buf += next;
        i += 1;
        emptySegment = false;
        continue;
      }
      if (ch === "$" && next === "(") {
        return { ok: false, reason: "unsupported shell token: $()", segments: [] };
      }
      if (ch === "`") {
        return { ok: false, reason: "unsupported shell token: `", segments: [] };
      }
      if (ch === "\n" || ch === "\r") {
        return { ok: false, reason: "unsupported shell token: newline", segments: [] };
      }
      if (ch === '"') {
        inDouble = false;
      }
      buf += ch;
      emptySegment = false;
      continue;
    }
    if (ch === "'") {
      inSingle = true;
      buf += ch;
      emptySegment = false;
      continue;
    }
    if (ch === '"') {
      inDouble = true;
      buf += ch;
      emptySegment = false;
      continue;
    }
    if (isShellCommentStart(command, i)) {
      // A comment ends at the line break, and what follows it is read too.
      i = commentEnd(command, i) - 1;
      continue;
    }

    if ((ch === "\n" || ch === "\r") && pendingHeredocs.length > 0) {
      inHeredocBody = true;
      heredocLine = "";
      if (ch === "\r" && next === "\n") {
        i += 1;
      }
      continue;
    }

    if (ch === ">" || ch === "&" || (ch === "<" && next === "&")) {
      const redirect = harmlessRedirectAt(command.slice(i));
      if (redirect) {
        // A descriptor number written against it (`2>&1`) belongs to it.
        const descriptor = /(?:^|\s)(\d+)$/u.exec(buf);
        if (descriptor?.[1]) {
          buf = buf.slice(0, buf.length - descriptor[1].length);
        }
        partRedirects.push(`${descriptor?.[1] ?? ""}${redirect.spelled}`);
        i += redirect.length - 1;
        emptySegment = false;
        continue;
      }
    }
    if (ch === "|" && next === "|") {
      return { ok: false, reason: "unsupported shell token: ||", segments: [] };
    }
    if (ch === "|" && next === "&") {
      return { ok: false, reason: "unsupported shell token: |&", segments: [] };
    }
    if (ch === "|") {
      emptySegment = true;
      pushPart();
      continue;
    }
    if (ch === "&" || ch === ";") {
      return { ok: false, reason: `unsupported shell token: ${ch}`, segments: [] };
    }
    if (ch === "<" && next === "<") {
      buf += "<<";
      emptySegment = false;
      i += 1;

      let scanIndex = i + 1;
      let stripTabs = false;
      if (command[scanIndex] === "-") {
        stripTabs = true;
        buf += "-";
        scanIndex += 1;
      }

      const parsed = readHeredocDelimiter(command, scanIndex);
      if (parsed) {
        pendingHeredocs.push({ delimiter: parsed.delimiter, stripTabs, quoted: parsed.quoted });
        buf += command.slice(scanIndex, parsed.end);
        i = parsed.end - 1;
      }
      continue;
    }
    if (DISALLOWED_PIPELINE_TOKENS.has(ch)) {
      return { ok: false, reason: `unsupported shell token: ${ch}`, segments: [] };
    }
    if (ch === "$" && next === "(") {
      return { ok: false, reason: "unsupported shell token: $()", segments: [] };
    }
    buf += ch;
    emptySegment = false;
  }

  if (inHeredocBody && pendingHeredocs.length > 0) {
    const current = pendingHeredocs[0];
    const line = current.stripTabs ? heredocLine.replace(/^\t+/, "") : heredocLine;
    if (line === current.delimiter) {
      pendingHeredocs.shift();
      if (pendingHeredocs.length === 0) {
        inHeredocBody = false;
      }
    }
  }

  if (pendingHeredocs.length > 0 || inHeredocBody) {
    return { ok: false, reason: "unterminated heredoc", segments: [] };
  }

  if (escaped || inSingle || inDouble) {
    return { ok: false, reason: "unterminated shell quote/escape", segments: [] };
  }

  pushPart();
  if (strayRedirect) {
    return { ok: false, reason: "unsupported shell token: >", segments: [] };
  }
  if (emptySegment || segments.length === 0) {
    return {
      ok: false,
      reason: segments.length === 0 ? "empty command" : "empty pipeline segment",
      segments: [],
    };
  }
  return { ok: true, segments, redirects };
}

function findWindowsUnsupportedToken(command: string): string | null {
  for (const ch of command) {
    if (WINDOWS_UNSUPPORTED_TOKENS.has(ch)) {
      if (ch === "\n" || ch === "\r") {
        return "newline";
      }
      return ch;
    }
  }
  return null;
}

function tokenizeWindowsSegment(segment: string): string[] | null {
  const tokens: string[] = [];
  let buf = "";
  let inDouble = false;

  const pushToken = () => {
    if (buf.length > 0) {
      tokens.push(buf);
      buf = "";
    }
  };

  for (let i = 0; i < segment.length; i += 1) {
    const ch = segment[i];
    if (ch === '"') {
      inDouble = !inDouble;
      continue;
    }
    if (!inDouble && /\s/.test(ch)) {
      pushToken();
      continue;
    }
    buf += ch;
  }

  if (inDouble) {
    return null;
  }
  pushToken();
  return tokens.length > 0 ? tokens : null;
}

function analyzeWindowsShellCommand(params: {
  command: string;
  cwd?: string;
  env?: NodeJS.ProcessEnv;
}): ExecCommandAnalysis {
  const unsupported = findWindowsUnsupportedToken(params.command);
  if (unsupported) {
    return {
      ok: false,
      reason: `unsupported windows shell token: ${unsupported}`,
      segments: [],
    };
  }
  const argv = tokenizeWindowsSegment(params.command);
  if (!argv || argv.length === 0) {
    return { ok: false, reason: "unable to parse windows command", segments: [] };
  }
  return {
    ok: true,
    segments: [
      {
        raw: params.command,
        argv,
        resolution: resolveCommandResolutionFromArgv(argv, params.cwd, params.env),
      },
    ],
  };
}

export function isWindowsPlatform(platform?: string | null): boolean {
  const normalized = (platform ?? "").trim().toLowerCase();
  return normalized.startsWith("win");
}

/**
 * Splits a command string by chain operators (&&, ||, ;) while preserving the operators.
 * Returns null when no chain is present or when the chain is malformed. Like
 * `splitShellPipeline`, it serves the line-rebuild helpers; the gate reads
 * commands with `parseShellCommand`.
 */
export function splitCommandChainWithOperators(command: string): ShellChainPart[] | null {
  const parts: ShellChainPart[] = [];
  let buf = "";
  let inSingle = false;
  let inDouble = false;
  let escaped = false;
  let foundChain = false;
  let invalidChain = false;
  const pendingHeredocs: Array<{ delimiter: string; stripTabs: boolean }> = [];

  const pushPart = (opToNext: ShellChainOperator | null) => {
    const trimmed = buf.trim();
    buf = "";
    if (!trimmed) {
      return false;
    }
    parts.push({ part: trimmed, opToNext });
    return true;
  };

  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i];
    const next = command[i + 1];
    if (escaped) {
      buf += ch;
      escaped = false;
      continue;
    }
    if (!inSingle && !inDouble && ch === "\\") {
      escaped = true;
      buf += ch;
      continue;
    }
    if (inSingle) {
      if (ch === "'") {
        inSingle = false;
      }
      buf += ch;
      continue;
    }
    if (inDouble) {
      if (ch === "\\" && isEscapedLineContinuation(next)) {
        invalidChain = true;
        break;
      }
      if (ch === "\\" && isDoubleQuoteEscape(next)) {
        buf += ch;
        buf += next;
        i += 1;
        continue;
      }
      if (ch === '"') {
        inDouble = false;
      }
      buf += ch;
      continue;
    }
    if (ch === "'") {
      inSingle = true;
      buf += ch;
      continue;
    }
    if (ch === '"') {
      inDouble = true;
      buf += ch;
      continue;
    }
    if (isShellCommentStart(command, i)) {
      // A comment ends at the line break; the next line is read too.
      i = commentEnd(command, i) - 1;
      continue;
    }

    // A heredoc's body follows the line that opens it and belongs to that
    // command, whatever it contains; the line after its terminator starts a
    // new command, as `;` would.
    if (ch === "<" && next === "<" && command[i + 2] !== "<") {
      let wordStart = i + 2;
      let stripTabs = false;
      if (command[wordStart] === "-") {
        stripTabs = true;
        wordStart += 1;
      }
      const parsed = readHeredocDelimiter(command, wordStart);
      const wordEnd = parsed ? parsed.end : wordStart;
      if (parsed) {
        pendingHeredocs.push({ delimiter: parsed.delimiter, stripTabs });
      }
      buf += command.slice(i, wordEnd);
      i = wordEnd - 1;
      continue;
    }
    if ((ch === "\n" || ch === "\r") && pendingHeredocs.length > 0) {
      let at = i;
      while (pendingHeredocs.length > 0 && at < command.length) {
        const lineStart = at + (command[at] === "\r" && command[at + 1] === "\n" ? 2 : 1);
        const rest = command.slice(lineStart).search(/[\r\n]/u);
        const lineEnd = rest === -1 ? command.length : lineStart + rest;
        const line = command.slice(lineStart, lineEnd);
        const doc = pendingHeredocs[0];
        if (doc && (doc.stripTabs ? line.replace(/^\t+/u, "") : line) === doc.delimiter) {
          pendingHeredocs.shift();
        }
        buf += command.slice(at, lineEnd);
        at = lineEnd;
      }
      i = at - 1;
      if (pendingHeredocs.length === 0 && command.slice(at).trim()) {
        if (!pushPart(";")) {
          invalidChain = true;
        }
        foundChain = true;
        // The line break after the terminator is the separator.
        i = at + (command[at] === "\r" && command[at + 1] === "\n" ? 1 : 0);
      }
      continue;
    }

    if (ch === "&" && next === "&") {
      if (!pushPart("&&")) {
        invalidChain = true;
      }
      i += 1;
      foundChain = true;
      continue;
    }
    if (ch === "|" && next === "|") {
      if (!pushPart("||")) {
        invalidChain = true;
      }
      i += 1;
      foundChain = true;
      continue;
    }
    if (ch === ";") {
      if (!pushPart(";")) {
        invalidChain = true;
      }
      foundChain = true;
      continue;
    }

    buf += ch;
  }

  if (!foundChain) {
    return null;
  }
  const trimmed = buf.trim();
  if (!trimmed) {
    return null;
  }
  parts.push({ part: trimmed, opToNext: null });
  if (invalidChain || parts.length === 0) {
    return null;
  }
  return parts;
}

function shellEscapeSingleArg(value: string): string {
  // Shell-safe across sh/bash/zsh: single-quote everything, escape embedded single quotes.
  // Example: foo'bar -> 'foo'"'"'bar'
  const singleQuoteEscape = `'"'"'`;
  return `'${value.replace(/'/g, singleQuoteEscape)}'`;
}

type ShellSegmentRenderResult = { ok: true; rendered: string } | { ok: false; reason: string };

function rebuildShellCommandFromSource(params: {
  command: string;
  platform?: string | null;
  renderSegment: (rawSegment: string, segmentIndex: number) => ShellSegmentRenderResult;
}): { ok: boolean; command?: string; reason?: string; segmentCount?: number } {
  const platform = params.platform ?? null;
  if (isWindowsPlatform(platform)) {
    return { ok: false, reason: "unsupported platform" };
  }
  const source = params.command.trim();
  if (!source) {
    return { ok: false, reason: "empty command" };
  }

  const chain = splitCommandChainWithOperators(source);
  const chainParts: ShellChainPart[] = chain ?? [{ part: source, opToNext: null }];
  let segmentCount = 0;
  let out = "";

  for (const part of chainParts) {
    const pipelineSplit = splitShellPipeline(part.part);
    if (!pipelineSplit.ok) {
      return { ok: false, reason: pipelineSplit.reason ?? "unable to parse pipeline" };
    }
    const renderedSegments: string[] = [];
    for (const [index, segmentRaw] of pipelineSplit.segments.entries()) {
      const rendered = params.renderSegment(segmentRaw, segmentCount);
      if (!rendered.ok) {
        return { ok: false, reason: rendered.reason };
      }
      const redirects = pipelineSplit.redirects?.[index] ?? [];
      renderedSegments.push([rendered.rendered, ...redirects].join(" "));
      segmentCount += 1;
    }
    out += renderedSegments.join(" | ");
    if (part.opToNext) {
      out += ` ${part.opToNext} `;
    }
  }

  return { ok: true, command: out, segmentCount };
}

/**
 * Builds a shell command string that preserves pipes/chaining, but forces *arguments* to be
 * literal (no globbing, no env-var expansion) by single-quoting every argv token.
 *
 * Used to make "safe bins" actually stdin-only even though execution happens via `shell -c`.
 */
export function buildSafeShellCommand(params: { command: string; platform?: string | null }): {
  ok: boolean;
  command?: string;
  reason?: string;
} {
  const rebuilt = rebuildShellCommandFromSource({
    command: params.command,
    platform: params.platform,
    renderSegment: (segmentRaw) => {
      const argv = splitShellArgs(segmentRaw);
      if (!argv || argv.length === 0) {
        return { ok: false, reason: "unable to parse shell segment" };
      }
      return { ok: true, rendered: argv.map((token) => shellEscapeSingleArg(token)).join(" ") };
    },
  });
  return finalizeRebuiltShellCommand(rebuilt);
}

function renderQuotedArgv(argv: string[]): string {
  return argv.map((token) => shellEscapeSingleArg(token)).join(" ");
}

/**
 * A planned segment as the shell will run it: its leading assignments (the
 * name bare, the value quoted like any argument, so `TZ=Europe/Malta date`
 * keeps its timezone) and then the program's quoted argv.
 */
function renderPlannedSegment(segment: ExecCommandSegment): string | null {
  const argv = resolvePlannedSegmentArgv(segment);
  if (!argv || argv.length === 0) {
    return null;
  }
  const assignments = (segment.resolution?.envAssignments ?? []).map((assignment) => {
    const eq = assignment.indexOf("=");
    return `${assignment.slice(0, eq)}=${shellEscapeSingleArg(assignment.slice(eq + 1))}`;
  });
  return [...assignments, renderQuotedArgv(argv)].join(" ");
}

function finalizeRebuiltShellCommand(
  rebuilt: ReturnType<typeof rebuildShellCommandFromSource>,
  expectedSegmentCount?: number,
): { ok: boolean; command?: string; reason?: string } {
  if (!rebuilt.ok) {
    return { ok: false, reason: rebuilt.reason };
  }
  if (typeof expectedSegmentCount === "number" && rebuilt.segmentCount !== expectedSegmentCount) {
    return { ok: false, reason: "segment count mismatch" };
  }
  return { ok: true, command: rebuilt.command };
}

export function resolvePlannedSegmentArgv(segment: ExecCommandSegment): string[] | null {
  if (segment.resolution?.policyBlocked === true) {
    return null;
  }
  const baseArgv =
    segment.resolution?.effectiveArgv && segment.resolution.effectiveArgv.length > 0
      ? segment.resolution.effectiveArgv
      : segment.argv;
  if (baseArgv.length === 0) {
    return null;
  }
  const argv = [...baseArgv];
  const execution = segment.resolution?.execution;
  const resolvedExecutable = execution?.resolvedRealPath?.trim() ?? execution?.resolvedPath?.trim() ?? "";
  if (resolvedExecutable && !isShellOnlyBuiltinSegment(segment)) {
    argv[0] = resolvedExecutable;
  }
  return argv;
}

/**
 * Rebuilds a shell command and selectively single-quotes argv tokens for segments that
 * must be treated as literal (safeBins hardening) while preserving the rest of the
 * shell syntax (pipes + chaining).
 */
export function buildSafeBinsShellCommand(params: {
  command: string;
  segments: ExecCommandSegment[];
  segmentSatisfiedBy: ("allowlist" | "safeBins" | "skills" | null)[];
  platform?: string | null;
}): { ok: boolean; command?: string; reason?: string } {
  if (params.segments.length !== params.segmentSatisfiedBy.length) {
    return { ok: false, reason: "segment metadata mismatch" };
  }
  const rebuilt = rebuildShellCommandFromSource({
    command: params.command,
    platform: params.platform,
    renderSegment: (raw, segmentIndex) => {
      const seg = params.segments[segmentIndex];
      const by = params.segmentSatisfiedBy[segmentIndex];
      if (!seg || by === undefined) {
        return { ok: false, reason: "segment mapping failed" };
      }
      const needsLiteral = by === "safeBins";
      if (!needsLiteral) {
        return { ok: true, rendered: raw.trim() };
      }
      const rendered = renderPlannedSegment(seg);
      if (!rendered) {
        return { ok: false, reason: "segment execution plan unavailable" };
      }
      return { ok: true, rendered };
    },
  });
  return finalizeRebuiltShellCommand(rebuilt, params.segments.length);
}

export function buildEnforcedShellCommand(params: {
  command: string;
  segments: ExecCommandSegment[];
  platform?: string | null;
}): { ok: boolean; command?: string; reason?: string } {
  const rebuilt = rebuildShellCommandFromSource({
    command: params.command,
    platform: params.platform,
    renderSegment: (_raw, segmentIndex) => {
      const seg = params.segments[segmentIndex];
      if (!seg) {
        return { ok: false, reason: "segment mapping failed" };
      }
      const rendered = renderPlannedSegment(seg);
      if (!rendered) {
        return { ok: false, reason: "segment execution plan unavailable" };
      }
      return { ok: true, rendered };
    },
  });
  return finalizeRebuiltShellCommand(rebuilt, params.segments.length);
}

/**
 * Splits a command string by chain operators (&&, ||, ;) while respecting quotes.
 * Returns null when no chain is present or when the chain is malformed.
 */
export function splitCommandChain(command: string): string[] | null {
  const parts = splitCommandChainWithOperators(command);
  if (!parts) {
    return null;
  }
  return parts.map((p) => p.part);
}

export function analyzeShellCommand(params: {
  command: string;
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  platform?: string | null;
}): ExecCommandAnalysis {
  if (isWindowsPlatform(params.platform)) {
    return analyzeWindowsShellCommand(params);
  }
  const parsed = parseShellCommand(params.command);
  if (!parsed.ok) {
    return { ok: false, reason: parsed.reason, segments: [] };
  }
  // `for PATH in ...` changes where every later program is found, as
  // `PATH=... prog` does, which the resolution refuses the same way.
  // A loop assigns its variable each iteration, so a name that changes what
  // runs (`PATH`) or evaluates arithmetic (`RANDOM`) sets a value the parse
  // cannot see.
  const loopVariable = parsed.loopVariables.find(
    (name) => isExecAffectingEnvVarName(name) || assignmentEvaluatesArithmetic(name),
  );
  if (loopVariable) {
    return { ok: false, reason: `a loop sets ${loopVariable}`, segments: [] };
  }
  const segments: ExecCommandSegment[] = [];
  const parts = new Map<number, ExecCommandSegment[]>();
  for (const command of parsed.commands) {
    const segment = segmentFromParsedCommand(command, params.cwd, params.env);
    if (namesProgramBySubstitution(segment)) {
      return { ok: false, reason: "a command substitution names the program", segments: [] };
    }
    const unreadable = unreadableDeclaration(segment) ?? unreadableBuiltinForm(segment);
    if (unreadable) {
      return { ok: false, reason: unreadable, segments: [] };
    }
    segments.push(segment);
    parts.set(command.part, [...(parts.get(command.part) ?? []), segment]);
  }
  // A line of several parts (`;`, `&&`, `||`, line breaks) is judged part by
  // part, so its segments are also grouped the same way.
  return parts.size > 1 ? { ok: true, segments, chains: [...parts.values()] } : { ok: true, segments };
}

function segmentFromParsedCommand(
  command: ShellSimpleCommand,
  cwd?: string,
  env?: NodeJS.ProcessEnv,
): ExecCommandSegment {
  const harmless: string[] = [];
  const files: ExecFileRedirect[] = [];
  let heredoc = false;
  for (const redirection of command.redirections) {
    if (redirection.kind === "harmless") {
      harmless.push(redirection.spelled);
    } else if (redirection.kind === "file") {
      files.push({ spelled: redirection.spelled, writes: redirection.writes });
    } else {
      heredoc = true;
    }
  }
  return {
    raw: command.raw,
    argv: command.words,
    resolution: resolveCommandResolutionFromArgv(command.words, cwd, env, { shellAssignments: true }),
    ...(harmless.length > 0 ? { redirects: harmless } : {}),
    ...(files.length > 0 ? { fileRedirects: files } : {}),
    ...(heredoc ? { heredoc: true } : {}),
    ...(command.nested ? { nested: command.nested } : {}),
    ...(command.programDynamic ? { programDynamic: true } : {}),
    ...(command.argDynamic ? { argDynamic: true } : {}),
  };
}

/**
 * The program itself comes out of a `$(...)` or backquotes (`$(which python3)
 * a.py`, `env $(cat tool)`): what runs is decided when the line runs, so no
 * rule can judge it.
 */
function namesProgramBySubstitution(segment: ExecCommandSegment): boolean {
  // No resolution: a bare `X=$(...)`, which names no program.
  if (!segment.resolution) {
    return false;
  }
  const assignments = segment.resolution.envAssignments?.length ?? 0;
  return [segment.argv[assignments], segment.resolution.effectiveArgv?.[0]].some(
    (token) => token !== undefined && /\$\(|`/u.test(token),
  );
}

export function analyzeArgvCommand(params: {
  argv: string[];
  cwd?: string;
  env?: NodeJS.ProcessEnv;
}): ExecCommandAnalysis {
  const argv = params.argv.filter((entry) => entry.trim().length > 0);
  if (argv.length === 0) {
    return { ok: false, reason: "empty argv", segments: [] };
  }
  return {
    ok: true,
    segments: [
      {
        raw: argv.join(" "),
        argv,
        resolution: resolveCommandResolutionFromArgv(argv, params.cwd, params.env),
      },
    ],
  };
}
