import { normalizeThinkLevel, type ThinkLevel } from "../../auto-reply/thinking.js";
import type { FailoverReason } from "./types.js";

function extractSupportedValues(raw: string): string[] {
  const match = raw.match(/supported values are:\s*([^\n.]+)/i) ?? raw.match(/supported values:\s*([^\n.]+)/i);
  if (!match?.[1]) {
    return [];
  }
  const fragment = match[1];
  const quoted = Array.from(fragment.matchAll(/['"]([^'"]+)['"]/g)).map((entry) => entry[1]?.trim());
  if (quoted.length > 0) {
    return quoted.filter((entry): entry is string => Boolean(entry));
  }
  return fragment
    .split(/,|\band\b/gi)
    .map((entry) => entry.replace(/^[^a-zA-Z]+|[^a-zA-Z]+$/g, "").trim())
    .filter(Boolean);
}

/**
 * Can this failure be the provider rejecting the thinking level? Only a
 * request the provider could not accept as shaped (`format`) or a failure no
 * classifier placed (`null`, or the dispatch seam's `unknown`). Any other
 * reason already names the cause, and it is not the level: a plan refusal says
 * "The '<model>' model is not supported when using Codex with a ChatGPT
 * account.", and asking the same account again with thinking off costs a
 * round trip and gets the same answer before the walk moves on (#70).
 */
function mayBeThinkingLevelRejection(reason: FailoverReason | null): boolean {
  return reason === null || reason === "unknown" || reason === "format";
}

export function pickFallbackThinkingLevel(params: {
  message?: string;
  attempted: Set<ThinkLevel>;
  /** The failure's classified reason; anything but `format` or unclassified
   * means the level is not what was refused, so no level is offered. */
  failoverReason: FailoverReason | null;
}): ThinkLevel | undefined {
  if (!mayBeThinkingLevelRejection(params.failoverReason)) {
    return undefined;
  }
  const raw = params.message?.trim();
  if (!raw) {
    return undefined;
  }
  const supported = extractSupportedValues(raw);
  if (supported.length === 0) {
    // When the error clearly indicates the thinking level is unsupported but doesn't
    // list supported values (e.g. OpenAI's "think value \"low\" is not supported for
    // this model"), fall back to "off" to allow the request to succeed.
    // This commonly happens during model fallback when switching from Anthropic
    // (which supports thinking levels) to providers that don't.
    if (/not supported/i.test(raw) && !params.attempted.has("off")) {
      return "off";
    }
    return undefined;
  }
  for (const entry of supported) {
    const normalized = normalizeThinkLevel(entry);
    if (!normalized) {
      continue;
    }
    if (params.attempted.has(normalized)) {
      continue;
    }
    return normalized;
  }
  return undefined;
}
