/**
 * What of the agent's reply reaches the provider's speech, chunk by chunk.
 *
 * The rule is channel-voice's, the same one the browser call's voice-bot
 * enforces (services/voice-bot, SayFilterProcessor): only text inside
 * `[[e:say]] ... [[/e:say]]` is spoken. The single-bracket spelling
 * (`[e:say]` ... `[/e:say]`) opens and closes a block too, in any pairing: a
 * model sometimes writes it, and the double one stays what skills teach. The
 * UI (parsing.ts) and the voice-bot read the same two spellings, and the same
 * code rule: a tag inside inline code or a fenced block is text about the tag.
 * Outside a say block, a run of N backticks opens a code span that the next run
 * of exactly N closes (an inline span, N < 3, also ends at the line end), and a
 * run of three or more tildes opens a fence that the next run of exactly as many
 * tildes closes (a shorter run of tildes is plain text); the span's text is
 * chat-only, `[hangup]` and `[speed:X]` in it included. Inside a say block
 * backticks and tildes are plain speech. A tag cut off at the very end of the
 * reply (`Hi [[/e:say]`, `[e:sa`) is dropped, neither spoken nor shown, as the
 * voice-bot and the chat drop it. Everything outside a say block is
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
 * Reaching the provider is not the same as being spoken. A provider chunks
 * the stream into sentences of a minimum length before it speaks them (Vapi:
 * thirty characters at a punctuation boundary, its chunkPlan), so a short
 * opener in its own block sat unspoken through the tool call that followed
 * it and was heard together with the answer (mai, 2026-09-04 00:28). The
 * line's flush token is the provider's own "speak what you have now" (Vapi:
 * `<flush />`, stripped before speech); written after each closed block that
 * spoke something, it is on the wire, never in the spoken text.
 *
 * Pure: `push` returns what may be forwarded now, `finish` flushes the rest.
 */

export const SAY_OPEN = "[[e:say]]";
export const SAY_CLOSE = "[[/e:say]]";
const SAY_OPEN_SINGLE = "[e:say]";
const SAY_CLOSE_SINGLE = "[/e:say]";
const SAY_OPENS = [SAY_OPEN, SAY_OPEN_SINGLE] as const;
const SAY_CLOSES = [SAY_CLOSE, SAY_CLOSE_SINGLE] as const;
const HANGUP_TAG = "[hangup]";
const PIN_TAG = "[pin]";
const SPEED_TAG_RE = /^\[speed:\s*([0-9]+(?:\.[0-9]+)?)\s*\]/;

export type SpokenStreamState = {
  /** The agent asked to hang up after this reply. */
  hangup: boolean;
  /** The agent asked for the operator's phone PIN and armed the next turn for PIN verification. */
  pin: boolean;
  /** The last speed the agent set, if any. */
  speed?: number;
  /** What the provider speaks, markers, tags and flush tokens out; the barge-in check compares the provider's copy against it. */
  spokenText: string;
  /** Characters forwarded to speech (`spokenText.length`), for the hang-up grace estimate. */
  spokenChars: number;
  /** Characters kept for the chat only (outside any say block, tags aside). */
  chatOnlyChars: number;
  /** Whether the reply opened a say block at all; without one nothing is spoken. */
  sawSayBlock: boolean;
};

export type SpokenStreamOptions = {
  /**
   * The provider's token for "speak the buffered text now", written after
   * each closed say block that spoke something. A line setting the setup
   * skill fills (Vapi: `<flush />`); unset, nothing is added.
   */
  flushToken?: string;
};

export type SpokenStreamFilter = {
  /** Forward what may go on the wire now: spoken text plus, after a closed block, the flush token. */
  push: (delta: string) => string;
  finish: () => string;
  readonly state: SpokenStreamState;
};

/** The end of the run of the character `text[from]` that starts at `from`. */
function runEnd(text: string, from: number): number {
  let end = from;
  while (text[end] === text[from]) {
    end++;
  }
  return end;
}

