import { readBracedQuote, saysCredential } from "../logging/braced-credential.js";
import {
  isCredentialReference,
  isNoPasswordFlagValue,
  isPlainKeyFieldValue,
  isPrintfPlaceholderValue,
  readListKeyExpression,
} from "../logging/plain-key-value.js";
import { isCredentialEnvironmentKey, isCredentialShapedEnvironmentKey } from "../vault/platform-credential-env.js";

/**
 * Credential VALUES the gateway holds in its own environment, redacted from a
 * tool's output before it reaches a transcript (local-ai #7). Name-based
 * masking of an `env` listing is only as good as its list of names; the
 * gateway knows the values themselves, so it can take them out of whatever a
 * command prints -- `env`, `/proc/1/environ`, a mounted secret file, a script
 * that echoes one -- in any language and under any name.
 *
 * The values are the environment's entries whose NAME says credential
 * (vault/platform-credential-env.ts), at least `MIN_SECRET_LENGTH` long so a
 * short common string such as "true" is never masked across an output. Each
 * occurrence is replaced by a marker naming the VARIABLE, never the value, so
 * a reader learns which credential was printed and can rotate it.
 */

export const MIN_SECRET_LENGTH = 8;

export type KnownCredential = { name: string; value: string };

export function collectKnownCredentials(env: NodeJS.ProcessEnv = process.env): KnownCredential[] {
  const found: KnownCredential[] = [];
  for (const [name, value] of Object.entries(env)) {
    if (typeof value !== "string" || value.length < MIN_SECRET_LENGTH || !isCredentialEnvironmentKey(name)) {
      continue;
    }
    found.push({ name, value });
  }
  // Longest first, so a value that contains another is masked whole.
  return found.toSorted((a, b) => b.value.length - a.value.length);
}

let cached: KnownCredential[] | undefined;

/** The gateway's own credentials, read once: its environment does not change while it runs. */
export function knownCredentials(): KnownCredential[] {
  return (cached ??= collectKnownCredentials());
}

export function resetKnownCredentialsForTests(): void {
  cached = undefined;
}

export function redactionMarker(name: string): string {
  return `[REDACTED:${name}]`;
}

/** `text` with every occurrence of a known credential value replaced by its marker. */
export function redactKnownCredentials(
  text: string,
  credentials: readonly KnownCredential[] = knownCredentials(),
): string {
  if (!text || credentials.length === 0) {
    return text;
  }
  let next = text;
  for (const credential of credentials) {
    if (next.includes(credential.value)) {
      next = next.split(credential.value).join(redactionMarker(credential.name));
    }
  }
  return next;
}

/** The longest known credential, for the window a chunked output is re-checked over. */
export function longestKnownCredentialLength(credentials: readonly KnownCredential[] = knownCredentials()): number {
  return credentials[0]?.value.length ?? 0;
}

/**
 * State carried across streaming output chunks when a chunk ends inside an
 * unterminated secret value (for example a systemd `Environment=KEY=…` line,
 * `Authorization: Bearer …`, JSON `"password": "…`, or YAML `password: …`
 * split mid-value across two reads).
 */
export type OpenRedactedAssignment = {
  name: string;
  quote: '"' | "'" | null;
  emittedMarker: boolean;
  /** True when the previous chunk ended on an odd backslash inside a quoted value. */
  escaped?: boolean;
  /** Value-scanning mode across chunks (defaults to `KEY=value` / Bearer delimiters). */
  valueMode?: "default" | "yaml" | "url";
  /** True when a YAML single-quoted string ended on `'` at EOF (could start `''`). */
  pendingSingleQuote?: boolean;
  /** True when an open unquoted YAML value ended on horizontal whitespace at EOF. */
  yamlAfterSpace?: boolean;
};

export type RedactAssignmentsResult = {
  text: string;
  openAssignment: OpenRedactedAssignment | null;
  /**
   * Unredacted value prefix held back at EOF because it is too short to
   * classify yet, starts a known credential, is a partial reference, or is a
   * partial URL credential before `@`/host; callers prepend this to the next
   * chunk (or flush on exit).
   */
  deferredTail: string;
};

