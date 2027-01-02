// Pure formatting helpers and secret masking shared across the thread UI.

import {
  CONTEXT_REDACT_PATTERNS,
  isNonCredentialSourceContext,
  isSharedNonSecretValue,
  TOKEN_SHAPE_SPECS,
  VAULT_REF_VALUE_RE,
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

/** Whether two instants fall on the same local calendar day. */
export function isSameCalendarDay(date: Date, now: Date = new Date()): boolean {
  return (
    date.getDate() === now.getDate() &&
    date.getMonth() === now.getMonth() &&
    date.getFullYear() === now.getFullYear()
  );
}

/** Short date in the reader's locale (e.g. "24 Dec" / "Dec 24"), matching `formatClockTime`. */
export function formatShortDate(date: Date): string {
  return date.toLocaleDateString([], { day: "numeric", month: "short" });
}

/** Whether `formatMessageTime` formats this instant with another day's date ("10:30 AM (Dec 24)"). */
export function isOtherDayMessageTime(date: Date, now: Date = new Date()): boolean {
  const diffMin = Math.floor((now.getTime() - date.getTime()) / 60_000);
  return diffMin >= 60 && !isSameCalendarDay(date, now);
}

/** The time of day, with the date when it is not today's: for a moment that
 *  is a fact about the past (when a response was interrupted), where "3m ago"
 *  would need a tick to stay true. */
export function formatClockTime(date: Date, now: Date = new Date()): string {
  const time = date.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
  if (isSameCalendarDay(date, now)) return time;
  return `${time} (${formatShortDate(date)})`;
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

/** A chat shows and copies its text as it is: nothing in it is hidden. */
export function maskSecrets(text: string): string {
  return text;
}

// Recognising keys, for `markKeys` below. Shares the runtime's `TOKEN_SHAPE_SPECS`
// and `CONTEXT_REDACT_PATTERNS` canon, so it stays in step with log redaction and
// secrets-off backup scans.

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

type CompiledUiContextPattern = {
  regex: RegExp;
  isEnvAssignment: boolean;
};

const ENV_NAME_PREFIX = String.raw`\b[A-Z0-9_]*`;
const ENV_ASSIGNMENT_SEP = String.raw`\b(?:[ \t]*=(?![=>])|:)[ \t]*`;

function compileUiContextPatterns(sources: readonly string[]): readonly CompiledUiContextPattern[] {
  const compiled: CompiledUiContextPattern[] = [];
  for (const source of sources) {
    if (source.startsWith(ENV_NAME_PREFIX) && source.includes(ENV_ASSIGNMENT_SEP)) {
      // Compile the canon ENV assignment pattern in three narrow forms for chat display:
      // 1) Uppercase names (`OPENAI_API_KEY=...`, `TOKEN: ...`) with `=` or `:` (case-sensitive).
      // 2) Lower/mixed-case names containing `_` (`openai_api_key: ...`, `api_key=...`, `export api_key="..."`).
      // 3) Lower/mixed-case names immediately followed by `=` with no space before it (`password=...`).
      // This catches YAML and .env lines while leaving ordinary prose ("Primary key: id",
      // "Password: required for login", "token: 512 max", "password = required") unmasked.
      compiled.push({ regex: new RegExp(source, "g"), isEnvAssignment: true });
      compiled.push({
        regex: new RegExp(source.replace(ENV_NAME_PREFIX, String.raw`\b(?=[A-Za-z0-9_]*_)[A-Z0-9_]*`), "gi"),
        isEnvAssignment: true,
      });
      compiled.push({
        regex: new RegExp(source.replace(ENV_ASSIGNMENT_SEP, String.raw`\b=(?![=>])[ \t]*`), "gi"),
        isEnvAssignment: true,
      });
    } else {
      // JSON, CLI flag, Authorization header, and run_notice patterns stay case-insensitive.
      compiled.push({ regex: new RegExp(source, "gi"), isEnvAssignment: false });
    }
  }
  return compiled;
}

const CANON_CONTEXT_PATTERNS: readonly CompiledUiContextPattern[] = compileUiContextPatterns(CONTEXT_REDACT_PATTERNS);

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
// stays intact) and pure lowercase or uppercase hex digests of length 32, 40, or 64.
// Real session keys (`agent:<id>:<kind>:<uuid|short-hex>`) never carry a 32+ char
// non-hex mixed segment, so plain session keys stay readable while glued keys
// (`agent:x:<32 mixed>`) still mask here.
const GENERIC_KEY_RE = /\b[A-Za-z0-9]{32,}\b/g;
const SPARED_URL_QUERY_PARAMS = new Set(["code_challenge", "state", "nonce", "client_id"]);
const HTTP_SCHEME_END_RE = /(?:^|[^A-Za-z0-9+.-])https?$/i;
const UNRESERVED_URL_CHAR_RE = /[A-Za-z0-9._~-]/;

const ALREADY_MASKED_RE = /^(?:\*{3}|\*{6}|[^…]{6}…[^…]{4})$/;
const SESSION_KEY_CHARS_RE = /^[A-Za-z0-9:_.-]+$/;
const ENV_KEY_SEP_RE = /^([A-Za-z0-9_]+)([ \t]*[=:][ \t]*)/u;
const PASSWORD_KEY_RE = /(?:password|passwd|passphrase)(?:_|$)/iu;

function stripTrailingDelimiters(token: string): string {
  let end = token.length;
  while (end > 0) {
    const ch = token[end - 1];
    if (ch === "." || ch === "," || ch === ";" || ch === ":" || ch === "!" || ch === "?" || ch === "`" || ch === "'") {
      end -= 1;
      continue;
    }
    if (ch === ")" && !token.slice(0, end - 1).includes("(")) {
      end -= 1;
      continue;
    }
    if (ch === "]" && !token.slice(0, end - 1).includes("[")) {
      end -= 1;
      continue;
    }
    if (ch === "}" && !token.slice(0, end - 1).includes("{")) {
      end -= 1;
      continue;
    }
    break;
  }
  return token.slice(0, end);
}

function isPureHexDigest(token: string): boolean {
  return (
    (token.length === 32 || token.length === 40 || token.length === 64) &&
    (/^[0-9a-f]+$/.test(token) || /^[0-9A-F]+$/.test(token))
  );
}

function isVaultRefValue(token: string): boolean {
  return VAULT_REF_VALUE_RE.test(stripTrailingDelimiters(token));
}

/**
 * Mirrors runtime `logging/redact.ts`'s `isSessionKeyValue`: an agent session
 * key (`agent:<id>:<rest>`) is an address, not a secret, so `sessionKey=agent:...`
 * stays readable while a real secret glued onto a session-key prefix is still
 * masked by the structured-shape and generic passes below.
 */
function isSessionKeyValue(token: string): boolean {
  const cleaned = token.replace(/[.,;:!?)\]}]+$/, "");
  if (!SESSION_KEY_CHARS_RE.test(cleaned)) {
    return false;
  }
  const parts = cleaned.toLowerCase().split(":");
  return parts.length >= 3 && parts[0] === "agent" && parts[1].length > 0 && parts.slice(2).join(":").length > 0;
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

