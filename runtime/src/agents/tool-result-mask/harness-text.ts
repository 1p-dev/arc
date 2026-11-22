import { HARNESS_STEP_TRUNCATED } from "../../acp/harness-client/events.js";
import { MASKED_VALUE } from "../../browser/secret-fields.js";
import { maskSecretShapes } from "../../infra/redact-command-text.js";
import { scrubExactValues } from "../../vault/exact-scrub.js";

/**
 * Text a coding harness puts in a chat, masked as an embedded tool's result is (`mask.ts`): a step's title, input and
 * output, a message to one of its subagents, a peer's message in a turn it started itself. Every exact stored value
 * first (the Vault's maskable values and the gateway's credential environment, `secrets.ts`, and the session's own
 * credentials, `harness-secrets.ts`), longest first, then every known secret shape (`infra/redact-command-text.ts`).
 *
 * A harness reads its keys from files and prints what it read, and a random key has no shape to find it by, so the
 * exact values are what keep a key granted to one harness agent out of everyone's reading of its chat (security
 * review of 21 Nov 2026, H1). A step's text is capped before it gets here (`acp/harness-client/events.ts`), and a cap
 * can cut a value short: a tail that is the start of a stored value is masked too, so no prefix of it is left.
 */

/** The shortest start of a stored value, at the very end of a text, that is masked as that value cut short. */
const CUT_VALUE_MIN_CHARS = 8;

/** How long the end of `body` is that is the start of one of `values` (at least `CUT_VALUE_MIN_CHARS`), or 0. */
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

export function scrubHarnessText(text: string, values: readonly string[]): string {
  if (!text) {
    return text;
  }
  let out = values.length > 0 ? scrubExactValues(text, values, MASKED_VALUE).text : text;
  if (values.length > 0) {
    const marked = out.endsWith(HARNESS_STEP_TRUNCATED);
    const body = marked ? out.slice(0, -HARNESS_STEP_TRUNCATED.length) : out;
    const cut = cutValueTail(body, values);
    if (cut > 0) {
      out = `${body.slice(0, body.length - cut)}${MASKED_VALUE}${marked ? HARNESS_STEP_TRUNCATED : ""}`;
    }
  }
  return maskSecretShapes(out);
}
