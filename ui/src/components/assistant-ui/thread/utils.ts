// Pure formatting helpers and secret masking shared across the thread UI.

import {
  CONTEXT_REDACT_PATTERNS,
  TOKEN_SHAPE_SPECS,
  type TokenShapeUiBodyCheck,
} from "../../../../../runtime/src/canon/token-shapes.js";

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
// Shares the runtime's `TOKEN_SHAPE_SPECS` and `CONTEXT_REDACT_PATTERNS` canon
// so UI masking stays in step with log redaction and secrets-off backup scans.

type CompiledUiBodyCheck = {
  prefixRe: RegExp;
  minBodyLength: number;
  maxBodyLength?: number;
  bodyRe?: RegExp;
  requireLettersAndDigits: boolean;
  requireDigit: boolean;
};

type CompiledTokenShape = {
  regex: RegExp;
  uiBodyCheck?: CompiledUiBodyCheck;
};

function compileUiBodyCheck(
  check: TokenShapeUiBodyCheck | undefined,
  caseSensitive?: boolean,
): CompiledUiBodyCheck | undefined {
  if (!check) {
    return undefined;
  }
  return {
    prefixRe: new RegExp(`^(?:${check.prefixPattern})`, check.prefixCaseSensitive || caseSensitive ? "" : "i"),
    minBodyLength: check.minBodyLength,
    maxBodyLength: check.maxBodyLength,
    bodyRe: check.bodyPattern ? new RegExp(check.bodyPattern) : undefined,
    requireLettersAndDigits: check.requireLettersAndDigits === true,
    requireDigit: check.requireDigit === true,
  };
}

const CANON_CONTEXT_PATTERNS: readonly RegExp[] = CONTEXT_REDACT_PATTERNS.map((source) => new RegExp(source, "gi"));

const CANON_SECRET_SHAPES: readonly CompiledTokenShape[] = TOKEN_SHAPE_SPECS.map((spec) => ({
  regex: new RegExp(spec.source, spec.caseSensitive ? "g" : "gi"),
  uiBodyCheck: compileUiBodyCheck(spec.uiBodyCheck, spec.caseSensitive),
}));

const UI_EXTRA_SECRET_PATTERNS: readonly RegExp[] = [
  /\b(pk-[A-Za-z0-9_-]{20,})\b/g,                               // pk-...
  /\b(gho_[A-Za-z0-9]{36,})\b/g,                                // GitHub OAuth
  /\b(glpat-[A-Za-z0-9\-_]{20,})\b/g,                           // GitLab PAT
  /\b([A-Z0-9]{6,}-[A-Z0-9]{6,}-[A-Z0-9]{6,}-[A-Z0-9]{6,})\b/g, // XXXX-XXXX-XXXX-XXXX keys
];

// Narrowed generic catch-all for unknown key shapes: 32+ alphanumeric chars
// that mix letters and digits, excluding URL path segments (so `/__files__/<id>/`
// stays intact), session keys (`agent:<id>:...`), and pure lowercase or uppercase
// hex digests of length 32, 40, or 64.
const GENERIC_KEY_RE = /\b[A-Za-z0-9]{32,}\b/g;

const VAULT_REF_RE = /^vault:\{?[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\}?$/i;
const SESSION_KEY_VALUE_RE = /^agent:[A-Za-z0-9_-]+:[A-Za-z0-9:_.-]+$/;
const ALREADY_MASKED_RE = /^(?:\*{3}|\*{6}|[^…]{6}…[^…]{4})$/;

function isPureHexDigest(token: string): boolean {
  return (
    (token.length === 32 || token.length === 40 || token.length === 64) &&
    (/^[0-9a-f]+$/.test(token) || /^[0-9A-F]+$/.test(token))
  );
}

function isVaultRefValue(token: string): boolean {
  const cleaned = token.replace(/[.,;:!?)\]}]+$/, "");
  return VAULT_REF_RE.test(cleaned);
}

function isSessionKeyValue(token: string): boolean {
  const cleaned = token.replace(/[.,;:!?)\]}]+$/, "");
  return SESSION_KEY_VALUE_RE.test(cleaned);
}

function isSessionKeyCharCode(code: number): boolean {
  return (
    (code >= 48 && code <= 57) || // 0-9
    (code >= 65 && code <= 90) || // A-Z
    (code >= 97 && code <= 122) || // a-z
    code === 58 || // :
    code === 95 || // _
    code === 46 || // .
    code === 45 // -
  );
}

