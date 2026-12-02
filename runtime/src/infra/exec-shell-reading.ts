/**
 * A reading of a POSIX shell command line, enough to tell which files it
 * writes: its simple commands with their words and redirections, the text fed
 * to them through here-documents and here-strings, and the command lines
 * nested in `$(...)`, backquotes and process substitutions.
 *
 * It runs nothing and never throws. What it cannot follow it marks: a word
 * whose value depends on an expansion is opaque, and a quote or
 * here-document left open makes the reading incomplete.
 */

export type ShellWord = {
  /** The word with its quotes removed; expansions stay as written. */
  text: string;
  /** Its value comes from an expansion other than `$HOME`, so it is unknown here. */
  opaque: boolean;
  /** It has an unquoted glob character. */
  glob: boolean;
  /** Some of it was quoted or escaped. */
  quoted: boolean;
};

export type ShellRedirect = { op: string; target: ShellWord };

export type ShellSimpleCommand = {
  words: ShellWord[];
  redirects: ShellRedirect[];
  /** Here-document bodies and here-strings: text the program reads. */
  input: string[];
  /** True only when every input redirection was a quoted here-document (`<<'EOF'`, `<<"EOF"`, `<<\EOF`). */
  inputQuoted?: boolean;
  /** Inside a substitution, or a loop or conditional (the strict reading only). */
  nested?: "substitution" | "compound";
  /** Where it starts in the line (the strict reading only; null when it can't be found). */
  offset?: number | null;
};

export type ShellReading = {
  commands: ShellSimpleCommand[];
  /** Command lines nested in substitutions, to be read in their turn. */
  nested: string[];
  /** False when a quote, substitution or here-document was left open. */
  complete: boolean;
  /** True only when the strict POSIX shell parser accepted the command line. */
  parseOk?: boolean;
  /** The variables the line settles for its command at each index (the strict reading only). */
  variablesAt?: (index: number) => Map<string, string[]>;
};

type WordFlags = { opaque?: boolean; glob?: boolean; quoted?: boolean };

type PendingHeredoc = {
  delimiter: string;
  stripTabs: boolean;
  quoted: boolean;
  command: ShellSimpleCommand;
};

const NAME_START = /[A-Za-z_]/u;
const NAME_CHAR = /[A-Za-z0-9_]/u;

/** The index of the `)` that closes the `(` at `open`, or -1. Quotes and escapes are skipped. */
function closingParen(source: string, open: number): number {
  let depth = 0;
  for (let i = open; i < source.length; i += 1) {
    const ch = source[i];
    if (ch === "\\") {
      i += 1;
      continue;
    }
    if (ch === "'") {
      const close = source.indexOf("'", i + 1);
      if (close === -1) {
        return -1;
      }
      i = close;
      continue;
    }
    if (ch === '"') {
      for (i += 1; i < source.length && source[i] !== '"'; i += 1) {
        if (source[i] === "\\") {
          i += 1;
        }
      }
      continue;
    }
    if (ch === "(") {
      depth += 1;
    } else if (ch === ")") {
      depth -= 1;
      if (depth === 0) {
        return i;
      }
    }
  }
  return -1;
}

/** The index of the backquote that closes the one at `open`, or -1. */
function closingBackquote(source: string, open: number): number {
  for (let i = open + 1; i < source.length; i += 1) {
    if (source[i] === "\\") {
      i += 1;
      continue;
    }
    if (source[i] === "`") {
      return i;
    }
  }
  return -1;
}

/** The command lines an unquoted here-document body would run while it is expanded. */
function substitutionsIn(text: string): string[] {
  const found: string[] = [];
  for (let i = 0; i < text.length; i += 1) {
    if (text[i] === "\\") {
      i += 1;
      continue;
    }
    if (text[i] === "$" && text[i + 1] === "(") {
      const close = closingParen(text, i + 1);
      found.push(text.slice(i + 2, close === -1 ? text.length : close));
      i = close === -1 ? text.length : close;
      continue;
    }
    if (text[i] === "`") {
      const close = closingBackquote(text, i);
      found.push(text.slice(i + 1, close === -1 ? text.length : close));
      i = close === -1 ? text.length : close;
    }
  }
  return found;
}

