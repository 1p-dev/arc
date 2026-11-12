import { redactSensitiveText } from "./redact.js";

/**
 * A provider's failure message made safe to show in a browser, for the Test
 * buttons on the admin model pages (judge/probe.ts, memory/embedding-probe.ts).
 * A provider's own error text can echo the key it refused, or carry it in the
 * address it was called at, and the result of a probe goes to the UI.
 *
 * In order: every key the call used is struck out; every URL loses its query
 * and fragment (where a provider that takes its key in the address carries
 * it); the secret patterns are redacted; the text is cut to `maxChars`.
 */
export function safeFailureMessage(
  message: string,
  options: { keys?: Iterable<string>; maxChars?: number } = {},
): string {
  let text = message;
  for (const key of options.keys ?? []) {
    if (key) {
      text = text.split(key).join("[key]");
    }
  }
  text = text.replace(/https?:\/\/[^\s"'<>)]+/gi, (url) => {
    const cut = url.search(/[?#]/);
    // The full stop that ends a sentence is not part of the address, so it stays.
    return cut < 0 ? url : url.slice(0, cut) + (/[.,;:!?]+$/.exec(url)?.[0] ?? "");
  });
  text = redactSensitiveText(text, { mode: "tools" });
  const maxChars = options.maxChars ?? 300;
  return text.length > maxChars ? `${text.slice(0, maxChars - 3)}...` : text;
}
