/**
 * Relayed bytes with a credential taken out: what an upstream sends back passes through here on its way to the caller,
 * so a reply that quotes the account's own key (an error naming the key it refused, a provider echoing a request) never
 * hands it to the caller. The endpoint key a harness holds is its session's alone; the account's key is not, and must
 * stay in the gateway.
 *
 * It works on bytes, so a reply without the key goes out exactly as it came. Every whole occurrence in what has arrived
 * is replaced, and only the bytes at the end that could still be the start of one are held for the next chunk: fewer
 * than the key's length, and never past a line break, since a key holds none. So an SSE event, which ends in a blank
 * line, is never held back, and what is held stays small however long a line is.
 */

const NEWLINE = 0x0a;
export const REDACTED = "[redacted]";
const REDACTED_BYTES = Buffer.from(REDACTED);

/** A value shorter than this is not taken for a credential, as the session redactor does. */
const MIN_SECRET_LENGTH = 8;

/** Takes `secret` out of `text`. */
export function withoutSecret(text: string, secret: string): string {
  return secret.length >= MIN_SECRET_LENGTH && text.includes(secret) ? text.split(secret).join(REDACTED) : text;
}

function replaced(bytes: Buffer, secret: Buffer): Buffer {
  let at = bytes.indexOf(secret);
  if (at < 0) {
    return bytes;
  }
  const parts: Buffer[] = [];
  let from = 0;
  while (at >= 0) {
    parts.push(bytes.subarray(from, at), REDACTED_BYTES);
    from = at + secret.length;
    at = bytes.indexOf(secret, from);
  }
  parts.push(bytes.subarray(from));
  return Buffer.concat(parts);
}

export class SecretScrubber {
  readonly #secret: Buffer;
  #held: Buffer = Buffer.alloc(0);

  constructor(secret: string) {
    this.#secret = Buffer.from(secret.length >= MIN_SECRET_LENGTH ? secret : ""); // secret-scan-ok: no literal, the value to scrub
  }

  /** The bytes of `chunk` that may go out now, the key taken out. */
  push(chunk: Uint8Array): Uint8Array {
    const joined = this.#held.length > 0 ? Buffer.concat([this.#held, chunk]) : Buffer.from(chunk);
    if (this.#secret.length === 0) {
      return joined;
    }
    const clean = replaced(joined, this.#secret);
    // What could still be the start of the key: at most its length less one, and nothing before a line break.
    const tail = Math.min(this.#secret.length - 1, clean.length - (clean.lastIndexOf(NEWLINE) + 1));
    const cut = clean.length - tail;
    this.#held = Buffer.from(clean.subarray(cut));
    return clean.subarray(0, cut);
  }

  /** What is left at the end of the reply. */
  end(): Uint8Array {
    const rest = this.#held;
    this.#held = Buffer.alloc(0);
    return rest;
  }
}
