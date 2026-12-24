import { isDynamicProgramWord, programNameOf, runsCode, SHELL_PROGRAMS } from "../../canon/exec-permission-modes.js";
import { ATTACHED_REDIRECT, BARE_REDIRECT, programPlaces, wordsWithoutRedirects } from "./program-places.js";

/**
 * Blank shell text that is data rather than a command before the
 * recursive-delete text scans read the line (T-8048b4f2041e; T-5e1f0c7a9b24;
 * T-1202-guard-delete-false-holds).
 *
 * The delete guard is a speed bump, not a security boundary (rules.md, 2 Dec
 * 2026): text inside quoted string arguments and heredoc bodies is data, not a
 * command, so it should not trigger a confirm. Real recursive forced deletes —
 * including `rm` itself, shell `-c`/heredoc/`| sh`, `eval`, and `$(...)` or
 * backtick substitutions inside double quotes or unquoted heredocs — stay
 * unblanked.
 *
 * Blanking replaces characters with spaces while keeping length, quotes and
 * newlines intact so segment raw slices still align with the original command.
 */

const MAX_DEPTH = 6;
/** A word that runs text in this shell: `eval`, `source` or `.`. */
const RUNS_TEXT_AS_SHELL = /(?:^|[\s;&|(){}`"'])(?:eval|source|\.)(?=[\s;&|)]|$)/u;
const MAX_NEST_DEPTH = 32;
/** Programs whose quoted arguments may be code, deletions or variable definitions. */
const KEEP_QUOTED_ARGS = new Set([
  "alias",
  "declare",
  "eval",
  "export",
  "flock",
  "local",
  "read",
  "readonly",
  "rm",
  "runuser",
  "ssh",
  "su",
  "typeset",
]);

type QuotedSpan = { open: number; close: number; kind: "single" | "double" };
type Word = { text: string; start: number; quotes: QuotedSpan[] };
type Heredoc = {
  delimiter: string;
  quoted: boolean;
  strip: boolean;
  unreadable: boolean;
  body: [number, number];
  closed: boolean;
};
type Piece = {
  words: Word[];
  heredocs: Heredoc[];
  pipedTo: boolean;
  substitutions: Array<[number, number]>;
};

function isShellProgram(name: string): boolean {
  return SHELL_PROGRAMS.has(name) || name === "pwsh" || name === "powershell";
}

function bare(word: string): string {
  return word.replace(/['"\\]/gu, "");
}

function unquoteDelimiter(raw: string): string {
  let out = "";
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i] ?? "";
    if (ch === "'") {
      const end = raw.indexOf("'", i + 1);
      if (end < 0) {
        out += raw.slice(i + 1);
        break;
      }
      out += raw.slice(i + 1, end);
      i = end;
    } else if (ch === '"') {
      i += 1;
      while (i < raw.length && raw[i] !== '"') {
        if (raw[i] === "\\" && i + 1 < raw.length && /[$`"\\]/u.test(raw[i + 1] ?? "")) {
          out += raw[i + 1];
          i += 2;
        } else {
          out += raw[i];
          i += 1;
        }
      }
    } else if (ch === "\\" && i + 1 < raw.length) {
      out += raw[i + 1];
      i += 1;
    } else {
      out += ch;
    }
  }
  return out;
}

function findBacktickClose(text: string, start: number, limit: number): number {
  let i = start + 1;
  while (i < limit) {
    if (text[i] === "\\") {
      i += 2;
      continue;
    }
    if (text[i] === "`") {
      return i;
    }
    i += 1;
  }
  return -1;
}

function findDoubleClose(text: string, open: number, limit: number, depth = 0): number {
  if (depth > MAX_NEST_DEPTH) {
    return -1;
  }
  let i = open + 1;
  while (i < limit) {
    const ch = text[i];
    if (ch === "\\") {
      i += 2;
      continue;
    }
    if (ch === "$" && text[i + 1] === "(") {
      const end = findBalancedClose(text, i + 1, "(", ")", limit, depth + 1);
      if (end < 0) {
        return -1;
      }
      i = end + 1;
      continue;
    }
    if (ch === "`") {
      const end = findBacktickClose(text, i, limit);
      if (end < 0) {
        return -1;
      }
      i = end + 1;
      continue;
    }
    if (ch === '"') {
      return i;
    }
    i += 1;
  }
  return -1;
}

