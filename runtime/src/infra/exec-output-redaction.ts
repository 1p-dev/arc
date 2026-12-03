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
};

const KEY_EQUALS_RE = /([A-Za-z][A-Za-z0-9_.-]*)=/gu;
const KEY_BOUNDARY_BEFORE = /[\s"'=;&|(,{[]/u;
const VAULT_REF_VALUE =
  /^vault:(?:\{[^{}\r\n]{1,200}\}|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/iu;
const ENV_PLACEHOLDER_VALUE = /^\$(?:\{[A-Za-z_][A-Za-z0-9_]*\}|[A-Za-z_][A-Za-z0-9_]*)$/u;
const SESSION_KEY_VALUE = /^agent:[A-Za-z0-9_-]+:/u;

function shouldPreserveAssignmentValue(value: string): boolean {
  if (!value) {
    return true;
  }
  if (
    value.startsWith("[REDACTED:") ||
    value === "[REDACTED]" ||
    value === "[masked]" ||
    value === "***" ||
    value === "__REDACTED__" ||
    value === "__PLAYER_ONE_REDACTED__"
  ) {
    return true;
  }
  return VAULT_REF_VALUE.test(value) || ENV_PLACEHOLDER_VALUE.test(value) || SESSION_KEY_VALUE.test(value);
}

function findValueEnd(text: string, start: number, quote: '"' | "'" | null): number {
  let index = start;
  while (index < text.length) {
    const ch = text[index];
    if (ch === "\r" || ch === "\n") {
      break;
    }
    if (quote !== null) {
      if (ch === quote) {
        break;
      }
    } else if (/[\s"'`]/u.test(ch)) {
      break;
    }
    index += 1;
  }
  return index;
}

/**
 * Continue redacting an assignment whose value was still open at the end of
 * the previous output chunk, consuming continuation characters up to its
 * terminator (whitespace/newline, or the matching quote).
 */
export function consumeOpenCredentialAssignment(
  text: string,
  open: OpenRedactedAssignment,
): { text: string; openAssignment: OpenRedactedAssignment | null } {
  if (!text) {
    return { text, openAssignment: open };
  }
  const end = findValueEnd(text, 0, open.quote);
  const consumed = text.slice(0, end);
  const rest = text.slice(end);
  const reachedEof = end === text.length;
  if (consumed.length === 0) {
    return { text, openAssignment: null };
  }
  if (!open.emittedMarker && shouldPreserveAssignmentValue(consumed) && !reachedEof) {
    return { text, openAssignment: null };
  }
  const prefix = open.emittedMarker ? "" : redactionMarker(open.name);
  return {
    text: `${prefix}${rest}`,
    openAssignment: reachedEof ? { ...open, emittedMarker: true } : null,
  };
}

/**
 * Redact values in secret-named `KEY=value` and `Environment=KEY=value`
 * assignments (including `Environment="KEY=value"`, double underscores, dots,
 * hyphens, and compound names such as `SIDECAR__SEEDPASSWORD`) even when the
 * secret is not held in the gateway's own `process.env`.
 */
export function redactCredentialAssignments(
  text: string,
  options?: { deferKnownPrefixes?: readonly KnownCredential[] },
): { text: string; openAssignment: OpenRedactedAssignment | null } {
  if (!text) {
    return { text, openAssignment: null };
  }
  const deferKnown = options?.deferKnownPrefixes;
  let out = "";
  let cursor = 0;
  let openAssignment: OpenRedactedAssignment | null = null;
  KEY_EQUALS_RE.lastIndex = 0;

  let match: RegExpExecArray | null;
  while ((match = KEY_EQUALS_RE.exec(text)) !== null) {
    const start = match.index;
    if (start < cursor) {
      continue;
    }
    const name = match[1];
    const prev = start > 0 ? text[start - 1] : "";
    if (prev !== "" && !KEY_BOUNDARY_BEFORE.test(prev)) {
      continue;
    }
    if (!isCredentialEnvironmentKey(name)) {
      continue;
    }
    const afterEquals = start + match[0].length;
    const outerQuote: '"' | "'" | null = prev === '"' || prev === "'" ? prev : null;
    const nextChar = text[afterEquals];
    const innerQuote: '"' | "'" | null =
      outerQuote === null && (nextChar === '"' || nextChar === "'") ? nextChar : null;
    const valueStart = innerQuote !== null ? afterEquals + 1 : afterEquals;
    const quote = outerQuote ?? innerQuote;
    const valueEnd = findValueEnd(text, valueStart, quote);
    const value = text.slice(valueStart, valueEnd);
    const reachedEof = valueEnd === text.length;

    if (value.length === 0) {
      if (reachedEof) {
        openAssignment = { name, quote, emittedMarker: false };
      }
      continue;
    }
    if (shouldPreserveAssignmentValue(value)) {
      cursor = valueEnd;
      KEY_EQUALS_RE.lastIndex = valueEnd;
      continue;
    }
    if (reachedEof && deferKnown?.some((credential) => credential.value.startsWith(value))) {
      continue;
    }

    out += text.slice(cursor, valueStart);
    out += redactionMarker(name);
    cursor = valueEnd;
    KEY_EQUALS_RE.lastIndex = valueEnd;
    if (reachedEof) {
      openAssignment = { name, quote, emittedMarker: true };
    }
  }

  if (cursor === 0) {
    return { text, openAssignment };
  }
  out += text.slice(cursor);
  return { text: out, openAssignment };
}
