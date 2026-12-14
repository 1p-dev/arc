import type { PlayerOneConfig } from "../config/config.js";
import { NOTIFY_URL_ENV_PATTERN, RUN_NOTICE_ENDPOINT_PREFIX, RUN_NOTICE_URL_PATTERN } from "../run-notice/redact.js";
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

/** Patterns that find a credential by the words around it: an assignment, a JSON field, a flag, a header. */
const CONTEXT_REDACT_PATTERNS: string[] = [
  // ENV-style assignments.
  String.raw`\b[A-Z0-9_]*(?:KEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIALS?)\b\s*[=:]\s*(["']?)([^\s"'\\]+)\1`,
  // Runner-notice callback URL assignments (narrow: only the two runner env vars).
  NOTIFY_URL_ENV_PATTERN,
  // JSON fields.
  String.raw`"(?:apiKey|token|secret|password|passwd|accessToken|refreshToken)"\s*:\s*"([^"]+)"`,
  // CLI flags.
  String.raw`--(?:api[-_]?key|token|secret|password|passwd)\s+(["']?)([^\s"']+)\1`,
  // Authorization headers.
  String.raw`Authorization\s*[:=]\s*Bearer\s+([A-Za-z0-9._\-+=]+)`,
];

type TokenShapeSpec = {
  source: string;
  /**
   * True when the credential's prefix or body has a fixed letter case (e.g. AWS IAM `AKIA`/`ACCA`,
   * Amazon Bedrock `ABSK`, Google `AIza`, and lowercase provider prefixes like `sk-`/`ek_`/`re_`).
   * Compiling these without `/i` prevents case-insensitive false positives on pure lowercase hex
   * digests (`acca...` SHA-256) and base64/base64url digests without weakening real detection.
   */
  caseSensitive?: boolean;
};

/**
 * Patterns that find a credential by its own shape, whatever surrounds it: a
 * bearer token, a PEM block, a known key prefix, a JWT, a Telegram bot token.
 * The logs mask these; the backup export's token scan (`backup/token-scan.ts`)
 * refuses an unencrypted archive that still holds one. One dictionary for both,
 * so what the logs would mask is exactly what a secrets-off backup may not carry.
 */
