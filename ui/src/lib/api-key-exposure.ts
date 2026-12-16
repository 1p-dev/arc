export const API_KEY_WARNING_DISABLED_STORAGE_KEY = "player-one:chat-api-key-warning-disabled";

export type PotentialApiKeyShape =
  | "private-key"
  | "known-prefix"
  | "labelled-token"
  | "opaque-token";

const MAX_SCAN_CHARACTERS = 128_000;
const PRIVATE_KEY_HEADER = /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY(?: BLOCK)?-----/u;
const LABELLED_TOKEN = /\b(?:api[_ -]?key|access[_ -]?token|auth[_ -]?token|bearer[_ -]?token|client[_ -]?secret|private[_ -]?key|webhook[_ -]?secret|password)\b[^\r\n=:]{0,24}(?:=|:(?!\/\/))\s*(?:bearer\s+)?["'`]?([-A-Za-z0-9._~+/=:]{16,256})/giu; // secret-scan-ok -- detection pattern, not credential material
const OPAQUE_TOKEN = /[A-Za-z0-9][A-Za-z0-9._~+/=:-]{31,255}/gu; // secret-scan-ok -- detection pattern, not credential material

const KNOWN_KEY_SHAPES: readonly RegExp[] = [
  /(?:^|[^A-Za-z0-9])sk-(?:ant-api\d{2}-|proj-)[A-Za-z0-9_-]{20,}(?=$|[^A-Za-z0-9_-])/u,
  /(?:^|[^A-Za-z0-9])sk-[A-Za-z0-9]{20,}(?=$|[^A-Za-z0-9])/u,
  /(?:^|[^A-Za-z0-9])AIza[A-Za-z0-9_-]{30,}(?=$|[^A-Za-z0-9_-])/u,
  /(?:^|[^A-Za-z0-9])(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})(?=$|[^A-Za-z0-9_])/u,
  /(?:^|[^A-Za-z0-9])xox[baprs]-[A-Za-z0-9-]{20,}(?=$|[^A-Za-z0-9-])/u,
  /(?:^|[^A-Za-z0-9])(?:glpat-|hf_|npm_)[A-Za-z0-9_-]{20,}(?=$|[^A-Za-z0-9_-])/u,
  /(?:^|[^A-Za-z0-9])(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{16,}(?=$|[^A-Za-z0-9])/u,
  /(?:^|[^A-Z0-9])AKIA[A-Z0-9]{16}(?=$|[^A-Z0-9])/u,
  /(?:^|[^A-Za-z0-9])SG\.[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{16,}(?=$|[^A-Za-z0-9_-])/u,
  /(?:^|[^0-9])\d{6,12}:[A-Za-z0-9_-]{25,}(?=$|[^A-Za-z0-9_-])/u,
  /(?:^|[^A-Za-z0-9_-])eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}(?=$|[^A-Za-z0-9_-])/u,
];

function boundedInput(text: string): string {
  if (text.length <= MAX_SCAN_CHARACTERS) return text;
  const half = MAX_SCAN_CHARACTERS / 2;
  return `${text.slice(0, half)}\n${text.slice(-half)}`;
}

// A session key (`agent:<id>:<kind>:<uuid>`, `agent:<id>:subagent:a2a-<uuid>`) is an address, not a credential.
const SESSION_KEY = /^agent(?::[A-Za-z0-9._-]+){2,}$/u;
const URL_PREFIX = /^(?:[a-z][a-z0-9+.-]*:\/\/|www\.)/iu;
const TRAILING_LINE_REF = /:(?:\d+(?:[-:]\d+)?)?$/u;
const FILE_PATH_SEGMENT = /^[A-Za-z0-9._-]+$/u;
const PLAIN_PATH_PART = /^(?:[a-z0-9]+|[A-Za-z]+\d*|[A-Za-z]{1,12}\d{1,2}[A-Za-z]{2,16})$/u;
const SIMPLE_DIR_SEGMENT = /^(?:[a-z][a-z0-9]*|\d+|[A-Z][a-z]+\d*)$/u;
const PLAIN_WORD_OR_TAG = /^(?:[a-z]+|[A-Z]+|[A-Z][a-z]+|\d+|(?:[a-z]{1,8}|[A-Z]{1,4})\d{1,6}|[0-9a-f]{6,16})$/u;
const PLAIN_ALPHA_WORD = /^(?:[a-z]{2,}|[A-Z]{2,}|[A-Z][a-z]+)$/u;

function isUrl(candidate: string): boolean {
  return URL_PREFIX.test(candidate);
}

function isPlainPathSegment(segment: string): boolean {
  if (segment === "." || segment === "..") return true;
  if (!FILE_PATH_SEGMENT.test(segment)) return false;
  const parts = segment.split(/[-_.]+/u).filter(Boolean);
  return parts.length > 0 && parts.every((part) => PLAIN_PATH_PART.test(part));
}

// A plain hyphen/underscore/dot slug or filename (`feature-123-api-key-warning-on-a-workspace-path.md`,
// `2026-12-15-release-notes-lowercase-env-names.md`): readable words and short tags, never random mixed-case chunks.
function isPlainSlugOrFilename(candidate: string): boolean {
  const cleaned = candidate.replace(TRAILING_LINE_REF, "");
  if (!FILE_PATH_SEGMENT.test(cleaned)) return false;
  const parts = cleaned.split(/[-_.]+/u).filter(Boolean);
  if (parts.length < 3) return false;
  let alphaWords = 0;
  for (const part of parts) {
    if (!PLAIN_WORD_OR_TAG.test(part)) return false;
    if (PLAIN_ALPHA_WORD.test(part)) alphaWords += 1;
  }
  return alphaWords >= 2;
}

// A relative or absolute file path (`work/feature-123-manager/pr2/preview-phone-light.png`,
// `/home/user/project/file-v2.ts`, `C:/Users/dev/report-v2.pdf`): slash-separated segments without
// base64 `+`/`=` or empty `//` segments.
function splitPlainFilePath(candidate: string): string[] | null {
  const cleaned = candidate.replace(TRAILING_LINE_REF, "");
  if (!cleaned.includes("/")) return null;
  const withoutPrefix = cleaned.replace(/^(?:[A-Za-z]:\/|\/|(?:\.\.?\/)+)/u, "");
  const trimmed = withoutPrefix.endsWith("/") ? withoutPrefix.slice(0, -1) : withoutPrefix;
  const segments = trimmed.split("/");
  if (segments.length < 2 || segments.some((segment) => segment.length === 0 || !FILE_PATH_SEGMENT.test(segment))) {
    return null;
  }
  // Standard Base64 and AWS secret keys can contain `/` with `[A-Za-z0-9]` only, never `-`, `_`, or `.`.
  // Require either path punctuation with non-secret short segments, or plain directory names throughout.
  if (/[-_.]/u.test(trimmed)) {
    if (segments.some((segment) => segment.length < 32 && !isPlainPathSegment(segment))) {
      return null;
    }
    return segments;
  }
  return segments.every((segment) => SIMPLE_DIR_SEGMENT.test(segment)) ? segments : null;
}

function isPlainFilePath(candidate: string): boolean {
  const segments = splitPlainFilePath(candidate);
  if (!segments) return false;
  // Each long segment is judged alone so a real secret glued onto a path prefix still warns.
  return !segments.some((segment) => segment.length >= 32 && looksLikeOpaqueToken(segment));
}

function looksLikeOpaqueToken(candidate: string): boolean {
  if (SESSION_KEY.test(candidate)) {
    // Each long segment is judged alone: ids and UUIDs pass, a secret glued on after the prefix still warns.
    return candidate.split(":").some((segment) => segment.length >= 32 && looksLikeOpaqueToken(segment));
  }
  if (isUrl(candidate)) {
    return false;
  }
  if (isPlainFilePath(candidate)) {
    return false;
  }
  if (isPlainSlugOrFilename(candidate)) {
    return false;
  }
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu.test(candidate)) {
    return false;
  }

  const compact = candidate.replace(/[-_.~+/=:]/gu, "");
  if (/^[0-9a-f]{32,128}$/iu.test(compact)) return false;

  const hasLowercase = /[a-z]/u.test(candidate);
  const hasUppercase = /[A-Z]/u.test(candidate);
  const hasDigit = /\d/u.test(candidate);
  const hasSymbol = /[-_.~+/=:]/u.test(candidate);
  if ((!hasLowercase && !hasUppercase) || !hasDigit) return false;

  const characterClasses = [hasLowercase, hasUppercase, hasDigit, hasSymbol]
    .filter(Boolean).length;
  const uniqueCharacters = new Set(compact.toLowerCase()).size;
  return (
    (characterClasses >= 3 && uniqueCharacters >= 12) ||
    (candidate.length >= 40 && characterClasses >= 2 && uniqueCharacters >= 14)
  );
}

