/**
 * Text that somebody else wrote, bounded before it is stored or shown.
 *
 * ONE OWNER FOR ONE RULE. `wire/envelope.ts` already had this rule for a peer's
 * display name in a chat, and the share profile needs the same rule for a name
 * and a description on a card. A second copy would be a second judgement about
 * which characters reorder a line, and the two would drift the first time one
 * of them learned something. So the rule moved here and the envelope imports
 * it; the envelope's `A2A_DISPLAY_NAME_MAX_CHARS` is re-exported from there so
 * no caller had to change.
 *
 * REFUSED RATHER THAN REPAIRED. Text that is too long or carries a reordering
 * character is not text with a problem, it is not what its author wrote, and
 * stripping characters out of it would render something nobody typed under an
 * attribution that claims to be exact. Null is what every caller already knows
 * what to do with: the envelope falls back to an honest remote attribution, the
 * share card falls back to the neutral card, and the publish RPC tells the
 * operator rather than silently changing their words.
 *
 * ONE NORMALIZATION, AND IT IS OPT-IN. A DESCRIPTION folds line breaks into
 * spaces before the check, because it is a paragraph on a card and an operator
 * who pastes two lines into a box meant for one has made a formatting choice,
 * not an attack. A NAME does not, and must not: a newline in a name is the
 * thing that would break the one-line marker an author is rendered into and let
 * a label read as a second instruction, and the envelope has refused it since
 * `{02n}` wrote that rule. Everything else in C0, C1 and the bidirectional set
 * is refused on both paths.
 */

/**
 * How long a name may be. The envelope's number, kept: it is generous for a
 * real name and far short of a payload, and the two surfaces render the same
 * kind of string in the same kind of space.
 */
export const A2A_DISPLAY_NAME_MAX_CHARS = 128;

/**
 * How long the description on a share card may be.
 *
 * A "light description" in the operator's words: a sentence or two saying what
 * this agent is for. Long enough for that and short enough that a card stays a
 * card; a peer that wants to send an essay is refused rather than given a
 * scrolling region on somebody else's screen.
 */
export const A2A_SHARE_DESCRIPTION_MAX_CHARS = 280;

/**
 * How long this instance's own name for a connection may be.
 *
 * Shorter than a share name because it is drawn beside one: in a shared chat
 * it follows the other side's name, and on the Connections page it sits on the
 * line under a shared agent's. It is a nickname, and a nickname that needs more
 * than this is a description.
 */
export const A2A_PEER_LABEL_MAX_CHARS = 64;

/**
 * Characters text may not contain.
 *
 * C0 and C1 controls, because one of them would break the single line this is
 * rendered into and let a label read as a second instruction. And the
 * bidirectional overrides, isolates and marks, because they reorder what a
 * reader sees without changing what the string is -- the classic way to make
 * one label render as another.
 *
 * And the INVISIBLE-BUT-NOT-REORDERING formatters, which are a quieter version
 * of the same trick: `U+200B`, `U+2060`, `U+2061-2064`, `U+FEFF` and `U+180E`
 * render as nothing at all, so `Gene<U+200B>ral` and `General` are two
 * different strings that no renderer draws differently. A peer could author a
 * share name visually identical to a local agent's while being a different
 * string, which is exactly the confusion the bidirectional set is refused for.
 *
 * `U+200D`, the zero-width JOINER, stays allowed: it is part of ordinary names
 * and of emoji sequences, and refusing it would refuse real names.
 *
 * WHAT THIS CANNOT REACH is homoglyph impersonation in plain ASCII -- a peer
 * may simply name its share `General`, or the name of a local agent, and no
 * character class can tell that apart from a legitimate name. The mitigation is
 * elsewhere and it is visual: the share card always draws a "Runs elsewhere"
 * badge and seeds the face on `a2a-share:<name>` so a collision cannot steal a
 * local agent's picture. That mitigation does NOT reach a model handed a list
 * of agent names, which is named as a limit in the section handoff rather than
 * left to be discovered.
 */
const UNSAFE_PEER_TEXT = /[\p{Cc}\u061C\u180E\u200B\u200E\u200F\u202A-\u202E\u2060-\u2064\u2066-\u2069\uFEFF]/u;

/**
 * `text` without the characters `readA2aPeerText` refuses, for a name this
 * instance writes itself and may later send (an agent's card name), so the
 * other side never refuses it.
 */
export function withoutUnsafePeerText(text: string): string {
  return text.replace(new RegExp(UNSAFE_PEER_TEXT.source, "gu"), "");
}

/** Line breaks, and the two Unicode separators that are also line breaks. */
const LINE_BREAKS = /[\r\n\u2028\u2029]+/g;

/**
 * Read one piece of somebody else's text, or null.
 *
 * `maxChars` is counted in CODE POINTS, not UTF-16 units, so an astral
 * character counts once and a name made of them is not held to half the length
 * of a Latin one. Not graphemes: this is a bound on how much somebody else may
 * send, and a joined sequence costing several is the honest count for that.
 */
export function readA2aPeerText(
  value: unknown,
  maxChars: number,
  options?: { foldLineBreaks?: boolean },
): string | null {
  if (typeof value !== "string") {
    return null;
  }
  const trimmed = (options?.foldLineBreaks ? value.replace(LINE_BREAKS, " ") : value).trim();
  if (!trimmed || UNSAFE_PEER_TEXT.test(trimmed)) {
    return null;
  }
  return Array.from(trimmed).length > maxChars ? null : trimmed;
}

/** A name for a card or a chat attribution, or null. */
export function readA2aDisplayName(value: unknown): string | null {
  return readA2aPeerText(value, A2A_DISPLAY_NAME_MAX_CHARS);
}

/**
 * A share card's description, or null.
 *
 * Line breaks fold into spaces: a card shows one paragraph, and somebody who
 * pasted two lines meant a description rather than an attack.
 */
export function readA2aShareDescription(value: unknown): string | null {
  return readA2aPeerText(value, A2A_SHARE_DESCRIPTION_MAX_CHARS, { foldLineBreaks: true });
}