const TOKEN_SHAPE_SPECS: readonly TokenShapeSpec[] = [
  { source: String.raw`\bBearer\s+([A-Za-z0-9._\-+=]{18,})\b` },
  // PEM blocks. ANY label, not only PRIVATE KEY: the 0.3.198 shakedown planted
  // `-----BEGIN FAKE TEST KEY-----` and it crossed both surfaces intact, and a
  // real key does not have to announce itself as one in its header. A block
  // never runs past the next one's BEGIN, so text full of BEGINs that never
  // end is read in one pass, not once per BEGIN (security review of lane J, L1).
  { source: String.raw`-----BEGIN [A-Z0-9 ]+-----(?:(?!-----BEGIN )[\s\S])+?-----END [A-Z0-9 ]+-----` },
  // Common token prefixes.
  { source: String.raw`\b(sk-[A-Za-z0-9_-]{8,})\b`, caseSensitive: true },
  // Stripe live secret, organization secret (`sk_org_live_`), and restricted keys.
  { source: String.raw`\b((?:sk(?:_org)?|rk)_live_[A-Za-z0-9]{16,})\b`, caseSensitive: true },
  { source: String.raw`\b(ghp_[A-Za-z0-9]{20,})\b`, caseSensitive: true },
  { source: String.raw`\b(github_pat_[A-Za-z0-9_]{20,})\b`, caseSensitive: true },
  { source: String.raw`\b(xox[baprs]-[A-Za-z0-9-]{10,})\b`, caseSensitive: true },
  { source: String.raw`\b(xapp-[A-Za-z0-9-]{10,})\b`, caseSensitive: true },
  { source: String.raw`\b(xwfp-[A-Za-z0-9-]{10,})\b`, caseSensitive: true },
  { source: String.raw`\b(gsk_[A-Za-z0-9_-]{10,})\b`, caseSensitive: true },
  { source: String.raw`\b(AIza[0-9A-Za-z\-_]{20,})\b`, caseSensitive: true },
  // Google OAuth 2.0 refresh tokens: issued `1//0…` tokens and Google's documented `1//x…` shape.
  { source: String.raw`\b(1//[0x][A-Za-z0-9_-]{20,})`, caseSensitive: true },
  { source: String.raw`\b(pplx-[A-Za-z0-9_-]{10,})\b`, caseSensitive: true },
  { source: String.raw`\b(npm_[A-Za-z0-9]{10,})\b`, caseSensitive: true },
  // AWS access key ids and IAM unique identifiers (including AWPA/AWPO workload
  // identity providers): a four-letter uppercase resource prefix and an uppercase
  // alphanumeric body. Case-sensitive so lowercase hex digests starting with
  // `acca` (SHA-256, git commits, export ids) and mixed-case base64 digests
  // never collide. The 0.3.198 shakedown's AKIA control crossed both surfaces intact.
  {
    source: String.raw`\b((?:AKIA|ASIA|ABIA|ACCA|AGPA|AIDA|AIPA|ANPA|ANVA|APKA|AROA|ASCA|AWPA|AWPO)[A-Z0-9]{12,})\b`,
    caseSensitive: true,
  },
  // Amazon Bedrock API keys: uppercase `ABSK` and a base64 body, as third-party
  // write-ups describe long-term keys (AWS's own pages do not state the shape; a
  // live key confirms it). Case-sensitive so lowercase/mixed-case base64 digests
  // starting with `absk` do not collide.
  { source: String.raw`\b(ABSK[A-Za-z0-9+/]{32,}={0,2})`, caseSensitive: true },
  // Player One's own prefixes. `ek_` is the telephony line key whose leak opened #682.
  { source: String.raw`\b(ek_[A-Za-z0-9_-]{8,})\b`, caseSensitive: true },
  // `eh_` is a harness session's Player One MCP credential, which its shell can read from its file.
  { source: String.raw`\b(eh_[A-Za-z0-9_-]{8,})\b`, caseSensitive: true },
  { source: String.raw`\b(uat_[A-Za-z0-9_-]{8,})\b`, caseSensitive: true },
  // `crk_` is the companion renewal key: a standing authority to mint gateway
  // bootstrap tokens, and the one credential a signed-in Sidekick keeps.
  { source: String.raw`\b(crk_[A-Za-z0-9_-]{8,})\b`, caseSensitive: true },
  { source: String.raw`\b(fold_[A-Za-z0-9_-]{8,})\b` },
  // One-use `run_notice` callback URLs (narrow: only `/webhooks/rn_...`, never generic `/webhooks/`).
  { source: RUN_NOTICE_URL_PATTERN },
  // Resend, whose keys the exec approval cards asked for by name.
  { source: String.raw`\b(re_[A-Za-z0-9_-]{16,})\b`, caseSensitive: true },
  // A JWT: `eyJ` is the exact-case base64url of `{"`, so the header gives the shape away.
  { source: String.raw`\b(eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,})\b`, caseSensitive: true },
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

function parsePattern(raw: string): RegExp | null {
  if (!raw.trim()) {
    return null;
  }
  const match = raw.match(/^\/(.+)\/([gimsuy]*)$/);
  if (match) {
    const flags = match[2].includes("g") ? match[2] : `${match[2]}g`;
    return compileConfigRegex(match[1], flags)?.regex ?? null;
  }
  return compileConfigRegex(raw, "gi")?.regex ?? null;
}

function resolvePatterns(value?: string[]): RegExp[] {
  const source = value?.length ? value : DEFAULT_REDACT_PATTERNS;
  return source.map(parsePattern).filter((re): re is RegExp => Boolean(re));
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

function redactMatch(match: string, groups: string[], fullMask = false): string {
  if (match.startsWith("-----BEGIN ")) {
    return fullMask ? FULL_MASK : redactPemBlock(match);
  }
  const token = groups.filter((value) => typeof value === "string" && value.length > 0).at(-1) ?? match;
  // One-use runner-notice callback credentials carry no operator-identifiable prefix:
  // mask them completely so no prefix/suffix entropy survives in transcripts or logs.
  const forceFullMask =
    fullMask ||
    (match.toLowerCase().startsWith("/webhooks/") && token.toLowerCase().startsWith(RUN_NOTICE_ENDPOINT_PREFIX)) ||
    /^(?:RUN_ON|LOCK)_NOTIFY_URL\b/i.test(match);
  if (forceFullMask ? token === FULL_MASK : isMaskedToken(token)) {
    return match;
  }
  if (isSessionKeyValue(token)) {
    return match;
  }
  const masked = forceFullMask ? FULL_MASK : maskToken(token);
  if (token === match) {
    return masked;
  }
  return match.replace(token, masked);
}

function redactText(text: string, patterns: RegExp[], fullMask = false): string {
  let next = text;
  for (const pattern of patterns) {
    next = replacePatternBounded(next, pattern, (...args: string[]) =>
      redactMatch(args[0], args.slice(1, args.length - 2), fullMask),
    );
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
