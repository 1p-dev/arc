/**
 * Single owner for credential redaction patterns shared by runtime log redaction
 * (`logging/redact.ts`), secrets-off backup export scans (`backup/token-scan.ts`),
 * `run_notice` callback scrubbing (`run-notice/redact.ts`), and the chat UI secret
 * masker (`ui/src/components/assistant-ui/thread/utils.ts`).
 *
 * Zero imports so both the runtime and the standalone UI build (`Dockerfile.ui`)
 * read the exact same dictionary without drift.
 */

/** Matches only `run_notice` path credentials (`/webhooks/rn_<16+ base64url chars>`). */
export const RUN_NOTICE_URL_PATTERN = String.raw`/webhooks/(rn_[A-Za-z0-9_-]{16,})`;

/** Matches runner-notice environment assignments holding an HTTP(S) URL (leaves `<url>` and `$VAR` docs intact). */
export const NOTIFY_URL_ENV_PATTERN = String.raw`\b(?:RUN_ON|LOCK)_NOTIFY_URL\b\s*[=:]\s*(["']?)(https?:\/\/[^\s"'\\]+)\1`;

/** Matches a Vault reference value (named `vault:{...}` or UUID `vault:<uuid>`). */
export const VAULT_REF_VALUE_RE =
  /^vault:(?:\{[^{}\r\n]{1,200}\}|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/iu;

const CREDENTIAL_NUMERIC_SUFFIX = String.raw`_(?:[0-9]{1,4}|V[0-9]{1,4})`;
const CREDENTIAL_VALUE_SUFFIX = String.raw`_(?:[0-9]{1,4}|V[0-9]{1,4}|VALUE|VAL|RAW|PLAIN|PLAINTEXT|B64|BASE64|HEX|DATA|MATERIAL|PRIMARY|SECONDARY|BACKUP|FALLBACK|NEW|OLD|NEXT|PREV|CURRENT|ACTIVE|LIVE|PROD|PRODUCTION|STAGING|STAGE|DEV|LOCAL|MAIN|ALT|RO|RW)`;

/** Shared credential variable-name matcher for assignment forms across runtime and UI. */
export const CREDENTIAL_ENV_NAME_BODY = String.raw`(?:(?:SECRET|PASSWORD|PASSWD)(?:${CREDENTIAL_VALUE_SUFFIX}|)(?:${CREDENTIAL_VALUE_SUFFIX}|)|(?<=[A-Z0-9]_)(?<!(?:\b|_)SESSION_)(?:KEY|TOKEN)(?:${CREDENTIAL_VALUE_SUFFIX}|)(?:${CREDENTIAL_VALUE_SUFFIX}|)|(?:KEY|TOKEN)(?:${CREDENTIAL_NUMERIC_SUFFIX}|)|CREDENTIALS?|(?<=[A-Z0-9])_PASS|(?:\b|_)(?:PG|DB|MYSQL|REDIS|SMTP|SSH|FTP)PASS|(?<=[A-Z0-9])_PASSPHRASE(?:${CREDENTIAL_VALUE_SUFFIX}|)(?:${CREDENTIAL_VALUE_SUFFIX}|)|(?<=[A-Z0-9])_PW|(?<=[A-Z0-9])_CREDS?|(?<=[A-Z0-9])(?<!(?:\b|_)(?:FILE|GLOB|REGEX|REGEXP|RE|SEARCH|LINE|DATE|TIME|URL|URI|PATH|MATCH|NAME|WORD|TEXT|STR|STRING|SPLIT|FILTER|IGNORE|EXCLUDE|INCLUDE|LOG|ERR|ERROR|WARN|GREP|SED|AWK))_PAT|(?<=[A-Z0-9])(?<!(?:\b|_)(?:OLD|PREV|ORIG|CUR|CURRENT|WORK|WORKING|INIT|INITIAL|START|SAVE|SAVED|BASE|REPO|HOST|PROJECT|CONTAINER|BUILD|DOCKER|SHELL|GIT|SRC|TARGET|REMOTE|LOCAL|WORKSPACE))_PWD)`;

/** Narrow literal words exempted even after strict password-like labels. */
export const PASSWORD_NON_SECRET_WORDS: ReadonlySet<string> = new Set([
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

/** Non-secret literal words exempted on non-password credential-like names. */
export const NON_SECRET_LITERAL_WORDS: ReadonlySet<string> = new Set([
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

const SHARED_PLACEHOLDER_VALUE_RE = /^(?:\$\{?[A-Za-z_][A-Za-z0-9_]*\}?|<[^<>\s]+>|\{\{[^{}\s]+\}\}|\.{2,}|…|-+)$/u;
const SHARED_SMALL_NUMBER_RE = /^(?:[+-]?\d{1,5}(?:\.\d{1,4})?|\d{1,3}(?:,\d{3})+)$/u;
const SHARED_DURATION_OR_SIZE_RE = /^\d{1,5}(?:\.\d{1,3})?(?:%|ms|s|m|h|d|w|kb|mb|gb|kib|mib|gib)$/iu;
const SHARED_VERSION_RE =
  /^v?\d{1,4}\.\d{1,4}(?:\.\d{1,4})?(?:-(?:alpha|beta|rc|dev|canary|nightly|pre|next|snapshot)(?:\.\d{1,4})?)?$/iu;
const SHARED_ISO_TIMESTAMP_RE = /^\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?)?$/u;
const SHARED_FILE_EXTENSION_RE =
  /\.(?:ts|tsx|js|jsx|mjs|cjs|json|jsonc|md|mdx|yml|yaml|toml|ini|conf|cfg|env|sh|bash|zsh|py|rb|rs|go|java|kt|c|h|cpp|hpp|cs|php|swift|sql|db|sqlite|css|scss|less|html|htm|xml|svg|png|jpg|jpeg|gif|webp|pdf|txt|log|csv|lock|pem|key|crt|cer|pub|p12)(?::\d+(?::\d+)?)?$/iu;
const SHARED_CODE_PUNCTUATION_RE = /^(?:\{|\[|\(|\/\/|\/\*|\?)$/u;
const SHARED_TS_TYPE_NAME_RE = /^[A-Z][A-Za-z0-9_]*(?:<[^>]+>|\[\])?$/u;

function isWordLikePathSegment(segment: string): boolean {
  if (!segment || segment === "." || segment === ".." || segment === "~") {
    return true;
  }
  const stem = segment.replace(SHARED_FILE_EXTENSION_RE, "");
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
 * Exempts only values with a recognized file extension or an explicit path root
 * (`/`, `./`, `../`, `~/`, or Windows drive) whose segments all read as words.
 * Never exempts bare-slash strings (e.g. AWS base64 secret keys containing `/`).
 */
export function isWordLikeFilePath(token: string): boolean {
  if (token.includes("://")) {
    return false;
  }
  const hasRoot = /^(?:\/|\.\.?\/|~\/|[A-Za-z]:\\)/u.test(token);
  const hasExtension = SHARED_FILE_EXTENSION_RE.test(token);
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

/** True for unquoted JS/TS source constructs that are never credential assignments. */
export function isNonCredentialSourceContext(params: {
  rawSep: string;
  quote: string;
  rawToken: string;
  inner: string;
  offset: number;
  matchLength: number;
  source: string;
}): boolean {
  const { rawSep, quote, rawToken, inner, offset, matchLength, source } = params;
  // Unquoted multi-word JS template literal (`That ...`) after a non-`=` separator.
  if (
    !quote &&
    rawSep !== "=" &&
    rawToken.startsWith("`") &&
    !rawToken.slice(1).includes("`") &&
    /^[A-Za-z]{1,12}$/u.test(rawToken.slice(1))
  ) {
    return true;
  }
  // TypeScript `const NAME: TypeName = ...` type annotations.
  if (
    !quote &&
    rawSep.trim() === ":" &&
    SHARED_TS_TYPE_NAME_RE.test(inner) &&
    /^[ \t]*=(?![=>])/u.test(source.slice(offset + matchLength))
  ) {
    return true;
  }
  return false;
}

/** Shared non-secret value check for placeholders, literals, numbers, paths, and bare punctuation. */
export function isSharedNonSecretValue(params: { quote: string; value: string; isPasswordKey: boolean }): boolean {
  const { quote, value, isPasswordKey } = params;
  if (!value) {
    return true;
  }
  if (VAULT_REF_VALUE_RE.test(value) || SHARED_PLACEHOLDER_VALUE_RE.test(value)) {
    return true;
  }
  const lower = value.toLowerCase();
  if (isPasswordKey) {
    return PASSWORD_NON_SECRET_WORDS.has(lower);
  }
  if (NON_SECRET_LITERAL_WORDS.has(lower)) {
    return true;
  }
  if (
    SHARED_SMALL_NUMBER_RE.test(value) ||
    SHARED_DURATION_OR_SIZE_RE.test(value) ||
    SHARED_VERSION_RE.test(value) ||
    SHARED_ISO_TIMESTAMP_RE.test(value)
  ) {
    return true;
  }
  if (isWordLikeFilePath(value)) {
    return true;
  }
  if (!quote && SHARED_CODE_PUNCTUATION_RE.test(value)) {
    return true;
  }
  return false;
}

/**
 * Patterns that find a credential by the words around it: an assignment,
 * a JSON field (plain or escaped/stringified), a CLI flag, or an Authorization header.
 */
export const CONTEXT_REDACT_PATTERNS: readonly string[] = [
  // ENV-style assignments.
  String.raw`\b[A-Z0-9_]*${CREDENTIAL_ENV_NAME_BODY}\b(?:[ \t]*=(?![=>])|:)[ \t]*(["']?)([^\s"'\\]+)\1`,
  // Runner-notice callback URL assignments (narrow: only the two runner env vars).
  NOTIFY_URL_ENV_PATTERN,
  // JSON fields (plain and escaped/stringified JSON).
  String.raw`"(?:apiKey|token|secret|password|passwd|accessToken|refreshToken)"\s*:\s*"([^"]+)"`,
  String.raw`\\"(?:apiKey|token|secret|password|passwd|accessToken|refreshToken)\\"\s*:\s*\\"([^"\\]+)\\"`,
  // CLI flags.
  String.raw`--(?:api[-_]?key|token|secret|password|passwd)\s+(["']?)([^\s"']+)\1`,
  // Authorization headers (covers short Bearer values too).
  String.raw`Authorization\s*[:=]\s*Bearer\s+([A-Za-z0-9._\-+=]+)`,
];

/**
 * Shape constraints applied by UI display masking (`maskSecrets`) after a
 * prefix pattern matches, so plain identifiers (`fold_memory_tool`,
 * `re_render_tree()`, hyphenated package names) stay readable while real
 * credentials still mask.
 */
export type TokenShapeUiBodyCheck = {
  /** Regex source matching the fixed prefix at the start of the captured token. */
  prefixPattern: string;
  /** Minimum length of the body after `prefixPattern`. */
  minBodyLength: number;
  /** Optional maximum length of the body after `prefixPattern` (for fixed-length IDs). */
  maxBodyLength?: number;
  /** Optional full-body regex source (`^...$`) enforcing the real charset. */
  bodyPattern?: string;
  /** True when real tokens mix ASCII letters and digits in the body. */
  requireLettersAndDigits?: boolean;
  /** True when real tokens always contain at least one ASCII digit in the body. */
  requireDigit?: boolean;
  /** True when the prefix must match exact case in UI display even if runtime logs match `/gi`. */
  prefixCaseSensitive?: boolean;
};

export type TokenShapeSpec = {
  source: string;
  /**
   * True when the credential's prefix or body has a fixed letter case (e.g. AWS IAM `AKIA`/`ACCA`,
   * Amazon Bedrock `ABSK`, Google `AIza`, and lowercase provider prefixes like `sk-`/`ek_`/`re_`).
   * Compiling these without `/i` prevents case-insensitive false positives on pure lowercase hex
   * digests (`acca...` SHA-256) and base64/base64url digests without weakening real detection.
   */
  caseSensitive?: boolean;
  /** Optional UI display body constraint (real length + charset) to keep ordinary identifiers readable. */
  uiBodyCheck?: TokenShapeUiBodyCheck;
};

/**
 * Patterns that find a credential by its own shape, whatever surrounds it: a
 * bearer token, a PEM block, a known key prefix, a JWT, a Telegram bot token.
 */
export const TOKEN_SHAPE_SPECS: readonly TokenShapeSpec[] = [
  { source: String.raw`\bBearer\s+([A-Za-z0-9._\-+=]{18,})\b` },
  // PEM blocks. ANY label, not only PRIVATE KEY: a block never runs past the
  // next one's BEGIN so unclosed BEGIN runs stay linear.
  {
    source: String.raw`-----BEGIN [A-Z0-9 ]+-----(?:(?!-----BEGIN )[\s\S])+?-----END [A-Z0-9 ]+-----`,
  },
  // Common token prefixes.
  {
    source: String.raw`\b(sk-[A-Za-z0-9_-]{8,})\b`,
    caseSensitive: true,
    uiBodyCheck: { prefixPattern: "sk-", minBodyLength: 20, requireLettersAndDigits: true },
  },
  // Stripe live secret, organization secret (`sk_org_live_`), and restricted keys.
  {
    source: String.raw`\b((?:sk(?:_org)?|rk)_live_[A-Za-z0-9]{16,})\b`,
    caseSensitive: true,
    uiBodyCheck: {
      prefixPattern: "(?:sk(?:_org)?|rk)_live_",
      minBodyLength: 16,
      bodyPattern: "^[A-Za-z0-9]+$",
      requireLettersAndDigits: true,
    },
  },
  {
    source: String.raw`\b(ghp_[A-Za-z0-9]{20,})\b`,
    caseSensitive: true,
    uiBodyCheck: {
      prefixPattern: "ghp_",
      minBodyLength: 20,
      bodyPattern: "^[A-Za-z0-9]+$",
      requireLettersAndDigits: true,
    },
  },
  {
    source: String.raw`\b(github_pat_[A-Za-z0-9_]{20,})\b`,
    caseSensitive: true,
    uiBodyCheck: { prefixPattern: "github_pat_", minBodyLength: 20, requireLettersAndDigits: true },
  },
  {
    source: String.raw`\b(xox[baprs]-[A-Za-z0-9-]{10,})\b`,
    caseSensitive: true,
    uiBodyCheck: {
      prefixPattern: "xox[baprs]-",
      minBodyLength: 10,
      bodyPattern: "^[A-Za-z0-9-]+$",
      requireDigit: true,
    },
  },
  {
    source: String.raw`\b(xapp-[A-Za-z0-9-]{10,})\b`,
    caseSensitive: true,
    uiBodyCheck: {
      prefixPattern: "xapp-",
      minBodyLength: 10,
      bodyPattern: "^[A-Za-z0-9-]+$",
      requireDigit: true,
    },
  },
  {
    source: String.raw`\b(xwfp-[A-Za-z0-9-]{10,})\b`,
    caseSensitive: true,
    uiBodyCheck: {
      prefixPattern: "xwfp-",
      minBodyLength: 10,
      bodyPattern: "^[A-Za-z0-9-]+$",
      requireLettersAndDigits: true,
    },
  },
  {
    source: String.raw`\b(gsk_[A-Za-z0-9_-]{10,})\b`,
    caseSensitive: true,
    uiBodyCheck: { prefixPattern: "gsk_", minBodyLength: 20, requireLettersAndDigits: true },
  },
  {
    source: String.raw`\b(AIza[0-9A-Za-z\-_]{20,})\b`,
    caseSensitive: true,
    uiBodyCheck: { prefixPattern: "AIza", minBodyLength: 20, requireLettersAndDigits: true },
  },
  // Google OAuth client secrets.
  {
    source: String.raw`\b(GOCSPX-[A-Za-z0-9_-]{20,})`,
    caseSensitive: true,
    uiBodyCheck: { prefixPattern: "GOCSPX-", minBodyLength: 20 },
  },
  // Google OAuth 2.0 refresh tokens: issued `1//0…` tokens and Google's documented `1//x…` shape.
  {
    source: String.raw`\b(1//[0x][A-Za-z0-9_-]{20,})`,
    caseSensitive: true,
    uiBodyCheck: { prefixPattern: "1//[0x]", minBodyLength: 20, requireLettersAndDigits: true },
  },
  {
    source: String.raw`\b(pplx-[A-Za-z0-9_-]{10,})\b`,
    caseSensitive: true,
    uiBodyCheck: { prefixPattern: "pplx-", minBodyLength: 20, requireLettersAndDigits: true },
  },
  {
    source: String.raw`\b(npm_[A-Za-z0-9]{10,})\b`,
    caseSensitive: true,
    uiBodyCheck: {
      prefixPattern: "npm_",
      minBodyLength: 20,
      bodyPattern: "^[A-Za-z0-9]+$",
      requireLettersAndDigits: true,
    },
  },
  // AWS access key ids and IAM unique identifiers (including AWPA/AWPO workload identity providers).
  {
    source: String.raw`\b((?:AKIA|ASIA|ABIA|ACCA|AGPA|AIDA|AIPA|ANPA|ANVA|APKA|AROA|ASCA|AWPA|AWPO)[A-Z0-9]{12,})\b`,
    caseSensitive: true,
    uiBodyCheck: {
      prefixPattern: "(?:AKIA|ASIA|ABIA|ACCA|AGPA|AIDA|AIPA|ANPA|ANVA|APKA|AROA|ASCA|AWPA|AWPO)",
      minBodyLength: 16,
      maxBodyLength: 17,
      bodyPattern: "^[A-Z0-9]+$",
      requireLettersAndDigits: true,
    },
  },
  // Amazon Bedrock API keys: uppercase `ABSK` and a base64 body.
  {
    source: String.raw`\b(ABSK[A-Za-z0-9+/]{32,}={0,2})`,
    caseSensitive: true,
    uiBodyCheck: { prefixPattern: "ABSK", minBodyLength: 32, requireLettersAndDigits: true },
  },
  // Player One's own prefixes.
  {
    source: String.raw`\b(ek_[A-Za-z0-9_-]{8,})\b`,
    caseSensitive: true,
    uiBodyCheck: { prefixPattern: "ek_", minBodyLength: 16, requireLettersAndDigits: true },
  },
  {
    source: String.raw`\b(eh_[A-Za-z0-9_-]{8,})\b`,
    caseSensitive: true,
    uiBodyCheck: { prefixPattern: "eh_", minBodyLength: 16, requireLettersAndDigits: true },
  },
  {
    source: String.raw`\b(uat_[A-Za-z0-9_-]{8,})\b`,
    caseSensitive: true,
    uiBodyCheck: { prefixPattern: "uat_", minBodyLength: 16, requireLettersAndDigits: true },
  },
  {
    source: String.raw`\b(crk_[A-Za-z0-9_-]{8,})\b`,
    caseSensitive: true,
    uiBodyCheck: { prefixPattern: "crk_", minBodyLength: 16, requireLettersAndDigits: true },
  },
  // Real Fold API tokens are `fold_<nanoid(8)>_<nanoid(32)>` (`_` and `-` appear in the body).
  {
    source: String.raw`\b(fold_[A-Za-z0-9_-]{8,})\b`,
    uiBodyCheck: {
      prefixPattern: "fold_",
      minBodyLength: 16,
      requireLettersAndDigits: true,
      prefixCaseSensitive: true,
    },
  },
  // One-use `run_notice` callback URLs (narrow: only `/webhooks/rn_...`, never generic `/webhooks/`).
  { source: RUN_NOTICE_URL_PATTERN },
  // Resend keys.
  {
    source: String.raw`\b(re_[A-Za-z0-9_-]{16,})\b`,
    caseSensitive: true,
    uiBodyCheck: {
      prefixPattern: "re_",
      minBodyLength: 16,
      bodyPattern: "^[A-Za-z0-9]+(?:_[A-Za-z0-9]+)?$",
      requireLettersAndDigits: true,
    },
  },
  // JWT (`eyJ` is the exact-case base64url of `{"`).
  {
    source: String.raw`\b(eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,})\b`,
    caseSensitive: true,
  },
  // GitLab default token prefixes (PAT/project/group, pipeline trigger, deploy, runner,
  // job-scoped runner, SCIM, CI job, OAuth app secret, feed, incoming mail, workspace,
  // feature flags client, Kubernetes agent), including routable `.version.crc` suffixes.
  // Admin-set custom PAT prefixes cannot be matched by shape.
  {
    source: String.raw`\b((?:glpat|glptt|gldt|glrt|glrtr|gljsrt|glsoat|glcbt|gloas|glft|glimt|glwt|glffct|glagent)-[A-Za-z0-9_.-]{19,}[A-Za-z0-9_-])\b`,
    caseSensitive: true,
  },
  // Telegram Bot API URLs embed the token as `/bot<token>/...` (no word-boundary before digits).
  { source: String.raw`\bbot(\d{6,}:[A-Za-z0-9_-]{20,})\b` },
  { source: String.raw`\b(\d{6,}:[A-Za-z0-9_-]{20,})\b` },
];