function findBalancedClose(text: string, start: number, open: string, close: string, limit: number, depth = 0): number {
  if (depth > MAX_NEST_DEPTH) {
    return -1;
  }
  let level = 0;
  let i = start;
  let pendingHeredocs: Array<{ delimiter: string; strip: boolean }> = [];
  while (i < limit) {
    const ch = text[i];
    if (ch === "\\") {
      i += 2;
      continue;
    }
    if (ch === "$" && text[i + 1] === "'") {
      let end = i + 2;
      while (end < limit && text[end] !== "'") {
        end += text[end] === "\\" ? 2 : 1;
      }
      if (end >= limit) {
        return -1;
      }
      i = end + 1;
      continue;
    }
    if (ch === "'") {
      const end = text.indexOf("'", i + 1);
      if (end < 0 || end >= limit) {
        return -1;
      }
      i = end + 1;
      continue;
    }
    if (ch === '"') {
      const end = findDoubleClose(text, i, limit, depth + 1);
      if (end < 0) {
        return -1;
      }
      i = end + 1;
      continue;
    }
    if (open === "(" && ch === "<" && text[i + 1] === "<") {
      if (i + 2 < limit && text[i + 2] === "<") {
        i += 3;
        continue;
      }
      const strip = i + 2 < limit && text[i + 2] === "-";
      let j = i + (strip ? 3 : 2);
      while (j < limit && (text[j] === " " || text[j] === "\t")) {
        j += 1;
      }
      let raw = "";
      while (j < limit) {
        const dch = text[j] ?? "";
        if (dch === "'") {
          const end = text.indexOf("'", j + 1);
          if (end < 0 || end >= limit) {
            return -1;
          }
          raw += text.slice(j, end + 1);
          j = end + 1;
        } else if (dch === '"') {
          const end = findDoubleClose(text, j, limit, depth + 1);
          if (end < 0) {
            return -1;
          }
          raw += text.slice(j, end + 1);
          j = end + 1;
        } else if (dch === "\\" && j + 1 < limit && text[j + 1] !== "\n") {
          raw += text.slice(j, j + 2);
          j += 2;
        } else if (/[\s<>&|;()]/u.test(dch)) {
          break;
        } else {
          raw += dch;
          j += 1;
        }
      }
      if (raw.length > 0 && !/[\n$]/u.test(raw)) {
        pendingHeredocs.push({ delimiter: unquoteDelimiter(raw), strip });
      }
      i = j;
      continue;
    }
    if (open === "(" && ch === "\n" && pendingHeredocs.length > 0) {
      let at = i + 1;
      for (const heredoc of pendingHeredocs) {
        let closed = false;
        while (at <= limit) {
          const nl = text.indexOf("\n", at);
          const stop = nl < 0 || nl >= limit ? limit : nl;
          const line = text.slice(at, stop);
          if ((heredoc.strip ? line.replace(/^\t+/u, "") : line) === heredoc.delimiter) {
            at = nl < 0 || nl >= limit ? limit : nl + 1;
            closed = true;
            break;
          }
          if (nl < 0 || nl >= limit) {
            at = limit;
            break;
          }
          at = nl + 1;
        }
        if (!closed) {
          return -1;
        }
      }
      pendingHeredocs = [];
      i = at;
      continue;
    }
    if (ch === open) {
      level += 1;
    } else if (ch === close) {
      level -= 1;
      if (level === 0) {
        return i;
      }
    }
    i += 1;
  }
  return -1;
}

/**
 * The end of an arithmetic `(( … ))` opened at `start`: the index of its last `)`, or -1 when the parentheses do not
 * close on `))`. Its `<<` is a shift, never a here-document, so it is skipped whole.
 */
function findArithmeticClose(text: string, start: number, limit: number): number {
  let level = 0;
  for (let i = start; i < limit; i += 1) {
    const ch = text[i];
    if (ch === "(") {
      level += 1;
    } else if (ch === ")") {
      level -= 1;
      if (level === 0) {
        return i > start + 2 && text[i - 1] === ")" ? i : -1;
      }
    } else if (ch === "\n" || ch === "'" || ch === '"' || ch === "`") {
      return -1;
    }
  }
  return -1;
}

