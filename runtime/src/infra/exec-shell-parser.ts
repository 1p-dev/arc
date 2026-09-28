/**
 * The approval gate's reading of a POSIX shell command line: every simple
 * command the shell will run, with its words and its redirections, including
 * the commands inside `$(...)` and backquotes, `for`, `while`, `until`, `if`
 * and `case`.
 *
 * A command runs exactly as the agent wrote it; this reading only decides
 * whether it may (commit 6f3e66ce6). So it must find every program the shell
 * runs: whatever it cannot read the way both bash and dash would, it refuses
 * with a reason, and the command is unreadable and asks. It is the one reader
 * the gate and the permission-file guard (`exec-permission-files.ts`) share;
 * the guard treats a refusal as a command it cannot fully read, so it fails
 * closed. `[[ ... ]]` is read as the test `[` with its operand words, its `&&`
 * and `( )` structure kept where dash stays inert (see `parseDoubleBracket`).
 * Refused on purpose: subshells and groups in parentheses, process
 * substitution, background `&`, `|&`, `$'...'`, function definitions, `select`
 * and `coproc`, arithmetic `for ((...))`, a backslash inside backquotes, quotes
 * inside `${...}` inside double quotes, and a line continuation, command
 * substitution or name-evaluating expansion in an unquoted here-document body
 * (a plain `$name` or `${name}` there evaluates nothing and is read).
 */

/** A redirection's target file, as the file guard reads it. */
export type ShellRedirectTarget = {
  /** The target with its quotes removed; expansions stay as written. */
  text: string;
  /** It has an unquoted glob character. */
  glob: boolean;
};

/** What a redirection does, as the gate judges it. */
export type ShellRedirection =
  /** Writes no file: a descriptor duplicated or closed (`2>&1`, `<&-`), or `/dev/null`. */
  | { kind: "harmless"; spelled: string; op: string }
  /** Opens a named file: `< in.txt` reads it, `> out.txt` and `2>>err.log` write it. */
  | { kind: "file"; spelled: string; writes: boolean; op: string; target: ShellRedirectTarget }
  /**
   * Feeds the command text of its own: a here-document or a here-string. `body`
   * is the text fed in (a here-document's body, filled once its lines are read,
   * or a here-string's word), for the file guard reading a script's writes.
   */
  | { kind: "heredoc"; spelled: string; op: string; body: string[] };

export type ShellSimpleCommand = {
  /** The command as written, from its first word to its last. */
  raw: string;
  /** Its words with quotes removed, leading `NAME=value` words included; expansions stay as written. */
  words: string[];
  /** Whether each word has an unquoted glob character (`*`, `?`, `[`), parallel to `words`. */
  wordGlobs: boolean[];
  redirections: ShellRedirection[];
  /** Inside a `$(...)` or backquotes, or inside a loop or conditional; absent at the top of the line. */
  nested?: "substitution" | "compound";
  /** The program word came from an expansion or brace, so what runs is not known here. */
  programDynamic?: boolean;
  /** An argument word came from an expansion or an unquoted glob/brace, so it could form a flag. */
  argDynamic?: boolean;
  /** Which top-level part of the line holds it: parts are split at `;`, `&&`, `||` and line breaks. */
  part: number;
};

export type ShellParse =
  | {
      ok: true;
      /** In the order they are written; a command comes before those nested in its words. */
      commands: ShellSimpleCommand[];
      /** The names `for` loops assign. */
      loopVariables: string[];
    }
  | { ok: false; reason: string };

class ShellSyntaxError extends Error {}

/** How deep substitutions and compound commands may nest before the reading gives up. */
const MAX_NESTING = 24;

/** Characters that end an unquoted word. */
const WORD_END = new Set([" ", "\t", "\n", "|", "&", ";", "<", ">", "(", ")"]);

const RESERVED_WORDS = new Set([
  "!",
  "case",
  "coproc",
  "do",
  "done",
  "elif",
  "else",
  "esac",
  "fi",
  "for",
  "function",
  "if",
  "in",
  "select",
  "then",
  "until",
  "while",
]);

/** A word the shell reads as `NAME=value` when it leads a command. */
const ASSIGNMENT_SHAPE = /^[A-Za-z_][A-Za-z0-9_]*=/u;

const REDIRECTION_OPERATORS = ["<<<", "<<-", "&>>", "<<", ">>", ">|", ">&", "<&", "<>", "&>", "<", ">"] as const;

/** A character an integer-literal arithmetic body may hold: a digit, whitespace, an operator or a paren. */
const ARITHMETIC_CHAR = /[0-9\s()+\-*/%<>=!&|~^?:,]/u;

/** `[[ ... ]]`'s arithmetic comparison operators, which evaluate their operands as numbers. */
const DOUBLE_BRACKET_ARITHMETIC = new Set(["-eq", "-ne", "-lt", "-le", "-gt", "-ge"]);

/** An integer literal, the only operand those operators may carry without evaluating a hidden name. */
const INTEGER_LITERAL = /^[+-]?\d+$/u;

const NONE: ReadonlySet<string> = new Set();
const UNTIL_CLOSE_PAREN: ReadonlySet<string> = new Set([")"]);
const UNTIL_THEN: ReadonlySet<string> = new Set(["then"]);
const UNTIL_BRANCH_END: ReadonlySet<string> = new Set(["elif", "else", "fi"]);
const UNTIL_FI: ReadonlySet<string> = new Set(["fi"]);
const UNTIL_DO: ReadonlySet<string> = new Set(["do"]);
const UNTIL_DONE: ReadonlySet<string> = new Set(["done"]);
const UNTIL_CASE_ITEM_END: ReadonlySet<string> = new Set([";;", "esac"]);

