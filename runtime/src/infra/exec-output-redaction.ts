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
  /** Stop-character mode for unquoted values (defaults to `KEY=value` / Bearer delimiters). */
  unquotedStop?: "default" | "yaml";
};

export type RedactAssignmentsResult = {
  text: string;
  openAssignment: OpenRedactedAssignment | null;
  /**
   * Unredacted value prefix held back at EOF because it is too short to
   * classify yet, starts a known credential, or is a partial URL credential
   * before `@`; callers prepend this to the next chunk (or flush on exit).
   */
  deferredTail: string;
};

// Lookbehind prevents O(n^2) restarts across long identifier runs without `=`.
// Allows optional leading `-`/`--` (git diff deletions, `--password=…`) and leading `_` (`_DB_PASSWORD`, `__SECRET`).
const KEY_EQUALS_RE = /(?<![A-Za-z0-9_.-])(-{0,2})([A-Za-z_][A-Za-z0-9_.-]*)=/gu;
const KEY_BOUNDARY_BEFORE = /[\s"'=;&|(,{[+?:]/u;
const UNQUOTED_VALUE_STOP = /[\s"'`,;)&|]/u;
const YAML_UNQUOTED_VALUE_STOP = /[\s"'`)]/u;
const URL_SCHEME_RE = /(?<![A-Za-z0-9+.-])([A-Za-z][A-Za-z0-9+.-]{1,20}):\/\//gu;
const URL_AUTH_STOP = /[\s/?#"'`,;)<>]/u;
const MAX_DEFERRED_URL_TAIL = 256;
const BEARER_HEADER_RE =
  /(?<![A-Za-z0-9_-])(?:Proxy-)?Authorization["']?[ \t]{0,16}[:=][ \t]{0,16}["']?Bearer[ \t]{1,16}/giu;
const JSON_SECRET_FIELD_RE = /"([A-Za-z_][A-Za-z0-9_.-]{0,127})"[ \t]{0,16}:[ \t]{0,16}"/gu;
const JSON_KEY_BOUNDARY_BEFORE = /[\s{,+-]/u;
const YAML_SECRET_FIELD_LINE_START_RE =
  /(?:^|(?<=[\r\n]))(?:[+-](?=[ \t]*[A-Za-z_]))?[ \t]{0,32}(?:-[ \t]{1,8})?([A-Za-z_][A-Za-z0-9_.-]{0,127}):[ \t]{1,16}/gu;
const YAML_SECRET_FIELD_AFTER_NL_RE =
  /(?<=[\r\n])(?:[+-](?=[ \t]*[A-Za-z_]))?[ \t]{0,32}(?:-[ \t]{1,8})?([A-Za-z_][A-Za-z0-9_.-]{0,127}):[ \t]{1,16}/gu;
const MIN_ASSIGNMENT_SECRET_LENGTH = 4;
const VAULT_REF_VALUE =
  /^vault:(?:\{[^{}\r\n]{1,200}\}|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|[A-Za-z0-9._:/-]{1,200})$/iu;
const SHELL_VAR_EXPANSION_VALUE = /^\$(?:\{[^}\r\n]+\}$|\(|env:[A-Za-z_][A-Za-z0-9_]*$|[A-Z][A-Z0-9]*_[A-Z0-9_]+$)/u;
const ANGLE_PLACEHOLDER_VALUE = /^<[A-Za-z][A-Za-z0-9_ .:-]{0,63}>$/u;
const SESSION_KEY_VALUE = /^agent:[A-Za-z0-9_-]+:/u;
const FILESYSTEM_PATH_VALUE =
  /^(?:\.\.?\/|~\/|\/(?:etc|usr|var|opt|home|root|tmp|run|srv|mnt|media|lib|bin|sbin|dev|proc|sys|app|data|Users|Library|Applications|System|nix)\/[A-Za-z0-9._/-]+)$/u;
const CODE_EXPRESSION_VALUE =
  /^(?:(?:process\.env|import\.meta\.env|os\.environ|this|self|ctx|req|res|cfg|config|opts|options|params|args|env)\.[A-Za-z0-9_.$[\]()]+|[A-Za-z_$][A-Za-z0-9_$.]*\()$/u;
const NUMERIC_LITERAL = /^-?\d+(?:\.\d+)?$/u;
const SIMPLE_IDENTIFIER = /^[A-Za-z_$][A-Za-z0-9_$]*$/u;
const YAML_BLOCK_SCALAR_INDICATOR = /^[|>][+-]?\d*$/u;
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

function isAlreadyRedactedOrPlaceholder(value: string): boolean {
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
  return (
    VAULT_REF_VALUE.test(value) ||
    SHELL_VAR_EXPANSION_VALUE.test(value) ||
    ANGLE_PLACEHOLDER_VALUE.test(value) ||
    SESSION_KEY_VALUE.test(value) ||
    FILESYSTEM_PATH_VALUE.test(value) ||
    CODE_EXPRESSION_VALUE.test(value)
  );
}

function shouldPreserveAssignmentValue(value: string, name: string, quote: '"' | "'" | null): boolean {
  if (!value) {
    return true;
  }
  if (isAlreadyRedactedOrPlaceholder(value)) {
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

function shouldPreserveUrlPassword(value: string): boolean {
  if (!value) {
    return true;
  }
  if (isAlreadyRedactedOrPlaceholder(value)) {
    return true;
  }
  return NON_SECRET_LITERALS.has(value.toLowerCase());
}

function shouldPreserveYamlValue(value: string, name: string, quote: '"' | "'" | null): boolean {
  if (!value) {
    return true;
  }
  if (quote !== null) {
    return shouldPreserveAssignmentValue(value, name, quote);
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
  // end with `,` or `;` right after an identifier, type keyword, or expression.
  const trailingPunct = value.endsWith(",") || value.endsWith(";");
  const core = trailingPunct ? value.slice(0, -1) : value;
  if (!core) {
    return true;
  }
  if (trailingPunct && SIMPLE_IDENTIFIER.test(core)) {
    return true;
  }
  const lower = core.toLowerCase();
  const baseType = lower.endsWith("[]") ? lower.slice(0, -2) : lower;
  if (YAML_NON_SECRET_UNQUOTED_LITERALS.has(baseType) || NUMERIC_LITERAL.test(core)) {
    return true;
  }
  return shouldPreserveAssignmentValue(core, name, null);
}

function findValueEnd(
  text: string,
  start: number,
  quote: '"' | "'" | null,
  startEscaped = false,
  unquotedStop: "default" | "yaml" = "default",
): { end: number; escaped: boolean } {
  const stopRe = unquotedStop === "yaml" ? YAML_UNQUOTED_VALUE_STOP : UNQUOTED_VALUE_STOP;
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
    } else if (stopRe.test(ch)) {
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
  let quote = open.quote;
  let scanStart = 0;
  let leadingQuote = "";
  if (!open.emittedMarker && quote === null && (text[0] === '"' || text[0] === "'")) {
    quote = text[0];
    leadingQuote = text[0];
    scanStart = 1;
  }
  const stopMode = open.unquotedStop ?? "default";
  const { end, escaped } = findValueEnd(text, scanStart, quote, open.escaped === true, stopMode);
  const consumed = text.slice(scanStart, end);
  const rest = text.slice(end);
  const reachedEof = end === text.length;
  if (consumed.length === 0) {
    return {
      text,
      openAssignment: reachedEof && leadingQuote ? { ...open, quote, emittedMarker: false } : null,
    };
  }
  const shouldPreserve =
    stopMode === "yaml"
      ? shouldPreserveYamlValue(consumed, open.name, quote)
      : shouldPreserveAssignmentValue(consumed, open.name, quote);
  if (!open.emittedMarker && !reachedEof && shouldPreserve) {
    return { text, openAssignment: null };
  }
  const prefix = open.emittedMarker ? "" : `${leadingQuote}${redactionMarker(open.name)}`;
  return {
    text: `${prefix}${rest}`,
    openAssignment: reachedEof ? { ...open, quote, emittedMarker: true, escaped } : null,
  };
}

function redactUrlCredentials(text: string, canDefer: boolean): RedactAssignmentsResult {
  if (!text.includes("://")) {
    return { text, openAssignment: null, deferredTail: "" };
  }
  let out = "";
  let cursor = 0;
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
    URL_SCHEME_RE.lastIndex = authEnd;

    if (firstColon === -1) {
      continue;
    }
    if (lastAt === -1) {
      // Hold back a bounded `scheme://user:partial` tail at EOF while streaming
      // until `@`, `/`, whitespace, or process exit resolves password vs port.
      const partialStart = firstColon + 1;
      const partialLen = authEnd - partialStart;
      if (
        canDefer &&
        authEnd === text.length &&
        text[authStart] !== "[" &&
        partialLen > 0 &&
        partialLen <= MAX_DEFERRED_URL_TAIL
      ) {
        out += text.slice(cursor, partialStart);
        deferredTail = text.slice(partialStart);
        cursor = text.length;
        break;
      }
      continue;
    }
    if (lastAt <= firstColon || lastAt + 1 >= authEnd) {
      continue;
    }
    const passwordStart = firstColon + 1;
    const password = text.slice(passwordStart, lastAt);
    if (shouldPreserveUrlPassword(password)) {
      continue;
    }
    out += text.slice(cursor, passwordStart);
    out += redactionMarker("URL_PASSWORD");
    cursor = lastAt;
  }

  if (cursor === 0) {
    return { text, openAssignment: null, deferredTail };
  }
  out += text.slice(cursor);
  return { text: out, openAssignment: null, deferredTail };
}

type MatchSpec = {
  name: string;
  quote: '"' | "'" | null;
  valueStart: number;
};

type ValuePassConfig = {
  regex: RegExp;
  unquotedStop?: "default" | "yaml";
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
  const stopMode = config.unquotedStop ?? "default";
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
    const { name, quote, valueStart } = spec;
    const { end: valueEnd, escaped } = findValueEnd(text, valueStart, quote, false, stopMode);
    const value = text.slice(valueStart, valueEnd);
    const reachedEof = valueEnd === text.length;

    if (value.length === 0) {
      if (reachedEof && allowEofState) {
        openAssignment =
          stopMode === "yaml"
            ? { name, quote, emittedMarker: false, unquotedStop: "yaml" }
            : { name, quote, emittedMarker: false };
      }
      continue;
    }
    if (reachedEof && skipTruncatedEof) {
      continue;
    }
    if (
      reachedEof &&
      allowEofState &&
      deferKnown !== undefined &&
      ((quote === null && value.length < MIN_ASSIGNMENT_SECRET_LENGTH) ||
        deferKnown.some((credential) => credential.value.startsWith(value)))
    ) {
      out += text.slice(cursor, valueStart);
      deferredTail = text.slice(valueStart);
      cursor = text.length;
      break;
    }
    if (config.preserve(value, name, quote)) {
      config.regex.lastIndex = valueEnd;
      continue;
    }

    out += text.slice(cursor, valueStart);
    out += redactionMarker(name);
    cursor = valueEnd;
    config.regex.lastIndex = valueEnd;
    if (reachedEof && allowEofState) {
      openAssignment =
        stopMode === "yaml"
          ? { name, quote, emittedMarker: true, escaped, unquotedStop: "yaml" }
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
  preserve: shouldPreserveAssignmentValue,
  extract: (_text, match) => ({
    name: "BEARER",
    quote: null,
    valueStart: match.index + match[0].length,
  }),
};

const JSON_PASS: ValuePassConfig = {
  regex: JSON_SECRET_FIELD_RE,
  preserve: shouldPreserveAssignmentValue,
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
    unquotedStop: "yaml",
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
    return {
      name,
      quote: outerQuote ?? innerQuote,
      valueStart: innerQuote !== null ? afterEquals + 1 : afterEquals,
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