function lexPieces(text: string, rangeStart: number, rangeEnd: number): Piece[] {
  const pieces: Piece[] = [];
  let piece: Piece = { words: [], heredocs: [], pipedTo: false, substitutions: [] };
  let word = "";
  let wordStart = -1;
  let wordQuotes: QuotedSpan[] = [];
  let pending: Array<{ heredoc: Omit<Heredoc, "body" | "closed">; owner: Piece }> = [];
  let expectDelimiter: { strip: boolean } | null = null;
  const subshellStarts: number[] = [];
  const blockStarts: number[] = [];
  let lastClosedSubshell: [number, number] | null = null;
  const blockOpeners = new Set(["{", "for", "while", "until", "if", "case"]);
  const blockClosers = new Set(["}", "done", "fi", "esac"]);
  const markRangePiped = (from: number, to: number) => {
    for (let at = from; at <= to; at += 1) {
      const item = pieces[at];
      if (item) {
        item.pipedTo = true;
      }
    }
  };

  const endWord = () => {
    if (wordStart >= 0) {
      if (expectDelimiter) {
        // A `$` in a delimiter (such as `<<$'PY'`) is literal in bash, not ANSI-C quoted.
        pending.push({
          heredoc: {
            delimiter: unquoteDelimiter(word),
            quoted: /['"\\]/u.test(word),
            strip: expectDelimiter.strip,
            unreadable: /[\n$]/u.test(word),
          },
          owner: piece,
        });
        expectDelimiter = null;
      }
      piece.words.push({ text: word, start: wordStart, quotes: wordQuotes });
    }
    word = "";
    wordStart = -1;
    wordQuotes = [];
  };

  const endPiece = (pipe: boolean) => {
    endWord();
    expectDelimiter = null;
    if (piece.words.length > 0 || piece.heredocs.length > 0 || piece.substitutions.length > 0) {
      const pieceIndex = pieces.length;
      piece.pipedTo = pipe;
      pieces.push(piece);
      const texts = piece.words.map((entry) => entry.text);
      const kept = wordsWithoutRedirects(texts).map((at) => texts[at] ?? "");
      if (lastClosedSubshell && kept.length === 0 && piece.heredocs.length === 0 && piece.substitutions.length === 0) {
        // Trailing redirections on a closed subshell, e.g. `(echo '...') 2>&1 | sh`.
        if (pipe) {
          markRangePiped(lastClosedSubshell[0], lastClosedSubshell[1]);
        }
        lastClosedSubshell = null;
      } else {
        lastClosedSubshell = null;
        for (const token of kept) {
          if (blockOpeners.has(token)) {
            blockStarts.push(pieceIndex);
          } else {
            break;
          }
        }
        if (kept.length === 1 && blockClosers.has(kept[0] ?? "")) {
          const start = blockStarts.pop();
          if (start !== undefined && pipe) {
            markRangePiped(start, pieceIndex);
          }
        }
      }
      piece = { words: [], heredocs: [], pipedTo: false, substitutions: [] };
    } else if (pipe) {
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
    if (wordStart < 0) {
      wordStart = from;
    }
    word += text.slice(from, to + 1);
  };

  let index = rangeStart;
  while (index < rangeEnd) {
    const ch = text[index] ?? "";
    const next = index + 1 < rangeEnd ? text[index + 1] : undefined;

    if (ch === "\\") {
      if (next === "\n") {
        index += 2;
        continue;
      }
      if (index + 1 < rangeEnd) {
        take(index, index + 1);
        index += 2;
      } else {
        take(index, index);
        index += 1;
      }
      continue;
    }

    if (ch === "$" && next === "'") {
      let end = index + 2;
      while (end < rangeEnd && text[end] !== "'") {
        end += text[end] === "\\" ? 2 : 1;
      }
      if (end >= rangeEnd) {
        take(index, rangeEnd - 1);
        index = rangeEnd;
        continue;
      }
      take(index, end);
      wordQuotes.push({ open: index + 1, close: end, kind: "single" });
      index = end + 1;
      continue;
    }

    if (ch === "'") {
      const end = text.indexOf("'", index + 1);
      if (end < 0 || end >= rangeEnd) {
        take(index, rangeEnd - 1);
        index = rangeEnd;
        continue;
      }
      take(index, end);
      wordQuotes.push({ open: index, close: end, kind: "single" });
      index = end + 1;
      continue;
    }

    if (ch === '"' || (ch === "$" && next === '"')) {
      const open = ch === "$" ? index + 1 : index;
      const close = findDoubleClose(text, open, rangeEnd);
      if (close < 0) {
        take(index, rangeEnd - 1);
        index = rangeEnd;
        continue;
      }
      take(index, close);
      wordQuotes.push({ open, close, kind: "double" });
      index = close + 1;
      continue;
    }

    // An arithmetic `(( … ))` command: its `<<` is a shift, not a here-document. (`$(( … ))` is bounded by the `$(`
    // path below, which reads no here-document past its own close.)
    if (ch === "(" && next === "(" && wordStart < 0) {
      const end = findArithmeticClose(text, index, rangeEnd);
      if (end >= 0) {
        endPiece(false);
        take(index, end);
        index = end + 1;
        continue;
      }
    }

    if (ch === "$" && next === "(") {
      const end = findBalancedClose(text, index + 1, "(", ")", rangeEnd);
      if (end < 0) {
        take(index, rangeEnd - 1);
        index = rangeEnd;
        continue;
      }
      take(index, end);
      piece.substitutions.push([index + 2, end]);
      index = end + 1;
      continue;
    }

    if (ch === "`") {
      const end = findBacktickClose(text, index, rangeEnd);
      if (end < 0) {
        take(index, rangeEnd - 1);
        index = rangeEnd;
        continue;
      }
      take(index, end);
      piece.substitutions.push([index + 1, end]);
      index = end + 1;
      continue;
    }

    if (ch === "$" && next === "{") {
      const end = findBalancedClose(text, index + 1, "{", "}", rangeEnd);
      if (end < 0) {
        take(index, rangeEnd - 1);
        index = rangeEnd;
        continue;
      }
      take(index, end);
      index = end + 1;
      continue;
    }

    if ((ch === "<" || ch === ">") && next === "(") {
      endWord();
      const end = findBalancedClose(text, index + 1, "(", ")", rangeEnd);
      if (end < 0) {
        take(index, rangeEnd - 1);
        index = rangeEnd;
        continue;
      }
      take(index, end);
      piece.substitutions.push([index + 2, end]);
      endWord();
      index = end + 1;
      continue;
    }

    if (ch === "#" && wordStart < 0) {
      const nl = text.indexOf("\n", index);
      index = nl < 0 || nl >= rangeEnd ? rangeEnd : nl;
      continue;
    }

    if (ch === "<" && next === "<") {
      if (wordStart >= 0 && !/^\d+$/u.test(word)) {
        endWord();
      }
      if (index + 2 < rangeEnd && text[index + 2] === "<") {
        take(index, index + 2);
        endWord();
        index += 3;
        continue;
      }
      const strip = index + 2 < rangeEnd && text[index + 2] === "-";
      take(index, index + (strip ? 2 : 1));
      endWord();
      expectDelimiter = { strip };
      index += strip ? 3 : 2;
      continue;
    }

    if (ch === "&" && next === ">") {
      endWord();
      const append = index + 2 < rangeEnd && text[index + 2] === ">";
      take(index, index + (append ? 2 : 1));
      endWord();
      index += append ? 3 : 2;
      continue;
    }

    if (ch === ">" || ch === "<") {
      if (wordStart >= 0 && !/^\d+$/u.test(word)) {
        endWord();
      }
      const two =
        (ch === ">" && (next === ">" || next === "|" || next === "&")) ||
        (ch === "<" && (next === "&" || next === ">"));
      take(index, index + (two ? 1 : 0));
      endWord();
      index += two ? 2 : 1;
      continue;
    }

    if (ch === "\n") {
      endWord();
      expectDelimiter = null;
      if (pending.length > 0) {
        let at = index + 1;
        for (const { heredoc, owner } of pending) {
          const bodyStart = at;
          let bodyEnd = rangeEnd;
          let closed = false;
          while (at <= rangeEnd) {
            const nl = text.indexOf("\n", at);
            const stop = nl < 0 || nl >= rangeEnd ? rangeEnd : nl;
            const line = text.slice(at, stop);
            if ((heredoc.strip ? line.replace(/^\t+/u, "") : line) === heredoc.delimiter) {
              bodyEnd = at;
              at = nl < 0 || nl >= rangeEnd ? rangeEnd : nl + 1;
              closed = true;
              break;
            }
            if (nl < 0 || nl >= rangeEnd) {
              at = rangeEnd;
              break;
            }
            at = nl + 1;
          }
          // bash joins `\<newline>` before matching an unquoted delimiter (`P\` + `Y` ends `<<PY`).
          const unreadable = heredoc.unreadable || (!heredoc.quoted && text.slice(bodyStart, bodyEnd).includes("\\\n"));
          owner.heredocs.push({
            ...heredoc,
            unreadable,
            body: [bodyStart, Math.max(bodyStart, bodyEnd)],
            closed,
          });
        }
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

    if (ch === "|" && next === "&") {
      endPiece(true);
      index += 2;
      continue;
    }

    if (";&|()".includes(ch)) {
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
      endPiece(ch === "|" && next !== "|");
      index += ch === next && (ch === "|" || ch === "&" || ch === ";") ? 2 : 1;
      continue;
    }

    take(index, index);
    index += 1;
  }

  endWord();
  if (piece.words.length > 0 || piece.heredocs.length > 0 || piece.substitutions.length > 0) {
    pieces.push(piece);
  }
  return pieces;
}

function pieceProgramWords(piece: Piece): { places: number[]; words: string[] } {
  const texts = piece.words.map((word) => word.text);
  const places = programPlaces(texts);
  return { places, words: places.map((place) => texts[place] ?? "") };
}

function pieceRunsShell(piece: Piece): boolean {
  if (
    pieceProgramWords(piece).words.some((word) => {
      const name = programNameOf(bare(word));
      return (
        isShellProgram(name) ||
        name === "eval" ||
        name === "source" ||
        name === "." ||
        name === "ssh" ||
        name === "su" ||
        name === "runuser"
      );
    })
  ) {
    return true;
  }
  const texts = piece.words.map((word) => word.text);
  return wordsWithoutRedirects(texts).some((index) => {
    const word = piece.words[index];
    if (!word || word.quotes.length > 0) {
      return false;
    }
    const name = programNameOf(bare(word.text));
    return isShellProgram(name) || name === "ssh";
  });
}

function pipedToShell(pieces: readonly Piece[], index: number): boolean {
  let at = index;
  while (pieces[at]?.pipedTo && at + 1 < pieces.length) {
    at += 1;
    const downstream = pieces[at];
    if (downstream && pieceRunsShell(downstream)) {
      return true;
    }
  }
  return false;
}

function blankChar(units: string[], index: number): void {
  if (units[index] !== "\n") {
    units[index] = " ";
  }
}

function blankLiteralRange(units: string[], start: number, end: number): void {
  for (let i = start; i < end; i += 1) {
    blankChar(units, i);
  }
}

function blankExpandableRange(text: string, units: string[], start: number, end: number, depth: number): void {
  let i = start;
  while (i < end) {
    const ch = text[i];
    if (ch === "\\") {
      blankChar(units, i);
      if (i + 1 < end) {
        blankChar(units, i + 1);
      }
      i += 2;
      continue;
    }
    if (ch === "$" && text[i + 1] === "(") {
      const close = findBalancedClose(text, i + 1, "(", ")", end);
      if (close < 0) {
        break;
      }
      blankRange(text, units, i + 2, close, depth + 1);
      i = close + 1;
      continue;
    }
    if (ch === "`") {
      const close = findBacktickClose(text, i, end);
      if (close < 0) {
        break;
      }
      blankRange(text, units, i + 1, close, depth + 1);
      i = close + 1;
      continue;
    }
    // `${S:=-r}` or `${S=-r}` assigns in the shell that expands it (a double-quoted argument, or an unquoted
    // here-document a builtin reads), so `rm -f $S` after it may get `-r`: kept for the loose scan to read.
    if (ch === "$" && text[i + 1] === "{") {
      const close = findBalancedClose(text, i + 1, "{", "}", end);
      const inner = close >= 0 ? text.slice(i + 2, close) : "";
      // A single-word default is kept: `-r` can be a flag, and `x` as IFS can split one out of a later word.
      if (close >= 0 && /^!?[A-Za-z_][A-Za-z0-9_]*(?:\[[^\]]*\])?:?=/u.test(inner) && !/[\s`]|\$\(/u.test(inner)) {
        i = close + 1;
        continue;
      }
      // Such a default still sets its name. `NAME:=` or `NAME[` is kept without the `${`: a second mention, so the
      // line does not pin that name, and no `$` that would read as a built program and unpin every other name too.
      // The subscript is read on as text, so a `$(…)` in it stays code. `${!NAME:=…}` can set any name: it becomes
      // `${!}`, which pins nothing on the line and, being closed, hides no line after it in a here-document.
      const header = /^\$\{(!?)[A-Za-z_]\w*(?:\[(?=[^\]]*\]:?=)|:?=)/u.exec(text.slice(i, end));
      if (header) {
        const next = i + header[0].length;
        if (header[1]) {
          units[i + 3] = "}";
          blankLiteralRange(units, i + 4, next);
        } else {
          blankLiteralRange(units, i, i + 2);
        }
        i = next;
        continue;
      }
    }
    blankChar(units, i);
    i += 1;
  }
}

function blankRange(text: string, units: string[], start: number, end: number, depth: number): void {
  if (depth > MAX_DEPTH || start >= end) {
    return;
  }
  const pieces = lexPieces(text, start, end);
  for (let index = 0; index < pieces.length; index += 1) {
    const piece = pieces[index];
    if (!piece) {
      continue;
    }
    const toShell = pipedToShell(pieces, index);
    // A substitution in a piece that runs a shell, or feeds one, may be the shell's code (`bash <(cat <<'EOF' …)`,
    // `sh <(echo 'rm …')`): its text is kept whole, never blanked as data.
    if (!toShell && !pieceRunsShell(piece)) {
      for (const [subStart, subEnd] of piece.substitutions) {
        blankRange(text, units, subStart, subEnd, depth + 1);
      }
    }

    if (!toShell && !pieceRunsShell(piece)) {
      for (const heredoc of piece.heredocs) {
        if (!heredoc.closed || heredoc.unreadable) {
          continue;
        }
        const [bodyStart, bodyEnd] = heredoc.body;
        if (heredoc.quoted) {
          blankLiteralRange(units, bodyStart, bodyEnd);
        } else {
          blankExpandableRange(text, units, bodyStart, bodyEnd, depth);
        }
      }
    }

    const { places, words: programWords } = pieceProgramWords(piece);
    const keepQuotes =
      toShell ||
      places.length === 0 ||
      programWords.some(
        (word) =>
          isDynamicProgramWord(word) ||
          runsCode(programNameOf(bare(word))) ||
          KEEP_QUOTED_ARGS.has(programNameOf(bare(word))),
      );
    if (keepQuotes) {
      continue;
    }

    const firstProgram = places[0] ?? 0;
    for (let wordIndex = firstProgram + 1; wordIndex < piece.words.length; wordIndex += 1) {
      const word = piece.words[wordIndex];
      if (!word) {
        continue;
      }
      if (BARE_REDIRECT.test(word.text)) {
        wordIndex += 1;
        continue;
      }
      if (ATTACHED_REDIRECT.test(word.text)) {
        continue;
      }
      for (const span of word.quotes) {
        if (span.kind === "single") {
          blankLiteralRange(units, span.open + 1, span.close);
        } else {
          blankExpandableRange(text, units, span.open + 1, span.close, depth);
        }
      }
    }
  }
}

/**
 * The line with only its top-level quoted-delimiter here-document bodies
 * (`<<'EOF'`, `<<"EOF"`, `<<\EOF`) that feed no shell blanked, newlines kept.
 * Such a body is literal bytes on a program's input: no expansion in it runs,
 * so a name written in it (Python's `\S`, a `%S` format) is no assignment the
 * shell makes. Unquoted bodies are kept: `${S:=-r}` or `${IFS:=x}` in one
 * assigns when a builtin reads it. A line that runs `eval`, `source` or `.`
 * anywhere outside the bodies is returned whole, since any body may reach the
 * shell through them (`eval "$(cat <<'EOF' ...)"`, `. <(cat <<'EOF' ...)`).
 */
export function blankQuotedHeredocBodies(command: string): string {
  if (!command.includes("<<")) {
    return command;
  }
  try {
    const units = command.split("");
    const pieces = lexPieces(command, 0, command.length);
    for (const [index, piece] of pieces.entries()) {
      if (pipedToShell(pieces, index) || pieceRunsShell(piece)) {
        continue;
      }
      for (const heredoc of piece.heredocs) {
        if (heredoc.quoted && heredoc.closed && !heredoc.unreadable) {
          blankLiteralRange(units, heredoc.body[0], heredoc.body[1]);
        }
      }
    }
    const blanked = units.join("");
    return RUNS_TEXT_AS_SHELL.test(blanked) ? command : blanked;
  } catch {
    return command;
  }
}

/** The line with its data regions (quoted arguments and non-shell heredoc bodies) blanked to spaces, newlines kept. */
export function blankShellData(command: string): string {
  try {
    const units = command.split("");
    blankRange(command, units, 0, command.length, 0);
    return units.join("");
  } catch {
    return command;
  }
}
