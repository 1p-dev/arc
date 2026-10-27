/**
 * An agent's emoji, as its contact card holds it (operator ruling,
 * 2026-10-27: "i want pictures and emoji on the cards OBVIOUSLY").
 *
 * ONE EMOJI, CHECKED ON WRITE AND ON READ. The emoji is drawn beside the
 * agent's name in every chat, sent as an acknowledgement reaction, matched as
 * a mention and written into outbound identities, so it is held to what one
 * emoji is: a single grapheme (a ZWJ family, a flag or a keycap counts once),
 * no whitespace, none of the control, direction or invisible characters a
 * connection refuses in a name (`a2a/peer-text.ts`), and at most
 * `AGENT_CARD_EMOJI_MAX_CODE_POINTS` code points, so a base character with a
 * hundred combining marks is not "one grapheme". Checked again on read
 * because a restored bundle writes the row as it came.
 *
 * A LEAF, like `agent-card-names.ts`, which reads the column with it: nothing
 * here but the peer-text rules.
 */

import { readA2aPeerText } from "../../a2a/peer-text.js";

/**
 * The most code points one emoji may take. The longest ordinary sequences (a
 * kiss with two skin tones, a subdivision flag) are ten or fewer.
 */
export const AGENT_CARD_EMOJI_MAX_CODE_POINTS = 16;

const segmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });

export type AgentCardEmojiCheck =
  | { ok: true; emoji: string | null }
  | { ok: false; code: "invalid_emoji"; message: string };

const REFUSED: AgentCardEmojiCheck = {
  ok: false,
  code: "invalid_emoji",
  message: "An agent's emoji is one emoji (such as 🦊), with no spaces or other text. Leave it empty for none.",
};

/**
 * Check an emoji about to be written. Null or empty clears it (`emoji: null`);
 * anything else is refused unless it is exactly one emoji-sized grapheme.
 */
export function checkAgentCardEmoji(value: unknown): AgentCardEmojiCheck {
  if (value === null || value === undefined) {
    return { ok: true, emoji: null };
  }
  if (typeof value !== "string") {
    return REFUSED;
  }
  const trimmed = value.trim();
  if (!trimmed) {
    return { ok: true, emoji: null };
  }
  if (/\s/u.test(trimmed) || readA2aPeerText(trimmed, AGENT_CARD_EMOJI_MAX_CODE_POINTS) !== trimmed) {
    return REFUSED;
  }
  let graphemes = 0;
  for (const _segment of segmenter.segment(trimmed)) {
    graphemes += 1;
    if (graphemes > 1) {
      return REFUSED;
    }
  }
  return { ok: true, emoji: trimmed };
}

/** The emoji a stored value holds, or undefined when it holds none it may. */
export function readAgentCardEmoji(value: unknown): string | undefined {
  const check = checkAgentCardEmoji(value);
  return check.ok ? (check.emoji ?? undefined) : undefined;
}
