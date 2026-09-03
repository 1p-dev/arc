/**
 * What of the agent's reply reaches the provider's speech, chunk by chunk.
 *
 * The provider speaks the SSE stream as it arrives, so in-band tags must be
 * taken out before they are heard, and a tag can straddle two chunks. This
 * filter buffers only what might be the start of a tag and passes everything
 * else through at once. Tags today (channel-voice): `[hangup]`, which ends
 * the call after the reply, and `[speed:X.X]`. Build step 6 adds the
 * `[[e:say]]` split, which is the same buffering with a longer opener.
 *
 * Pure: `push` returns what may be forwarded now, `finish` flushes the rest.
 */

const HANGUP_TAG = "[hangup]";
const SPEED_TAG_RE = /^\[speed:\s*([0-9]+(?:\.[0-9]+)?)\s*\]/;

export type SpokenStreamState = {
  /** The agent asked to hang up after this reply. */
  hangup: boolean;
  /** The last speed the agent set, if any. */
  speed?: number;
  /** Characters actually forwarded to speech, for the hang-up grace estimate. */
  spokenChars: number;
};

export type SpokenStreamFilter = {
  push: (delta: string) => string;
  finish: () => string;
  readonly state: SpokenStreamState;
};

/** Could this text still grow into one of the tags we strip? */
function isTagPrefix(text: string): boolean {
  if (text.length === 0) {
    return false;
  }
  if (HANGUP_TAG.startsWith(text)) {
    return true;
  }
  return /^\[(?:s(?:p(?:e(?:e(?:d(?::\s*[0-9.]*\s*)?)?)?)?)?)?$/.test(text);
}

export function createSpokenStreamFilter(): SpokenStreamFilter {
  const state: SpokenStreamState = { hangup: false, spokenChars: 0 };
  let pending = "";

  const consume = (buffer: string, flush: boolean): { out: string; rest: string } => {
    let out = "";
    let cursor = 0;
    while (cursor < buffer.length) {
      const open = buffer.indexOf("[", cursor);
      if (open === -1) {
        out += buffer.slice(cursor);
        cursor = buffer.length;
        break;
      }
      out += buffer.slice(cursor, open);
      const candidate = buffer.slice(open);
      if (candidate.startsWith(HANGUP_TAG)) {
        state.hangup = true;
        cursor = open + HANGUP_TAG.length;
        continue;
      }
      const speed = SPEED_TAG_RE.exec(candidate);
      if (speed) {
        const value = Number(speed[1]);
        if (Number.isFinite(value)) {
          state.speed = value;
        }
        cursor = open + speed[0].length;
        continue;
      }
      if (!flush && isTagPrefix(candidate)) {
        // Might be a tag cut by the chunk boundary: hold it.
        return { out, rest: candidate };
      }
      // An ordinary bracket: pass it and carry on after it.
      out += "[";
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

/** Strip the tags from a whole reply at once (the non-streaming path). */
export function filterSpokenText(text: string): { text: string; state: SpokenStreamState } {
  const filter = createSpokenStreamFilter();
  const out = filter.push(text) + filter.finish();
  return { text: out, state: filter.state };
}
