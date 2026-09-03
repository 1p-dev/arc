/**
 * What of the agent's reply reaches the provider's speech, chunk by chunk.
 *
 * The rule is channel-voice's, the same one the browser call's voice-bot
 * enforces (services/voice-bot, SayFilterProcessor): only text inside
 * `[[e:say]] ... [[/e:say]]` is spoken. Everything outside a say block is
 * chat-only: it stays in the transcript (the runner stores the whole reply)
 * and never reaches the provider. A reply with no say block speaks nothing.
 * An unclosed block closes at the end of the reply. `[hangup]` anywhere ends
 * the call after the reply; `[speed:X.X]` anywhere sets the speed; both are
 * stripped.
 *
 * The provider speaks the SSE stream as it arrives, so a filler sentence in
 * its own say block reaches the caller the moment the block's text does,
 * before the tools run; and because a marker can straddle two chunks, only
 * what might be the start of one is held back.
 *
 * Pure: `push` returns what may be forwarded now, `finish` flushes the rest.
 */

export const SAY_OPEN = "[[e:say]]";
export const SAY_CLOSE = "[[/e:say]]";
const HANGUP_TAG = "[hangup]";
const SPEED_TAG_RE = /^\[speed:\s*([0-9]+(?:\.[0-9]+)?)\s*\]/;

export type SpokenStreamState = {
  /** The agent asked to hang up after this reply. */
  hangup: boolean;
  /** The last speed the agent set, if any. */
  speed?: number;
  /** Characters forwarded to speech, for the hang-up grace estimate. */
  spokenChars: number;
  /** Characters kept for the chat only (outside any say block, tags aside). */
  chatOnlyChars: number;
  /** Whether the reply opened a say block at all; without one nothing is spoken. */
  sawSayBlock: boolean;
};

export type SpokenStreamFilter = {
  push: (delta: string) => string;
  finish: () => string;
  readonly state: SpokenStreamState;
};

/** Could this text still grow into one of the markers or tags we act on? */
function isMarkerPrefix(text: string, markers: readonly string[]): boolean {
  if (text.length === 0) {
    return false;
  }
  if (markers.some((marker) => marker.length > text.length && marker.startsWith(text))) {
    return true;
  }
  return /^\[(?:s(?:p(?:e(?:e(?:d(?::\s*[0-9.]*\s*)?)?)?)?)?)?$/.test(text);
}

export function createSpokenStreamFilter(): SpokenStreamFilter {
  const state: SpokenStreamState = { hangup: false, spokenChars: 0, chatOnlyChars: 0, sawSayBlock: false };
  let inside = false;
  let pending = "";

  /** Strip a control tag at the head of `text`, recording it. Returns its length, or 0. */
  const consumeTag = (text: string): number => {
    if (text.startsWith(HANGUP_TAG)) {
      state.hangup = true;
      return HANGUP_TAG.length;
    }
    const speed = SPEED_TAG_RE.exec(text);
    if (speed) {
      const value = Number(speed[1]);
      if (Number.isFinite(value)) {
        state.speed = value;
      }
      return speed[0].length;
    }
    return 0;
  };

  const consume = (buffer: string, flush: boolean): { out: string; rest: string } => {
    let out = "";
    let cursor = 0;
    while (cursor < buffer.length) {
      const open = buffer.indexOf("[", cursor);
      const plain = open === -1 ? buffer.slice(cursor) : buffer.slice(cursor, open);
      if (inside) {
        out += plain;
      } else {
        state.chatOnlyChars += plain.length;
      }
      if (open === -1) {
        cursor = buffer.length;
        break;
      }
      const candidate = buffer.slice(open);
      const tagLength = consumeTag(candidate);
      if (tagLength > 0) {
        cursor = open + tagLength;
        continue;
      }
      const marker = inside ? SAY_CLOSE : SAY_OPEN;
      if (candidate.startsWith(marker)) {
        inside = !inside;
        if (inside) {
          state.sawSayBlock = true;
        }
        cursor = open + marker.length;
        continue;
      }
      if (!flush && isMarkerPrefix(candidate, [marker, HANGUP_TAG])) {
        // Might be a marker or tag cut by the chunk boundary: hold it.
        return { out, rest: candidate };
      }
      // An ordinary bracket: it belongs to whichever side we are on.
      if (inside) {
        out += "[";
      } else {
        state.chatOnlyChars += 1;
      }
      cursor = open + 1;
    }
    return { out, rest: "" };
  };

  return {
    state,
    push(delta: string): string {
      const { out, rest } = consume(pending + delta, false);
      pending = rest;
      state.spokenChars += out.length;
      return out;
    },
    finish(): string {
      const { out } = consume(pending, true);
      pending = "";
      state.spokenChars += out.length;
      return out;
    },
  };
}

/** Split a whole reply at once (the non-streaming path). */
export function filterSpokenText(text: string): { text: string; state: SpokenStreamState } {
  const filter = createSpokenStreamFilter();
  const out = filter.push(text) + filter.finish();
  return { text: out, state: filter.state };
}
