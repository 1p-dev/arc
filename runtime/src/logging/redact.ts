import { CONTEXT_REDACT_PATTERNS, TOKEN_SHAPE_SPECS } from "../canon/token-shapes.js";
import type { PlayerOneConfig } from "../config/config.js";
import { RUN_NOTICE_ENDPOINT_PREFIX } from "../run-notice/redact.js";
import { compileConfigRegex } from "../security/config-regex.js";
import { parseAgentSessionKey } from "../sessions/session-key-utils.js";
import { resolveNodeRequireFromMeta } from "./node-require.js";
import { replacePatternBounded } from "./redact-bounded.js";

const requireConfig = resolveNodeRequireFromMeta(import.meta.url);

export type RedactSensitiveMode = "off" | "tools";

const DEFAULT_REDACT_MODE: RedactSensitiveMode = "tools";
const DEFAULT_REDACT_MIN_LENGTH = 18;
const DEFAULT_REDACT_KEEP_START = 6;
const DEFAULT_REDACT_KEEP_END = 4;

// Shared context-based and token-shape dictionaries live in `canon/token-shapes.ts`
// so logs, secrets-off backup scans (`backup/token-scan.ts`), and UI masking stay aligned.
export const TOKEN_SHAPE_PATTERNS: readonly string[] = TOKEN_SHAPE_SPECS.map((entry) => entry.source);

/** Token-shape sources whose prefix/body letter case is significant (compiled with `g`, not `gi`). */
export const CASE_SENSITIVE_TOKEN_SHAPE_PATTERNS: ReadonlySet<string> = new Set(
  TOKEN_SHAPE_SPECS.filter((entry) => entry.caseSensitive).map((entry) => entry.source),
);

/** Formats a raw pattern source for `parsePattern`, preserving case-sensitivity via `/.../g`. */
export function toRedactPatternString(
  source: string,
  caseSensitive = CASE_SENSITIVE_TOKEN_SHAPE_PATTERNS.has(source),
): string {
  return caseSensitive ? `/${source}/g` : source;
}

const DEFAULT_REDACT_PATTERNS: string[] = [
  ...CONTEXT_REDACT_PATTERNS,
  ...TOKEN_SHAPE_SPECS.map((entry) => toRedactPatternString(entry.source, entry.caseSensitive === true)),
];

type RedactOptions = {
  mode?: RedactSensitiveMode;
  patterns?: string[];
  /**
   * Replace a whole secret with `***`, keeping none of it. For text that
   * leaves the installation (a Fast voice call's instructions go to the
   * provider with every turn), where even a masked token's first and last
   * characters are too much.
   */
  fullMask?: boolean;
};

function normalizeMode(value?: string): RedactSensitiveMode {
  return value === "off" ? "off" : DEFAULT_REDACT_MODE;
}

type CompiledTokenBodyCheck = {
  prefixRe: RegExp;
  bodyRe?: RegExp;
  requireLettersAndDigits?: boolean;
  requireDigit?: boolean;
  rejectEnvVarName?: boolean;
  rejectLowercaseIdentifierWords?: boolean;
};

type CompiledRedactRule = {
  regex: RegExp;
  kind: "env-assignment" | "token-shape" | "other";
  bodyCheck?: CompiledTokenBodyCheck;
};

const ENV_ASSIGNMENT_PATTERN = CONTEXT_REDACT_PATTERNS[0];

/**
 * Prefixed token shapes whose raw regexes can match ordinary code identifiers,
 * cookie names (`fold_oauth_state`), or tool names (`fold_indexing`,
 * `re_authenticate_session`, `sk-learn-pipeline`). Narrow body constraints keep
 * real credentials masked while leaving plain identifiers intact.
 */