type PendingHeredoc = {
  delimiter: string;
  stripTabs: boolean;
  quoted: boolean;
  substitutionDepth: number;
  /** The redirection's `body`, filled with the here-document's lines as they are read. */
  body: string[];
};

type SharedReading = { commands: ShellSimpleCommand[]; loopVariables: string[] };

/** Drops line continuations from text kept for display and judging. */
function withoutContinuations(text: string): string {
  return text.replace(/\\\n/gu, "");
}

class ShellParser {
  private pos = 0;
  private pending: PendingHeredoc[] = [];
  private substitutionDepth = 0;
  private compoundDepth = 0;
  private expansionDepth = 0;
  /** The last word read had a quote, escape or expansion before its first `=`. */
  private quotedBeforeEquals = false;
  /** Bumped whenever a `$`/backquote expansion is read, so a word that carried one is known. */
  private expansionCount = 0;
  /** The last word read had a live expansion (`$`/backquote, unquoted or double-quoted). */
  private wordHadExpansion = false;
  /** The last word read had an unquoted glob or brace (`*`, `?`, `[`, `{`). */
  private wordHadGlob = false;
  private part: number;
  private partCount = 0;

  constructor(
    private readonly src: string,
    private readonly shared: SharedReading,
    private readonly outer: { nesting: number; part: number } | null,
  ) {
    this.part = outer?.part ?? 0;
  }

  /** Reads the whole source; throws `ShellSyntaxError` for what it cannot read. */
  parseProgram(): void {
    this.parseList(NONE, this.outer === null);
    const c = this.ch();
    if (c !== "") {
      this.fail(`unsupported shell token: ${c}`);
    }
    if (this.pending.length > 0) {
      this.fail("unterminated heredoc");
    }
  }

  private fail(reason: string): never {
    throw new ShellSyntaxError(reason);
  }

  private ch(offset = 0): string {
    return this.src[this.pos + offset] ?? "";
  }

  private get nesting(): number {
    return (this.outer?.nesting ?? 0) + this.substitutionDepth + this.compoundDepth + this.expansionDepth;
  }

  private isContinuation(at: number): boolean {
    return this.src[at] === "\\" && this.src[at + 1] === "\n";
  }

  /** The index of the first character at or after `at` that is not a line continuation. */
  private skipContinuations(at: number): number {
    let index = at;
    while (this.isContinuation(index)) {
      index += 2;
    }
    return index;
  }

  /** Blanks, line continuations and a comment, which runs to the line break and never past it. */
  private skipBlanks(): void {
    for (;;) {
      const c = this.ch();
      if (c === " " || c === "\t") {
        this.pos += 1;
        continue;
      }
      if (this.isContinuation(this.pos)) {
        this.pos += 2;
        continue;
      }
      if (c === "#") {
        const lineBreak = this.src.indexOf("\n", this.pos);
        this.pos = lineBreak === -1 ? this.src.length : lineBreak;
        continue;
      }
      return;
    }
  }

  private skipLinebreaks(): void {
    for (;;) {
      this.skipBlanks();
      if (this.ch() !== "\n") {
        return;
      }
      this.consumeNewline();
    }
  }

  /** A line break ends the line, and the here-documents it opened start after it. */
  private consumeNewline(): void {
    this.pos += 1;
    if (this.pending.length === 0) {
      return;
    }
    if (this.pending.some((doc) => doc.substitutionDepth !== this.substitutionDepth)) {
      this.fail("a heredoc across a command substitution");
    }
    this.readHeredocBodies();
  }

  /**
   * Each pending body, line by line, up to the line that is its terminator
   * exactly. An unquoted body may not continue a line with a backslash (bash
   * joins the lines before looking for the terminator and dash does not, so
   * the two would end the body in different places) or expand a command.
   */
  private readHeredocBodies(): void {
    while (this.pending.length > 0) {
      const doc = this.pending.shift() as PendingHeredoc;
      for (;;) {
        if (this.pos >= this.src.length) {
          this.fail("unterminated heredoc");
        }
        const lineBreak = this.src.indexOf("\n", this.pos);
        const line = this.src.slice(this.pos, lineBreak === -1 ? this.src.length : lineBreak);
        this.pos = lineBreak === -1 ? this.src.length : lineBreak + 1;
        if ((doc.stripTabs ? line.replace(/^\t+/u, "") : line) === doc.delimiter) {
          break;
        }
        doc.body.push(line);
        if (!doc.quoted) {
          if (/(?:^|[^\\])(?:\\\\)*\\$/u.test(line)) {
            this.fail("a line continuation in an unquoted heredoc");
          }
          if (this.heredocBodyUnreadable(line)) {
            this.fail("an expansion that runs or evaluates code in an unquoted heredoc");
          }
        }
        if (lineBreak === -1) {
          this.fail("unterminated heredoc");
        }
      }
    }
  }

  /**
   * Whether an unquoted here-document body line runs or evaluates something the
   * gate does not read. A command substitution or backquote is refused in a
   * body (not judged, as it is in a word), and so is arithmetic or a parameter
   * expansion whose header would evaluate a name (indirection, a transform, a
   * non-integer subscript or substring): those hide a command in a variable's
   * value. A plain `$name` or `${name}`, and an operator word (`${name:-word}`)
   * with no such expansion inside it, evaluate nothing and are readable, so
   * `cat <<EOF > file` with `${VAR}` in the body reads (operator's item 4,
   * 2026-09-28). The line is read as the body's own expansion context, where
   * `$( )`, backquotes and `${ }` are live but quotes are literal text.
   */
  private heredocBodyUnreadable(line: string): boolean {
    const scratch: SharedReading = { commands: [], loopVariables: [] };
    const scan = new ShellParser(line, scratch, { nesting: this.nesting, part: this.part });
    try {
      scan.scanBodyExpansions();
    } catch {
      return true;
    }
    return scratch.commands.length > 0;
  }

