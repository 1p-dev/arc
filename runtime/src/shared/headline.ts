/**
 * A headline: the short, human-readable line a journal entry or a teammate
 * message carries, the row the operator's org view shows ("Waits on Frank:
 * merge #178"). One owner for its shape, shared by the gateway, which
 * normalizes what arrives (`normalizeHeadline`), and the web app, which may
 * fall back to the first line of a note or message for a row that has none
 * (`fallbackHeadline`). The runtime never stores a fallback: a row written
 * without a headline has none.
 *
 * Pure, with no runtime imports, so `ui/` imports this same file.
 *
 * Length is counted in Unicode code points, and a cut never splits a
 * grapheme (an emoji with its modifiers or joiners, a letter with its
 * combining marks), so a cut headline never ends in half a character.
 */

/** The most a headline holds, in code points. */
export const HEADLINE_MAX_CHARS = 60;

/** Any run of whitespace (line breaks, tabs, spaces, NEL): each folds to one space. */
const FOLD = /[\s\u0085]+/gu;

export type NormalizedHeadline = {
  /** The headline as it is kept; null when nothing was given or only whitespace. */
  headline: string | null;
  /** True when it was longer than `HEADLINE_MAX_CHARS` and was cut to fit. */
  cut: boolean;
};

/** Code points in `text`. */
export function headlineLength(text: string): number {
  return Array.from(text).length;
}

/** One line: trimmed, with every run of line breaks, tabs and spaces folded to a single space. */
function oneLine(text: string): string {
  return text.replace(FOLD, " ").trim();
}

type Segmenter = { segment: (text: string) => Iterable<{ segment: string }> };

/** The grapheme segmenter, where the platform has one (Node 16+, every current browser). */
function graphemeSegmenter(): Segmenter | null {
  const intl = Intl as unknown as { Segmenter?: new (locale?: string, options?: object) => Segmenter };
  return intl.Segmenter ? new intl.Segmenter(undefined, { granularity: "grapheme" }) : null;
}

/** The longest start of `text` of at most `max` code points that ends on a grapheme boundary. */
function cutToFit(text: string, max: number): string {
  const segmenter = graphemeSegmenter();
  const pieces: Iterable<string> = segmenter
    ? Array.from(segmenter.segment(text), (piece) => piece.segment)
    : Array.from(text);
  let kept = "";
  let count = 0;
  for (const piece of pieces) {
    const size = headlineLength(piece);
    if (count + size > max) {
      break;
    }
    kept += piece;
    count += size;
  }
  return kept;
}

/**
 * What a writer gave as its headline, as it is kept: trimmed, line breaks and
 * tabs folded to single spaces, and cut at `HEADLINE_MAX_CHARS` when longer,
 * with `cut` saying so. Whitespace alone is no headline.
 */
export function normalizeHeadline(raw: string): NormalizedHeadline {
  const line = oneLine(raw);
  if (!line) {
    return { headline: null, cut: false };
  }
  if (headlineLength(line) <= HEADLINE_MAX_CHARS) {
    return { headline: line, cut: false };
  }
  // A first grapheme longer than the limit on its own (a letter under dozens of marks) leaves nothing.
  return { headline: cutToFit(line, HEADLINE_MAX_CHARS).trimEnd() || null, cut: true };
}

/** Where the first sentence of `line` ends: after a full stop, question or exclamation mark followed by a space. */
const SENTENCE_END = /[.!?。！？](?=\s)/u;

/**
 * A headline for a row written without one, made at read time from its note
 * or message: the first line, or its first sentence, cut at a word boundary
 * to fit `HEADLINE_MAX_CHARS` with "…" at its end when it was cut. Null when
 * the text holds nothing to show.
 */
export function fallbackHeadline(text: string): string | null {
  const firstLine = text.split(/\r\n|\r|\n|\u2028|\u2029/).find((line) => line.trim()) ?? "";
  let line = oneLine(firstLine);
  const end = SENTENCE_END.exec(line);
  if (end) {
    line = line.slice(0, end.index + end[0].length);
  }
  if (!line) {
    return null;
  }
  if (headlineLength(line) <= HEADLINE_MAX_CHARS) {
    return line;
  }
  // Room for the ellipsis.
  const room = cutToFit(line, HEADLINE_MAX_CHARS - 1);
  const space = room.lastIndexOf(" ");
  // A word boundary when there is one in the second half; else the cut itself, a word too long to keep whole.
  const kept = space >= room.length / 2 ? room.slice(0, space) : room;
  const shown = kept.trimEnd().replace(/[\s,;:.!?-]+$/u, "");
  // Nothing left but the ellipsis: a first grapheme longer than the room (a letter under dozens of marks, which
  // `normalizeHeadline` also gives no headline), or a run of punctuation. A bare "…" is no headline.
  return shown ? `${shown}…` : null;
}
