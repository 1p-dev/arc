/**
 * Model special ("control") tokens that leak into assistant text.
 *
 * Chat models delimit their own turns with special tokens -- `<|eos|>`,
 * `<|im_end|>`, `<|endoftext|>`, DeepSeek's full-width `<｜end▁of▁sentence｜>`.
 * A correctly configured inference server never serialises them: it maps the
 * token id to a stop event and the string never reaches the wire. When the
 * server's stop configuration is wrong, or the model emits the literal
 * characters rather than the token, they arrive inside the text stream as
 * ordinary characters (#683: moonshot/kimi-k3 ended a reply with a literal
 * `<|eos|>` on mai).
 *
 * This module is the one owner of that fact: the token shape, which tokens end
 * the sequence, and what a reader does with text carrying them. Nothing else
 * restates it -- import from here.
 *
 * The rule, applied identically to streamed deltas and to the finished message
 * (an asymmetric transform between the preview and the durable row has caused a
 * crash here before -- engram/events/2026/07/11.md):
 *
 *  1. A token whose immediate neighbours are backticks (`` `<|eos|>` ``) is
 *     quoted prose, not a leak. It is left exactly as written.
 *  2. Any other special token is removed.
 *  3. A removed token from the end-of-sequence set ends the text: nothing after
 *     it in that content block is text the model meant to say. What follows a
 *     leaked end token is the model running past its own stop -- usually the
 *     header of a turn it invented -- so it is dropped rather than shown.
 *
 * The rule is keyed on the token SHAPE, not on the provider: no per-provider
 * table can be complete, every OpenAI-compatible endpoint can leak, and the
 * `<|...|>` convention is shared across the model families that use it.
 */

/** ASCII pipe plus U+FF5C, the full-width pipe DeepSeek and Kimi tokenisers use. */
const SPECIAL_TOKEN_RE = /<[|｜][^|｜]*[|｜]>/g;

const BACKTICK = "`";

/**
 * Longest tail held back while a token may still complete. The longest token
 * seen in the wild is around twenty characters (`<｜tool▁calls▁begin｜>`); past
 * this a lone `<|` is prose, and holding it back would stall the stream.
 */
const MAX_PENDING = 80;

/**
 * Token bodies that end the sequence, normalised by `normalizeTokenBody`.
 * ChatML (`im_end`), Llama 3 (`eot_id`, `eom_id`), GPT-2 lineage
 * (`endoftext`), Llama/Mistral (`end_of_text`), DeepSeek
 * (`end_of_sentence`), Kimi (`eos`), and the harmony format gpt-oss uses
 * (`end`, `return`).
 */
const END_OF_SEQUENCE_BODIES: ReadonlySet<string> = new Set([
  "end",
  "end_of_sentence",
  "end_of_text",
  "end_of_turn",
  "endofsentence",
  "endoftext",
  "endofturn",
  "eom_id",
  "eos",
  "eot",
  "eot_id",
  "im_end",
  "return",
]);

/**
 * The inner name of a token, in one spelling: `<｜end▁of▁sentence｜>` and
 * `<|END-OF-SENTENCE|>` are the same name. U+2581 (the lower one-eighth block
 * DeepSeek writes between words), hyphens and spaces all normalise to `_`.
 */
function normalizeTokenBody(token: string): string {
  return token
    .slice(2, -2)
    .trim()
    .toLowerCase()
    .replace(/[▁\s-]+/g, "_")
    .replace(/^_+|_+$/g, "");
}

export function isEndOfSequenceToken(token: string): boolean {
  return END_OF_SEQUENCE_BODIES.has(normalizeTokenBody(token));
}

type ConsumeResult = {
  /** Text safe to hand on now. */
  out: string;
  /** Tail withheld because a token may still complete in it. Empty when final. */
  rest: string;
  /** An end-of-sequence token ended the text. */
  ended: boolean;
  /** A token was removed, or text was dropped after an end-of-sequence token. */
  changed: boolean;
  /** Text dropped after the end-of-sequence token, for the caller's log line. */
  dropped: string;
};

/**
 * Whether `s` -- which starts at a `<` and runs to the end of the buffer -- is a
 * proper prefix of the token shape, so the next delta could still complete it.
 */
function isTokenPrefix(s: string): boolean {
  if (s.length === 1) {
    return true;
  }
  const second = s[1];
  if (second !== "|" && second !== "｜") {
    return false;
  }
  const body = s.slice(2);
  const pipeAt = body.search(/[|｜]/);
  if (pipeAt < 0) {
    return true;
  }
  // A closing pipe is only a prefix while it is the last character: what has to
  // follow it is `>`, and anything else can never complete the shape.
  return pipeAt === body.length - 1;
}

/** Index at which a still-completable token opens, or -1. */
function findPendingStart(text: string): number {
  const from = Math.max(0, text.length - MAX_PENDING);
  for (let i = from; i < text.length; i += 1) {
    if (text[i] === "<" && isTokenPrefix(text.slice(i))) {
      return i;
    }
  }
  return -1;
}

/**
 * Apply the rule to `buffer`. `prevChar` is the character released immediately
 * before it (streaming only; "" at the start of a block), so a backtick that
 * arrived in an earlier delta still guards the token that follows it.
 *
 * With `final` the buffer is the whole remaining text and nothing is withheld.
 */