  /**
   * Reads every expansion in a here-document body line, leaving literal text
   * alone. A command substitution or backquote records a command (the caller
   * refuses the body when any is found); a parameter expansion or arithmetic is
   * validated by the same readers a word uses, which throw on a name-evaluating
   * form. A backslash escapes only `$`, a backquote and itself in a body.
   */
  private scanBodyExpansions(): void {
    while (this.pos < this.src.length) {
      const c = this.ch();
      if (c === "\\") {
        const next = this.ch(1);
        this.pos += next !== "" && "$`\\".includes(next) ? 2 : 1;
        continue;
      }
      if (c === "$") {
        this.readDollar(true);
        continue;
      }
      if (c === "`") {
        this.readBackquote();
        continue;
      }
      this.pos += 1;
    }
  }

  /** A reserved word at `pos` (unquoted, followed by the end of a word), or null. */
  private peekReserved(): string | null {
    let at = this.pos;
    let word = "";
    for (;;) {
      at = this.skipContinuations(at);
      const c = this.src[at];
      if (c === undefined || !/[a-z!]/u.test(c)) {
        break;
      }
      word += c;
      at += 1;
    }
    const end = this.src[at];
    if (!word || (end !== undefined && !WORD_END.has(end))) {
      return null;
    }
    return RESERVED_WORDS.has(word) ? word : null;
  }

  private consumeReserved(word: string): void {
    for (let count = 0; count < word.length; count += 1) {
      this.pos = this.skipContinuations(this.pos) + 1;
    }
  }

  private expectReserved(word: string): void {
    this.skipBlanks();
    if (this.peekReserved() !== word) {
      this.fail(`expected ${word}`);
    }
    this.consumeReserved(word);
  }

  private atListEnd(until: ReadonlySet<string>): boolean {
    const c = this.ch();
    if (c === "") {
      return true;
    }
    if (c === ")") {
      return until.has(")");
    }
    if (c === ";" && this.ch(1) === ";") {
      return until.has(";;");
    }
    const word = this.peekReserved();
    return word !== null && until.has(word);
  }

  /** Commands separated by `;` and line breaks, up to a word in `until`; returns how many. */
  private parseList(until: ReadonlySet<string>, top: boolean): number {
    let count = 0;
    for (;;) {
      this.skipLinebreaks();
      if (this.atListEnd(until)) {
        return count;
      }
      this.parseAndOr(top);
      count += 1;
      this.skipBlanks();
      const c = this.ch();
      if (c === ";" && this.ch(1) !== ";") {
        this.pos += 1;
        continue;
      }
      if (c === "\n") {
        this.consumeNewline();
        continue;
      }
      if (c === "&") {
        this.fail("unsupported shell token: &");
      }
      if (this.atListEnd(until)) {
        return count;
      }
      this.fail(`unsupported shell token: ${c === ";" ? ";;" : c}`);
    }
  }

  private parseAndOr(top: boolean): void {
    for (;;) {
      if (top) {
        this.part = this.partCount;
        this.partCount += 1;
      }
      this.parsePipeline();
      this.skipBlanks();
      if ((this.ch() === "&" && this.ch(1) === "&") || (this.ch() === "|" && this.ch(1) === "|")) {
        this.pos += 2;
        this.skipLinebreaks();
        continue;
      }
      return;
    }
  }

  private parsePipeline(): void {
    this.skipBlanks();
    if (this.peekReserved() === "!") {
      this.consumeReserved("!");
    }
    for (;;) {
      this.parseCommand();
      this.skipBlanks();
      if (this.ch() === "|" && this.ch(1) === "&") {
        this.fail("unsupported shell token: |&");
      }
      if (this.ch() === "|" && this.ch(1) !== "|") {
        this.pos += 1;
        this.skipLinebreaks();
        continue;
      }
      return;
    }
  }

  private parseCommand(): void {
    this.skipBlanks();
    if (this.nesting >= MAX_NESTING) {
      this.fail("shell nesting too deep");
    }
    if (this.src.startsWith("[[", this.pos) && (this.ch(2) === " " || this.ch(2) === "\t")) {
      this.parseDoubleBracket();
      return;
    }
    const word = this.peekReserved();
    if (word === "for") {
      this.parseFor();
      return;
    }
    if (word === "while" || word === "until") {
      this.parseLoop(word);
      return;
    }
    if (word === "if") {
      this.parseIf();
      return;
    }
    if (word === "case") {
      this.parseCase();
      return;
    }
    if (word === "function" || word === "select" || word === "coproc") {
      this.fail(`unsupported shell keyword: ${word}`);
    }
    if (word !== null && word !== "in") {
      this.fail(`unexpected shell keyword: ${word}`);
    }
    this.parseSimpleCommand();
  }

  private nestedKind(): ShellSimpleCommand["nested"] {
    if (this.outer !== null || this.substitutionDepth > 0) {
      return "substitution";
    }
    return this.compoundDepth > 0 ? "compound" : undefined;
  }