const IDENTIFIER_COLLIDING_PREFIX_CHECKS: ReadonlyMap<string, CompiledTokenBodyCheck> = new Map([
  // Real Fold API tokens are `fold_<nanoid(8)>_<nanoid(32)>` (underscores and hyphens allowed in body).
  ["fold_", { prefixRe: /^fold_/i, requireLettersAndDigits: true, rejectEnvVarName: true }],
  ["re_", { prefixRe: /^re_/, bodyRe: /^[A-Za-z0-9]+(?:_[A-Za-z0-9]+)?$/, requireLettersAndDigits: true }],
  ["gsk_", { prefixRe: /^gsk_/, requireLettersAndDigits: true, rejectEnvVarName: true }],
  ["pplx-", { prefixRe: /^pplx-/, requireLettersAndDigits: true }],
  ["npm_", { prefixRe: /^npm_/, bodyRe: /^[A-Za-z0-9]+$/, requireLettersAndDigits: true }],
  ["xox[baprs]-", { prefixRe: /^xox[baprs]-/, bodyRe: /^[A-Za-z0-9-]+$/, requireDigit: true }],
  ["xapp-", { prefixRe: /^xapp-/, bodyRe: /^[A-Za-z0-9-]+$/, requireDigit: true }],
  ["xwfp-", { prefixRe: /^xwfp-/, bodyRe: /^[A-Za-z0-9-]+$/, requireLettersAndDigits: true }],
  ["ek_", { prefixRe: /^ek_/, rejectLowercaseIdentifierWords: true }],
  ["eh_", { prefixRe: /^eh_/, rejectLowercaseIdentifierWords: true }],
  ["uat_", { prefixRe: /^uat_/, rejectLowercaseIdentifierWords: true }],
  ["crk_", { prefixRe: /^crk_/, rejectLowercaseIdentifierWords: true }],
  ["sk-", { prefixRe: /^sk-/, rejectLowercaseIdentifierWords: true }],
]);

const TOKEN_SHAPE_BODY_CHECKS: ReadonlyMap<string, CompiledTokenBodyCheck> = (() => {
  const map = new Map<string, CompiledTokenBodyCheck>();
  for (const spec of TOKEN_SHAPE_SPECS) {
    const prefix = spec.uiBodyCheck?.prefixPattern;
    if (!prefix) {
      continue;
    }
    const check = IDENTIFIER_COLLIDING_PREFIX_CHECKS.get(prefix);
    if (!check) {
      continue;
    }
    map.set(spec.source, check);
    map.set(toRedactPatternString(spec.source, spec.caseSensitive === true), check);
  }
  return map;
})();

