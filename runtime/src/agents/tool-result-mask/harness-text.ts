import { MASKED_VALUE } from "../../browser/secret-fields.js";
import { maskSecretShapes } from "../../infra/redact-command-text.js";
import { scrubExactValues } from "../../vault/exact-scrub.js";
import { capJsonInput, mapJsonStrings, parseJsonInput } from "./harness-json.js";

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

/**
 * How much of a step's input that is JSON is read for masking: more than a text's bound, so a long call is cut inside
 * its values (`harness-json.ts`), never mid-way, and still bounded, so masking never runs over an unbounded input.
 */
export const HARNESS_JSON_INPUT_READ_MAX_CHARS = 65_536;

/**
 * A step's input bounded for masking: a text as `boundHarnessText` bounds it; a JSON input whole up to
 * `HARNESS_JSON_INPUT_READ_MAX_CHARS`, and past that cut inside its values, so it stays JSON.
 */
export function boundHarnessStepInput(text: string, max: number): string {
  const parsed = text.length > max + MASK_LOOKAHEAD_CHARS ? parseJsonInput(text) : undefined;
  if (!parsed) {
    return boundHarnessText(text, max);
  }
  return text.length <= HARNESS_JSON_INPUT_READ_MAX_CHARS
    ? text
    : capJsonInput(parsed, text, HARNESS_JSON_INPUT_READ_MAX_CHARS, HARNESS_TEXT_TRUNCATED);
}

/**
 * A step's input masked and capped for its row. A JSON input is masked value by value (each string as
 * `scrubHarnessText` masks a text, so a stored value a bound cut at a string's end is still found) and then capped inside
 * its values (`capJsonInput`): it is stored whole, or cut and still JSON, its cuts marked. Any other input is masked and
 * capped as a text (`scrubAndCapHarnessText`).
 */
export function scrubAndCapHarnessStepInput(text: string, values: readonly string[], max: number): string {
  const parsed = parseJsonInput(text);
  if (!parsed) {
    return scrubAndCapHarnessText(text, values, max);
  }
  const masked = mapJsonStrings(parsed, (value) => scrubHarnessText(value, values));
  return capJsonInput(masked, JSON.stringify(masked), max, HARNESS_TEXT_TRUNCATED);
}
