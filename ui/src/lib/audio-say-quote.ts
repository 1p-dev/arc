// The words an audio_say call spoke, shown in the voice quote a live call's
// [[e:say]] block wears (#78). The call's `text` argument is the transcript
// authority; the agent's reply text is only what it adds. Replies written
// before #78 repeated the spoken words as reply text, so when a reply's whole
// paragraphs say exactly those words they become the quote in place, rather
// than drawing the same words twice.

import { wrapSayBlock } from "@/components/assistant-ui/thread/parsing";

const PARAGRAPH_BREAK_RE = /\n[ \t]*\n/;

/** Case, punctuation, symbols and spacing do not distinguish two wordings. */
function normaliseComparableText(text: string): string {
  return text
    .normalize("NFKC")
    .toLocaleLowerCase()
    .replace(/[\p{P}\p{S}]+/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * `text` with the run of whole paragraphs that says `spoken` replaced by its
 * voice quote, or null when no such run exists.
 */
export function quoteSpokenParagraphs(text: string, spoken: string): string | null {
  const target = normaliseComparableText(spoken);
  if (!target) return null;
  const paragraphs = text.split(PARAGRAPH_BREAK_RE);
  const comparable = paragraphs.map(normaliseComparableText);

  for (let start = 0; start < paragraphs.length; start++) {
    if (!comparable[start]) continue;
    let joined = "";
    for (let end = start; end < paragraphs.length; end++) {
      if (comparable[end]) joined = joined ? `${joined} ${comparable[end]}` : comparable[end];
      if (joined === target) {
        return [...paragraphs.slice(0, start), wrapSayBlock(spoken), ...paragraphs.slice(end + 1)].join("\n\n");
      }
      if (!target.startsWith(joined)) break;
    }
  }
  return null;
}