const ENV_VAR_NAME_RE = /^[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+$/;
const LOWERCASE_IDENTIFIER_WORDS_RE = /^[a-z]+(?:[_-][a-z]+)+$/;

function matchesTokenBodyCheck(token: string, check: CompiledTokenBodyCheck): boolean {
  if (check.rejectEnvVarName && ENV_VAR_NAME_RE.test(token)) {
    return false;
  }
  const prefixMatch = check.prefixRe.exec(token);
  if (!prefixMatch) {
    return false;
  }
  const body = token.slice(prefixMatch[0].length);
  if (check.bodyRe && !check.bodyRe.test(body)) {
    return false;
  }
  if (check.requireLettersAndDigits && (!/[A-Za-z]/.test(body) || !/[0-9]/.test(body))) {
    return false;
  }
  if (check.requireDigit && !/[0-9]/.test(body)) {
    return false;
  }
  if (check.rejectLowercaseIdentifierWords && LOWERCASE_IDENTIFIER_WORDS_RE.test(body)) {
    return false;
  }
  return true;
}

function parsePattern(raw: string): CompiledRedactRule | null {
  if (!raw.trim()) {
    return null;
  }
  let regex: RegExp | null;
  const match = raw.match(/^\/(.+)\/([gimsuy]*)$/);
  if (match) {
    const flags = match[2].includes("g") ? match[2] : `${match[2]}g`;
    regex = compileConfigRegex(match[1], flags)?.regex ?? null;
  } else {
    regex = compileConfigRegex(raw, "gi")?.regex ?? null;
  }
  if (!regex) {
    return null;
  }
  if (raw === ENV_ASSIGNMENT_PATTERN) {
    return { regex, kind: "env-assignment" };
  }
  const bodyCheck = TOKEN_SHAPE_BODY_CHECKS.get(raw);
  if (bodyCheck) {
    return { regex, kind: "token-shape", bodyCheck };
  }
  return { regex, kind: "other" };
}

function resolvePatterns(value?: string[]): CompiledRedactRule[] {
  const source = value?.length ? value : DEFAULT_REDACT_PATTERNS;
  return source.map(parsePattern).filter((rule): rule is CompiledRedactRule => Boolean(rule));
}

const MASK_ELLIPSIS = "…";
const FULL_MASK = "***";
/** Exactly what `maskToken` emits, so nothing else is mistaken for a mask. */
const MASKED_TOKEN = new RegExp(
  `^[^${MASK_ELLIPSIS}]{${DEFAULT_REDACT_KEEP_START}}${MASK_ELLIPSIS}[^${MASK_ELLIPSIS}]{${DEFAULT_REDACT_KEEP_END}}$`,
);

function maskToken(token: string): string {
  if (token.length < DEFAULT_REDACT_MIN_LENGTH) {
    return FULL_MASK;
  }
  const start = token.slice(0, DEFAULT_REDACT_KEEP_START);
  const end = token.slice(-DEFAULT_REDACT_KEEP_END);
  return `${start}${MASK_ELLIPSIS}${end}`;
}

/**
 * Is this token one this module already masked?
 *
 * Redaction has to be idempotent, because the same string is redacted on more
 * than one surface and the surfaces compose. The 0.3.198 shakedown read that as
 * two dictionaries disagreeing: a teammate delivery masked
 * `password=shakedown0006password` to `password=shaked…word`, and reading the
 * same transcript back through `sessions_history` masked the MASK -- eleven
 * characters, under the minimum length -- to `password=***`. One dictionary,
 * applied twice, two answers. A token that is already a mask is left alone, so
 * the second pass is a no-op and the two surfaces agree by construction.
 *
 * Exported because `infra/redact-command-text.ts` asks the same question of a
 * whole command literal: if masking the literal leaves nothing but a mask, the
 * literal WAS the credential and the approval card shows a placeholder for it.
 */
export function isMaskedToken(token: string): boolean {
  return token === FULL_MASK || MASKED_TOKEN.test(token);
}

function redactPemBlock(block: string): string {
  const lines = block.split(/\r?\n/).filter(Boolean);
  if (lines.length < 2) {
    return "***";
  }
  return `${lines[0]}\n…redacted…\n${lines[lines.length - 1]}`;
}

/** Only the characters a session key is written in; a value with any other is not one. */
const SESSION_KEY_CHARS = /^[A-Za-z0-9:_.-]+$/;

/**
 * Is this value a session key (`agent:<id>:<rest>`, `parseAgentSessionKey`)? A session key is an address, never a
 * secret, and agents name one in a message all the time ("its key: agent:main:aa:…"), which the ENV-assignment
 * pattern, read case-insensitively, took for a credential (A-1125-62).
 */
function isSessionKeyValue(token: string): boolean {
  // Sentence punctuation a value pattern takes along ("key=agent:main:aa:…, then") is not part of the key.
  const key = token.replace(/[.,;:!?)\]}]+$/u, "");
  return SESSION_KEY_CHARS.test(key) && parseAgentSessionKey(key) !== null;
}

const VAULT_REF_RE = /^vault:(?:\{[^{}\r\n]{1,200}\}|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/iu;
const PLACEHOLDER_VALUE_RE = /^(?:\$\{?[A-Za-z_][A-Za-z0-9_]*\}?|<[^<>\s]+>|\{\{[^{}\s]+\}\}|\.{2,}|…|-+)$/u;
const SMALL_NUMBER_RE = /^[+-]?\d{1,5}(?:\.\d{1,4})?$/u;
const DURATION_OR_SIZE_RE = /^\d{1,5}(?:\.\d{1,3})?(?:%|ms|s|m|h|d|w|kb|mb|gb|kib|mib|gib)$/iu;
const VERSION_RE =
  /^v?\d{1,4}\.\d{1,4}(?:\.\d{1,4})?(?:-(?:alpha|beta|rc|dev|canary|nightly|pre|next|snapshot)(?:\.\d{1,4})?)?$/iu;
const ISO_TIMESTAMP_RE = /^\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?)?$/u;
const FILE_EXTENSION_RE =
  /\.(?:ts|tsx|js|jsx|mjs|cjs|json|jsonc|md|mdx|yml|yaml|toml|ini|conf|cfg|env|sh|bash|zsh|py|rb|rs|go|java|kt|c|h|cpp|hpp|cs|php|swift|sql|db|sqlite|css|scss|less|html|htm|xml|svg|png|jpg|jpeg|gif|webp|pdf|txt|log|csv|lock|pem|key|crt|cer|pub|p12)(?::\d+(?::\d+)?)?$/iu;