/**
 * The text with every key it recognises replaced. Only for telling whether an unsaved file draft may be kept in the
 * browser's storage (`lib/file-tab-drafts.ts`), never for text that is shown or copied.
 */
export function markKeys(text: string): string {
  let masked = text;

  // 1. Context patterns from the runtime canon (ENV assignments, JSON fields including
  //    stringified JSON, CLI flags, Authorization: Bearer headers, run_notice env vars).
  for (const { regex, isEnvAssignment } of CANON_CONTEXT_PATTERNS) {
    regex.lastIndex = 0;
    masked = masked.replace(regex, (match: string, ...args: unknown[]) => {
      let end = args.length;
      if (end > 0 && typeof args[end - 1] === "object" && args[end - 1] !== null) {
        end -= 1;
      }
      const rawSource = args[end - 1];
      const rawOffset = args[end - 2];
      const source = typeof rawSource === "string" ? rawSource : "";
      const offset = typeof rawOffset === "number" ? rawOffset : 0;
      const groups = args.slice(0, Math.max(0, end - 2)).map((value) => (typeof value === "string" ? value : ""));
      const token = groups.filter((value) => value.length > 0).at(-1) ?? match;
      if (ALREADY_MASKED_RE.test(token) || isVaultRefValue(token) || isSessionKeyValue(token)) {
        return match;
      }
      if (isEnvAssignment) {
        const sepMatch = ENV_KEY_SEP_RE.exec(match);
        if (sepMatch) {
          const [, keyName, rawSep] = sepMatch;
          const quote = groups.length >= 2 ? (groups[0] ?? "") : "";
          const inner = quote ? token : stripTrailingDelimiters(token);
          if (
            isNonCredentialSourceContext({
              rawSep,
              quote,
              rawToken: token,
              inner,
              offset,
              matchLength: match.length,
              source,
            })
          ) {
            return match;
          }
          const isPasswordKey = PASSWORD_KEY_RE.test(keyName);
          if (isSharedNonSecretValue({ quote, value: inner, isPasswordKey })) {
            return match;
          }
        }
      }
      return replaceLastOccurrence(match, token, "******");
    });
  }

  // 2. Structured token shapes from the runtime canon, gated by real length/charset
  //    body checks so plain code identifiers (`fold_memory_tool`, `re_render_tree()`,
  //    hyphenated package names) stay readable. Pure hex digests are exempted only in
  //    the generic step below, so bare `Bearer <40 hex>` tokens still mask here.
  for (const { regex, uiBodyCheck } of CANON_SECRET_SHAPES) {
    regex.lastIndex = 0;
    masked = masked.replace(regex, (match: string, ...args: unknown[]) => {
      const token = lastCapturedValue(match, args);
      if (uiBodyCheck && !matchesUiBodyCheck(token, uiBodyCheck)) {
        return match;
      }
      return replaceLastOccurrence(match, token, "******");
    });
  }

  // 3. UI-only structured shapes (pk-, gho_, glpat-, XXXX-XXXX-XXXX-XXXX).
  for (const pattern of UI_EXTRA_SECRET_PATTERNS) {
    pattern.lastIndex = 0;
    masked = masked.replace(pattern, (match: string, ...args: unknown[]) => {
      const token = lastCapturedValue(match, args);
      // Require at least one digit and one letter so plain hyphenated/underscored words stay readable.
      if (!/[A-Za-z]/.test(token) || !/[0-9]/.test(token)) {
        return match;
      }
      return replaceLastOccurrence(match, token, "******");
    });
  }

  // 4. Generic 32+ alphanumeric catch-all, tracking URL token boundaries in a single
  //    strictly linear O(N) forward pass (no backward walk-back).
  GENERIC_KEY_RE.lastIndex = 0;
  let scanCursor = 0;
  let tokenStart = 0;
  let tokenHasQueryOrHash = false;
  let tokenHasSlash = false;
  let tokenHasHttpScheme = false;
  let inQuery = false;
  let paramStart = -1;
  let queryParam = "";

  masked = masked.replace(GENERIC_KEY_RE, (match: string, offset: number, source: string) => {
    while (scanCursor < offset) {
      const code = source.charCodeAt(scanCursor);
      if (isUrlTokenDelimiterCode(code)) {
        tokenStart = scanCursor + 1;
        tokenHasQueryOrHash = false;
        tokenHasSlash = false;
        tokenHasHttpScheme = false;
        inQuery = false;
        paramStart = -1;
        queryParam = "";
      } else if (code === 63 /* '?' */ || code === 35 /* '#' */) {
        if (code === 63 && !tokenHasQueryOrHash) {
          inQuery = true;
          paramStart = scanCursor + 1;
        } else if (code === 35) {
          inQuery = false;
          paramStart = -1;
        }
        queryParam = "";
        tokenHasQueryOrHash = true;
      } else if (code === 38 /* '&' */ && inQuery) {
        paramStart = scanCursor + (source.slice(scanCursor + 1, scanCursor + 5).toLowerCase() === "amp;" ? 5 : 1);
        queryParam = "";
      } else if (code === 61 /* '=' */ && inQuery && paramStart >= 0) {
        const len = scanCursor - paramStart;
        queryParam = len > 0 && len <= 14 ? source.slice(paramStart, scanCursor).toLowerCase() : "";
        paramStart = -1;
      } else {
        if (code === 47 /* '/' */) {
          tokenHasSlash = true;
        } else if (!tokenHasQueryOrHash && !tokenHasHttpScheme && source.startsWith("://", scanCursor)) {
          tokenHasHttpScheme = HTTP_SCHEME_END_RE.test(source.slice(Math.max(tokenStart, scanCursor - 6), scanCursor));
        }
        if (queryParam && !UNRESERVED_URL_CHAR_RE.test(source[scanCursor])) {
          queryParam = "";
        }
      }
      scanCursor += 1;
    }

    if (!/[A-Za-z]/.test(match) || !/[0-9]/.test(match)) {
      return match;
    }
    if (isPureHexDigest(match)) {
      return match;
    }
    if (inQuery && tokenHasHttpScheme && SPARED_URL_QUERY_PARAMS.has(queryParam)) {
      return match;
    }
    const end = offset + match.length;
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
