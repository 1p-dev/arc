// Pure formatting helpers and secret masking shared across the thread UI.

import { TOKEN_SHAPE_SPECS } from "../../../../../runtime/src/canon/token-shapes.js";

/** Format a Date to a human-readable time string, relative to `now`
 *  (pass a ticking value to keep "Nm ago" labels live; defaults to the
 *  current instant for one-off calls). */
export function formatMessageTime(date: Date, now: Date = new Date()): string {
  const diffMs = now.getTime() - date.getTime();
  const diffMin = Math.floor(diffMs / 60_000);

  if (diffMin < 1) return "just now";
  if (diffMin < 60) return `${diffMin}m ago`;
  return formatClockTime(date, now);
}

/** The time of day, with the date when it is not today's: for a moment that
 *  is a fact about the past (when a response was interrupted), where "3m ago"
 *  would need a tick to stay true. */
export function formatClockTime(date: Date, now: Date = new Date()): string {
  const time = date.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
  const sameDay =
    date.getDate() === now.getDate() &&
    date.getMonth() === now.getMonth() &&
    date.getFullYear() === now.getFullYear();
  if (sameDay) return time;
  const dateStr = date.toLocaleDateString([], { day: "numeric", month: "short" });
  return `${time} (${dateStr})`;
}

export function formatModelLabel(raw: string, full?: boolean): string {
  // Strip provider prefix (everything up to and including the last slash)
  let m = raw.includes("/") ? raw.slice(raw.lastIndexOf("/") + 1) : raw;
  if (!full) {
    // Strip "claude-" prefix for short form
    m = m.replace(/^claude-/i, "");
  }
  // Strip date suffixes like -20251001
  m = m.replace(/-\d{8}$/, "");
  // Replace hyphens with dots between version numbers (e.g. "4-6" -> "4.6")
  m = m.replace(/(\d+)-(\d+)/g, "$1.$2");
  // Replace remaining hyphens with spaces
  m = m.replace(/-/g, " ");
  return m;
}

/** Format a token count to a compact string (e.g. 1234 -> "1.2k", 56 -> "56"). */
export function formatTokenCount(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}m`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
  return String(n);
}

// Defence-in-depth masking for accidental secrets in legacy or external output.
// Native vault references and brokered use should never put values in the UI.
// Shares the runtime's `TOKEN_SHAPE_SPECS` canon so UI masking stays in step
// with log redaction and secrets-off backup scans.

const CANON_SECRET_PATTERNS: readonly RegExp[] = TOKEN_SHAPE_SPECS.map(
  (spec) => new RegExp(spec.source, spec.caseSensitive ? "g" : "gi"),
);

const UI_EXTRA_SECRET_PATTERNS: readonly RegExp[] = [
  /\b(pk-[A-Za-z0-9_-]{20,})\b/g,                               // pk-...
  /\b(gho_[A-Za-z0-9]{36,})\b/g,                                // GitHub OAuth
  /\b(glpat-[A-Za-z0-9\-_]{20,})\b/g,                           // GitLab PAT
  /\b(vault:[a-f0-9-]{36})\b/g,                                 // Vault tokens
  /\b([A-Z0-9]{6,}-[A-Z0-9]{6,}-[A-Z0-9]{6,}-[A-Z0-9]{6,})\b/g, // XXXX-XXXX-XXXX-XXXX keys
];

const STRUCTURED_SECRET_PATTERNS: readonly RegExp[] = [
  ...CANON_SECRET_PATTERNS,
  ...UI_EXTRA_SECRET_PATTERNS,
];

// Narrowed generic catch-all for unknown key shapes: 32+ alphanumeric chars
// that mix letters and digits, excluding URL path segments (so `/__files__/<id>/`
// stays intact) and pure lowercase hex digests of length 32, 40, or 64.
const GENERIC_KEY_RE = /\b[A-Za-z0-9]{32,}\b/g;

function isPureLowercaseHexDigest(token: string): boolean {
  return (token.length === 32 || token.length === 40 || token.length === 64) && /^[0-9a-f]+$/.test(token);
}

function isInsideUrlPathSegment(source: string, start: number, end: number): boolean {
  let tokenStart = start;
  while (tokenStart > 0 && !/[\s"'`<>()[\]{}]/.test(source[tokenStart - 1])) {
    tokenStart -= 1;
  }
  const prefix = source.slice(tokenStart, start);
  // Query strings and fragments (`?key=...`, `#token=...`) are not path segments.
  if (prefix.includes("?") || prefix.includes("#")) {
    return false;
  }
  const before = start > 0 ? source[start - 1] : "";
  const after = end < source.length ? source[end] : "";
  if (before === "/" || after === "/") {
    return true;
  }
  return /^(?:https?:\/\/|\/)/.test(prefix) && prefix.includes("/");
}

export function maskSecrets(text: string): string {
  let masked = text;
  for (const pattern of STRUCTURED_SECRET_PATTERNS) {
    pattern.lastIndex = 0;
    masked = masked.replace(pattern, (match, captured?: unknown) => {
      if (typeof captured === "string" && captured.length > 0 && captured !== match) {
        return match.replace(captured, "******");
      }
      return "******";
    });
  }
  GENERIC_KEY_RE.lastIndex = 0;
  masked = masked.replace(GENERIC_KEY_RE, (match, offset: number, source: string) => {
    if (!/[A-Za-z]/.test(match) || !/[0-9]/.test(match)) {
      return match;
    }
    if (isPureLowercaseHexDigest(match)) {
      return match;
    }
    if (isInsideUrlPathSegment(source, offset, offset + match.length)) {
      return match;
    }
    return "******";
  });
  return masked;
}
