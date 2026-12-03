import { isCredentialEnvironmentKey } from "../vault/platform-credential-env.js";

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
 * unterminated secret-named `KEY=value` assignment (for example a systemd
 * `Environment=SIDECAR__SEEDPASSWORD=…` line split mid-value across two reads).
 */
export type OpenRedactedAssignment = {
  name: string;
  quote: '"' | "'" | null;
  emittedMarker: boolean;
  /** True when the previous chunk ended on an odd backslash inside a quoted value. */
  escaped?: boolean;
};

export type RedactAssignmentsResult = {
  text: string;
  openAssignment: OpenRedactedAssignment | null;
  /**
   * Unredacted value prefix held back at EOF because it is too short to
   * classify yet or starts a known credential; callers prepend this to the next
   * chunk (or flush on exit).
   */
  deferredTail: string;
};

// Lookbehind prevents O(n^2) restarts across long identifier runs without `=`.
// Allows optional leading `-`/`--` (git diff deletions, `--password=…`) and leading `_` (`_DB_PASSWORD`, `__SECRET`).
const KEY_EQUALS_RE = /(?<![A-Za-z0-9_.-])(-{0,2})([A-Za-z_][A-Za-z0-9_.-]*)=/gu;
const KEY_BOUNDARY_BEFORE = /[\s"'=;&|(,{[+?:]/u;
const UNQUOTED_VALUE_STOP = /[\s"'`,;)&|]/u;
const MIN_ASSIGNMENT_SECRET_LENGTH = 4;
const VAULT_REF_VALUE =
  /^vault:(?:\{[^{}\r\n]{1,200}\}|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/iu;
const SHELL_VAR_EXPANSION_VALUE = /^\$(?:\{[^}\r\n]+\}$|\(|env:[A-Za-z_][A-Za-z0-9_]*$|[A-Z][A-Z0-9]*_[A-Z0-9_]+$)/u;
const SESSION_KEY_VALUE = /^agent:[A-Za-z0-9_-]+:/u;
const FILESYSTEM_PATH_VALUE =
  /^(?:\.\.?\/|~\/|\/(?:etc|usr|var|opt|home|root|tmp|run|srv|mnt|media|lib|bin|sbin|dev|proc|sys|app|data|Users|Library|Applications|System|nix)\/[A-Za-z0-9._/-]+)$/u;
const CODE_EXPRESSION_VALUE =
  /^(?:(?:process\.env|import\.meta\.env|os\.environ|this|self|ctx|req|res|cfg|config|opts|options|params|args|env)\.[A-Za-z0-9_.$[\]()]+|[A-Za-z_$][A-Za-z0-9_$.]*\()$/u;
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

function shouldPreserveAssignmentValue(value: string, name: string, quote: '"' | "'" | null): boolean {
  if (!value) {
    return true;
  }
  if (
    value.startsWith("[REDACTED:") ||
    value === "[REDACTED]" ||
    value === "[masked]" ||
    value === "***" ||
    value === "__REDACTED__" ||
    value === "__PLAYER_ONE_REDACTED__" ||
    value === "<redacted>"
  ) {
    return true;
  }
  if (
    VAULT_REF_VALUE.test(value) ||
    SHELL_VAR_EXPANSION_VALUE.test(value) ||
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

function findValueEnd(
  text: string,
  start: number,
  quote: '"' | "'" | null,
  startEscaped = false,
): { end: number; escaped: boolean } {
  let index = start;
  let escaped = startEscaped;
  while (index < text.length) {
    const ch = text[index];
    if (ch === "\r" || ch === "\n") {
      return { end: index, escaped: false };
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
        return { end: index, escaped: false };
      }
    } else if (UNQUOTED_VALUE_STOP.test(ch)) {
      return { end: index, escaped: false };
    }
    index += 1;
  }
  return { end: index, escaped };
}

/**
 * Continue redacting an assignment whose value was still open at the end of
 * the previous output chunk, consuming continuation characters up to its
 * terminator (whitespace/delimiter/newline, or the matching unescaped quote).
 */
export function consumeOpenCredentialAssignment(
  text: string,
  open: OpenRedactedAssignment,
): { text: string; openAssignment: OpenRedactedAssignment | null } {
  if (!text) {
    return { text, openAssignment: open };
  }
  const { end, escaped } = findValueEnd(text, 0, open.quote, open.escaped === true);
  const consumed = text.slice(0, end);
  const rest = text.slice(end);
  const reachedEof = end === text.length;
  if (consumed.length === 0) {
    return { text, openAssignment: null };
  }
  if (!open.emittedMarker && !reachedEof && shouldPreserveAssignmentValue(consumed, open.name, open.quote)) {
    return { text, openAssignment: null };
  }
  const prefix = open.emittedMarker ? "" : redactionMarker(open.name);
  return {
    text: `${prefix}${rest}`,
    openAssignment: reachedEof ? { ...open, emittedMarker: true, escaped } : null,
  };
}

/**
 * Redact values in secret-named `KEY=value` and `Environment=KEY=value`
 * assignments (including `Environment="KEY=value"`, diff `+`/`-` lines, CLI
 * `--password=…`, PowerShell `$env:KEY=…`, double underscores, dots, hyphens,
 * and compound names such as `SIDECAR__SEEDPASSWORD`) even when the secret is
 * not held in the gateway's own `process.env`.
 */
export function redactCredentialAssignments(
  text: string,
  options?: { deferKnownPrefixes?: readonly KnownCredential[]; flush?: boolean },
): RedactAssignmentsResult {
  if (!text) {
    return { text, openAssignment: null, deferredTail: "" };
  }
  const deferKnown = options?.deferKnownPrefixes;
  const flush = options?.flush === true;
  let out = "";
  let cursor = 0;
  let openAssignment: OpenRedactedAssignment | null = null;
  let deferredTail = "";
  KEY_EQUALS_RE.lastIndex = 0;

  let match: RegExpExecArray | null;
  while ((match = KEY_EQUALS_RE.exec(text)) !== null) {
    const start = match.index;
    if (start < cursor) {
      continue;
    }
    const leadingDashes = match[1];
    const name = match[2];
    const prev = start > 0 ? text[start - 1] : "";
    if (prev !== "" && !KEY_BOUNDARY_BEFORE.test(prev)) {
      continue;
    }
    if (!isCredentialEnvironmentKey(name)) {
      continue;
    }
    const afterEquals = start + match[0].length;
    const outerQuote: '"' | "'" | null = leadingDashes === "" && (prev === '"' || prev === "'") ? prev : null;
    const nextChar = text[afterEquals];
    const innerQuote: '"' | "'" | null =
      outerQuote === null && (nextChar === '"' || nextChar === "'") ? nextChar : null;
    const valueStart = innerQuote !== null ? afterEquals + 1 : afterEquals;
    const quote = outerQuote ?? innerQuote;
    const { end: valueEnd, escaped } = findValueEnd(text, valueStart, quote);
    const value = text.slice(valueStart, valueEnd);
    const reachedEof = valueEnd === text.length;

    if (value.length === 0) {
      if (reachedEof && !flush) {
        openAssignment = { name, quote, emittedMarker: false };
      }
      continue;
    }
    if (
      reachedEof &&
      !flush &&
      ((quote === null && value.length < MIN_ASSIGNMENT_SECRET_LENGTH) ||
        deferKnown?.some((credential) => credential.value.startsWith(value)))
    ) {
      out += text.slice(cursor, valueStart);
      deferredTail = text.slice(valueStart);
      cursor = text.length;
      break;
    }
    if (shouldPreserveAssignmentValue(value, name, quote)) {
      KEY_EQUALS_RE.lastIndex = valueEnd;
      continue;
    }

    out += text.slice(cursor, valueStart);
    out += redactionMarker(name);
    cursor = valueEnd;
    KEY_EQUALS_RE.lastIndex = valueEnd;
    if (reachedEof && !flush) {
      openAssignment = { name, quote, emittedMarker: true, escaped };
    }
  }

  if (cursor === 0) {
    return { text, openAssignment, deferredTail };
  }
  out += text.slice(cursor);
  return { text: out, openAssignment, deferredTail };
}