const PLAIN_URL_RE = /^https?:\/\/[^@\s/]+(?:\/[^\s]*)?$/iu;
const PLAIN_WORD_RE = /^[A-Za-z]{1,12}$/u;
const ENV_KEY_SEP_RE = /^([A-Za-z0-9_]+)(\s*[=:]\s*)/u;
const QUERY_PARAM_ASSIGN_RE = /^([A-Za-z0-9_.-]*(?:key|token|secret|password|passwd|credentials?))=(.+)$/iu;
const GENERIC_QUERY_PARAM_RE = /^([A-Za-z0-9_.-]+)=(.+)$/u;
const SIGNATURE_PARAM_NAME_RE = /(?:^|[_-])(?:sig|signature|hmac|auth)$/iu;

/** Narrow literal words exempted even after a `password|passwd` label (weak dev passwords like `test`/`default`/`dummy` stay masked). */
const PASSWORD_NON_SECRET_WORDS: ReadonlySet<string> = new Set([
  "true",
  "false",
  "null",
  "nil",
  "undefined",
  "required",
  "optional",
  "missing",
  "unset",
  "empty",
  "unknown",
  "redacted",
  "masked",
  "hidden",
]);

const NON_SECRET_LITERAL_WORDS: ReadonlySet<string> = new Set([
  ...PASSWORD_NON_SECRET_WORDS,
  "none",
  "nan",
  "yes",
  "no",
  "on",
  "off",
  "enabled",
  "disabled",
  "default",
  "auto",
  "manual",
  "inherited",
  "omit",
  "include",
  "same-origin",
  "string",
  "number",
  "boolean",
  "object",
  "array",
  "any",
  "void",
  "never",
  "value",
  "placeholder",
  "example",
  "sample",
  "dummy",
  "test",
  "todo",
  "tbd",
  "n/a",
  "na",
]);

function isVaultRefValue(token: string): boolean {
  return VAULT_REF_RE.test(token);
}

/**
 * Does a single path segment read like a human path/filename rather than a random token?
 * Rejects base64 symbols (`+`, `=`), long mixed letter+digit runs (`<20 alnum>.key`,
 * `~/<30 alnum>`), and long unbroken random-looking alpha runs.
 */
function isWordLikePathSegment(segment: string): boolean {
  if (!segment || segment === "." || segment === ".." || segment === "~") {
    return true;
  }
  const stem = segment.replace(FILE_EXTENSION_RE, "");
  const check = stem || segment;
  if (!/^[A-Za-z0-9@._-]+$/u.test(check)) {
    return false;
  }
  const hasLetter = /[A-Za-z]/u.test(check);
  const hasDigit = /[0-9]/u.test(check);
  if (check.length >= 12 && hasLetter && hasDigit) {
    return false;
  }
  if (check.length >= 16 && /[A-Z]/u.test(check) && /[a-z]/u.test(check) && !/[-_.]/u.test(check)) {
    return false;
  }
  if (check.length >= 20 && !/[-_.]/u.test(check)) {
    return false;
  }
  return true;
}

/**
 * Exempts only values with a recognised file extension or an explicit path root
 * (`/`, `./`, `../`, `~/`, or Windows drive) whose segments all read as words.
 * Never exempts bare-slash strings (e.g. AWS base64 secret keys containing `/`).
 */
function isFilePathOrFilename(token: string): boolean {
  if (token.includes("://")) {
    return false;
  }
  const hasRoot = /^(?:\/|\.\.?\/|~\/|[A-Za-z]:\\)/u.test(token);
  const hasExtension = FILE_EXTENSION_RE.test(token);
  if (!hasRoot && !hasExtension) {
    return false;
  }
  const body = token.replace(/^[A-Za-z]:\\/u, "");
  const segments = body.split(/[/\\]/u).filter(Boolean);
  if (segments.length === 0) {
    return false;
  }
  return segments.every(isWordLikePathSegment);
}