export function readShellCommand(source: string): ShellReading {
  const commands: ShellSimpleCommand[] = [];
  const nested: string[] = [];
  const heredocs: PendingHeredoc[] = [];
  let complete = true;
  let current: ShellSimpleCommand = { words: [], redirects: [], input: [] };
  let word: ShellWord | null = null;
  let redirectOp: string | null = null;

  const extend = (text: string, flags: WordFlags = {}) => {
    word ??= { text: "", opaque: false, glob: false, quoted: false };
    word.text += text;
    word.opaque ||= flags.opaque === true;
    word.glob ||= flags.glob === true;
    word.quoted ||= flags.quoted === true;
  };

  const endWord = () => {
    const done = word;
    word = null;
    if (!done) {
      return;
    }
    const op = redirectOp;
    redirectOp = null;
    if (op === "<<" || op === "<<-") {
      heredocs.push({
        delimiter: done.text,
        stripTabs: op === "<<-",
        quoted: done.quoted,
        command: current,
      });
    } else if (op === "<<<") {
      current.input.push(done.text);
    } else if (op) {
      current.redirects.push({ op, target: done });
    } else {
      current.words.push(done);
    }
  };

  const endCommand = () => {
    endWord();
    redirectOp = null;
    commands.push(current);
    current = { words: [], redirects: [], input: [] };
  };

  // Reads the here-document bodies that start at `start`; returns where the
  // command line goes on after them.
  const readBodies = (start: number): number => {
    let at = start;
    while (heredocs.length > 0) {
      const doc = heredocs.shift() as PendingHeredoc;
      const lines: string[] = [];
      let closed = false;
      while (at < source.length) {
        const newline = source.indexOf("\n", at);
        const end = newline === -1 ? source.length : newline;
        const line = source.slice(at, end).replace(/\r$/u, "");
        at = newline === -1 ? source.length : newline + 1;
        if ((doc.stripTabs ? line.replace(/^\t+/u, "") : line) === doc.delimiter) {
          closed = true;
          break;
        }
        lines.push(line);
      }
      const body = lines.join("\n");
      doc.command.input.push(body);
      if (!doc.quoted) {
        nested.push(...substitutionsIn(body));
      }
      complete &&= closed;
    }
    return at;
  };

  // `$...` at `start`, inside double quotes or not; returns the next index.
  const readDollar = (start: number, quoted: boolean): number => {
    const next = source[start + 1];
    if (next === "(") {
      const close = closingParen(source, start + 1);
      if (close === -1) {
        complete = false;
        nested.push(source.slice(start + 2));
        extend(source.slice(start), { opaque: true, quoted });
        return source.length;
      }
      if (source[start + 2] !== "(") {
        nested.push(source.slice(start + 2, close));
      }
      extend(source.slice(start, close + 1), { opaque: true, quoted });
      return close + 1;
    }
    if (next === "{") {
      const close = source.indexOf("}", start + 2);
      if (close === -1) {
        complete = false;
        extend(source.slice(start), { opaque: true, quoted });
        return source.length;
      }
      const text = source.slice(start, close + 1);
      extend(text, { opaque: text !== "${HOME}", quoted });
      return close + 1;
    }
    if (next === "'" && !quoted) {
      // ANSI-C quoting: a quoted literal, escapes left as written.
      let i = start + 2;
      while (i < source.length && source[i] !== "'") {
        i += source[i] === "\\" ? 2 : 1;
      }
      if (i >= source.length) {
        complete = false;
      }
      extend(source.slice(start + 2, Math.min(i, source.length)), { quoted: true });
      return i + 1;
    }
    if (next !== undefined && NAME_START.test(next)) {
      let i = start + 1;
      while (i < source.length && NAME_CHAR.test(source[i] ?? "")) {
        i += 1;
      }
      const text = source.slice(start, i);
      extend(text, { opaque: text !== "$HOME", quoted });
      return i;
    }
    if (next !== undefined && /[0-9@*#?$!-]/u.test(next)) {
      extend(source.slice(start, start + 2), { opaque: true, quoted });
      return start + 2;
    }
    extend("$", { quoted });
    return start + 1;
  };

  const readBackquote = (start: number, quoted: boolean): number => {
    const close = closingBackquote(source, start);
    if (close === -1) {
      complete = false;
      nested.push(source.slice(start + 1));
      extend(source.slice(start), { opaque: true, quoted });
      return source.length;
    }
    nested.push(source.slice(start + 1, close));
    extend(source.slice(start, close + 1), { opaque: true, quoted });
    return close + 1;
  };

  const readDoubleQuoted = (start: number): number => {
    extend("", { quoted: true });
    let i = start + 1;
    while (i < source.length) {
      const ch = source[i];
      if (ch === '"') {
        return i + 1;
      }
      if (ch === "\\" && i + 1 < source.length && '$`"\\\n'.includes(source[i + 1] ?? "")) {
        if (source[i + 1] !== "\n") {
          extend(source[i + 1] ?? "", { quoted: true });
        }
        i += 2;
        continue;
      }
      if (ch === "$") {
        i = readDollar(i, true);
        continue;
      }
      if (ch === "`") {
        i = readBackquote(i, true);
        continue;
      }
      extend(ch ?? "", { quoted: true });
      i += 1;
    }
    complete = false;
    return source.length;
  };

  const readRedirect = (start: number): number => {
    // A number just before the operator names a descriptor, not a word.
    if (word && !word.quoted && /^\d+$/u.test(word.text)) {
      word = null;
    }
    endWord();
    const rest = source.slice(start);
    const op = ["<<<", "<<-", "&>>", "<<", ">>", ">|", ">&", "<&", "<>", "&>", "<", ">"].find(
      (candidate) => rest.startsWith(candidate),
    ) as string;
    let i = start + op.length;
    if (op === ">&" || op === "<&") {
      // `2>&1` and `>&-` duplicate or close a descriptor; `>&file` writes a file.
      const target = /^\s*(?:\d+|-)(?=$|[\s;&|()<>])/u.exec(source.slice(i));
      if (target) {
        return i + target[0].length;
      }
      redirectOp = op === ">&" ? ">" : "<";
      return i;
    }
    redirectOp = op;
    return i;
  };

  let i = 0;
  while (i < source.length) {
    const ch = source[i] ?? "";
    const next = source[i + 1];
    if (ch === "\n") {
      endCommand();
      i = heredocs.length > 0 ? readBodies(i + 1) : i + 1;
      continue;
    }
    if (ch === " " || ch === "\t" || ch === "\r") {
      endWord();
      i += 1;
      continue;
    }
    if (ch === "#" && word === null) {
      const newline = source.indexOf("\n", i);
      i = newline === -1 ? source.length : newline;
      continue;
    }
    if (ch === "\\") {
      if (next !== "\n" && next !== undefined) {
        extend(next, { quoted: true });
      }
      i += 2;
      continue;
    }
    if (ch === "'") {
      const close = source.indexOf("'", i + 1);
      if (close === -1) {
        complete = false;
        extend(source.slice(i + 1), { quoted: true });
        break;
      }
      extend(source.slice(i + 1, close), { quoted: true });
      i = close + 1;
      continue;
    }
    if (ch === '"') {
      i = readDoubleQuoted(i);
      continue;
    }
    if (ch === "$") {
      i = readDollar(i, false);
      continue;
    }
    if (ch === "`") {
      i = readBackquote(i, false);
      continue;
    }
    if ((ch === "<" || ch === ">") && next === "(") {
      const close = closingParen(source, i + 1);
      if (close === -1) {
        complete = false;
        nested.push(source.slice(i + 2));
        extend(source.slice(i), { opaque: true });
        break;
      }
      nested.push(source.slice(i + 2, close));
      extend(source.slice(i, close + 1), { opaque: true });
      i = close + 1;
      continue;
    }
    if (ch === "<" || ch === ">" || (ch === "&" && next === ">")) {
      i = readRedirect(i);
      continue;
    }
    if (ch === ";" || ch === "|" || ch === "&" || ch === "(" || ch === ")") {
      endCommand();
      i += 1;
      continue;
    }
    extend(ch, { glob: ch === "*" || ch === "?" || ch === "[" });
    i += 1;
  }
  endCommand();
  if (heredocs.length > 0) {
    complete = false;
    heredocs.length = 0;
  }

  return {
    commands: commands.filter(
      (command) =>
        command.words.length > 0 || command.redirects.length > 0 || command.input.length > 0,
    ),
    nested,
    complete,
  };
}
