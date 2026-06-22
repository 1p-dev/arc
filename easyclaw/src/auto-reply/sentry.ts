import { escapeRegExp } from "../utils.js";
import { LEGACY_SENTRY_TOKEN, SENTRY_TOKEN } from "./tokens.js";

// Default Sentry prompt (used when config.agents.defaults.sentry.prompt is unset).
// Keep it tight and avoid encouraging the model to invent/rehash "open loops" from prior chat context.
export const SENTRY_PROMPT =
  "Read SENTRY.md if it exists (workspace context). Follow it strictly. Do not infer or repeat old tasks from prior chats. If nothing requires action, respond with the Sentry ack token only.";
export const DEFAULT_SENTRY_EVERY = "1h";
export const DEFAULT_SENTRY_ACK_MAX_CHARS = 300;

// Ack tokens accepted on input. The new canonical token comes first; the legacy
// "HEARTBEAT_OK" token stays accepted during the deprecation window.
const SENTRY_TOKENS = [SENTRY_TOKEN, LEGACY_SENTRY_TOKEN] as const;

/**
 * Check if SENTRY.md content is "effectively empty" - meaning it has no actionable tasks.
 * This allows skipping Sentry API calls when no tasks are configured.
 *
 * A file is considered effectively empty if it contains only:
 * - Whitespace
 * - Markdown header / "#" lines (e.g. "# SENTRY.md ...")
 * - HTML comments (`<!-- ... -->`, single- or multi-line) - so a checklist that
 *   is entirely commented out reads as the "off but documented" default
 * - Empty markdown list items (e.g. "- ", "- [ ]")
 *
 * Note: A missing file returns false (not effectively empty) so the LLM can still
 * decide what to do. This function is only for when the file exists but has no content.
 */
export function isSentryContentEffectivelyEmpty(content: string | undefined | null): boolean {
  if (content === undefined || content === null) {
    return false;
  }
  if (typeof content !== "string") {
    return false;
  }

  // Strip HTML comments (single- and multi-line) before the line scan, so a
  // commented-out example checklist counts as empty. Only closed `<!-- ... -->`
  // blocks are removed; an unclosed `<!--` is left as-is (treated as content).
  const lines = content.replace(/<!--[\s\S]*?-->/g, "").split("\n");
  for (const line of lines) {
    const trimmed = line.trim();
    // Skip empty lines
    if (!trimmed) {
      continue;
    }
    // Skip markdown header lines (# followed by space or EOL, ## etc)
    // This intentionally does NOT skip lines like "#TODO" or "#hashtag" which might be content
    // (Those aren't valid markdown headers - ATX headers require space after #)
    if (/^#+(\s|$)/.test(trimmed)) {
      continue;
    }
    // Skip empty markdown list items like "- [ ]" or "* [ ]" or just "- "
    if (/^[-*+]\s*(\[[\sXx]?\]\s*)?$/.test(trimmed)) {
      continue;
    }
    // Found a non-empty, non-comment line - there's actionable content
    return false;
  }
  // All lines were either empty or comments
  return true;
}

export function resolveSentryPrompt(raw?: string): string {
  const trimmed = typeof raw === "string" ? raw.trim() : "";
  return trimmed || SENTRY_PROMPT;
}

export type StripSentryMode = "sentry" | "message";

function stripTokenAtEdges(raw: string, token: string): { text: string; didStrip: boolean } {
  let text = raw.trim();
  if (!text) {
    return { text: "", didStrip: false };
  }

  const tokenAtEndWithOptionalTrailingPunctuation = new RegExp(
    `${escapeRegExp(token)}[^\\w]{0,4}$`,
  );
  if (!text.includes(token)) {
    return { text, didStrip: false };
  }

  let didStrip = false;
  let changed = true;
  while (changed) {
    changed = false;
    const next = text.trim();
    if (next.startsWith(token)) {
      const after = next.slice(token.length).trimStart();
      text = after;
      didStrip = true;
      changed = true;
      continue;
    }
    // Strip the token when it appears at the end of the text.
    // Also strip up to 4 trailing non-word characters the model may have appended
    // (e.g. ".", "!!!", "---"). Keep trailing punctuation only when real
    // sentence text exists before the token.
    if (tokenAtEndWithOptionalTrailingPunctuation.test(next)) {
      const idx = next.lastIndexOf(token);
      const before = next.slice(0, idx).trimEnd();
      if (!before) {
        text = "";
      } else {
        const after = next.slice(idx + token.length).trimStart();
        text = `${before}${after}`.trimEnd();
      }
      didStrip = true;
      changed = true;
    }
  }

  const collapsed = text.replace(/\s+/g, " ").trim();
  return { text: collapsed, didStrip };
}

export function stripSentryToken(
  raw?: string,
  opts: { mode?: StripSentryMode; maxAckChars?: number } = {},
) {
  if (!raw) {
    return { shouldSkip: true, text: "", didStrip: false };
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    return { shouldSkip: true, text: "", didStrip: false };
  }

  const mode: StripSentryMode = opts.mode ?? "message";
  const maxAckCharsRaw = opts.maxAckChars;
  const parsedAckChars =
    typeof maxAckCharsRaw === "string" ? Number(maxAckCharsRaw) : maxAckCharsRaw;
  const maxAckChars = Math.max(
    0,
    typeof parsedAckChars === "number" && Number.isFinite(parsedAckChars)
      ? parsedAckChars
      : DEFAULT_SENTRY_ACK_MAX_CHARS,
  );

  // Normalize lightweight markup so SENTRY_OK wrapped in HTML/Markdown
  // (e.g., <b>SENTRY_OK</b> or **SENTRY_OK**) still strips.
  const stripMarkup = (text: string) =>
    text
      // Drop HTML tags.
      .replace(/<[^>]*>/g, " ")
      // Decode common nbsp variant.
      .replace(/&nbsp;/gi, " ")
      // Remove markdown-ish wrappers at the edges.
      .replace(/^[*`~_]+/, "")
      .replace(/[*`~_]+$/, "");

  const trimmedNormalized = stripMarkup(trimmed);
  const hasToken = SENTRY_TOKENS.some(
    (token) => trimmed.includes(token) || trimmedNormalized.includes(token),
  );
  if (!hasToken) {
    return { shouldSkip: false, text: trimmed, didStrip: false };
  }

  // Try each accepted token (new first, then legacy) and use the first that strips.
  let picked: { text: string; didStrip: boolean } = { text: trimmed, didStrip: false };
  for (const token of SENTRY_TOKENS) {
    const strippedOriginal = stripTokenAtEdges(trimmed, token);
    const strippedNormalized = stripTokenAtEdges(trimmedNormalized, token);
    const candidate =
      strippedOriginal.didStrip && strippedOriginal.text ? strippedOriginal : strippedNormalized;
    if (candidate.didStrip) {
      picked = candidate;
      break;
    }
  }
  if (!picked.didStrip) {
    return { shouldSkip: false, text: trimmed, didStrip: false };
  }

  if (!picked.text) {
    return { shouldSkip: true, text: "", didStrip: true };
  }

  const rest = picked.text.trim();
  if (mode === "sentry") {
    if (rest.length <= maxAckChars) {
      return { shouldSkip: true, text: "", didStrip: true };
    }
  }

  return { shouldSkip: false, text: rest, didStrip: true };
}