  private parseSimpleCommand(): void {
    const index = this.shared.commands.length;
    const start = this.pos;
    let end = this.pos;
    const words: string[] = [];
    const dynamic: boolean[] = [];
    const wordGlobs: boolean[] = [];
    const redirections: ShellRedirection[] = [];
    for (;;) {
      this.skipBlanks();
      const c = this.ch();
      if (c === "" || c === "\n" || c === ";" || c === "|" || c === ")") {
        break;
      }
      if (c === "&" && this.ch(1) !== ">") {
        break;
      }
      if (c === "(") {
        this.fail("unsupported shell token: (");
      }
      if (this.redirectionAhead()) {
        redirections.push(this.readRedirection());
        end = this.pos;
        continue;
      }
      const word = this.readWord();
      if (word === null) {
        this.fail(`unsupported shell token: ${c}`);
      }
      // `"X=1" prog` runs a program named `X=1`: only an unquoted name is an
      // assignment, and the words are judged by their values.
      if (this.quotedBeforeEquals && ASSIGNMENT_SHAPE.test(word) && words.every((w) => ASSIGNMENT_SHAPE.test(w))) {
        this.fail("a quoted assignment");
      }
      words.push(word);
      dynamic.push(this.wordHadExpansion || this.wordHadGlob);
      wordGlobs.push(this.wordHadGlob);
      end = this.pos;
    }
    if (words.length === 0) {
      this.fail(redirections.length > 0 ? "a redirect with no command" : "empty command");
    }
    const nested = this.nestedKind();
    // The program is the first word that is not a leading `NAME=value`; whether
    // it or any later argument came from an expansion or brace decides which
    // argument-dependent rules can trust the words they read.
    const programIndex = words.findIndex((w) => !ASSIGNMENT_SHAPE.test(w));
    const at = programIndex < 0 ? words.length : programIndex;
    const programDynamic = dynamic[at] === true;
    const argDynamic = dynamic.some((d, i) => i > at && d);
    this.shared.commands.splice(index, 0, {
      raw: withoutContinuations(this.src.slice(start, end)),
      words,
      wordGlobs,
      redirections,
      ...(nested ? { nested } : {}),
      ...(programDynamic ? { programDynamic } : {}),
      ...(argDynamic ? { argDynamic } : {}),
      part: this.part,
    });
  }

  /**
   * `[[ ... ]]`, bash's test, read as the test it is: the command `[` with the
   * operand words between, so the gate judges it as it judges `[` and `test`,
   * and a `$(...)` in a word is judged as its own command. The boolean
   * operators `&&`, `||`, `!` and `( )` grouping are read as the expression's
   * structure, where it is safe: under dash `[[` is no keyword, so it runs
   * `[[` (command not found) and splits the line. A `&&` then skips its right
   * side (the failed `[[`), and a `(` is a syntax error that rejects the whole
   * line, so both run nothing; but a bare `||` runs its right side as a command
   * (any program), so a `||` is read only when a `(` elsewhere makes dash
   * reject the line. `<`, `>` and `=~` stay refused: dash opens a file at
   * `<`/`>`, and `=~` is bash-only.
   */
  private parseDoubleBracket(): void {
    const index = this.shared.commands.length;
    const start = this.pos;
    this.pos += 2;
    const words: string[] = [];
    let argDynamic = false;
    let sawOr = false;
    let sawParen = false;
    for (;;) {
      this.skipBlanks();
      const c = this.ch();
      if (c === "" || c === "\n") {
        this.fail("unterminated [[");
      }
      if (c === "&" && this.ch(1) === "&") {
        this.pos += 2;
        continue;
      }
      if (c === "|" && this.ch(1) === "|") {
        this.pos += 2;
        sawOr = true;
        continue;
      }
      if (c === "(" || c === ")") {
        this.pos += 1;
        sawParen = true;
        continue;
      }
      if (WORD_END.has(c)) {
        this.fail(`unsupported shell token in [[: ${c}`);
      }
      const wordStart = this.pos;
      const word = this.readWord();
      if (word === null) {
        this.fail(`unsupported shell token in [[: ${c}`);
      }
      if (this.src.slice(wordStart, this.pos) === "]]") {
        break;
      }
      if (word === "=~") {
        this.fail("unsupported shell token in [[: =~");
      }
      argDynamic ||= this.wordHadExpansion || this.wordHadGlob;
      words.push(word);
    }
    if (sawOr && !sawParen) {
      this.fail("|| in [[ without grouping");
    }
    // `-v name` evaluates the subscript of `name`, and the arithmetic operators
    // evaluate both operands as numbers; either runs a command hidden in a
    // variable's value. A dynamic word could be any operator, so the literal
    // checks below cannot see it: the analysis refuses `[[` with a dynamic word.
    if (words.includes("-v")) {
      this.fail("unsupported [[ -v ...");
    }
    words.forEach((word, at) => {
      if (
        DOUBLE_BRACKET_ARITHMETIC.has(word) &&
        !(INTEGER_LITERAL.test(words[at - 1] ?? "") && INTEGER_LITERAL.test(words[at + 1] ?? ""))
      ) {
        this.fail("a name or expansion in a [[ arithmetic comparison");
      }
    });
    let end = this.pos;
    const redirections: ShellRedirection[] = [];
    for (;;) {
      this.skipBlanks();
      if (!this.redirectionAhead()) {
        break;
      }
      redirections.push(this.readRedirection());
      end = this.pos;
    }
    const c = this.ch();
    if (!(c === "" || c === "\n" || c === ";" || c === "|" || c === "&" || c === ")")) {
      this.fail(`unsupported shell token: ${c}`);
    }
    const nested = this.nestedKind();
    this.shared.commands.splice(index, 0, {
      raw: withoutContinuations(this.src.slice(start, end)),
      words: ["[", ...words, "]"],
      wordGlobs: Array.from({ length: words.length + 2 }, () => false),
      redirections,
      ...(nested ? { nested } : {}),
      ...(argDynamic ? { argDynamic } : {}),
      part: this.part,
    });
  }

