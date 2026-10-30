import { effectiveProgramIndex } from "../../canon/exec-permission-modes.js";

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

/** The `find` actions that run the words after them as a command. */
export const FIND_EXEC_ACTIONS = new Set(["-exec", "-execdir", "-ok", "-okdir"]);

/** A redirection with its target in the same word (`2>&1`, `>/dev/null`, `<list`). */
export const ATTACHED_REDIRECT = /^\d*(?:>>?|<<?<?|>\||&>>?|>&|<&)./u;
/** A redirection whose target is the next word (`2> err.log`). */
export const BARE_REDIRECT = /^\d*(?:>>?|<<?<?|>\||&>>?|>&|<&)$/u;

/**
 * Where a simple command's words sit once its redirections are taken out, as
 * a lexed command keeps them, and before the program too (`2>/dev/null $c
 * -rf zz`, `<list read -aT`); until 2026-10-30 such a word was read as the
 * program.
 */
export function wordsWithoutRedirects(words: readonly string[]): number[] {
  const kept: number[] = [];
  for (let index = 0; index < words.length; index += 1) {
    const word = words[index] ?? "";
    if (BARE_REDIRECT.test(word)) {
      index += 1;
    } else if (!ATTACHED_REDIRECT.test(word)) {
      kept.push(index);
    }
  }
  return kept;
}

/**
 * Where the programs one simple command runs sit among its words (a parsed
 * argv, or lexed words with their quotes): its own program, past a leading
 * `{`, `do` or `then` and past launchers (`sudo`, `env A=1`, `xargs`,
 * `command`), and the one each `find -exec` runs. Until 2026-10-30 the gate
 * looked for `rm` in the first word only, so `sudo rm -f "$X"`, `{ rm -f $X; }`
 * and `c=rm; find . -exec $c -rf {} +` went unasked.
 */
export function programPlaces(words: readonly string[]): number[] {
  const kept = wordsWithoutRedirects(words);
  const plain = kept.map((index) => (words[index] ?? "").replace(/['"\\]/gu, ""));
  let start = 0;
  while (start < kept.length && COMPOUND_KEYWORDS.has(words[kept[start] ?? -1] ?? "")) {
    start += 1;
  }
  const places: number[] = [];
  const add = (from: number) => {
    const found = effectiveProgramIndex(plain.slice(from));
    if (found >= 0) {
      places.push(kept[from + found] ?? -1);
    }
  };
  add(start);
  plain.forEach((word, index) => {
    if (FIND_EXEC_ACTIONS.has(word)) {
      add(index + 1);
    }
  });
  return places;
}