function isUrlTokenDelimiterCode(code: number): boolean {
  return (
    code <= 32 || // whitespace / control
    code === 34 || // "
    code === 39 || // '
    code === 96 || // `
    code === 60 || // <
    code === 62 || // >
    code === 40 || // (
    code === 41 || // )
    code === 91 || // [
    code === 93 || // ]
    code === 123 || // {
    code === 125 // }
  );
}

type Span = readonly [start: number, end: number];

/** Single-pass O(N) locator for `agent:<id>:<rest>` session key spans. */
function findSessionKeySpans(source: string): Span[] | null {
  if (!source.includes("agent:")) {
    return null;
  }
  const spans: Span[] = [];
  let pos = 0;
  while (pos < source.length) {
    const idx = source.indexOf("agent:", pos);
    if (idx < 0) {
      break;
    }
    if (idx > 0 && isSessionKeyCharCode(source.charCodeAt(idx - 1))) {
      pos = idx + 6;
      continue;
    }
    let end = idx + 6;
    while (end < source.length && isSessionKeyCharCode(source.charCodeAt(end))) {
      end += 1;
    }
    // Strip trailing sentence punctuation that is valid inside session keys (`.` or `:`).
    let trimmedEnd = end;
    while (trimmedEnd > idx + 6 && (source.charCodeAt(trimmedEnd - 1) === 46 || source.charCodeAt(trimmedEnd - 1) === 58)) {
      trimmedEnd -= 1;
    }
    if (SESSION_KEY_VALUE_RE.test(source.slice(idx, trimmedEnd))) {
      spans.push([idx, trimmedEnd]);
    }
    pos = end;
  }
  return spans.length > 0 ? spans : null;
}

function makeSpanOverlapChecker(spans: readonly Span[] | null): (start: number, end: number) => boolean {
  if (!spans) {
    return () => false;
  }
  let cursor = 0;
  return (start: number, end: number): boolean => {
    while (cursor < spans.length && spans[cursor][1] <= start) {
      cursor += 1;
    }
    return cursor < spans.length && spans[cursor][0] < end;
  };
}

function lastCapturedValue(match: string, args: unknown[]): string {
  // Callback signature is `(match, ...groups, offset, source, namedGroups?)`.
  let end = args.length;
  if (end > 0 && typeof args[end - 1] === "object" && args[end - 1] !== null) {
    end -= 1;
  }
  // Drop trailing `(offset, source)`.
  const groupEnd = Math.max(0, end - 2);
  for (let i = groupEnd - 1; i >= 0; i -= 1) {
    const value = args[i];
    if (typeof value === "string" && value.length > 0) {
      return value;
    }
  }
  return match;
}

function matchOffset(args: unknown[]): number {
  let end = args.length;
  if (end > 0 && typeof args[end - 1] === "object" && args[end - 1] !== null) {
    end -= 1;
  }
  const offset = args[end - 2];
  return typeof offset === "number" ? offset : 0;
}

function replaceLastOccurrence(match: string, target: string, replacement: string): string {
  if (target === match) {
    return replacement;
  }
  const idx = match.lastIndexOf(target);
  if (idx < 0) {
    return replacement;
  }
  return `${match.slice(0, idx)}${replacement}${match.slice(idx + target.length)}`;
}

function matchesUiBodyCheck(token: string, check: CompiledUiBodyCheck): boolean {
  const prefixMatch = check.prefixRe.exec(token);
  if (!prefixMatch) {
    return false;
  }
  const body = token.slice(prefixMatch[0].length);
  if (body.length < check.minBodyLength) {
    return false;
  }
  if (check.maxBodyLength !== undefined && body.length > check.maxBodyLength) {
    return false;
  }
  if (check.bodyRe && !check.bodyRe.test(body)) {
    return false;
  }
  if (check.requireLettersAndDigits && (!/[A-Za-z]/.test(body) || !/[0-9]/.test(body))) {
    return false;
  }
  if (check.requireDigit && !/[0-9]/.test(body)) {
    return false;
  }
  return true;
}