/**
 * Returns only a broad shape, never the candidate value. The scan is bounded,
 * uses linear regular expressions, and runs only when a chat send is requested.
 */
export function detectPotentialApiKey(text: string): PotentialApiKeyShape | null {
  const input = boundedInput(text);
  if (PRIVATE_KEY_HEADER.test(input)) return "private-key";
  if (KNOWN_KEY_SHAPES.some((pattern) => pattern.test(input))) return "known-prefix";

  LABELLED_TOKEN.lastIndex = 0;
  for (const match of input.matchAll(LABELLED_TOKEN)) {
    const value = match[1];
    if (!value || (!isUrl(value) && !isPlainFilePath(value))) {
      return "labelled-token";
    }
  }

  OPAQUE_TOKEN.lastIndex = 0;
  for (const match of input.matchAll(OPAQUE_TOKEN)) {
    if (looksLikeOpaqueToken(match[0])) return "opaque-token";
  }
  return null;
}

/** The choice for this page when storage refuses it (a private window, blocked site data). */
let disabledInMemory: boolean | null = null;

export function readApiKeyWarningDisabled(): boolean {
  if (disabledInMemory !== null) return disabledInMemory;
  if (typeof window === "undefined") return false;
  try {
    return window.localStorage.getItem(API_KEY_WARNING_DISABLED_STORAGE_KEY) === "1";
  } catch {
    return false;
  }
}

/**
 * Turns the warning off ("Don't warn me again" on the warning) or back on (Chat settings › All chats › Messages),
 * in this browser. The send reads it afresh every time (`useApiKeyExposureWarning`), so a change from either place
 * holds at once.
 */
export function writeApiKeyWarningDisabled(disabled: boolean): void {
  disabledInMemory = disabled;
  if (typeof window === "undefined") return;
  try {
    if (disabled) {
      window.localStorage.setItem(API_KEY_WARNING_DISABLED_STORAGE_KEY, "1");
    } else {
      window.localStorage.removeItem(API_KEY_WARNING_DISABLED_STORAGE_KEY);
    }
  } catch {
    // The in-memory setting still applies when browser storage is unavailable.
    return;
  }
  // Stored: the store is the one answer, so another tab's change is not hidden by this one's memory.
  disabledInMemory = null;
}