// Lookbehind prevents O(n^2) restarts across long identifier runs without `=`.
// Allows optional leading `-`/`--` (git diff deletions, `--password=…`) and leading `_` (`_DB_PASSWORD`, `__SECRET`).
const KEY_EQUALS_RE = /(?<![A-Za-z0-9_.-])(-{0,2})([A-Za-z_][A-Za-z0-9_.-]*)=/gu;
const KEY_BOUNDARY_BEFORE = /[\s"'=;&|(,{[+?:]/u;
/** The `&` between URL parameters as HTML writes it. */
const ESCAPED_AMPERSAND_BEFORE = /&(?:amp|#38|#x26);$/iu;
const UNQUOTED_VALUE_STOP = /[\s"'`,;)&|]/u;
const URL_SCHEME_RE = /(?<![A-Za-z0-9+.-])([A-Za-z][A-Za-z0-9+.-]{1,20}):\/\//gu;
// RFC 3986 userinfo allows `,`, `;`, `)`, `'` (sub-delims); do not cut authority before `@` on them.
const URL_AUTH_STOP = /[\s/?#"`<>]/u;
const URL_HOST_START = /[A-Za-z0-9[\]]/u;
const MAX_DEFERRED_URL_TAIL = 256;
const MAX_DEFERRED_REF_TAIL = 128;
const BEARER_HEADER_RE =
  /(?<![A-Za-z0-9_-])(?:Proxy-)?Authorization["']?[ \t]{0,16}[:=][ \t]{0,16}["']?Bearer[ \t]{1,16}/giu;
const JSON_SECRET_FIELD_RE = /"([A-Za-z_][A-Za-z0-9_.-]{0,127})"[ \t]{0,16}:[ \t]{0,16}"/gu;
const JSON_KEY_BOUNDARY_BEFORE = /[\s{,+-]/u;
const YAML_SECRET_FIELD_LINE_START_RE =
  /(?:^|(?<=[\r\n]))(?:[+-](?=[ \t]*[A-Za-z_]))?[ \t]{0,32}(?:-[ \t]{1,8})?([A-Za-z_][A-Za-z0-9_.-]{0,127}):[ \t]{1,16}/gu;
const YAML_SECRET_FIELD_AFTER_NL_RE =
  /(?<=[\r\n])(?:[+-](?=[ \t]*[A-Za-z_]))?[ \t]{0,32}(?:-[ \t]{1,8})?([A-Za-z_][A-Za-z0-9_.-]{0,127}):[ \t]{1,16}/gu;
const MIN_ASSIGNMENT_SECRET_LENGTH = 4;
/** Groups joined by hyphens in braces, `{ABCD-EFGH}`: a code, never the expression of a list key. */
const BRACED_GROUPS = /^\{[A-Za-z0-9]+-/u;
const VAULT_REF_VALUE =
  /^vault:(?:\{[^{}\r\n]{1,200}\}|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|[A-Za-z0-9._:/-]{1,200})$/iu;
const SHELL_VAR_EXPANSION_VALUE = /^\$(?:\{[^}\r\n]+\}$|\(|env:[A-Za-z_][A-Za-z0-9_]*$|[A-Z][A-Z0-9]*_[A-Z0-9_]+$)/u;
const GITHUB_EXPR_REF_VALUE =
  /^\$\{\{[ \t]{0,8}(?:secrets|env|vars|github|inputs|steps)(?:\.[A-Za-z_][A-Za-z0-9_-]{0,63}){1,6}[ \t]{0,8}\}\}$/u;
const PARTIAL_GITHUB_EXPR_REF = /^\$\{\{[ \t]{0,8}[A-Za-z0-9_.-]{0,110}[ \t]{0,8}\}{0,2}$/u;
/** A script's own variable (`$bad_key`) or argument (`$1`). Single quotes make either one literal text. */
const SCRIPT_VARIABLE_VALUE = /^\$(?:[0-9@*#]|\{[0-9]\}|([a-z][a-z0-9_]*))$/u;
const ANGLE_PLACEHOLDER_VALUE = /^<[A-Za-z][A-Za-z0-9_ .:-]{0,63}>$/u;
const SESSION_KEY_VALUE = /^agent:[A-Za-z0-9_-]+:/u;
const FILESYSTEM_PATH_VALUE =
  /^(?:\.\.?\/|~\/|\/(?:etc|usr|var|opt|home|root|tmp|run|srv|mnt|media|lib|bin|sbin|dev|proc|sys|app|data|Users|Library|Applications|System|nix)\/[A-Za-z0-9._/-]+)$/u;
const CODE_EXPRESSION_VALUE =
  /^(?:(?:process\.env|import\.meta\.env|os\.environ|this|self|ctx|req|res|cfg|config|opts|options|params|args|env)\.[A-Za-z0-9_.$[\]()]+|[A-Za-z_$][A-Za-z0-9_$.]*\((?:[^()\r\n]{0,80}\))?)$/u;
const NUMERIC_LITERAL = /^-?\d+(?:\.\d+)?$/u;
const SIMPLE_IDENTIFIER = /^[A-Za-z_$][A-Za-z0-9_$]*$/u;
const YAML_BLOCK_SCALAR_INDICATOR = /^[|>][+-]?\d*$/u;
const PARTIAL_SHELL_VAR_REF = /^\$(?:\{[^}\r\n]{0,126}\}?|env(?::[A-Za-z0-9_]{0,120})?|[A-Za-z][A-Za-z0-9_]{0,126})?$/u;
const PARTIAL_VAULT_REF = /^vault:(?:\{[^{}\r\n]{0,120}\}?|[A-Za-z0-9._:/-]{0,120})$/iu;
const PARTIAL_ANGLE_PLACEHOLDER = /^<(?:[A-Za-z][A-Za-z0-9_ .:-]{0,63}>?)?$/u;
const NON_SECRET_LITERALS = new Set([
  "true",
  "false",
  "null",
  "undefined",
  "none",
  "nil",
  "nan",
  "void",
  "empty",
  "value",
  "placeholder",
  "example",
  "...",
  "…",
]);
const YAML_NON_SECRET_UNQUOTED_LITERALS = new Set([
  "yes",
  "no",
  "on",
  "off",
  "~",
  "string",
  "number",
  "boolean",
  "unknown",
  "any",
  "never",
  "object",
  "symbol",
  "bigint",
]);

const CAMEL_CASE_BOUNDARY = /([a-z0-9])([A-Z])/gu;
const MAX_NARROW_CODE_LENGTH = 200;
const MAX_BRACE_EXPR_LENGTH = 120;
const CONSONANT_RUN = /[bcdfghjklmnpqrstvwxz]{5}/iu;
const TEMPLATE_INTERP_AFTER = /[\s"'`,;)&|]/u;
const JS_OBJECT_COMMA_EOL = /^,[ \t]*(?:\r?\n|$)/u;

const PASSPHRASE_OR_SENSITIVE_STEM =
  /(?:PASSWORD|PASSWD|PASSPHRASE|PASSCODE|PASSKEY|SECRET|CREDENTIAL|RECOVERY|ENCRYPTION|MASTER|VAULT|SEED|PRIVATE|SIGNING|HMAC|CIPHER|TOKEN|CAPABILITY)/u;

/** Aligned with `CREDENTIAL_VALUE_SUFFIX` in `canon/token-shapes.ts` plus serialization/hash suffixes. */
const CREDENTIAL_PROP_SUFFIXES: ReadonlySet<string> = new Set([
  "VALUE",
  "VAL",
  "RAW",
  "PLAIN",
  "PLAINTEXT",
  "B64",
  "BASE64",
  "HEX",
  "DATA",
  "MATERIAL",
  "PRIMARY",
  "SECONDARY",
  "BACKUP",
  "FALLBACK",
  "DEFAULT",
  "INITIAL",
  "OVERRIDE",
  "INPUT",
  "NEW",
  "OLD",
  "NEXT",
  "PREV",
  "CURRENT",
  "ACTIVE",
  "LIVE",
  "PROD",
  "PRODUCTION",
  "STAGING",
  "STAGE",
  "DEV",
  "LOCAL",
  "MAIN",
  "ALT",
  "RO",
  "RW",
  "HASH",
  "JSON",
  "PEM",
  "DER",
  "JWK",
  "STR",
  "STRING",
  "TEXT",
  "BYTES",
  "CLEAR",
  "CLEARTEXT",
  "CONFIRM",
  "DIGEST",
  "CRYPT",
]);

const CREDENTIAL_FINAL_WORDS: ReadonlySet<string> = new Set([
  "KEY",
  "KEYS",
  "TOKEN",
  "TOKENS",
  "SECRET",
  "SECRETS",
  "PASSWORD",
  "PASSWD",
  "PASSPHRASE",
  "PASSCODE",
  "PASSKEY",
  "PASS",
  "CREDENTIAL",
  "CREDENTIALS",
  "CRED",
  "CREDS",
  "PAT",
  "PW",
  "PWD",
]);

const TS_PRIMITIVE_TYPES: ReadonlySet<string> = new Set([
  "string",
  "number",
  "boolean",
  "null",
  "undefined",
  "unknown",
  "any",
  "never",
  "void",
  "object",
  "symbol",
  "bigint",
]);

const UI_PROSE_GRAMMAR_WORDS: ReadonlySet<string> = new Set([
  "a",
  "an",
  "and",
  "are",
  "as",
  "at",
  "be",
  "by",
  "for",
  "from",
  "in",
  "is",
  "it",
  "of",
  "on",
  "or",
  "that",
  "the",
  "this",
  "to",
  "with",
  "your",
]);

const TEMPLATE_STATIC_KNOWN_PREFIX =
  /(?:^|[^a-z])(?:sk|rk|pk|ek|ghp|gho|ghu|ghs|ghr|glpat|whsec|npm|xai|gsk|rn|hf|sbp|shpat|elrc|xox[baprs]|xapp)[_-]/u;

type BraceExprReading = { kind: "plain"; end: number } | { kind: "open" } | { kind: "other" };

function splitKeySegmentsStripped(name: string): string[] {
  const split = name.replace(CAMEL_CASE_BOUNDARY, "$1_$2");
  const upper = split.toUpperCase();
  const raw = upper.split(/[_.-]+/u).filter(Boolean);
  return raw.map((part) => part.replace(/\d+$/u, "")).filter(Boolean);
}

function isPassphraseBearingKey(name: string): boolean {
  const segments = splitKeySegmentsStripped(name);
  return segments.some(
    (segment) =>
      PASSPHRASE_OR_SENSITIVE_STEM.test(segment) ||
      segment.endsWith("PASS") ||
      segment === "PIN" ||
      segment === "PW" ||
      segment === "PWD",
  );
}

function isStrictSecretKey(name: string): boolean {
  return saysCredential(name) || isPassphraseBearingKey(name);
}

/** True for camelCase JSX props whose final word is neither a credential nor a value/env suffix (`tokenForms`). */
function isNonCredentialCamelProp(name: string): boolean {
  if (!/^[a-z][A-Za-z]*$/u.test(name) || !/[A-Z]/u.test(name)) {
    return false;
  }
  const upper = name.replace(CAMEL_CASE_BOUNDARY, "$1_$2").toUpperCase();
  const parts = upper.split("_").filter(Boolean);
  if (parts.length < 2) {
    return false;
  }
  const last = parts.at(-1) ?? "";
  return !(CREDENTIAL_FINAL_WORDS.has(last) || CREDENTIAL_PROP_SUFFIXES.has(last) || isCredentialEnvironmentKey(last));
}

function isPureAlphaWord(segment: string): boolean {
  if (!/^[A-Za-z]{1,12}$/u.test(segment) || CONSONANT_RUN.test(segment)) {
    return false;
  }
  return /^(?:[A-Z]{1,4}|[A-Z]?[a-z]+)$/u.test(segment);
}

function isPureAlphaCodeIdent(name: string): boolean {
  if (!/^[A-Za-z_]{1,64}$/u.test(name) || /^[A-Z]{5,}$/u.test(name)) {
    return false;
  }
  const parts = name.split(/_+/u).filter(Boolean);
  if (parts.length === 0) {
    return false;
  }
  if (parts.length > 1 && parts.every((part) => /^[A-Z]{1,12}$/u.test(part))) {
    const equalGroups = parts.length >= 3 && parts.every((part) => part.length === parts[0]?.length);
    return !equalGroups && parts.every((part) => isPureAlphaWord(part.toLowerCase()));
  }
  for (const part of parts) {
    const split = part.replace(/([A-Z]+)([A-Z][a-z])/gu, "$1 $2").replace(/([a-z])([A-Z])/gu, "$1 $2");
    const humps = split.split(" ");
    if (humps.length > 2 && humps.length * 2 >= part.length) {
      return false;
    }
    if (!humps.every(isPureAlphaWord)) {
      return false;
    }
  }
  return true;
}

function isPascalTypeIdent(name: string): boolean {
  return /^[A-Z][A-Za-z]*$/u.test(name) && /[a-z]/u.test(name) && isPureAlphaCodeIdent(name);
}

/**
 * Matches a pure-alpha JS/TS member/index reference (`params.dedupeKey`, `defaults?.sessionKey`,
 * `store.profiles[id]`). Zero digits, zero `$`, max 3 segments.
 */
function parsePureAlphaAtom(expr: string): { hasOptionalOrIndex: boolean; segmentCount: number } | null {
  if (!expr || expr.length > 96) {
    return null;
  }
  let i = 0;
  let segmentCount = 0;
  let hasOptionalOrIndex = false;
  while (i < expr.length) {
    if (segmentCount > 0) {
      if (expr[i] === "?" && expr[i + 1] === ".") {
        hasOptionalOrIndex = true;
        i += 2;
      } else if (expr[i] === ".") {
        i += 1;
      } else if (expr[i] === "[") {
        const close = expr.indexOf("]", i + 1);
        if (close < 0) {
          return null;
        }
        const idx = expr.slice(i + 1, close);
        if (!isPureAlphaCodeIdent(idx)) {
          return null;
        }
        hasOptionalOrIndex = true;
        segmentCount += 1;
        if (segmentCount > 3) {
          return null;
        }
        i = close + 1;
        continue;
      } else {
        return null;
      }
    }
    const start = i;
    while (i < expr.length && /[A-Za-z_]/u.test(expr[i])) {
      i += 1;
    }
    if (i === start || !isPureAlphaCodeIdent(expr.slice(start, i))) {
      return null;
    }
    segmentCount += 1;
    if (segmentCount > 3) {
      return null;
    }
  }
  return segmentCount > 0 ? { hasOptionalOrIndex, segmentCount } : null;
}

function isStrictTypeAtom(raw: string, depth: number): boolean {
  if (!raw || depth > 2) {
    return false;
  }
  let expr = raw.trim();
  if (expr.startsWith("readonly ")) {
    expr = expr.slice("readonly ".length).trim();
  }
  if (expr.endsWith("[]")) {
    expr = expr.slice(0, -2);
  }
  if (TS_PRIMITIVE_TYPES.has(expr) || isPascalTypeIdent(expr)) {
    return true;
  }
  const open = expr.indexOf("<");
  if (open <= 0 || !expr.endsWith(">")) {
    return false;
  }
  const base = expr.slice(0, open);
  if (!isPascalTypeIdent(base)) {
    return false;
  }
  const inner = expr.slice(open + 1, -1);
  if (!inner) {
    return false;
  }
  // Split top-level comma-separated type arguments.
  let angle = 0;
  let argStart = 0;
  for (let i = 0; i <= inner.length; i += 1) {
    const ch = i < inner.length ? inner[i] : ",";
    if (ch === "<") {
      angle += 1;
    } else if (ch === ">") {
      angle -= 1;
      if (angle < 0) {
        return false;
      }
    } else if (ch === "," && angle === 0) {
      if (!isStrictTypeAtom(inner.slice(argStart, i), depth + 1)) {
        return false;
      }
      argStart = i + 1;
    }
  }
  return angle === 0;
}

/** Strict TypeScript type field (`AccountPlanCredentialLike | undefined;`, `readonly KnownCredential[],`). */
function isStrictTypeScriptType(core: string): boolean {
  if (!core || core.length > MAX_NARROW_CODE_LENGTH) {
    return false;
  }
  if (core.startsWith("typeof ") || core.startsWith("keyof ")) {
    const rest = core.slice(core.indexOf(" ") + 1);
    return isPureAlphaCodeIdent(rest);
  }
  const hasStructuralType = core.startsWith("readonly ") || core.endsWith("[]") || core.includes("<");
  const hasUnionOrIntersection = core.includes(" | ") || core.includes(" & ");
  if (!hasStructuralType && !hasUnionOrIntersection) {
    return false;
  }
  const arms = core.split(/ [|&] /u);
  if (arms.length === 0 || !arms.every((arm) => isStrictTypeAtom(arm, 0))) {
    return false;
  }
  return hasStructuralType || arms.some((arm) => TS_PRIMITIVE_TYPES.has(arm.trim()));
}

function isStrictFallbackAtom(rhs: string): boolean {
  return rhs === "null" || rhs === "undefined" || rhs === '""' || rhs === "''" || parsePureAlphaAtom(rhs) !== null;
}

/**
 * Strict JS/TS property expressions on code-terminated lines (`,` / `;`):
 * - `typeof <atom> === "string" ? <atom> : null`
 * - `<atom> as <Type>` or `(<atom> as <Type>) ?? <fallback>`
 * - `<atom> ?? <fallback>` / `<atom> || <fallback>`
 * - `<atom>` (on strict secret keys, requires `?.` or `[idx]`; never bare `a.b.c`).
 */
function isStrictJsPropertyExpr(core: string, strictKey: boolean): boolean {
  if (!core || core.length > MAX_NARROW_CODE_LENGTH) {
    return false;
  }
  // `typeof <atom> === "string" ? <atom> : null`
  if (core.startsWith("typeof ")) {
    const eqIdx = core.indexOf(" === ");
    const qIdx = core.indexOf(" ? ", eqIdx + 5);
    const colonIdx = core.indexOf(" : ", qIdx + 3);
    if (eqIdx > 7 && qIdx > eqIdx && colonIdx > qIdx) {
      const subject = core.slice(7, eqIdx);
      const typeName = core.slice(eqIdx + 5, qIdx);
      const whenTrue = core.slice(qIdx + 3, colonIdx);
      const whenFalse = core.slice(colonIdx + 3);
      return (
        (typeName === '"string"' || typeName === '"number"' || typeName === '"boolean"') &&
        parsePureAlphaAtom(subject) !== null &&
        parsePureAlphaAtom(whenTrue) !== null &&
        isStrictFallbackAtom(whenFalse)
      );
    }
    return false;
  }
  // Optional trailing ` ?? <fallback>` or ` || <fallback>` (spaces required).
  const nullishIdx = core.indexOf(" ?? ");
  const orIdx = core.indexOf(" || ");
  let lhs = core;
  let hasFallback = false;
  if (nullishIdx > 0 || orIdx > 0) {
    const splitIdx = nullishIdx > 0 && (orIdx < 0 || nullishIdx < orIdx) ? nullishIdx : orIdx;
    lhs = core.slice(0, splitIdx);
    const rhs = core.slice(splitIdx + 4);
    if (!isStrictFallbackAtom(rhs)) {
      return false;
    }
    hasFallback = true;
  }
  // Optional `(<atom> as <Type>)` or `<atom> as <Type>`.
  let castTarget = lhs;
  if (castTarget.startsWith("(") && castTarget.endsWith(")")) {
    castTarget = castTarget.slice(1, -1);
  }
  const asIdx = castTarget.indexOf(" as ");
  if (asIdx > 0) {
    const exprPart = castTarget.slice(0, asIdx);
    const typePart = castTarget.slice(asIdx + 4);
    return parsePureAlphaAtom(exprPart) !== null && (TS_PRIMITIVE_TYPES.has(typePart) || isPascalTypeIdent(typePart));
  }
  const atom = parsePureAlphaAtom(lhs);
  if (!atom) {
    return false;
  }
  if (strictKey) {
    return hasFallback || atom.hasOptionalOrIndex;
  }
  return hasFallback || atom.segmentCount >= 2;
}

function isTemplateChunkPart(part: string): boolean {
  return part === "a2a" || /^\d{1,2}$/u.test(part) || (/^[a-z]{1,12}$/u.test(part) && !CONSONANT_RUN.test(part));
}

/** Strict lowercase-label template literal (`vault-access:${requestId}`) for non-credential `*Key` fields only. */
function isStrictNonCredentialTemplate(core: string, name: string): boolean {
  if (isStrictSecretKey(name) || !name.endsWith("Key")) {
    return false;
  }
  if (core.length < 5 || core.length > 160 || !core.startsWith("`") || !core.endsWith("`")) {
    return false;
  }
  const inner = core.slice(1, -1);
  let i = 0;
  let chunkStart = 0;
  let interpCount = 0;
  const checkChunk = (chunk: string): boolean => {
    if (!chunk) {
      return true;
    }
    if (chunk.length > 32 || !/^[a-z0-9:_-]+$/u.test(chunk) || TEMPLATE_STATIC_KNOWN_PREFIX.test(chunk)) {
      return false;
    }
    const parts = chunk.split(/[:_-]+/u).filter(Boolean);
    return parts.every(isTemplateChunkPart);
  };
  while (i < inner.length) {
    if (inner[i] === "$" && inner[i + 1] === "{") {
      if (!checkChunk(inner.slice(chunkStart, i))) {
        return false;
      }
      const close = inner.indexOf("}", i + 2);
      if (close < 0) {
        return false;
      }
      const expr = inner.slice(i + 2, close);
      if (parsePureAlphaAtom(expr) === null) {
        return false;
      }
      interpCount += 1;
      chunkStart = close + 1;
      i = close + 1;
      continue;
    }
    if (inner[i] === "`") {
      return false;
    }
    i += 1;
  }
  return interpCount > 0 && checkChunk(inner.slice(chunkStart));
}

/**
 * Strict capitalized English sentence UI copy (`"Fast answers sooner and costs twice the price."`)
 * used only on JS/TS object properties (`",` at EOL) for non-passphrase/non-secret keys.
 */
function isStrictUiProseSentence(value: string): boolean {
  if (value.length < 20 || value.length > 240 || !value.endsWith(".")) {
    return false;
  }
  const words = value.split(" ");
  if (words.length < 6) {
    return false;
  }
  let grammarCount = 0;
  let contentCount = 0;
  for (let i = 0; i < words.length; i += 1) {
    let token = words[i];
    if (i === words.length - 1) {
      token = token.slice(0, -1);
    } else if (token.endsWith(",")) {
      token = token.slice(0, -1);
    }
    if (token.endsWith("'s")) {
      token = token.slice(0, -2);
    }
    if (i === 0) {
      if (!/^[A-Z][a-z]{1,11}$/u.test(token) || CONSONANT_RUN.test(token)) {
        return false;
      }
    } else if (!/^[a-z]{1,12}$/u.test(token) || CONSONANT_RUN.test(token)) {
      return false;
    }
    if (UI_PROSE_GRAMMAR_WORDS.has(token.toLowerCase())) {
      grammarCount += 1;
    } else {
      contentCount += 1;
    }
  }
  return grammarCount >= 2 && contentCount >= 3;
}

function isPassCheckSentence(value: string, partial = false): boolean {
  const words = (partial ? value.trimEnd() : value).split(" ");
  if (!value || value.length > MAX_DEFERRED_REF_TAIL || (!partial && words.length < 3)) {
    return false;
  }
  const clean = words.map((raw, i) => raw.replace(i === words.length - 1 ? /[.,]$/u : /,$/u, ""));
  if (clean.some((w, i) => !(i ? /^[a-z]{1,12}$/u : /^(?:A|[A-Z]?[a-z]{1,12})$/u).test(w) || CONSONANT_RUN.test(w))) {
    return false;
  }
  const grammar = clean.filter((w) => UI_PROSE_GRAMMAR_WORDS.has(w.toLowerCase())).length;
  return partial || (grammar >= 1 && clean.length - grammar >= 2);
}

/** Pure-alpha JSX prop expression for non-credential camelCase props (`tokenForms={...}`). */
function isStrictPureAlphaJsxExpr(body: string): boolean {
  if (!body || body.length > MAX_BRACE_EXPR_LENGTH || !/^[A-Za-z_ .(),=>?:]+$/u.test(body)) {
    return false;
  }
  let parenDepth = 0;
  let identCount = 0;
  let prevKind: "start" | "ident" | "close" | "op" = "start";
  let i = 0;
  while (i < body.length) {
    const ch = body[i];
    if (ch === " ") {
      i += 1;
      continue;
    }
    if (/[A-Za-z_]/u.test(ch)) {
      if (prevKind === "ident" || prevKind === "close") {
        return false;
      }
      const start = i;
      while (i < body.length && /[A-Za-z_]/u.test(body[i])) {
        i += 1;
      }
      if (!isPureAlphaCodeIdent(body.slice(start, i))) {
        return false;
      }
      identCount += 1;
      prevKind = "ident";
      continue;
    }
    if (ch === "(") {
      if ((prevKind === "ident" || prevKind === "close") && body[i - 1] === " ") {
        return false;
      }
      parenDepth += 1;
      prevKind = "op";
      i += 1;
      continue;
    }
    if (ch === ")") {
      if (parenDepth === 0) {
        return false;
      }
      parenDepth -= 1;
      prevKind = "close";
      i += 1;
      continue;
    }
    if (ch === "." || ch === ",") {
      prevKind = "op";
      i += 1;
      continue;
    }
    if (ch === "=" && body[i + 1] === ">") {
      if (body[i - 1] !== " " || body[i + 2] !== " ") {
        return false;
      }
      prevKind = "op";
      i += 2;
      continue;
    }
    if (ch === "?" && body[i + 1] === "?") {
      if (body[i - 1] !== " " || body[i + 2] !== " ") {
        return false;
      }
      prevKind = "op";
      i += 2;
      continue;
    }
    if (ch === "?" && body[i + 1] === ".") {
      prevKind = "op";
      i += 2;
      continue;
    }
    if (ch === "?" || ch === ":") {
      if (body[i - 1] !== " " || body[i + 1] !== " ") {
        return false;
      }
      prevKind = "op";
      i += 1;
      continue;
    }
    return false;
  }
  return parenDepth === 0 && identCount > 0 && (prevKind === "ident" || prevKind === "close");
}

function readNarrowJsxPropExpression(name: string, text: string, start: number): BraceExprReading {
  if (text[start] !== "{") {
    return { kind: "other" };
  }
  const nonCredProp = isNonCredentialCamelProp(name);
  const selfEligible = isPureAlphaCodeIdent(name);
  if (!nonCredProp && !selfEligible) {
    return { kind: "other" };
  }
  let depth = 0;
  const limit = Math.min(text.length, start + MAX_BRACE_EXPR_LENGTH);
  for (let index = start; index < limit; index += 1) {
    const ch = text[index];
    if (ch === "\r" || ch === "\n") {
      return { kind: "other" };
    }
    depth += ch === "{" ? 1 : ch === "}" ? -1 : 0;
    if (depth > 0) {
      continue;
    }
    const end = index + 1;
    const body = text.slice(start + 1, index);
    const valid = (selfEligible && body === name) || (nonCredProp && isStrictPureAlphaJsxExpr(body));
    if (!valid) {
      return { kind: "other" };
    }
    const after = text.slice(end, end + 2);
    if (after === "" || after === "/") {
      return { kind: "open" };
    }
    return /^(?:[\s>]|\/>)/u.test(after) ? { kind: "plain", end } : { kind: "other" };
  }
  return limit === text.length ? { kind: "open" } : { kind: "other" };
}

/** Narrow `${...}` interpolation on non-secret keys (`sessionKey=${params.sessionKey ?? "?"}`). */
function readNarrowTemplateInterpolation(name: string, text: string, start: number): BraceExprReading {
  if (text[start] !== "$" || text[start + 1] !== "{" || isStrictSecretKey(name)) {
    return { kind: "other" };
  }
  const limit = Math.min(text.length, start + MAX_BRACE_EXPR_LENGTH);
  const close = text.indexOf("}", start + 2);
  if (close < 0 || close >= limit) {
    const slice = text.slice(start + 2, limit);
    if (/[\r\n]/u.test(slice)) {
      return { kind: "other" };
    }
    return limit === text.length ? { kind: "open" } : { kind: "other" };
  }
  const body = text.slice(start + 2, close);
  if (/[\r\n]/u.test(body)) {
    return { kind: "other" };
  }
  let valid = false;
  if (body.startsWith("JSON.stringify(") && body.endsWith(")")) {
    valid = parsePureAlphaAtom(body.slice("JSON.stringify(".length, -1)) !== null;
  } else {
    const nullishIdx = body.indexOf(" ?? ");
    if (nullishIdx > 0) {
      const lhs = body.slice(0, nullishIdx);
      const rhs = body.slice(nullishIdx + 4);
      valid = parsePureAlphaAtom(lhs) !== null && (rhs === '"?"' || isStrictFallbackAtom(rhs));
    } else {
      valid = parsePureAlphaAtom(body) !== null;
    }
  }
  if (!valid) {
    return { kind: "other" };
  }
  const end = close + 1;
  if (end === text.length) {
    return { kind: "open" };
  }
  return TEMPLATE_INTERP_AFTER.test(text[end]) ? { kind: "plain", end } : { kind: "other" };
}

function readNarrowAssignmentExpr(name: string, text: string, start: number): BraceExprReading {
  if (text[start] === "$" && text[start + 1] === "{") {
    return readNarrowTemplateInterpolation(name, text, start);
  }
  const listKey = readListKeyExpression(name, text, start);
  if (listKey.kind !== "other") {
    return listKey;
  }
  return readNarrowJsxPropExpression(name, text, start);
}

function isStructuredSecretKey(name: string): boolean {
  const normalized = name.trim().toUpperCase();
  // Bare `key` in JSON/YAML is routinely a map/record/translation/React key, not a secret.
  if (!normalized || normalized === "KEY") {
    return false;
  }
  // Split camelCase so non-secret qualifiers like `nextPageToken`, `publicKey`,
  // `primaryKey`, and `cacheKey` reuse `isCredentialEnvironmentKey`'s allowlists.
  return isCredentialEnvironmentKey(name.replace(/([a-z0-9])([A-Z])/gu, "$1_$2"));
}

function isRedactedMarkerOrCompleteRef(value: string): boolean {
  if (
    value.startsWith("[REDACTED:") ||
    value === "[REDACTED]" ||
    value === "[masked]" ||
    value === "***" ||
    value === "..." ||
    value === "…" ||
    value === "__REDACTED__" ||
    value === "__PLAYER_ONE_REDACTED__" ||
    value === "<redacted>"
  ) {
    return true;
  }
  return (
    VAULT_REF_VALUE.test(value) ||
    SHELL_VAR_EXPANSION_VALUE.test(value) ||
    GITHUB_EXPR_REF_VALUE.test(value) ||
    ANGLE_PLACEHOLDER_VALUE.test(value) ||
    isPrintfPlaceholderValue(value)
  );
}

/**
 * True when an unterminated EOF value (bounded to `MAX_DEFERRED_REF_TAIL`)
 * could be an incomplete or still-growing reference/marker across chunks so
 * streaming holds it briefly instead of irreversibly masking genuine refs or
 * leaking spoofed prefixes like `${x}realsecret`.
 */
function isDeferrableRefPrefix(value: string): boolean {
  if (!value || value.length > MAX_DEFERRED_REF_TAIL) {
    return false;
  }
  const ch = value[0];
  if (ch === "$") {
    return PARTIAL_SHELL_VAR_REF.test(value) || PARTIAL_GITHUB_EXPR_REF.test(value);
  }
  if (ch === "%" || ch === '"' || ch === "'" || ch === "\\") {
    return isPrintfPlaceholderValue(value, true);
  }
  if (ch === "<") {
    return PARTIAL_ANGLE_PLACEHOLDER.test(value);
  }
  if (ch === "*") {
    return value === "*" || value === "**" || value === "***";
  }
  if (ch === "[") {
    return "[REDACTED:".startsWith(value) || (value.startsWith("[REDACTED:") && !value.includes("]"));
  }
  if (ch === "v" || ch === "V") {
    const lower = value.toLowerCase();
    return "vault:".startsWith(lower) || PARTIAL_VAULT_REF.test(value);
  }
  return false;
}

function shouldPreserveBearerValue(value: string): boolean {
  if (!value) {
    return true;
  }
  return isRedactedMarkerOrCompleteRef(value);
}

function shouldPreserveQuotedSecretValue(value: string, name?: string): boolean {
  if (!value) {
    return true;
  }
  return (
    isRedactedMarkerOrCompleteRef(value) ||
    SESSION_KEY_VALUE.test(value) ||
    (name ? isNoPasswordFlagValue(name, value) : false)
  );
}

/** `$name` counts only when the name itself says it holds a credential, so a password starting with `$` is masked. */
function isScriptVariable(value: string, quote: '"' | "'" | null): boolean {
  const match = quote === "'" ? null : SCRIPT_VARIABLE_VALUE.exec(value);
  return match !== null && (match[1] === undefined || isCredentialShapedEnvironmentKey(match[1]));
}

function shouldPreserveAssignmentValue(value: string, name: string, quote: '"' | "'" | null): boolean {
  if (!value) {
    return true;
  }
  if (
    isRedactedMarkerOrCompleteRef(value) ||
    isNoPasswordFlagValue(name, value) ||
    isScriptVariable(value, quote) ||
    SESSION_KEY_VALUE.test(value) ||
    FILESYSTEM_PATH_VALUE.test(value) ||
    CODE_EXPRESSION_VALUE.test(value)
  ) {
    return true;
  }
  const lower = value.toLowerCase();
  if (NON_SECRET_LITERALS.has(lower)) {
    return true;
  }
  if (quote === null) {
    if (value.length < MIN_ASSIGNMENT_SECRET_LENGTH) {
      return true;
    }
    if (lower === name.toLowerCase()) {
      return true;
    }
  }
  return false;
}

function isTypeScriptTypeAnnotation(core: string): boolean {
  const parts = core.split(/[|&]/u);
  for (const part of parts) {
    const trimmed = part.trim().toLowerCase();
    if (!trimmed) {
      return false;
    }
    const base = trimmed.endsWith("[]") ? trimmed.slice(0, -2) : trimmed;
    if (!YAML_NON_SECRET_UNQUOTED_LITERALS.has(base) && !NON_SECRET_LITERALS.has(base)) {
      return false;
    }
  }
  return parts.length > 0;
}

function shouldPreserveYamlValue(value: string, name: string, quote: '"' | "'" | null): boolean {
  if (!value) {
    return true;
  }
  if (quote !== null) {
    return shouldPreserveQuotedSecretValue(value, name);
  }
  const first = value[0];
  if (first === "{" || first === "[" || first === "#" || first === "*" || first === "&") {
    return true;
  }
  if (YAML_BLOCK_SCALAR_INDICATOR.test(value)) {
    return true;
  }
  // In JS/TS source read via `cat`/`git diff`, object properties and type fields
  // (`password: hashedPassword,`, `password: string;`, `apiKey: config.apiKey,`)
  // end with `,` or `;` right after an identifier, type annotation, or expression.
  const trailingPunct = value.endsWith(",") || value.endsWith(";");
  const core = trailingPunct ? value.slice(0, -1).trimEnd() : value;
  if (!core) {
    return true;
  }
  if (
    trailingPunct &&
    (SIMPLE_IDENTIFIER.test(core) ||
      isCredentialReference(core) ||
      isStrictTypeScriptType(core) ||
      isStrictJsPropertyExpr(core, isStrictSecretKey(name)) ||
      isStrictNonCredentialTemplate(core, name))
  ) {
    return true;
  }
  if (isTypeScriptTypeAnnotation(core) || NUMERIC_LITERAL.test(core)) {
    return true;
  }
  if (name === "PASS" && isPassCheckSentence(value)) {
    return true;
  }
  return shouldPreserveAssignmentValue(core, name, null);
}

type ValueEndResult = {
  end: number;
  escaped: boolean;
  pendingSingleQuote: boolean;
  endedWithSpace: boolean;
};

function findValueEnd(
  text: string,
  start: number,
  quote: '"' | "'" | null,
  startEscaped = false,
  valueMode: "default" | "yaml" | "url" = "default",
  allowPendingSingleQuote = false,
  yamlStartAfterSpace = false,
): ValueEndResult {
  if (valueMode === "url") {
    let index = start;
    while (index < text.length) {
      const ch = text[index];
      if (ch === "@" || ch === "\r" || ch === "\n" || URL_AUTH_STOP.test(ch)) {
        return { end: index, escaped: false, pendingSingleQuote: false, endedWithSpace: false };
      }
      index += 1;
    }
    return { end: index, escaped: false, pendingSingleQuote: false, endedWithSpace: false };
  }

  if (quote !== null && valueMode === "yaml" && quote === "'") {
    // YAML single-quoted scalars escape `'` by doubling (`''`) and treat `\` literally.
    let index = start;
    while (index < text.length) {
      const ch = text[index];
      if (ch === "\r" || ch === "\n") {
        return { end: index, escaped: false, pendingSingleQuote: false, endedWithSpace: false };
      }
      if (ch === "'") {
        if (index + 1 < text.length) {
          if (text[index + 1] === "'") {
            index += 2;
            continue;
          }
          return { end: index, escaped: false, pendingSingleQuote: false, endedWithSpace: false };
        }
        return {
          end: index,
          escaped: false,
          pendingSingleQuote: allowPendingSingleQuote,
          endedWithSpace: false,
        };
      }
      index += 1;
    }
    return { end: index, escaped: false, pendingSingleQuote: false, endedWithSpace: false };
  }

  if (quote === null && valueMode === "yaml") {
    // Unquoted YAML plain scalars run to EOL or a real inline comment (`[ \t]+#`).
    let index = start;
    let prevSpace = yamlStartAfterSpace;
    while (index < text.length) {
      const ch = text[index];
      if (ch === "\r" || ch === "\n" || (ch === "#" && prevSpace)) {
        let end = index;
        while (end > start && (text[end - 1] === " " || text[end - 1] === "\t")) {
          end -= 1;
        }
        return { end, escaped: false, pendingSingleQuote: false, endedWithSpace: false };
      }
      prevSpace = ch === " " || ch === "\t";
      index += 1;
    }
    let end = index;
    if (!allowPendingSingleQuote) {
      while (end > start && (text[end - 1] === " " || text[end - 1] === "\t")) {
        end -= 1;
      }
    }
    return { end, escaped: false, pendingSingleQuote: false, endedWithSpace: prevSpace };
  }

  let index = start;
  let escaped = startEscaped;
  while (index < text.length) {
    const ch = text[index];
    if (ch === "\r" || ch === "\n") {
      return { end: index, escaped: false, pendingSingleQuote: false, endedWithSpace: false };
    }
    if (quote !== null) {
      if (escaped) {
        escaped = false;
        index += 1;
        continue;
      }
      if (ch === "\\") {
        escaped = true;
        index += 1;
        continue;
      }
      if (ch === quote) {
        return { end: index, escaped: false, pendingSingleQuote: false, endedWithSpace: false };
      }
    } else if (UNQUOTED_VALUE_STOP.test(ch)) {
      return { end: index, escaped: false, pendingSingleQuote: false, endedWithSpace: false };
    }
    index += 1;
  }
  return { end: index, escaped, pendingSingleQuote: false, endedWithSpace: false };
}

/**
 * Continue redacting an assignment whose value was still open at the end of
 * the previous output chunk, consuming continuation characters up to its
 * terminator (whitespace/delimiter/newline, `@` for URLs, inline comment for
 * YAML, or the matching unescaped quote).
 */
export function consumeOpenCredentialAssignment(
  text: string,
  open: OpenRedactedAssignment,
): { text: string; openAssignment: OpenRedactedAssignment | null } {
  if (!text) {
    return { text, openAssignment: open };
  }
  const mode = open.valueMode ?? "default";
  let quote = open.quote;
  let scanStart = 0;
  let leadingQuote = "";
  if (open.pendingSingleQuote) {
    if (text[0] === "'") {
      scanStart = 1;
    } else {
      return { text: `'${text}`, openAssignment: null };
    }
  } else if (!open.emittedMarker && quote === null && mode !== "url" && (text[0] === '"' || text[0] === "'")) {
    quote = text[0];
    leadingQuote = text[0];
    scanStart = 1;
  }
  const { end, escaped, pendingSingleQuote, endedWithSpace } = findValueEnd(
    text,
    scanStart,
    quote,
    open.escaped === true,
    mode,
    true,
    open.yamlAfterSpace === true,
  );
  const consumed = text.slice(scanStart, end);
  const rest = pendingSingleQuote ? "" : text.slice(end);
  const reachedEof = end === text.length || pendingSingleQuote;
  if (consumed.length === 0 && !pendingSingleQuote) {
    return {
      text,
      openAssignment: reachedEof && leadingQuote ? { ...open, quote, emittedMarker: false } : null,
    };
  }
  const shouldPreserve =
    mode === "yaml"
      ? shouldPreserveYamlValue(consumed, open.name, quote)
      : mode === "url"
        ? false
        : open.name === "BEARER"
          ? shouldPreserveBearerValue(consumed)
          : quote !== null
            ? shouldPreserveQuotedSecretValue(consumed, open.name)
            : shouldPreserveAssignmentValue(consumed, open.name, quote);
  if (!open.emittedMarker && !reachedEof && shouldPreserve) {
    return { text, openAssignment: null };
  }
  if (!open.emittedMarker && consumed.length === 0 && pendingSingleQuote) {
    return {
      text: leadingQuote,
      openAssignment: { ...open, quote, emittedMarker: false, pendingSingleQuote: true },
    };
  }
  const prefix = open.emittedMarker ? "" : `${leadingQuote}${redactionMarker(open.name)}`;
  return {
    text: `${prefix}${rest}`,
    openAssignment: reachedEof
      ? {
          ...open,
          quote,
          emittedMarker: true,
          escaped,
          pendingSingleQuote,
          yamlAfterSpace: endedWithSpace,
        }
      : null,
  };
}

function redactUrlCredentials(text: string, canDefer: boolean): RedactAssignmentsResult {
  if (!text.includes("://")) {
    return { text, openAssignment: null, deferredTail: "" };
  }
  let out = "";
  let cursor = 0;
  let openAssignment: OpenRedactedAssignment | null = null;
  let deferredTail = "";
  URL_SCHEME_RE.lastIndex = 0;

  let match: RegExpExecArray | null;
  while ((match = URL_SCHEME_RE.exec(text)) !== null) {
    const authStart = match.index + match[0].length;
    if (authStart < cursor) {
      continue;
    }
    let i = authStart;
    let firstColon = -1;
    let lastAt = -1;
    while (i < text.length && !URL_AUTH_STOP.test(text[i])) {
      const ch = text[i];
      if (ch === ":" && firstColon === -1) {
        firstColon = i;
      } else if (ch === "@") {
        lastAt = i;
      }
      i += 1;
    }
    const authEnd = i;
    // If authority stopped at `/` of an adjacent `scheme://` (for example URLs
    // separated by `,` or `;`), rewind to the next scheme start (bounded O(1)).
    let nextSearch = authEnd;
    if (
      authEnd < text.length &&
      text[authEnd] === "/" &&
      text[authEnd + 1] === "/" &&
      authEnd > authStart &&
      text[authEnd - 1] === ":"
    ) {
      let schemePos = authEnd - 1;
      const limit = Math.max(authStart, authEnd - 22);
      while (schemePos > limit && /[A-Za-z0-9+.-]/u.test(text[schemePos - 1])) {
        schemePos -= 1;
      }
      nextSearch = schemePos;
    }

    if (firstColon === -1) {
      URL_SCHEME_RE.lastIndex = nextSearch;
      continue;
    }
    const passwordStart = firstColon + 1;
    const reachedEof = authEnd === text.length;

    if (lastAt === -1) {
      const partialLen = authEnd - passwordStart;
      if (canDefer && reachedEof && text[authStart] !== "[" && partialLen > 0) {
        if (partialLen <= MAX_DEFERRED_URL_TAIL) {
          // Hold back a bounded `scheme://user:partial` tail at EOF while streaming
          // until `@`, `/`, whitespace, or process exit resolves password vs port.
          out += text.slice(cursor, passwordStart);
          deferredTail = text.slice(passwordStart);
          cursor = text.length;
          break;
        }
        // Fail closed past 256 chars: never a valid host:port (ports are 1-5 digits),
        // and releasing undecided bytes would leak long split URL passwords to polls.
        out += text.slice(cursor, passwordStart);
        out += redactionMarker("URL_PASSWORD");
        openAssignment = { name: "URL_PASSWORD", quote: null, emittedMarker: true, valueMode: "url" };
        cursor = text.length;
        break;
      }
      URL_SCHEME_RE.lastIndex = nextSearch;
      continue;
    }

    // Chunk ended right at `@` before the first host byte arrived: hold or mask fail-closed.
    if (lastAt + 1 === authEnd) {
      if (canDefer && reachedEof && lastAt > firstColon) {
        const password = text.slice(passwordStart, lastAt);
        if (!shouldPreserveQuotedSecretValue(password)) {
          const tailLen = authEnd - passwordStart;
          if (tailLen <= MAX_DEFERRED_URL_TAIL) {
            out += text.slice(cursor, passwordStart);
            deferredTail = text.slice(passwordStart);
            cursor = text.length;
            break;
          }
          out += text.slice(cursor, passwordStart);
          out += redactionMarker("URL_PASSWORD");
          cursor = lastAt;
          break;
        }
      }
      URL_SCHEME_RE.lastIndex = nextSearch;
      continue;
    }

    if (lastAt <= firstColon || !URL_HOST_START.test(text[lastAt + 1])) {
      URL_SCHEME_RE.lastIndex = nextSearch;
      continue;
    }
    const password = text.slice(passwordStart, lastAt);
    if (shouldPreserveQuotedSecretValue(password)) {
      URL_SCHEME_RE.lastIndex = Math.min(nextSearch, lastAt + 1);
      continue;
    }
    out += text.slice(cursor, passwordStart);
    out += redactionMarker("URL_PASSWORD");
    cursor = lastAt;
    URL_SCHEME_RE.lastIndex = lastAt + 1;
  }

  if (cursor === 0) {
    return { text, openAssignment, deferredTail };
  }
  out += text.slice(cursor);
  return { text: out, openAssignment, deferredTail };
}

type MatchSpec = {
  name: string;
  quote: '"' | "'" | null;
  valueStart: number;
  /** `?key=` in a URL or `--key=` of a command: often a credential whatever it looks like. */
  neverPlain?: boolean;
};

type ValuePassConfig = {
  regex: RegExp;
  valueMode?: "default" | "yaml";
  deferShortUnquoted?: boolean;
  preserve: (value: string, name: string, quote: '"' | "'" | null) => boolean;
  extract: (text: string, match: RegExpExecArray) => MatchSpec | null;
};

function runValueRedactionPass(
  text: string,
  config: ValuePassConfig,
  deferKnown: readonly KnownCredential[] | undefined,
  allowEofState: boolean,
  skipTruncatedEof: boolean,
): RedactAssignmentsResult {
  const mode = config.valueMode ?? "default";
  const canDefer = allowEofState && deferKnown !== undefined;
  let out = "";
  let cursor = 0;
  let openAssignment: OpenRedactedAssignment | null = null;
  let deferredTail = "";
  config.regex.lastIndex = 0;

  let match: RegExpExecArray | null;
  while ((match = config.regex.exec(text)) !== null) {
    if (match.index < cursor) {
      continue;
    }
    const spec = config.extract(text, match);
    if (!spec) {
      continue;
    }
    const { name, quote, valueStart, neverPlain } = spec;
    if (mode === "default" && quote === null && neverPlain !== true) {
      const expression = readNarrowAssignmentExpr(name, text, valueStart);
      if (expression.kind === "plain") {
        config.regex.lastIndex = expression.end;
        continue;
      }
      if (expression.kind === "open" && skipTruncatedEof) {
        continue;
      }
      if (expression.kind === "open" && canDefer) {
        out += text.slice(cursor, valueStart);
        deferredTail = text.slice(valueStart);
        cursor = text.length;
        break;
      }
      // Nothing more is coming: a closed expression at the very end is whole.
      if (expression.kind === "open" && readNarrowAssignmentExpr(name, `${text}\n`, valueStart).kind === "plain") {
        break;
      }
    }
    const {
      end: valueEnd,
      escaped,
      pendingSingleQuote,
      endedWithSpace,
    } = findValueEnd(text, valueStart, quote, false, mode, allowEofState, mode === "yaml");
    const value = text.slice(valueStart, valueEnd);
    const reachedEof = valueEnd === text.length || pendingSingleQuote;

    if (value.length === 0) {
      if (reachedEof && allowEofState) {
        if (pendingSingleQuote) {
          out += text.slice(cursor, valueEnd);
          cursor = text.length;
          openAssignment = {
            name,
            quote,
            emittedMarker: false,
            valueMode: "yaml",
            pendingSingleQuote: true,
          };
          break;
        }
        // When streaming with `lineTail` (canDefer) and the key fits inside the
        // tail window, leave `openAssignment` null so chunk 2 re-parses the full
        // prefix + value (enabling ref deferral and quote adoption seamlessly).
        if (!canDefer || match[0].length > 200) {
          openAssignment =
            mode === "yaml"
              ? { name, quote, emittedMarker: false, valueMode: "yaml" }
              : { name, quote, emittedMarker: false };
        }
      }
      continue;
    }
    if (reachedEof && skipTruncatedEof) {
      continue;
    }
    const plainKeyField =
      neverPlain !== true &&
      !(quote === null && BRACED_GROUPS.test(value)) &&
      isPlainKeyFieldValue(name, value, quote !== null);
    if (
      reachedEof &&
      canDefer &&
      ((config.deferShortUnquoted === true && quote === null && value.length < MIN_ASSIGNMENT_SECRET_LENGTH) ||
        isDeferrableRefPrefix(value) ||
        isNoPasswordFlagValue(name, value, true) ||
        (mode === "yaml" && quote === null && name === "PASS" && isPassCheckSentence(value, true)) ||
        // A plain start can still grow into a secret in the next chunk.
        (plainKeyField && value.length <= MAX_DEFERRED_REF_TAIL) ||
        deferKnown.some((credential) => credential.value.startsWith(value)))
    ) {
      out += text.slice(cursor, valueStart);
      deferredTail = text.slice(valueStart);
      cursor = text.length;
      break;
    }
    const jsObjectUiProse =
      mode === "yaml" &&
      quote !== null &&
      !reachedEof &&
      /^[a-z]+[A-Z][A-Za-z]*$/u.test(name) &&
      !isPassphraseBearingKey(name) &&
      JS_OBJECT_COMMA_EOL.test(text.slice(valueEnd + 1, valueEnd + 16)) &&
      isStrictUiProseSentence(value);
    if (config.preserve(value, name, quote) || jsObjectUiProse || (plainKeyField && !(reachedEof && canDefer))) {
      config.regex.lastIndex = valueEnd;
      continue;
    }

    out += text.slice(cursor, valueStart);
    out += redactionMarker(name);
    cursor = pendingSingleQuote ? text.length : valueEnd;
    config.regex.lastIndex = cursor;
    if (reachedEof && allowEofState) {
      openAssignment =
        mode === "yaml"
          ? {
              name,
              quote,
              emittedMarker: true,
              escaped,
              valueMode: "yaml",
              pendingSingleQuote,
              yamlAfterSpace: endedWithSpace,
            }
          : { name, quote, emittedMarker: true, escaped };
    }
  }

  if (cursor === 0) {
    return { text, openAssignment, deferredTail };
  }
  out += text.slice(cursor);
  return { text: out, openAssignment, deferredTail };
}

const BEARER_PASS: ValuePassConfig = {
  regex: BEARER_HEADER_RE,
  deferShortUnquoted: false,
  preserve: (value) => shouldPreserveBearerValue(value),
  extract: (_text, match) => ({
    name: "BEARER",
    quote: null,
    valueStart: match.index + match[0].length,
  }),
};

const JSON_PASS: ValuePassConfig = {
  regex: JSON_SECRET_FIELD_RE,
  deferShortUnquoted: false,
  preserve: shouldPreserveQuotedSecretValue,
  extract: (text, match) => {
    const prev = match.index > 0 ? text[match.index - 1] : "";
    if (prev !== "" && !JSON_KEY_BOUNDARY_BEFORE.test(prev)) {
      return null;
    }
    const name = match[1];
    if (!isStructuredSecretKey(name)) {
      return null;
    }
    return { name, quote: '"', valueStart: match.index + match[0].length };
  },
};

function makeYamlPass(startsAtLineStart: boolean): ValuePassConfig {
  return {
    regex: startsAtLineStart ? YAML_SECRET_FIELD_LINE_START_RE : YAML_SECRET_FIELD_AFTER_NL_RE,
    valueMode: "yaml",
    deferShortUnquoted: true,
    preserve: shouldPreserveYamlValue,
    extract: (text, match) => {
      const name = match[1];
      if (!isStructuredSecretKey(name)) {
        return null;
      }
      const afterColon = match.index + match[0].length;
      const nextChar = text[afterColon];
      const quote: '"' | "'" | null = nextChar === '"' || nextChar === "'" ? nextChar : null;
      return { name, quote, valueStart: quote !== null ? afterColon + 1 : afterColon };
    },
  };
}

const KEY_EQUALS_PASS: ValuePassConfig = {
  regex: KEY_EQUALS_RE,
  deferShortUnquoted: true,
  preserve: shouldPreserveAssignmentValue,
  extract: (text, match) => {
    const leadingDashes = match[1];
    const name = match[2];
    const prev = match.index > 0 ? text[match.index - 1] : "";
    if (prev !== "" && !KEY_BOUNDARY_BEFORE.test(prev)) {
      return null;
    }
    if (!isCredentialEnvironmentKey(name)) {
      return null;
    }
    const afterEquals = match.index + match[0].length;
    const outerQuote: '"' | "'" | null = leadingDashes === "" && (prev === '"' || prev === "'") ? prev : null;
    const nextChar = text[afterEquals];
    const innerQuote: '"' | "'" | null =
      outerQuote === null && (nextChar === '"' || nextChar === "'") ? nextChar : null;
    const braced =
      outerQuote === null && nextChar === "{" && saysCredential(name) ? readBracedQuote(text, afterEquals) : null;
    if (braced) {
      return { name, ...braced };
    }
    return {
      name,
      quote: outerQuote ?? innerQuote,
      valueStart: innerQuote !== null ? afterEquals + 1 : afterEquals,
      neverPlain:
        leadingDashes !== "" ||
        prev === "?" ||
        prev === "&" ||
        ESCAPED_AMPERSAND_BEFORE.test(text.slice(Math.max(0, match.index - 6), match.index)),
    };
  },
};

/**
 * Redact values in secret-bearing command output even when the secret is not
 * held in the gateway's own `process.env`:
 *  - URL credentials (`scheme://user:password@host`),
 *  - `Authorization: Bearer <token>` headers (case-insensitive, incl. `curl -v`),
 *  - basic JSON secret fields (`"password": "…"`, `"apiKey": "…"`, etc.),
 *  - basic YAML secret fields (`password: …`, `api_key: …`, etc.), and
 *  - secret-named `KEY=value` / `Environment=KEY=value` assignments.
 */
export function redactCredentialAssignments(
  text: string,
  options?: { deferKnownPrefixes?: readonly KnownCredential[]; flush?: boolean; startsAtLineStart?: boolean },
): RedactAssignmentsResult {
  if (!text) {
    return { text, openAssignment: null, deferredTail: "" };
  }
  const deferKnown = options?.deferKnownPrefixes;
  const flush = options?.flush === true;
  const startsAtLineStart = options?.startsAtLineStart !== false;

  let current = text;
  let openAssignment: OpenRedactedAssignment | null = null;
  let deferredTail = "";

  const applyPass = (
    run: (input: string, allowEofState: boolean, skipTruncatedEof: boolean) => RedactAssignmentsResult,
  ): void => {
    const earlierOwnsEof = openAssignment !== null || deferredTail !== "";
    const allowEofState = !flush && !earlierOwnsEof;
    const result = run(current, allowEofState, earlierOwnsEof);
    current = result.text;
    if (allowEofState) {
      if (result.openAssignment) {
        openAssignment = result.openAssignment;
      }
      if (result.deferredTail) {
        deferredTail = result.deferredTail;
      }
    }
  };

  applyPass((input, allow) => redactUrlCredentials(input, allow && deferKnown !== undefined));
  if ((current.includes(":") || current.includes("=")) && /bearer/iu.test(current)) {
    applyPass((input, allow, skipEof) => runValueRedactionPass(input, BEARER_PASS, deferKnown, allow, skipEof));
  }
  if (current.includes('"') && current.includes(":")) {
    applyPass((input, allow, skipEof) => runValueRedactionPass(input, JSON_PASS, deferKnown, allow, skipEof));
  }
  if (current.includes(":")) {
    const yamlPass = makeYamlPass(startsAtLineStart);
    applyPass((input, allow, skipEof) => runValueRedactionPass(input, yamlPass, deferKnown, allow, skipEof));
  }
  if (current.includes("=")) {
    applyPass((input, allow, skipEof) => runValueRedactionPass(input, KEY_EQUALS_PASS, deferKnown, allow, skipEof));
  }

  return { text: current, openAssignment, deferredTail };
}
