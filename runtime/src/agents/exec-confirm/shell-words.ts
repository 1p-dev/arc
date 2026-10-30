/**
 * Shell words as the confirm gate reads them (exec-confirm/gate.ts).
 *
 * The allowlist parser hands back words with their quotes already removed, so
 * it cannot say whether `$HOME/x` was quoted, whether `*.log` is a pattern or a
 * literal name, or whether `'$x'` expands at all. The gate needs exactly that
 * to work out what a delete would remove, so this module keeps the quotes:
 * `lexShellWords` (shell-lex.ts) splits text into words as written, and `resolveShellWord`
 * turns one word into the path it names, the way bash would expand it, without
 * running anything. A word whose value is only known when the line runs (a
 * command substitution, a variable the line itself sets, a brace list) comes
 * back unresolved with the reason in words, never guessed.
 */

import { scanBalanced, scanDouble, scanSingle } from "./shell-lex.js";

/** Characters bash treats as a pattern when they are not quoted. */
const GLOB_CHARS = "*?[";

/**
 * A variable's value as the line would see it: the string, `undefined` when it
 * is unset (and expands to nothing), or `null` when it cannot be known before
 * the line runs.
 */
export type WordScope = { variable: (name: string) => string | undefined | null };

export type ResolvedWord =
  /** A plain path, with every expansion done. */
  | { kind: "literal"; value: string }
  /** A pattern bash would match against the filesystem; literal pattern characters are backslash-escaped. */
  | { kind: "glob"; pattern: string }
  /** The word expands to nothing and is no operand at all (`$UNSET`, `""`). */
  | { kind: "none" }
  | { kind: "unresolved"; reason: string };

class Unresolvable extends Error {}

/** Backslash-escape what the glob matcher would otherwise read as a pattern. */
export function escapeGlob(text: string): string {
  let out = "";
  for (const ch of text) {
    out += GLOB_CHARS.includes(ch) || ch === "\\" ? `\\${ch}` : ch;
  }
  return out;
}

/** The literal text of an escaped pattern. */
export function unescapeGlob(pattern: string): string {
  return pattern.replace(/\\(.)/gsu, "$1");
}

/** Whether `{` at `start` opens a brace expansion (`{a,b}`, `{1..3}`) rather than a literal brace. */
function opensBraceExpansion(word: string, start: number): boolean {
  const end = scanBalanced(word, start, "{", "}");
  if (word[end] !== "}") {
    return false;
  }
  return /,|\.\./u.test(word.slice(start + 1, end));
}

/**
 * Resolve one word to what bash would pass the program, as far as it can be
 * known without running anything: quotes removed, `~` and `$NAME`, `${NAME}`
 * and `${NAME:-word}` expanded through `scope`, and unquoted `*`, `?` and
 * `[...]` kept as a pattern. Anything else that is decided at run time makes
 * the word unresolved, with the reason.
 */
