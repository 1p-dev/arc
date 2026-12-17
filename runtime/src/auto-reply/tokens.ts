import { escapeRegExp } from "../utils.js";

export const SENTRY_TOKEN = "SENTRY_OK";
/**
 * Legacy Sentry ack token. The ambient lane was formerly called "heartbeat"
 * and used "HEARTBEAT_OK"; we still accept it on input during the deprecation
 * window so an older prompt, template, or model output keeps working. New runs
 * emit and detect {@link SENTRY_TOKEN}.
 */
export const LEGACY_SENTRY_TOKEN = "HEARTBEAT_OK";
/**
 * Compatibility alias observed in model replies. It is accepted and removed
 * on input, but prompts continue to request the canonical SENTRY_OK token.
 */
export const SENTRY_ACK_TOKEN = "SENTRY_ACK";
export const SILENT_REPLY_TOKEN = "NO_REPLY";
/** A2A ping-pong skip token suppressed by the runtime and webchat. */
export const A2A_REPLY_SKIP_TOKEN = "REPLY_SKIP"; // secret-scan-ok (protocol control token, not a secret)
/** Subagent announce skip token suppressed by the runtime and webchat. */
export const ANNOUNCE_SKIP_TOKEN = "ANNOUNCE_SKIP"; // secret-scan-ok (protocol control token, not a secret)

const silentExactRegexByToken = new Map<string, RegExp>();
const silentTrailingRegexByToken = new Map<string, RegExp>();

function getSilentExactRegex(token: string): RegExp {
  const cached = silentExactRegexByToken.get(token);
  if (cached) {
    return cached;
  }
  const escaped = escapeRegExp(token);
  const regex = new RegExp(`^\\s*${escaped}\\s*$`);
  silentExactRegexByToken.set(token, regex);
  return regex;
}

function getSilentTrailingRegex(token: string): RegExp {
  const cached = silentTrailingRegexByToken.get(token);
  if (cached) {
    return cached;
  }
  const escaped = escapeRegExp(token);
  const regex = new RegExp(`(?:^|\\s+|\\*+)${escaped}\\s*$`);
  silentTrailingRegexByToken.set(token, regex);
  return regex;
}

export function isSilentReplyText(text: string | undefined, token: string = SILENT_REPLY_TOKEN): boolean {
  if (!text) {
    return false;
  }
  // Match only the exact silent token with optional surrounding whitespace.
  // This prevents substantive replies ending with NO_REPLY from being suppressed (#19537).
  return getSilentExactRegex(token).test(text);
}

/**
 * Strip a trailing silent reply token from mixed-content text.
 * Returns the remaining text with the token removed (trimmed).
 * If the result is empty, the entire message should be treated as silent.
 */
export function stripSilentToken(text: string, token: string = SILENT_REPLY_TOKEN): string {
  return text.replace(getSilentTrailingRegex(token), "").trim();
}

export function isSilentReplyPrefixText(text: string | undefined, token: string = SILENT_REPLY_TOKEN): boolean {
  if (!text) {
    return false;
  }
  const trimmed = text.trimStart();
  if (!trimmed) {
    return false;
  }
  // Guard against suppressing natural-language "No..." text while still
  // catching uppercase lead fragments like "NO" from streamed NO_REPLY.
  if (trimmed !== trimmed.toUpperCase()) {
    return false;
  }
  const normalized = trimmed.toUpperCase();
  if (!normalized) {
    return false;
  }
  if (normalized.length < 2) {
    return false;
  }
  if (/[^A-Z_]/.test(normalized)) {
    return false;
  }
  const tokenUpper = token.toUpperCase();
  if (!tokenUpper.startsWith(normalized)) {
    return false;
  }
  if (normalized.includes("_")) {
    return true;
  }
  // Keep underscore guard for generic tokens to avoid suppressing unrelated
  // uppercase words (e.g. SENT/SE with SENTRY_OK). Only allow bare "NO"
  // because NO_REPLY streaming can transiently emit that fragment.
  return tokenUpper === SILENT_REPLY_TOKEN && normalized === "NO";
}