export function maskSecrets(text: string): string {
  let masked = text;

  // 1. Context patterns from the runtime canon (ENV assignments, JSON fields including
  //    stringified JSON, CLI flags, Authorization: Bearer headers, run_notice env vars).
  for (const pattern of CANON_CONTEXT_PATTERNS) {
    pattern.lastIndex = 0;
    const sessionSpans = findSessionKeySpans(masked);
    const overlapsSessionKey = makeSpanOverlapChecker(sessionSpans);
    masked = masked.replace(pattern, (match: string, ...args: unknown[]) => {
      const offset = matchOffset(args);
      const token = lastCapturedValue(match, args);
      if (
        ALREADY_MASKED_RE.test(token) ||
        isVaultRefValue(token) ||
        isSessionKeyValue(token) ||
        overlapsSessionKey(offset, offset + match.length)
      ) {
        return match;
      }
      return replaceLastOccurrence(match, token, "******");
    });
  }

  // 2. Structured token shapes from the runtime canon, gated by real length/charset
  //    body checks so plain code identifiers (`fold_memory_tool`, `re_render_tree()`,
  //    hyphenated package names) stay readable.
  for (const { regex, uiBodyCheck } of CANON_SECRET_SHAPES) {
    regex.lastIndex = 0;
    const sessionSpans = findSessionKeySpans(masked);
    const overlapsSessionKey = makeSpanOverlapChecker(sessionSpans);
    masked = masked.replace(regex, (match: string, ...args: unknown[]) => {
      const offset = matchOffset(args);
      const token = lastCapturedValue(match, args);
      if (overlapsSessionKey(offset, offset + match.length) || isPureHexDigest(token)) {
        return match;
      }
      if (uiBodyCheck && !matchesUiBodyCheck(token, uiBodyCheck)) {
        return match;
      }
      return replaceLastOccurrence(match, token, "******");
    });
  }

  // 3. UI-only structured shapes (pk-, gho_, glpat-, XXXX-XXXX-XXXX-XXXX).
  for (const pattern of UI_EXTRA_SECRET_PATTERNS) {
    pattern.lastIndex = 0;
    const sessionSpans = findSessionKeySpans(masked);
    const overlapsSessionKey = makeSpanOverlapChecker(sessionSpans);
    masked = masked.replace(pattern, (match: string, ...args: unknown[]) => {
      const offset = matchOffset(args);
      const token = lastCapturedValue(match, args);
      if (overlapsSessionKey(offset, offset + match.length)) {
        return match;
      }
      // Require at least one digit and one letter so plain hyphenated/underscored words stay readable.
      if (!/[A-Za-z]/.test(token) || !/[0-9]/.test(token)) {
        return match;
      }
      return replaceLastOccurrence(match, token, "******");
    });
  }

  // 4. Generic 32+ alphanumeric catch-all, tracking URL token boundaries and session
  //    key spans in a single strictly linear O(N) forward pass (no backward walk-back).
  GENERIC_KEY_RE.lastIndex = 0;
  const sessionSpans = findSessionKeySpans(masked);
  const overlapsSessionKey = makeSpanOverlapChecker(sessionSpans);
  let scanCursor = 0;
  let tokenStart = 0;
  let tokenHasQueryOrHash = false;
  let tokenHasSlash = false;

  masked = masked.replace(GENERIC_KEY_RE, (match: string, offset: number, source: string) => {
    while (scanCursor < offset) {
      const code = source.charCodeAt(scanCursor);
      if (isUrlTokenDelimiterCode(code)) {
        tokenStart = scanCursor + 1;
        tokenHasQueryOrHash = false;
        tokenHasSlash = false;
      } else if (code === 63 /* '?' */ || code === 35 /* '#' */) {
        tokenHasQueryOrHash = true;
      } else if (code === 47 /* '/' */) {
        tokenHasSlash = true;
      }
      scanCursor += 1;
    }

    if (!/[A-Za-z]/.test(match) || !/[0-9]/.test(match)) {
      return match;
    }
    if (isPureHexDigest(match)) {
      return match;
    }
    const end = offset + match.length;
    if (overlapsSessionKey(offset, end)) {
      return match;
    }
    if (!tokenHasQueryOrHash) {
      const before = offset > 0 ? source.charCodeAt(offset - 1) : 0;
      const after = end < source.length ? source.charCodeAt(end) : 0;
      if (
        before === 47 /* '/' */ ||
        after === 47 /* '/' */ ||
        (tokenHasSlash &&
          (source.startsWith("https://", tokenStart) ||
            source.startsWith("http://", tokenStart) ||
            source.charCodeAt(tokenStart) === 47))
      ) {
        return match;
      }
    }
    return "******";
  });

  return masked;
}