/**
 * The next `[` at or after `from`, or outside a say block also the next code
 * fence run; -1 when there is none. A backtick run of any length is a stop; a
 * tilde run is one from three (`~~` is plain text), or when it touches the end
 * of the text, where the next chunk may grow it.
 */
function nextStop(text: string, from: number, inside: boolean): number {
  let i = from;
  while (i < text.length) {
    const char = text[i];
    if (char === "[") {
      return i;
    }
    if (!inside && (char === "`" || char === "~")) {
      const end = runEnd(text, i);
      if (char === "`" || end - i >= 3 || end === text.length) {
        return i;
      }
      i = end;
      continue;
    }
    i++;
  }
  return -1;
}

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

export function createSpokenStreamFilter(options: SpokenStreamOptions = {}): SpokenStreamFilter {
  const state: SpokenStreamState = {
    hangup: false,
    pin: false,
    spokenText: "",
    spokenChars: 0,
    chatOnlyChars: 0,
    sawSayBlock: false,
  };
  const flushToken = options.flushToken?.trim() || undefined;
  let inside = false;
  let pending = "";
  /** Whether the open block has spoken anything yet; a block that spoke nothing gets no flush token. */
  let blockSpoke = false;
  /** The run of backticks or tildes that opened the code span we are in outside a say block, else "". */
  let codeRun = "";

  /** Where the code span ends: the index to resume at, and whether to hold the rest (a fence run touching the buffer's end may still grow). */
  const scanCode = (buffer: string, from: number, flush: boolean): { next: number; hold: boolean } => {
    const char = codeRun[0];
    const inline = char === "`" && codeRun.length < 3;
    let i = from;
    while (i < buffer.length) {
      if (buffer[i] === "\n" && inline) {
        codeRun = "";
        return { next: i + 1, hold: false };
      }
      if (buffer[i] === char) {
        const end = runEnd(buffer, i);
        if (end === buffer.length && !flush) {
          return { next: i, hold: true };
        }
        if (end - i === codeRun.length) {
          codeRun = "";
          return { next: end, hold: false };
        }
        i = end;
        continue;
      }
      i++;
    }
    return { next: i, hold: false };
  };

  /** Strip a control tag at the head of `text`, recording it. Returns its length, or 0. */
  const consumeTag = (text: string): number => {
    if (text.startsWith(HANGUP_TAG)) {
      state.hangup = true;
      return HANGUP_TAG.length;
    }
    if (text.startsWith(PIN_TAG)) {
      state.pin = true;
      return PIN_TAG.length;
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

  const consume = (buffer: string, flush: boolean): { wire: string; spoken: string; rest: string } => {
    let wire = "";
    let spoken = "";
    let cursor = 0;
    const speak = (text: string) => {
      if (!text) {
        return;
      }
      wire += text;
      spoken += text;
      blockSpoke = true;
    };
    while (cursor < buffer.length) {
      if (!inside && codeRun) {
        const code = scanCode(buffer, cursor, flush);
        state.chatOnlyChars += code.next - cursor;
        cursor = code.next;
        if (code.hold) {
          return { wire, spoken, rest: buffer.slice(cursor) };
        }
        continue;
      }
      const open = nextStop(buffer, cursor, inside);
      const plain = open === -1 ? buffer.slice(cursor) : buffer.slice(cursor, open);
      if (inside) {
        speak(plain);
      } else {
        state.chatOnlyChars += plain.length;
      }
      if (open === -1) {
        cursor = buffer.length;
        break;
      }
      if (buffer[open] !== "[") {
        const end = runEnd(buffer, open);
        if (end === buffer.length && !flush) {
          // The run may still grow: hold it.
          return { wire, spoken, rest: buffer.slice(open) };
        }
        // A run of one or two tildes is plain text; anything else opens a code span.
        if (buffer[open] === "`" || end - open >= 3) {
          codeRun = buffer.slice(open, end);
        }
        state.chatOnlyChars += end - open;
        cursor = end;
        continue;
      }
      const candidate = buffer.slice(open);
      const tagLength = consumeTag(candidate);
      if (tagLength > 0) {
        cursor = open + tagLength;
        continue;
      }
      const markers = inside ? SAY_CLOSES : SAY_OPENS;
      const marker = markers.find((m) => candidate.startsWith(m));
      if (marker) {
        inside = !inside;
        if (inside) {
          state.sawSayBlock = true;
          blockSpoke = false;
        } else if (blockSpoke && flushToken) {
          // The block is complete: tell the provider to speak it now rather
          // than hold it for the sentence that may follow a tool call.
          wire += flushToken;
        }
        cursor = open + marker.length;
        continue;
      }
      if (!flush && isMarkerPrefix(candidate, [...markers, HANGUP_TAG, PIN_TAG])) {
        // Might be a marker or tag cut by the chunk boundary: hold it.
        return { wire, spoken, rest: candidate };
      }
      if (flush && markers.some((m) => m.length > candidate.length && m.startsWith(candidate))) {
        // A say tag cut off at the very end of the reply: dropped, neither spoken nor kept.
        cursor = buffer.length;
        break;
      }
      // An ordinary bracket: it belongs to whichever side we are on.
      if (inside) {
        speak("[");
      } else {
        state.chatOnlyChars += 1;
      }
      cursor = open + 1;
    }
    return { wire, spoken, rest: "" };
  };

  const record = (spoken: string) => {
    state.spokenText += spoken;
    state.spokenChars += spoken.length;
  };

  return {
    state,
    push(delta: string): string {
      const { wire, spoken, rest } = consume(pending + delta, false);
      pending = rest;
      record(spoken);
      return wire;
    },
    finish(): string {
      const { wire, spoken } = consume(pending, true);
      pending = "";
      record(spoken);
      return wire;
    },
  };
}

/** Split a whole reply at once (the non-streaming path). `text` is the wire text; `state.spokenText` what is spoken. */
export function filterSpokenText(
  text: string,
  options: SpokenStreamOptions = {},
): { text: string; state: SpokenStreamState } {
  const filter = createSpokenStreamFilter(options);
  const out = filter.push(text) + filter.finish();
  return { text: out, state: filter.state };
}

/**
 * Strip `[pin]` control tags from an assistant reply before it is stored or
 * shown in chat, while leaving `[pin]` inside inline backtick spans or fenced
 * code blocks untouched (so documentation or code about the tag stays intact).
 */
export function stripTelephonyPinTag(text: string): string {
  if (!text.includes(PIN_TAG)) {
    return text;
  }
  let out = "";
  let i = 0;
  let codeRun = "";
  while (i < text.length) {
    if (codeRun) {
      const char = codeRun[0];
      const inline = char === "`" && codeRun.length < 3;
      if (text[i] === "\n" && inline) {
        out += "\n";
        codeRun = "";
        i += 1;
        continue;
      }
      if (text[i] === char) {
        const end = runEnd(text, i);
        out += text.slice(i, end);
        if (end - i === codeRun.length) {
          codeRun = "";
        }
        i = end;
        continue;
      }
      out += text[i];
      i += 1;
      continue;
    }
    if (text[i] === "`" || text[i] === "~") {
      const end = runEnd(text, i);
      const run = text.slice(i, end);
      if (text[i] === "`" || end - i >= 3) {
        codeRun = run;
      }
      out += run;
      i = end;
      continue;
    }
    if (text.startsWith(PIN_TAG, i)) {
      // Collapse a single leading space right before `[pin]` when it sits at the end of a sentence/block.
      if (out.endsWith(" ") && (i + PIN_TAG.length === text.length || /^[\s\n\r\]]/.test(text[i + PIN_TAG.length]))) {
        out = out.slice(0, -1);
      }
      i += PIN_TAG.length;
      continue;
    }
    out += text[i];
    i += 1;
  }
  return out;
}