function consume(buffer: string, prevChar: string, final: boolean): ConsumeResult {
  let out = "";
  let last = 0;
  let changed = false;
  let heldAt = -1;

  SPECIAL_TOKEN_RE.lastIndex = 0;
  let match = SPECIAL_TOKEN_RE.exec(buffer);
  while (match) {
    const token = match[0];
    const start = match.index;
    const after = start + token.length;
    const before = start > 0 ? buffer[start - 1] : prevChar;
    const next = after < buffer.length ? buffer[after] : final ? "" : undefined;

    if (before === BACKTICK && next === undefined) {
      // The character that decides whether this is quoted prose has not arrived.
      // Hold the token itself until it does.
      heldAt = start;
      break;
    }

    out += buffer.slice(last, start);
    last = after;

    if (before === BACKTICK && next === BACKTICK) {
      out += token;
    } else if (isEndOfSequenceToken(token)) {
      return { out, rest: "", ended: true, changed: true, dropped: buffer.slice(after) };
    } else {
      changed = true;
      out += " ";
    }
    SPECIAL_TOKEN_RE.lastIndex = last;
    match = SPECIAL_TOKEN_RE.exec(buffer);
  }

  if (heldAt >= 0) {
    out += buffer.slice(last, heldAt);
    return { out, rest: buffer.slice(heldAt), ended: false, changed, dropped: "" };
  }

  const tail = buffer.slice(last);
  if (final) {
    return { out: out + tail, rest: "", ended: false, changed, dropped: "" };
  }
  const pendingAt = findPendingStart(tail);
  if (pendingAt < 0) {
    return { out: out + tail, rest: "", ended: false, changed, dropped: "" };
  }
  return { out: out + tail.slice(0, pendingAt), rest: tail.slice(pendingAt), ended: false, changed, dropped: "" };
}

export type ModelSpecialTokenScan = {
  /** The text with special tokens removed, truncated at an end-of-sequence token. */
  text: string;
  /** An end-of-sequence token ended the text. */
  ended: boolean;
  /** The text differs from the input. */
  changed: boolean;
  /** What an end-of-sequence token dropped, for a log line. */
  dropped: string;
};

/** Apply the rule to a complete piece of text. */
export function cleanModelSpecialTokens(text: string): ModelSpecialTokenScan {
  if (!text || !text.includes("<")) {
    return { text, ended: false, changed: false, dropped: "" };
  }
  const result = consume(text, "", true);
  const changed = result.changed || result.ended;
  return { text: changed ? result.out : text, ended: result.ended, changed, dropped: result.dropped };
}

/**
 * Strip special tokens for display, collapsing the space a removed token leaves
 * behind. The whole-message helper the transcript and history readers use; the
 * stream boundary uses the filter below, and both obey the same rule.
 */
export function stripModelSpecialTokens(text: string): string {
  const scan = cleanModelSpecialTokens(text);
  if (!scan.changed) {
    return text;
  }
  return scan.text.replace(/  +/g, " ").trim();
}

/**
 * Incremental reader for one streamed content block.
 *
 * A special token can arrive split across deltas (`<|` then `eos|>`), so the
 * filter withholds any tail that could still become one and releases it once it
 * cannot. Nothing is ever released and then retracted, which is what lets the
 * rendered stream stay append-only.
 */
export interface ModelSpecialTokenFilter {
  /** Feed the next raw delta; returns the text safe to render now. */
  push(delta: string): string;
  /** End of the block: releases whatever is still withheld. */
  flush(): string;
  /** Everything released so far -- the cleaned text of the block. */
  readonly released: string;
  /** A token was removed or text was dropped. */
  readonly changed: boolean;
  /** An end-of-sequence token ended this block. */
  readonly ended: boolean;
  /** Non-whitespace text dropped after the end-of-sequence token. */
  readonly dropped: string;
}

export function createModelSpecialTokenFilter(): ModelSpecialTokenFilter {
  let pending = "";
  let released = "";
  let changed = false;
  let ended = false;
  let dropped = "";

  // `pending` sits after everything released, so the character before the buffer
  // handed to `consume` is always the last one released -- which is how a
  // backtick from an earlier delta still guards the token after it.
  const prevChar = (): string => (released ? (released[released.length - 1] ?? "") : "");

  const take = (buffer: string, final: boolean): string => {
    const result = consume(buffer, prevChar(), final);
    pending = result.rest;
    released += result.out;
    changed = changed || result.changed || result.ended;
    if (result.ended) {
      ended = true;
      dropped += result.dropped;
    }
    return result.out;
  };

  return {
    push(delta: string): string {
      if (ended) {
        if (delta) {
          changed = true;
          dropped += delta;
        }
        return "";
      }
      if (!delta) {
        return "";
      }
      return take(pending + delta, false);
    },
    flush(): string {
      if (ended || !pending) {
        pending = "";
        return "";
      }
      return take(pending, true);
    },
    get released() {
      return released;
    },
    get changed() {
      return changed;
    },
    get ended() {
      return ended;
    },
    get dropped() {
      return dropped;
    },
  };
}
