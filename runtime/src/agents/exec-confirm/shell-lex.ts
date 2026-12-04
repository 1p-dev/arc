/**
 * Split shell text into words the way the agent-confirm gate reads it, quotes
 * and substitutions kept as written (exec-confirm/shell-words.ts resolves them).
 * The scanners step over a quoted region, a substitution or a bracketed
 * expansion so that what is inside never splits a word.
 */

/** End of a `'...'` region that starts at `start`; the closing quote's index, or the last index. */
export function scanSingle(text: string, start: number): number {
  const end = text.indexOf("'", start + 1);
  return end < 0 ? text.length - 1 : end;
}

/** End of a `"..."` region that starts at `start`, stepping over escapes and substitutions. */
export function scanDouble(text: string, start: number): number {
  let index = start + 1;
  while (index < text.length) {
    const ch = text[index];
    if (ch === "\\") {
      index += 2;
      continue;
    }
    if (ch === "$" && text[index + 1] === "(") {
      index = scanBalanced(text, index + 1, "(", ")") + 1;
      continue;
    }
    if (ch === "`") {
      index = scanBacktick(text, index) + 1;
      continue;
    }
    if (ch === '"') {
      return index;
    }
    index += 1;
  }
  return text.length - 1;
}

export function scanBacktick(text: string, start: number): number {
  let index = start + 1;
  while (index < text.length) {
    if (text[index] === "\\") {
      index += 2;
      continue;
    }
    if (text[index] === "`") {
      return index;
    }
    index += 1;
  }
  return text.length - 1;
}

/** The index of the bracket closing the one at `start`, stepping over quotes inside. */
export function scanBalanced(text: string, start: number, open: string, close: string): number {
  let depth = 0;
  let index = start;
  while (index < text.length) {
    const ch = text[index];
    if (ch === "\\") {
      index += 2;
      continue;
    }
    if (ch === "'") {
      index = scanSingle(text, index) + 1;
      continue;
    }
    if (ch === '"') {
      index = scanDouble(text, index) + 1;
      continue;
    }
    if (ch === open) {
      depth += 1;
    } else if (ch === close) {
      depth -= 1;
      if (depth === 0) {
        return index;
      }
    }
    index += 1;
  }
  return text.length - 1;
}

/**
 * Split shell text into words, quotes and substitutions kept as written. With
 * `pieces`, the text is also cut into simple commands at unquoted `;`, `&`,
 * `|`, `(`, `)` and newlines (not at the `&` or `|` of a redirection), which
 * is how the gate reads a line the parser refused; without it, the result is
 * one piece. A `#` that starts a word runs
 * to the end of the line, and a backslash-newline joins two lines.
 */
export function lexShellWords(text: string, options: { pieces?: boolean } = {}): string[][] {
  const pieces: string[][] = [[]];
  let word = "";
  let inWord = false;
  const endWord = () => {
    if (inWord) {
      pieces[pieces.length - 1].push(word);
    }
    word = "";
    inWord = false;
  };
  const endPiece = () => {
    endWord();
    if (pieces[pieces.length - 1].length > 0) {
      pieces.push([]);
    }
  };
  const take = (from: number, to: number) => {
    word += text.slice(from, to + 1);
    inWord = true;
  };
  let index = 0;
  while (index < text.length) {
    const ch = text[index];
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
      const end = scanSingle(text, index);
      take(index, end);
      index = end + 1;
      continue;
    }
    if (ch === '"') {
      const end = scanDouble(text, index);
      take(index, end);
      index = end + 1;
      continue;
    }
    if (ch === "$" && (next === "(" || next === "{")) {
      const end = scanBalanced(text, index + 1, next, next === "(" ? ")" : "}");
      take(index, end);
      index = end + 1;
      continue;
    }
    if (ch === "`") {
      const end = scanBacktick(text, index);
      take(index, end);
      index = end + 1;
      continue;
    }
    if (ch === "#" && !inWord) {
      const end = text.indexOf("\n", index);
      index = end < 0 ? text.length : end;
      continue;
    }
    if (ch === "\n") {
      if (options.pieces) {
        endPiece();
      } else {
        endWord();
      }
      index += 1;
      continue;
    }
    if (/\s/u.test(ch)) {
      endWord();
      index += 1;
      continue;
    }
    // The `&` or `|` of a redirection (`2>&1`, `<&3`, `>|log`, `&>log`) ends
    // no command (until 2026-10-30 it did, and `rm -f 2>&1 $X` lost its `$X`).
    if (options.pieces && inWord && ((ch === "&" && /[<>]$/u.test(word)) || (ch === "|" && word.endsWith(">")))) {
      take(index, index);
      index += 1;
      continue;
    }
    if (options.pieces && ch === "&" && next === ">") {
      endWord();
      take(index, index);
      index += 1;
      continue;
    }
    // A bash extglob (`!(foo)`, `@(a|-r)`, `+(-|r)`, `?(x)`, `*(x)`) is one word, not a subshell.
    if (options.pieces && inWord && ch === "(" && /[!@+?*]$/u.test(word)) {
      const end = scanBalanced(text, index, "(", ")");
      take(index, end);
      index = end + 1;
      continue;
    }
    if (options.pieces && ";&|()".includes(ch)) {
      endPiece();
      index += 1;
      continue;
    }
    take(index, index);
    index += 1;
  }
  endWord();
  return pieces.filter((piece) => piece.length > 0);
}