  /** A redirection starts here: an operator, perhaps after a descriptor number. */
  private redirectionAhead(): boolean {
    let at = this.pos;
    while (/[0-9]/u.test(this.src[at] ?? "")) {
      at += 1;
    }
    const c = this.src[at];
    if (c === "<" || c === ">") {
      return true;
    }
    return at === this.pos && c === "&" && this.src[at + 1] === ">";
  }

  private readRedirection(): ShellRedirection {
    const fdStart = this.pos;
    while (/[0-9]/u.test(this.ch())) {
      this.pos += 1;
    }
    const fd = this.src.slice(fdStart, this.pos);
    const op = REDIRECTION_OPERATORS.find((candidate) => this.src.startsWith(candidate, this.pos));
    if (!op) {
      const c = this.ch();
      this.fail(`unsupported shell token: ${c}`);
    }
    this.pos += op.length;
    if ((op === "<" || op === ">") && this.ch() === "(") {
      this.fail("unsupported shell token: process substitution");
    }
    if (op === "<<" || op === "<<-") {
      this.skipBlanks();
      const heredoc = this.readHeredocDelimiter();
      const body: string[] = [];
      this.pending.push({ ...heredoc, stripTabs: op === "<<-", substitutionDepth: this.substitutionDepth, body });
      return { kind: "heredoc", spelled: `${fd}${op}${heredoc.delimiter}`, op, body };
    }
    this.skipBlanks();
    const target = this.readWord();
    if (target === null) {
      this.fail("a redirect with no target");
    }
    const glob = this.wordHadGlob;
    const spelled = `${fd}${op}${target}`;
    if (op === "<<<") {
      return { kind: "heredoc", spelled, op, body: [target] };
    }
    if ((op === ">&" || op === "<&") && /^(?:\d+-?|-)$/u.test(target)) {
      return { kind: "harmless", spelled, op };
    }
    if (target === "/dev/null") {
      return { kind: "harmless", spelled, op };
    }
    return { kind: "file", spelled, writes: op !== "<" && op !== "<&", op, target: { text: target, glob } };
  }

  /**
   * The word after `<<` or `<<-`, read as the shell reads it: the terminator is
   * the word with its quotes removed, and the body is literal when any part of
   * it was quoted.
   */
  private readHeredocDelimiter(): { delimiter: string; quoted: boolean } {
    let delimiter = "";
    let quoted = false;
    for (;;) {
      const c = this.ch();
      if (c === "" || WORD_END.has(c)) {
        break;
      }
      if (c === "'") {
        const close = this.src.indexOf("'", this.pos + 1);
        if (close === -1 || this.src.slice(this.pos + 1, close).includes("\n")) {
          this.fail("unterminated heredoc delimiter");
        }
        delimiter += this.src.slice(this.pos + 1, close);
        quoted = true;
        this.pos = close + 1;
        continue;
      }
      if (c === '"') {
        quoted = true;
        this.pos += 1;
        for (;;) {
          const inner = this.ch();
          if (inner === "" || inner === "\n") {
            this.fail("unterminated heredoc delimiter");
          }
          if (inner === "\\" && '"\\$`'.includes(this.ch(1) || "\n")) {
            delimiter += this.ch(1);
            this.pos += 2;
            continue;
          }
          this.pos += 1;
          if (inner === '"') {
            break;
          }
          delimiter += inner;
        }
        continue;
      }
      if (c === "\\") {
        const escaped = this.ch(1);
        if (escaped === "" || escaped === "\n") {
          this.fail("unterminated heredoc delimiter");
        }
        delimiter += escaped;
        quoted = true;
        this.pos += 2;
        continue;
      }
      if (c === "$") {
        // `<<$'EOF'` and `<<$"EOF"`: bash reads the `$'...'`/`$"..."` and drops
        // the `$` from the terminator, while dash and this reading keep it, so
        // the body ends on different lines. Any `$` in the delimiter word is
        // refused (pre-existing bug, live since v0.3.269).
        this.fail("a heredoc delimiter with $");
      }
      delimiter += c;
      this.pos += 1;
    }
    if (!delimiter && !quoted) {
      this.fail("a heredoc with no delimiter");
    }
    return { delimiter, quoted };
  }

