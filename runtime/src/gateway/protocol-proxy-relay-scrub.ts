/**
 * Relayed bytes with a credential taken out: what an upstream sends back passes through here on its way to the caller,
 * so a reply that quotes the account's own key (an error naming the key it refused, a provider echoing a request) never
 * hands it to the caller. The endpoint key a harness holds is its session's alone; the account's key is not, and must
 * stay in the gateway.
 *
 * A credential holds no line break, so the bytes are scrubbed a whole line at a time: everything up to the last line
 * break goes out at once, and only a partial line waits for the next chunk. An SSE event ends in a blank line, so a
 * stream's events are never held back. Splitting at the byte 0x0A is safe in UTF-8, where it is never part of a
 * multi-byte character.
 */

const NEWLINE = 0x0a;
export const REDACTED = "[redacted]";

/** Takes `secret` out of `text`; a secret too short to be one is left alone, as the session redactor does. */
export function withoutSecret(text: string, secret: string): string {
  return secret.length >= 8 && text.includes(secret) ? text.split(secret).join(REDACTED) : text;
}

export class SecretScrubber {
  readonly #secret: string;
  #held: Uint8Array = new Uint8Array(0);
  readonly #decoder = new TextDecoder();
  readonly #encoder = new TextEncoder();

  constructor(secret: string) {
    this.#secret = secret;
  }

  #scrub(bytes: Uint8Array): Uint8Array {
    if (bytes.length === 0) {
      return bytes;
    }
    const text = this.#decoder.decode(bytes);
    const clean = withoutSecret(text, this.#secret);
    return clean === text ? bytes : this.#encoder.encode(clean);
  }

  /** The bytes of `chunk` that may go out now: every whole line, scrubbed. */
  push(chunk: Uint8Array): Uint8Array {
    const joined = new Uint8Array(this.#held.length + chunk.length);
    joined.set(this.#held, 0);
    joined.set(chunk, this.#held.length);
    const cut = joined.lastIndexOf(NEWLINE) + 1;
    this.#held = joined.slice(cut);
    return this.#scrub(joined.subarray(0, cut));
  }

  /** What is left at the end of the reply, scrubbed. */
  end(): Uint8Array {
    const rest = this.#held;
    this.#held = new Uint8Array(0);
    return this.#scrub(rest);
  }
}