/** True when a URL path segment looks like an embedded webhook/bearer credential. */
function urlHasSecretLikePathSegment(url: string): boolean {
  const withoutScheme = url.replace(/^https?:\/\//iu, "");
  const pathStart = withoutScheme.indexOf("/");
  if (pathStart < 0) {
    return false;
  }
  const pathAndMore = withoutScheme.slice(pathStart + 1);
  const pathOnly = pathAndMore.split(/[?#]/u, 1)[0] ?? "";
  for (const segment of pathOnly.split("/")) {
    if (!segment) {
      continue;
    }
    const hasDigit = /[0-9]/u.test(segment);
    const hasUpper = /[A-Z]/u.test(segment);
    const hasLower = /[a-z]/u.test(segment);
    if (segment.length >= 16 && (hasDigit || (hasUpper && hasLower))) {
      return true;
    }
    if (segment.length >= 24 && !/[-_.]/u.test(segment)) {
      return true;
    }
  }
  return false;
}

function splitUnquotedWrappers(rawToken: string): { lead: string; inner: string; trail: string } {
  const lead = /^`+/u.exec(rawToken)?.[0] ?? "";
  let end = rawToken.length;
  while (end > lead.length) {
    const ch = rawToken[end - 1];
    if (ch === "." || ch === "," || ch === ";" || ch === ":" || ch === "?" || ch === "`") {
      end -= 1;
      continue;
    }
    if (ch === ")" && !rawToken.slice(lead.length, end - 1).includes("(")) {
      end -= 1;
      continue;
    }
    if (ch === "]" && !rawToken.slice(lead.length, end - 1).includes("[")) {
      end -= 1;
      continue;
    }
    if (ch === "}" && !rawToken.slice(lead.length, end - 1).includes("{")) {
      end -= 1;
      continue;
    }
    break;
  }
  return {
    lead,
    inner: rawToken.slice(lead.length, end),
    trail: rawToken.slice(end),
  };
}

function isAlreadyMaskedValue(value: string, forceFullMask: boolean): boolean {
  if (forceFullMask) {
    return value === FULL_MASK;
  }
  return isMaskedToken(value) || value === "[masked]" || value === "******" || value === "__REDACTED__";
}

/**
 * Non-secret classes exempted even after a `password|passwd` label:
 * addresses, references, placeholders, and the narrow password non-secret words.
 */
function isAlwaysNonSecretValue(value: string, isPasswordKey = false): boolean {
  if (!value) {
    return true;
  }
  if (isSessionKeyValue(value) || isVaultRefValue(value) || PLACEHOLDER_VALUE_RE.test(value)) {
    return true;
  }
  const lower = value.toLowerCase();
  return isPasswordKey ? PASSWORD_NON_SECRET_WORDS.has(lower) : NON_SECRET_LITERAL_WORDS.has(lower);
}

/**
 * Additional non-secret classes exempted after non-password key-like names
 * (`key`, `token`, `secret`, `credentials?`): small numbers (<= 5 digits),
 * durations, short-suffix semver, ISO timestamps, word-like file paths, and
 * a single plain word (letters only, <= 12 chars) outside strict ALL-CAPS `ENV=`.
 * Anything else stays masked by default.
 */
function isNonSecretKeyValue(keyName: string, rawSep: string, value: string, isQueryParam: boolean): boolean {
  if (SMALL_NUMBER_RE.test(value) || DURATION_OR_SIZE_RE.test(value)) {
    return true;
  }
  if (VERSION_RE.test(value) || ISO_TIMESTAMP_RE.test(value)) {
    return true;
  }
  if (isFilePathOrFilename(value)) {
    return true;
  }
  const isStrictUpperEnv = !isQueryParam && rawSep === "=" && /^[A-Z][A-Z0-9_]*$/u.test(keyName);
  if (!isStrictUpperEnv && PLAIN_WORD_RE.test(value)) {
    return true;
  }
  return false;
}

/** True when a non-key-named sibling query param value (e.g. `sig=<hex64>`) is secret-shaped. */
function isSecretShapedTailParamValue(name: string, value: string): boolean {
  if (!value || isAlwaysNonSecretValue(value) || isFilePathOrFilename(value)) {
    return false;
  }
  const hasLetter = /[A-Za-z]/u.test(value);
  const hasDigit = /[0-9]/u.test(value);
  const hasUpper = /[A-Z]/u.test(value);
  const hasLower = /[a-z]/u.test(value);
  if (value.length >= 16 && hasLetter && hasDigit) {
    return true;
  }
  if (value.length >= 24 && /^[A-Za-z0-9+/=_-]+$/u.test(value) && ((hasUpper && hasLower) || /[+/=]/u.test(value))) {
    return true;
  }
  if (SIGNATURE_PARAM_NAME_RE.test(name) && !PLAIN_WORD_RE.test(value) && !SMALL_NUMBER_RE.test(value)) {
    return true;
  }
  return false;
}

function redactQueryStringTail(queryAndHash: string, fullMask: boolean): string {
  const hashIdx = queryAndHash.indexOf("#");
  const queryPart = hashIdx >= 0 ? queryAndHash.slice(0, hashIdx) : queryAndHash;
  const hashPart = hashIdx >= 0 ? queryAndHash.slice(hashIdx) : "";
  const pieces = queryPart.split("&").map((piece) => {
    const keyParam = QUERY_PARAM_ASSIGN_RE.exec(piece);
    if (keyParam) {
      const [, subKey, subVal] = keyParam;
      return `${subKey}=${maybeMaskEnvToken(subKey, "=", "", subVal, true, fullMask)}`;
    }
    const genericParam = GENERIC_QUERY_PARAM_RE.exec(piece);
    if (!genericParam) {
      return piece;
    }
    const [, subKey, subVal] = genericParam;
    const { lead, inner, trail } = splitUnquotedWrappers(subVal);
    if (isAlreadyMaskedValue(inner, fullMask)) {
      return piece;
    }
    const classify = inner.replace(/!+$/u, "");
    if (!isSecretShapedTailParamValue(subKey, classify)) {
      return piece;
    }
    const masked = fullMask ? FULL_MASK : maskToken(inner);
    return `${subKey}=${lead}${masked}${trail}`;
  });
  return `${pieces.join("&")}${hashPart}`;
}

function maybeMaskEnvToken(
  keyName: string,
  rawSep: string,
  quote: string,
  rawToken: string,
  isQueryParam: boolean,
  fullMask: boolean,
): string {
  const { lead, inner, trail } = quote ? { lead: "", inner: rawToken, trail: "" } : splitUnquotedWrappers(rawToken);
  if (isAlreadyMaskedValue(inner, fullMask)) {
    return rawToken;
  }
  // Keep `!` in `inner` when masking passwords like `P@ssw0rd!`, while ignoring trailing `!` for plain prose ("key: Vault!").
  const classify = inner.replace(/!+$/u, "");
  const isPasswordKey = /(?:password|passwd)$/iu.test(keyName);
  if (isAlwaysNonSecretValue(classify, isPasswordKey)) {
    return rawToken;
  }
  if (!isPasswordKey) {
    if (PLAIN_URL_RE.test(inner)) {
      if (!urlHasSecretLikePathSegment(inner)) {
        const qIdx = inner.indexOf("?");
        if (qIdx < 0) {
          return rawToken;
        }
        const base = inner.slice(0, qIdx + 1);
        const rest = redactQueryStringTail(inner.slice(qIdx + 1), fullMask);
        return `${lead}${base}${rest}${trail}`;
      }
    } else if (isNonSecretKeyValue(keyName, rawSep, classify, isQueryParam)) {
      return rawToken;
    }
  }
  const masked = fullMask ? FULL_MASK : maskToken(inner);
  return `${lead}${masked}${trail}`;
}

function redactEnvAssignmentMatch(
  match: string,
  quote: string,
  rawToken: string,
  offset: number,
  source: string,
  fullMask: boolean,
): string {
  const sepMatch = ENV_KEY_SEP_RE.exec(match);
  if (!sepMatch) {
    return match;
  }
  const [, keyName, rawSep] = sepMatch;
  const prefix = match.slice(0, match.length - rawToken.length - quote.length);
  const suffix = quote;
  const isQueryParam = quote === "" && offset > 0 && (source[offset - 1] === "?" || source[offset - 1] === "&");

  if (isQueryParam && /[&#]/u.test(rawToken)) {
    const splitIdx = rawToken.search(/[&#]/u);
    const firstVal = rawToken.slice(0, splitIdx);
    const tail = rawToken.slice(splitIdx);
    const maskedFirst = maybeMaskEnvToken(keyName, rawSep, "", firstVal, true, fullMask);
    const maskedTail = tail.startsWith("&") ? `&${redactQueryStringTail(tail.slice(1), fullMask)}` : tail;
    return `${prefix}${maskedFirst}${maskedTail}${suffix}`;
  }

  const maskedToken = maybeMaskEnvToken(keyName, rawSep, quote, rawToken, isQueryParam, fullMask);
  return `${prefix}${maskedToken}${suffix}`;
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

function redactMatch(match: string, groups: string[], fullMask = false, bodyCheck?: CompiledTokenBodyCheck): string {
  if (match.startsWith("-----BEGIN ")) {
    return fullMask ? FULL_MASK : redactPemBlock(match);
  }
  const token = groups.filter((value) => typeof value === "string" && value.length > 0).at(-1) ?? match;
  if (bodyCheck && !matchesTokenBodyCheck(token, bodyCheck)) {
    return match;
  }
  // One-use runner-notice callback credentials carry no operator-identifiable prefix:
  // mask them completely so no prefix/suffix entropy survives in transcripts or logs.
  const forceFullMask =
    fullMask ||
    (match.toLowerCase().startsWith("/webhooks/") && token.toLowerCase().startsWith(RUN_NOTICE_ENDPOINT_PREFIX)) ||
    /^(?:RUN_ON|LOCK)_NOTIFY_URL\b/i.test(match);
  if (isAlreadyMaskedValue(token, forceFullMask)) {
    return match;
  }
  if (isSessionKeyValue(token)) {
    return match;
  }
  const masked = forceFullMask ? FULL_MASK : maskToken(token);
  return replaceLastOccurrence(match, token, masked);
}

function redactText(text: string, rules: CompiledRedactRule[], fullMask = false): string {
  let next = text;
  for (const rule of rules) {
    next = replacePatternBounded(next, rule.regex, (...args: unknown[]) => {
      const match = String(args[0]);
      let end = args.length;
      if (end > 0 && typeof args[end - 1] === "object" && args[end - 1] !== null) {
        end -= 1;
      }
      const rawSource = args[end - 1];
      const rawOffset = args[end - 2];
      const source = typeof rawSource === "string" ? rawSource : "";
      const offset = typeof rawOffset === "number" ? rawOffset : 0;
      const groups = args.slice(1, Math.max(1, end - 2)).map((value) => (typeof value === "string" ? value : ""));
      if (rule.kind === "env-assignment") {
        return redactEnvAssignmentMatch(match, groups[0] ?? "", groups[1] ?? "", offset, source, fullMask);
      }
      return redactMatch(match, groups, fullMask, rule.bodyCheck);
    });
  }
  return next;
}

function resolveConfigRedaction(): RedactOptions {
  let cfg: PlayerOneConfig["logging"] | undefined;
  try {
    const loaded = requireConfig?.("../config/config.js") as
      | {
          loadConfig?: () => PlayerOneConfig;
        }
      | undefined;
    cfg = loaded?.loadConfig?.().logging;
  } catch {
    cfg = undefined;
  }
  return {
    mode: normalizeMode(cfg?.redactSensitive),
    patterns: cfg?.redactPatterns,
  };
}

export function redactSensitiveText(text: string, options?: RedactOptions): string {
  if (!text) {
    return text;
  }
  const resolved = options ?? resolveConfigRedaction();
  if (normalizeMode(resolved.mode) === "off") {
    return text;
  }
  const patterns = resolvePatterns(resolved.patterns);
  if (!patterns.length) {
    return text;
  }
  return redactText(text, patterns, resolved.fullMask === true);
}

export function redactToolDetail(detail: string): string {
  const resolved = resolveConfigRedaction();
  if (normalizeMode(resolved.mode) !== "tools") {
    return detail;
  }
  return redactSensitiveText(detail, resolved);
}

export function getDefaultRedactPatterns(): string[] {
  return [...DEFAULT_REDACT_PATTERNS];
}