  /** One word, its quotes removed and its expansions kept as written; null at an operator or the end. */
  private readWord(): string | null {
    let value = "";
    let any = false;
    let unquoted = "";
    const expansionBefore = this.expansionCount;
    this.quotedBeforeEquals = false;
    const quoting = () => {
      if (!value.includes("=")) {
        this.quotedBeforeEquals = true;
      }
    };
    for (;;) {
      const c = this.ch();
      if (c === "") {
        break;
      }
      if (c === "\\") {
        const next = this.ch(1);
        if (next === "\n") {
          this.pos += 2;
          continue;
        }
        if (next === "") {
          this.fail("unterminated shell quote/escape");
        }
        quoting();
        value += next;
        any = true;
        this.pos += 2;
        continue;
      }
      if (WORD_END.has(c)) {
        break;
      }
      any = true;
      if (c === "'" || c === '"' || c === "$" || c === "`") {
        quoting();
      }
      if (c === "'") {
        const close = this.src.indexOf("'", this.pos + 1);
        if (close === -1) {
          this.fail("unterminated shell quote/escape");
        }
        value += this.src.slice(this.pos + 1, close);
        this.pos = close + 1;
        continue;
      }
      if (c === '"') {
        value += this.readDoubleQuoted();
        continue;
      }
      if (c === "$") {
        value += this.readDollar(false);
        continue;
      }
      if (c === "`") {
        value += this.readBackquote();
        continue;
      }
      unquoted += c;
      value += c;
      this.pos += 1;
    }
    this.wordHadExpansion = this.expansionCount > expansionBefore;
    // A glob (`*`, `?`, a `[...]` bracket) or a brace expansion of unquoted text
    // can match a file or split into words, one of which could be a flag. A lone
    // `{...}` without a comma or range (a Vault reference `vault:{id}`, `{}` for
    // `find`) does not expand, so it does not count.
    this.wordHadGlob =
      /[*?]/u.test(unquoted) || /\[[^\]]*\]/u.test(unquoted) || /\{[^}]*(?:,|\.\.)[^}]*\}/u.test(unquoted);
    return any ? value : null;
  }

  private readDoubleQuoted(): string {
    this.pos += 1;
    let value = "";
    for (;;) {
      const c = this.ch();
      if (c === "") {
        this.fail("unterminated shell quote/escape");
      }
      if (c === '"') {
        this.pos += 1;
        return value;
      }
      if (c === "\\") {
        const next = this.ch(1);
        if (next === "\n") {
          this.pos += 2;
          continue;
        }
        if (next !== "" && '$`"\\'.includes(next)) {
          value += next;
          this.pos += 2;
          continue;
        }
        value += c;
        this.pos += 1;
        continue;
      }
      if (c === "$") {
        value += this.readDollar(true);
        continue;
      }
      if (c === "`") {
        value += this.readBackquote();
        continue;
      }
      value += c;
      this.pos += 1;
    }
  }

  /**
   * `$` at `pos`. A command substitution is read as commands, arithmetic and
   * `${...}` are read for the substitutions inside them; the text returned is
   * the expansion as written. A plain `$name` is left to the word. A dollar
   * that begins any expansion bumps `expansionCount`, so a word that carried
   * one is known; a bare literal `$` does not.
   */
  private readDollar(inDoubleQuotes: boolean): string {
    const start = this.pos;
    const after = this.skipContinuations(start + 1);
    const next = this.src[after];
    if (next === "(") {
      this.expansionCount += 1;
      const second = this.skipContinuations(after + 1);
      if (this.src[second] === "(") {
        this.pos = second + 1;
        this.readArithmetic();
      } else {
        this.pos = after + 1;
        this.readCommandSubstitution();
      }
      return withoutContinuations(this.src.slice(start, this.pos));
    }
    if (next === "[") {
      // `$[...]` is bash's old arithmetic, evaluated exactly like `$((...))`.
      this.expansionCount += 1;
      this.pos = after + 1;
      this.readArithmetic("]");
      return withoutContinuations(this.src.slice(start, this.pos));
    }
    if (next === "{") {
      this.expansionCount += 1;
      this.pos = after + 1;
      this.readParameterExpansion(inDoubleQuotes);
      return withoutContinuations(this.src.slice(start, this.pos));
    }
    if (next === "'" && !inDoubleQuotes) {
      // bash reads `$'\''` as one quote and dash as the start of a quoted
      // string, so the two shells find different commands after it.
      this.fail("unsupported shell token: $'");
    }
    // `$name`, `$1`, `$@`: an expansion bash performs, so the word is dynamic.
    if (next !== undefined && /[A-Za-z0-9_@*#?$!-]/u.test(next)) {
      this.expansionCount += 1;
    }
    this.pos = start + 1;
    return "$";
  }

  private readCommandSubstitution(): void {
    if (this.nesting >= MAX_NESTING) {
      this.fail("shell nesting too deep");
    }
    this.substitutionDepth += 1;
    this.parseList(UNTIL_CLOSE_PAREN, false);
    if (this.ch() !== ")") {
      this.fail("unterminated $(");
    }
    if (this.pending.some((doc) => doc.substitutionDepth === this.substitutionDepth)) {
      this.fail("unterminated heredoc");
    }
    this.pos += 1;
    this.substitutionDepth -= 1;
  }

  private enterExpansion(): void {
    if (this.nesting >= MAX_NESTING) {
      this.fail("shell nesting too deep");
    }
    this.expansionDepth += 1;
  }

  /**
   * `$((...))`. Bash evaluates a name inside arithmetic (`$((x))`) as the value
   * of `x`, and if that value holds an array subscript `a[$(cmd)]` it runs the
   * command, wherever the value came from. The parser can never see it, so
   * arithmetic is readable only when its body is integer literals, operators,
   * whitespace and parentheses: no name, no `$`, no substitution.
   */
  private readArithmetic(close: "))" | "]" = "))"): void {
    let depth = 0;
    for (;;) {
      const c = this.ch();
      if (c === "") {
        this.fail("unterminated arithmetic");
      }
      if (close === "]" && c === "]") {
        this.pos += 1;
        return;
      }
      if (c === "(") {
        depth += 1;
        this.pos += 1;
        continue;
      }
      if (close === "))" && c === ")") {
        if (depth > 0) {
          depth -= 1;
          this.pos += 1;
          continue;
        }
        if (this.ch(1) === ")") {
          this.pos += 2;
          return;
        }
        this.fail("unsupported arithmetic expansion");
      }
      if (!ARITHMETIC_CHAR.test(c)) {
        this.fail("a name or expansion inside arithmetic");
      }
      this.pos += 1;
    }
  }

  /**
   * `${...}`. The header (the name, any subscript, a substring's offsets) is
   * read strictly, because bash evaluates parts of it as arithmetic or as an
   * indirect name and would run a command hidden in a variable's value; the
   * body of a default, alternate or replacement operator is read as a word, so
   * a real `$(...)` in it is parsed and judged.
   *
   * Unreadable: `${!x}` (indirect), `${x@op}` (transform), a subscript other
   * than an integer literal, `@` or `*`, and a substring `${x:off:len}` whose
   * offset or length is not an integer literal.
   */
  private readParameterExpansion(inDoubleQuotes: boolean): void {
    this.enterExpansion();
    const c0 = this.ch();
    if (c0 === "!") {
      this.fail("indirect ${!...}");
    }
    let lengthPrefix = false;
    if (c0 === "#" && this.ch(1) !== "}" && this.ch(1) !== ":") {
      lengthPrefix = true;
      this.pos += 1;
    }
    // The parameter name: a shell name, or a single special parameter.
    if (/[A-Za-z_]/u.test(this.ch())) {
      while (/[A-Za-z0-9_]/u.test(this.ch())) {
        this.pos += 1;
      }
    } else if (/[@*#?$!0-9-]/u.test(this.ch())) {
      this.pos += 1;
    } else {
      this.fail("unsupported ${ } parameter");
    }
    // An array subscript: only an integer literal, `@` or `*`.
    if (this.ch() === "[") {
      const close = this.src.indexOf("]", this.pos + 1);
      if (close === -1) {
        this.fail("unterminated ${ } subscript");
      }
      const subscript = this.src.slice(this.pos + 1, close);
      if (!/^\s*(?:@|\*|[+-]?\d+)\s*$/u.test(subscript)) {
        this.fail("a name or expansion in a ${ } subscript");
      }
      this.pos = close + 1;
    }
    const op = this.ch();
    if (op === "}") {
      this.pos += 1;
      this.expansionDepth -= 1;
      return;
    }
    if (lengthPrefix) {
      this.fail("unsupported ${# } form");
    }
    if (op === "@") {
      this.fail("a ${x@...} transform");
    }
    if (op === ":" && !"-=?+".includes(this.ch(1))) {
      this.readSubstringExpansion();
      return;
    }
    this.readExpansionWordBody(inDoubleQuotes);
  }

  /** `${x:off}` or `${x:off:len}`: each of off and len must be an integer literal. */
  private readSubstringExpansion(): void {
    this.pos += 1; // the ':'
    let fields = 1;
    let field = "";
    for (;;) {
      const c = this.ch();
      if (c === "") {
        this.fail("unterminated ${");
      }
      if (c === "}") {
        if (!/^\s*[+-]?\d+\s*$/u.test(field)) {
          this.fail("a name or expansion in a ${ } substring");
        }
        this.pos += 1;
        this.expansionDepth -= 1;
        return;
      }
      if (c === ":" && fields === 1) {
        if (!/^\s*[+-]?\d+\s*$/u.test(field)) {
          this.fail("a name or expansion in a ${ } substring");
        }
        fields = 2;
        field = "";
        this.pos += 1;
        continue;
      }
      field += c;
      this.pos += 1;
    }
  }

  /** The word after a `${x:-word}` / `${x/a/b}` operator, read to the closing `}`. */
  private readExpansionWordBody(inDoubleQuotes: boolean): void {
    for (;;) {
      const c = this.ch();
      if (c === "") {
        this.fail("unterminated ${");
      }
      if (c === "}") {
        this.pos += 1;
        this.expansionDepth -= 1;
        return;
      }
      if (c === "\\") {
        if (this.ch(1) === "") {
          this.fail("unterminated ${");
        }
        this.pos += 2;
        continue;
      }
      if (c === "'" || c === '"') {
        // Quotes inside `${...}` inside double quotes are read differently
        // from shell to shell and from operator to operator.
        if (inDoubleQuotes) {
          this.fail("a quote inside ${...} inside double quotes");
        }
        if (c === "'") {
          const close = this.src.indexOf("'", this.pos + 1);
          if (close === -1) {
            this.fail("unterminated shell quote/escape");
          }
          this.pos = close + 1;
        } else {
          this.readDoubleQuoted();
        }
        continue;
      }
      if (c === "$") {
        this.readDollar(inDoubleQuotes);
        continue;
      }
      if (c === "`") {
        this.readBackquote();
        continue;
      }
      this.pos += 1;
    }
  }

  /**
   * A backquoted command, read on its own. A backslash inside backquotes is
   * refused: how it is unescaped depends on the shell and on the quotes around.
   */
  private readBackquote(): string {
    this.expansionCount += 1;
    const start = this.pos;
    let end = start + 1;
    while (end < this.src.length && this.src[end] !== "`") {
      if (this.src[end] === "\\") {
        this.fail("a backslash inside backquotes");
      }
      end += 1;
    }
    if (end >= this.src.length) {
      this.fail("unterminated backquote");
    }
    if (this.nesting >= MAX_NESTING) {
      this.fail("shell nesting too deep");
    }
    const inner = new ShellParser(this.src.slice(start + 1, end), this.shared, {
      nesting: this.nesting + 1,
      part: this.part,
    });
    inner.parseProgram();
    this.pos = end + 1;
    return this.src.slice(start, this.pos);
  }

  /** Redirections after `done`, `fi` or `esac` apply to every command inside. */
  private readCompoundRedirections(first: number): void {
    const last = this.shared.commands.length;
    const redirections: ShellRedirection[] = [];
    for (;;) {
      this.skipBlanks();
      if (!this.redirectionAhead()) {
        break;
      }
      redirections.push(this.readRedirection());
    }
    const c = this.ch();
    if (!(c === "" || c === "\n" || c === ";" || c === "|" || c === "&" || c === ")")) {
      this.fail(`unsupported shell token: ${c}`);
    }
    for (const command of this.shared.commands.slice(first, last)) {
      command.redirections.push(...redirections);
    }
  }

  private parseBody(until: ReadonlySet<string>, what: string): void {
    if (this.parseList(until, false) === 0) {
      this.fail(`an empty ${what}`);
    }
  }

  private parseFor(): void {
    const first = this.shared.commands.length;
    this.consumeReserved("for");
    this.skipBlanks();
    const name = /^[A-Za-z_][A-Za-z0-9_]*/u.exec(this.src.slice(this.pos))?.[0];
    if (!name) {
      this.fail(this.ch() === "(" ? "unsupported shell token: ((" : "a for loop without a name");
    }
    this.pos += name.length;
    if (this.ch() !== "" && !WORD_END.has(this.ch())) {
      this.fail("a for loop without a name");
    }
    this.shared.loopVariables.push(name);
    this.compoundDepth += 1;
    this.skipBlanks();
    if (this.ch() === ";") {
      this.pos += 1;
    } else {
      this.skipLinebreaks();
      if (this.peekReserved() === "in") {
        this.consumeReserved("in");
        for (;;) {
          this.skipBlanks();
          const c = this.ch();
          if (c === ";" || c === "\n") {
            break;
          }
          if (c === "") {
            this.fail("unterminated for loop");
          }
          if (this.readWord() === null) {
            this.fail(`unsupported shell token: ${c}`);
          }
        }
        if (this.ch() === ";") {
          this.pos += 1;
        } else {
          this.consumeNewline();
        }
      }
    }
    this.skipLinebreaks();
    this.expectReserved("do");
    this.parseBody(UNTIL_DONE, "loop body");
    this.expectReserved("done");
    this.compoundDepth -= 1;
    this.readCompoundRedirections(first);
  }

  private parseLoop(keyword: "while" | "until"): void {
    const first = this.shared.commands.length;
    this.consumeReserved(keyword);
    this.compoundDepth += 1;
    this.parseBody(UNTIL_DO, `${keyword} condition`);
    this.expectReserved("do");
    this.parseBody(UNTIL_DONE, "loop body");
    this.expectReserved("done");
    this.compoundDepth -= 1;
    this.readCompoundRedirections(first);
  }

  private parseIf(): void {
    const first = this.shared.commands.length;
    this.consumeReserved("if");
    this.compoundDepth += 1;
    for (;;) {
      this.parseBody(UNTIL_THEN, "if condition");
      this.expectReserved("then");
      this.parseBody(UNTIL_BRANCH_END, "if branch");
      this.skipBlanks();
      const word = this.peekReserved();
      if (word === "elif") {
        this.consumeReserved("elif");
        continue;
      }
      if (word === "else") {
        this.consumeReserved("else");
        this.parseBody(UNTIL_FI, "else branch");
      }
      this.expectReserved("fi");
      break;
    }
    this.compoundDepth -= 1;
    this.readCompoundRedirections(first);
  }

  private parseCase(): void {
    const first = this.shared.commands.length;
    this.consumeReserved("case");
    this.compoundDepth += 1;
    this.skipBlanks();
    if (this.readWord() === null) {
      this.fail("a case without a word");
    }
    this.skipLinebreaks();
    this.expectReserved("in");
    for (;;) {
      this.skipLinebreaks();
      if (this.peekReserved() === "esac") {
        this.consumeReserved("esac");
        break;
      }
      if (this.ch() === "(") {
        this.pos += 1;
      }
      for (;;) {
        this.skipBlanks();
        if (this.readWord() === null) {
          this.fail("a case pattern without a word");
        }
        this.skipBlanks();
        if (this.ch() !== "|") {
          break;
        }
        this.pos += 1;
      }
      if (this.ch() !== ")") {
        this.fail("a case pattern without )");
      }
      this.pos += 1;
      this.parseList(UNTIL_CASE_ITEM_END, false);
      this.skipBlanks();
      if (this.ch() === ";" && this.ch(1) === ";") {
        this.pos += 2;
        if (this.ch() === "&") {
          this.fail("unsupported shell token: ;;&");
        }
        continue;
      }
      this.skipLinebreaks();
      this.expectReserved("esac");
      break;
    }
    this.compoundDepth -= 1;
    this.readCompoundRedirections(first);
  }
}

/**
 * Every simple command a POSIX shell would run for `source`, or why it cannot
 * be read. Nothing is run and nothing is expanded.
 */
export function parseShellCommand(source: string): ShellParse {
  const shared: SharedReading = { commands: [], loopVariables: [] };
  try {
    new ShellParser(source, shared, null).parseProgram();
  } catch (error) {
    // Anything else (a stack exhausted by a pathological line) is unreadable too.
    return { ok: false, reason: error instanceof ShellSyntaxError ? error.message : "unreadable shell command" };
  }
  if (shared.commands.length === 0) {
    return { ok: false, reason: "empty command" };
  }
  return { ok: true, commands: shared.commands, loopVariables: shared.loopVariables };
}
