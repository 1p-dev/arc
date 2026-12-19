import { wordsWithoutRedirects } from "./program-places.js";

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

export type ShellPiece = {
  words: string[];
  pipedTo: boolean;
};

const BLOCK_OPENERS = new Set(["{", "for", "while", "until", "if"]);
const BLOCK_CLOSERS = new Set(["}", "done", "fi"]);

function lex(text: string, splitPieces: boolean): ShellPiece[] {
  const pieces: ShellPiece[] = [];
  let current: string[] = [];
  let word = "";
  let inWord = false;
  const subshellStarts: number[] = [];
  const blockStarts: number[] = [];
  let lastClosedSubshell: [number, number] | null = null;
  const markRangePiped = (from: number, to: number) => {
    for (let at = from; at <= to; at += 1) {
      const piece = pieces[at];
      if (piece) {
        piece.pipedTo = true;
      }
    }
  };
  const endWord = () => {
    if (inWord) {
      current.push(word);
    }
    word = "";
    inWord = false;
  };
  const endPiece = (pipedTo: boolean) => {
    endWord();
    if (current.length > 0) {
      const pieceIndex = pieces.length;
      pieces.push({ words: current, pipedTo });
      const kept = wordsWithoutRedirects(current).map((at) => current[at] ?? "");
      if (lastClosedSubshell && kept.length === 0) {
        // Trailing redirections on a closed subshell, e.g. `(echo '...') 2>&1 | sh`.
        if (pipedTo) {
          markRangePiped(lastClosedSubshell[0], lastClosedSubshell[1]);
        }
        lastClosedSubshell = null;
      } else {
        lastClosedSubshell = null;
        for (const token of kept) {
          if (BLOCK_OPENERS.has(token)) {
            blockStarts.push(pieceIndex);
          } else {
            break;
          }
        }
        if (kept.length === 1 && BLOCK_CLOSERS.has(kept[0] ?? "")) {
          const start = blockStarts.pop();
          if (start !== undefined && pipedTo) {
            markRangePiped(start, pieceIndex);
          }
        }
      }
      current = [];
    } else if (pipedTo) {
      if (lastClosedSubshell) {
        markRangePiped(lastClosedSubshell[0], lastClosedSubshell[1]);
        lastClosedSubshell = null;
      } else if (pieces.length > 0) {
        const last = pieces[pieces.length - 1];
        if (last) {
          last.pipedTo = true;
        }
      }
    } else {
      lastClosedSubshell = null;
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
      if (splitPieces) {
        endPiece(false);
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
    if (ch === "<" && next === "<" && text[index + 2] === "<") {
      if (inWord && !/^\d+$/u.test(word)) {
        endWord();
      }
      take(index, index + 2);
      endWord();
      index += 3;
      continue;
    }
    // The `&` or `|` of a redirection (`2>&1`, `<&3`, `>|log`, `&>log`) ends
    // no command (until 2026-10-30 it did, and `rm -f 2>&1 $X` lost its `$X`).
    if (splitPieces && inWord && ((ch === "&" && /[<>]$/u.test(word)) || (ch === "|" && word.endsWith(">")))) {
      take(index, index);
      index += 1;
      continue;
    }
    if (splitPieces && ch === "&" && next === ">") {
      endWord();
      take(index, index);
      index += 1;
      continue;
    }
    // A bash extglob (`!(foo)`, `@(a|-r)`, `+(-|r)`, `?(x)`, `*(x)`) is one word, not a subshell.
    if (splitPieces && inWord && ch === "(" && /[!@+?*]$/u.test(word)) {
      const end = scanBalanced(text, index, "(", ")");
      take(index, end);
      index = end + 1;
      continue;
    }
    if (splitPieces && ";&|()".includes(ch)) {
      if (ch === "(") {
        endPiece(false);
        subshellStarts.push(pieces.length);
        index += 1;
        continue;
      }
      if (ch === ")") {
        endPiece(false);
        const start = subshellStarts.pop();
        if (start !== undefined && pieces.length > start) {
          lastClosedSubshell = [start, pieces.length - 1];
        }
        index += 1;
        continue;
      }
      const pipe = ch === "|" && next !== "|";
      endPiece(pipe);
      const twoChar =
        (ch === "|" && (next === "|" || next === "&")) || (ch === "&" && next === "&") || (ch === ";" && next === ";");
      index += twoChar ? 2 : 1;
      continue;
    }
    take(index, index);
    index += 1;
  }
  endPiece(false);
  return pieces;
}

/** Split shell text into simple-command pieces, recording whether each pipes into the next. */
export function lexShellPieces(text: string): ShellPiece[] {
  return lex(text, true);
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
  return lex(text, options.pieces === true).map((piece) => piece.words);
}