export function resolveShellWord(raw: string, scope: WordScope): ResolvedWord {
  let out = "";
  let glob = false;
  const literal = (text: string) => {
    out += escapeGlob(text);
  };
  const value = (name: string): string | undefined => {
    // `$_` is the shell's last argument, not a variable anybody set.
    const found = name === "_" ? null : scope.variable(name);
    if (found === null) {
      throw new Unresolvable(`the variable ${name} is set in this line, so its value is known only when it runs`);
    }
    return found;
  };
  // Unquoted, an expansion is split into words and matched as a pattern; one
  // that would split or match is not one path, so it is not resolved here.
  const expanded = (text: string | undefined, quoted: boolean) => {
    const content = text ?? "";
    if (!quoted && /\s/u.test(content)) {
      throw new Unresolvable("a variable here holds spaces, so it splits into several words");
    }
    if (!quoted && /[*?[]/u.test(content)) {
      throw new Unresolvable("a variable here holds a pattern, which is matched only when it runs");
    }
    literal(content);
  };
  const dollar = (index: number, quoted: boolean): number => {
    const next = raw[index + 1];
    if (next === "(") {
      throw new Unresolvable("a command substitution decides this word when it runs");
    }
    // `$'\x2dr'` and `$"..."` are decoded by the shell, so `$'-r'` is `-r`, not `$-r`.
    if (!quoted && (next === "'" || next === '"')) {
      throw new Unresolvable("a $'...' or $\"...\" quote is decoded only when the line runs");
    }
    if (next === "{") {
      const end = scanBalanced(raw, index + 1, "{", "}");
      const inner = raw.slice(index + 2, end);
      const match = /^([A-Za-z_]\w*)(?:(:?[-=])(.*))?$/su.exec(inner);
      if (!match) {
        throw new Unresolvable(`the expansion \${${inner}} is worked out only when it runs`);
      }
      const [, name, operator, fallback] = match;
      let current = value(name);
      if (operator) {
        const useFallback = operator.startsWith(":") ? !current : current === undefined;
        if (useFallback) {
          if (/[$`'"\\*?[{~]/u.test(fallback ?? "")) {
            throw new Unresolvable(`the default in \${${inner}} is worked out only when it runs`);
          }
          current = fallback ?? "";
        }
      }
      expanded(current, quoted);
      return end + 1;
    }
    const name = /^[A-Za-z_]\w*/u.exec(raw.slice(index + 1))?.[0];
    if (name) {
      expanded(value(name), quoted);
      return index + 1 + name.length;
    }
    if (next !== undefined && /[0-9@*#?$!_-]/u.test(next)) {
      throw new Unresolvable(`$${next} is set only when the line runs`);
    }
    literal("$");
    return index + 1;
  };
  try {
    let index = 0;
    if (raw.startsWith("~")) {
      const slash = raw.indexOf("/");
      const user = raw.slice(1, slash < 0 ? raw.length : slash);
      if (user !== "") {
        throw new Unresolvable(`~${user} names another account's home`);
      }
      const home = value("HOME");
      if (!home) {
        throw new Unresolvable("~ needs HOME, which is not set");
      }
      literal(home);
      index = slash < 0 ? raw.length : slash;
    }
    while (index < raw.length) {
      const ch = raw[index];
      if (ch === "\\") {
        literal(raw[index + 1] ?? "");
        index += 2;
      } else if (ch === "'") {
        const end = scanSingle(raw, index);
        literal(raw.slice(index + 1, end));
        index = end + 1;
      } else if (ch === '"') {
        const end = scanDouble(raw, index);
        let at = index + 1;
        while (at < end) {
          const inner = raw[at];
          if (inner === "\\" && '$`"\\\n'.includes(raw[at + 1] ?? "")) {
            literal(raw[at + 1] ?? "");
            at += 2;
          } else if (inner === "$") {
            at = dollar(at, true);
          } else if (inner === "`") {
            throw new Unresolvable("a command substitution decides this word when it runs");
          } else {
            literal(inner);
            at += 1;
          }
        }
        index = end + 1;
      } else if (ch === "$") {
        index = dollar(index, false);
      } else if (ch === "`") {
        throw new Unresolvable("a command substitution decides this word when it runs");
      } else if (GLOB_CHARS.includes(ch)) {
        out += ch;
        glob = true;
        index += 1;
      } else if (ch === "{" && opensBraceExpansion(raw, index)) {
        throw new Unresolvable("a brace list expands into several words");
      } else {
        literal(ch);
        index += 1;
      }
    }
  } catch (error) {
    if (error instanceof Unresolvable) {
      return { kind: "unresolved", reason: error.message };
    }
    throw error;
  }
  if (out === "") {
    // `rm -rf $UNSET` and `rm -rf ""` name nothing: the first loses the word,
    // the second is refused by rm, and neither may read as the cwd.
    return { kind: "none" };
  }
  return glob ? { kind: "glob", pattern: out } : { kind: "literal", value: unescapeGlob(out) };
}
