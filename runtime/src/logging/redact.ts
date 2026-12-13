import { TOKEN_SHAPE_SPECS } from "../canon/token-shapes.js";
import type { PlayerOneConfig } from "../config/config.js";
import { NOTIFY_URL_ENV_PATTERN, RUN_NOTICE_ENDPOINT_PREFIX } from "../run-notice/redact.js";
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

// Shared token-shape dictionary lives in `canon/token-shapes.ts` so logs,
// secrets-off backup scans (`backup/token-scan.ts`), and UI masking stay aligned.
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
