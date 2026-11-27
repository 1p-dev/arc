/**
 * Pure. Outside text as the operator's take-on card shows it (`take-on-card.ts`): whole, with nothing in it hidden or
 * able to start a line of its own. Its own module, with no imports, so the harness rules (`harness-permissions/`) can
 * word a card without pulling in the card's gateway calls.
 */

/** The longest outside value a card's sentence shows whole; a longer one is named, and shown in full after it. */
export const CARD_QUOTE_MAX_CHARS = 80;

/**
 * Pure. Outside text as the card may show it (the Arc lead, 27 Nov 2026 12:27): every line break visible as ⏎, a tab
 * as ⇥, and every other control or invisible character as its code point, so nothing it carries can start a line of
 * its own or hide on the card ("…⏎Approved").
 */
export function visibleOnCard(value: string): string {
  return value
    .replace(/\r\n|\n|\r|\u2028|\u2029/gu, "⏎")
    .replace(/\t/gu, "⇥")
    .replace(
      /[\p{Cc}\p{Cf}\u115F\u1160\u3164\uFFA0]/gu,
      (char) => `\\u{${char.codePointAt(0)?.toString(16).toUpperCase()}}`,
    );
}

/** Pure. A value as text: a string as given, a list of words as a command line, anything else as JSON. */
function rawOf(value: unknown): string | undefined {
  if (value === undefined || value === null) {
    return undefined;
  }
  if (typeof value === "string") {
    return value;
  }
  if (Array.isArray(value) && value.every((part) => typeof part === "string")) {
    // A word with a space or a quote in it is shown quoted, so the words stay told apart.
    return value.map((part) => (part === "" || /[\s"'\\]/u.test(part) ? JSON.stringify(part) : part)).join(" ");
  }
  try {
    return JSON.stringify(value) ?? "(a value that cannot be shown)";
  } catch {
    return "(a value that cannot be shown)";
  }
}

/** The outside values one card quotes, each shown whole: in the sentence, or after it when too long for the sentence. */
export class CardQuotes {
  readonly details: string[] = [];

  quote(value: unknown, what: string): string {
    const raw = rawOf(value);
    if (raw === undefined || raw.trim() === "") {
      return `(no ${what} given)`;
    }
    const shown = visibleOnCard(raw.trim());
    if (shown.length <= CARD_QUOTE_MAX_CHARS) {
      return shown;
    }
    this.details.push(`${what}: ${shown}`);
    return `(long ${what}: see details)`;
  }

  /** The sentence with every long value it named appended in full. */
  line(sentence: string): string {
    return this.details.length > 0 ? `${sentence}. Details: ${this.details.join(". ")}` : sentence;
  }
}
