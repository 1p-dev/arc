import { MASKED_VALUE } from "../../browser/secret-fields.js";
import { maskSecretShapes } from "../../infra/redact-command-text.js";
import { scrubExactValues } from "../../vault/exact-scrub.js";

/**
 * Text a coding harness puts where others read it, masked as an embedded tool's result is (`mask.ts`), in one place
 * that every route calls: a step's title, input and output, its reply and thinking (`acp-turn-transcript.ts`, live
 * through `harness-text-stream.ts`), what the start relay brings its starter, a channel's copy, and what it sends
 * other sessions through its MCP (`harness-secrets.ts`, `scrubHarnessTextFor`).
 *
 * The order is fixed (security re-read of lane J, G4): every exact stored value first (the Vault's maskable values,
 * the gateway's credential environment and the session's own credentials), longest first, then every known secret
 * shape (`infra/redact-command-text.ts`), then the cap. A value with a shape of its own (`sk-…`) is then masked whole,
 * never shape-masked first into a form the exact scrub no longer finds, and a cap never cuts a raw value.
 *
 * A harness reads its keys from files and its model has seen them, so it can print them in a step or repeat them in
 * prose; a random key has no shape to find it by, so the exact values are what keep a key granted to one harness agent
 * out of everyone's reading of its chat (security review of 21 Nov 2026, H1; re-read G1).
 */

/** What ends a text a cap cut short. */
export const HARNESS_TEXT_TRUNCATED = "\n…(truncated)";

/**
 * Room past a cap that is masked with the text before it is capped, so a secret that starts before the cap is whole
 * when masked: a PEM block is a few kilobytes.
 */
const MASK_LOOKAHEAD_CHARS = 8_192;

/** The shortest start of a stored value, at the very end of a text, that is masked as that value cut short. */
const CUT_VALUE_MIN_CHARS = 8;

/**
 * A step's text bounded for masking: its head, the cap and the room past it, marked when it was cut. Masking reads only
 * that much: the text is whatever the harness read (a web page, a file), and a pattern over all of it would run on the
 * gateway's loop (security review, L1). The masking and the cap come after (`scrubAndCapHarnessText`).
 */
export function boundHarnessText(value: string, max: number): string {
  return value.length > max + MASK_LOOKAHEAD_CHARS
    ? `${value.slice(0, max + MASK_LOOKAHEAD_CHARS)}${HARNESS_TEXT_TRUNCATED}`
    : value;
}

/**
 * How long the end of `body` is that is the start of one of `values` (at least `CUT_VALUE_MIN_CHARS`), or 0: a value a
 * bound cut short, which masking the whole of it can no longer find.
 */
function cutValueTail(body: string, values: readonly string[]): number {
  let longest = 0;
  for (const value of values) {
    if (value.length <= CUT_VALUE_MIN_CHARS) {
      continue;
    }
    const lead = value.slice(0, CUT_VALUE_MIN_CHARS);
    const tail = body.slice(-(value.length - 1));
    // Each place the value's first characters start in the tail, earliest (longest) first.
    for (let at = tail.indexOf(lead); at !== -1; at = tail.indexOf(lead, at + 1)) {
      const rest = tail.slice(at);
      if (value.startsWith(rest)) {
        longest = Math.max(longest, rest.length);
        break;
      }
    }
  }
  return longest;
}

/** `text` masked of every exact value in `values` and every known secret shape, in that order. */
export function scrubHarnessText(text: string, values: readonly string[]): string {
  if (!text) {
    return text;
  }
  let out = values.length > 0 ? scrubExactValues(text, values, MASKED_VALUE).text : text;
  if (values.length > 0) {
    const marked = out.endsWith(HARNESS_TEXT_TRUNCATED);
    const body = marked ? out.slice(0, -HARNESS_TEXT_TRUNCATED.length) : out;
    const cut = cutValueTail(body, values);
    if (cut > 0) {
      out = `${body.slice(0, body.length - cut)}${MASKED_VALUE}${marked ? HARNESS_TEXT_TRUNCATED : ""}`;
    }
  }
  return maskSecretShapes(out);
}

/** `text` masked (`scrubHarnessText`), then capped at `max`, marked when anything was cut. */
export function scrubAndCapHarnessText(text: string, values: readonly string[], max: number): string {
  const scrubbed = scrubHarnessText(text, values);
  return scrubbed.length > max ? `${scrubbed.slice(0, max)}${HARNESS_TEXT_TRUNCATED}` : scrubbed;
}
