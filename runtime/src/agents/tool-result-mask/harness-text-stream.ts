import { scrubHarnessText } from "./harness-text.js";

/**
 * A harness's reply or thinking as it streams, masked as the whole will be (`harness-text.ts`): only the part of the
 * text so far that no stored value or secret could still be completing is shown, so a value split across chunks never
 * goes out in pieces (security re-read of lane J, G1). What is held back is a stored value's possible start at the
 * end, an unclosed PEM block, and the word being written; it is shown as soon as the text goes on past it, and all of
 * it when the text ends (`end`).
 */

const PEM_BEGIN = "-----BEGIN ";
const PEM_END = "-----END ";

/** Where in `text` the part that may still be completing a secret starts; `text.length` when none. */
export function harnessTextSafeCut(text: string, values: readonly string[]): number {
  let cut = text.length;
  // The earliest place the text's end is the start of a stored value that is longer than what is there.
  for (const value of values) {
    const first = value[0];
    if (!first) {
      continue;
    }
    for (let at = text.indexOf(first, Math.max(0, text.length - value.length + 1)); at !== -1 && at < cut; ) {
      if (value.startsWith(text.slice(at))) {
        cut = at;
        break;
      }
      at = text.indexOf(first, at + 1);
    }
  }
  // A whole value that runs across the cut is held whole.
  for (let moved = true; moved; ) {
    moved = false;
    for (const value of values) {
      const start = value ? text.lastIndexOf(value, cut - 1) : -1;
      if (start !== -1 && start < cut && start + value.length > cut) {
        cut = start;
        moved = true;
      }
    }
  }
  // A PEM block still open.
  const begin = text.lastIndexOf(PEM_BEGIN, cut);
  if (begin !== -1 && text.indexOf(PEM_END, begin) === -1) {
    cut = Math.min(cut, begin);
  }
  // The word being written: a token's shape is known only once it ends.
  if (cut === text.length && !/\s$/u.test(text)) {
    const space = Math.max(text.lastIndexOf(" "), text.lastIndexOf("\n"), text.lastIndexOf("\t"));
    cut = space + 1;
  } else if (cut < text.length) {
    const head = text.slice(0, cut);
    if (!/\s$/u.test(head)) {
      cut = Math.max(head.lastIndexOf(" "), head.lastIndexOf("\n"), head.lastIndexOf("\t")) + 1;
    }
  }
  return cut;
}

export type HarnessTextStream = {
  /** The whole text so far: what of it is safe to show, masked, and what that adds to what was shown. */
  next(whole: string): { text: string; delta: string };
  /** The text ended: all of it, masked, and what that adds to what was shown. */
  end(whole: string): { text: string; delta: string };
  /** Whether anything was shown. */
  readonly started: boolean;
};

export function createHarnessTextStream(values: () => readonly string[]): HarnessTextStream {
  let shown = "";
  const show = (safe: string, ended: boolean) => {
    if (safe.startsWith(shown)) {
      const delta = safe.slice(shown.length);
      shown = safe;
      return { text: safe, delta };
    }
    // A masked text that no longer extends what was shown (a shape found across words, such as a flag and its value):
    // nothing more while the text goes on, and at its end what follows the part they share. What was shown held no
    // secret when it was shown, so a reader that appends deltas may read a word twice, never a value.
    if (!ended) {
      return { text: safe, delta: "" };
    }
    let shared = 0;
    while (shared < shown.length && shared < safe.length && shown[shared] === safe[shared]) {
      shared += 1;
    }
    shown = safe;
    return { text: safe, delta: safe.slice(shared) };
  };
  return {
    next(whole) {
      const current = values();
      return show(scrubHarnessText(whole.slice(0, harnessTextSafeCut(whole, current)), current), false);
    },
    end(whole) {
      return show(scrubHarnessText(whole, values()), true);
    },
    get started() {
      return shown.length > 0;
    },
  };
}
