/**
 * Rendering a command line for a place that keeps it.
 *
 * On 2026-09-03 an agent stored two secrets by running
 * `printf '%s' '<secret>' | ... vault import ...`, and the exec approval flow
 * wrote the whole command line into three system messages. The transcript on
 * disk, the UI and the search index all kept the secrets in the clear
 * (old tracker #682).
 *
 * The rule this module implements: a durable surface never receives a secret.
 * It receives a rendering in which a literal that looks like a credential has
 * become a placeholder of the same length, known token shapes are masked
 * wherever they appear, and a short hash of the raw command is appended so the
 * approval request, its decision and its completion still name the same
 * command.
 *
 * The raw command is unaffected: the executor runs it, and the approval match
 * (`system-run-approval-binding.ts`) compares argv, not rendered text.
 *
 * ## Why not every literal (operator ruling, 2026-09-08)
 *
 * The first version of this module redacted EVERY quoted literal, on the
 * reasoning that you cannot tell which literal holds the secret. The cost was
 * an approval card reading `stat -c '<redacted 5 chars>'` for the literal
 * `'%U %G'`: the operator was asked to approve a command they could not read,
 * which is not a decision surface at all (mai probe int-2, abnormality 3). The
 * ruling is "redact only secret-looking literals", so a literal is redacted
 * only when it is one of:
 *
 *  - a known token shape -- the dictionary in `logging/redact.ts` owns that
 *    list (Player One's own `ek_`/`uat_`/`fold_`, the vendor prefixes `sk-`, `re_`,
 *    `ghp_`, `github_pat_`, `xox*`, `AKIA*`, a JWT, and the rest), so there is
 *    no second list here to drift;
 *  - a long unbroken run of token characters: 24 or more of
 *    `[A-Za-z0-9_+=-]`, no whitespace. That is what a credential without a
 *    recognised prefix looks like, and what a readable literal almost never is
 *    -- a path, a URL, a format string, a filename or a sentence carries a
 *    space, a slash or a dot, all of which keep it readable;
 *  - a literal standing where a credential stands: after `PASSWORD=`,
 *    `token:`, `--api-key`, an attached `-p`, or `Authorization: Bearer`.
 *
 * Everything else is rendered as itself, with two safeguards. The known token
 * shapes are still masked inside it, and a literal that contains further
 * quoting -- an `sh -lc "..."` wrapper, a JSON body -- is rendered by these
 * same rules one level down, so a secret nested inside a readable wrapper is
 * caught rather than published whole. Vault references are never values and
 * stay as written.
 */

import crypto from "node:crypto";
import { CREDENTIAL_ENV_NAME_BODY, isWordLikeFilePath, VAULT_REF_VALUE_RE } from "../canon/token-shapes.js";
import { isMaskedToken, redactSensitiveText } from "../logging/redact.js";

/** Characters of the sha256 kept in the rendered form. */
export const COMMAND_HASH_LENGTH = 8;

/**
 * Vault references are not secrets -- they are the thing an agent is supposed
 * to pass around instead of a secret -- and a command's useful output
 * can be one. Masking runs on the gaps between them, so a `KEY=vault:{...}`
 * assignment keeps its reference instead of being eaten by the env-assignment
 * pattern. Shape owner: `VAULT_COMMAND_REF_PATTERN` in
 * `runtime/src/vault/agent-exec-use.ts`; kept in step by the parity case in
 * `redact-command-text.test.ts` rather than imported, because this module is
 * reachable from the `infra-runtime` plugin-sdk seam and the vault module is
 * not part of that graph.
 */
const VAULT_REFERENCE_PATTERN =
  /vault:\{[^{}\r\n]{1,200}\}|vault:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gu;

/** A stable short hash of the raw command, so both sides of an approval agree. */
export function hashCommandText(command: string): string {
  return crypto.createHash("sha256").update(command).digest("hex").slice(0, COMMAND_HASH_LENGTH);
}

/**
 * Mask known secret shapes, leaving everything else readable.
 *
 * The shapes come from `runtime/src/logging/redact.ts`, the existing owner of
 * that list, so there is no second list to drift. The options are passed
 * explicitly on purpose: `logging.redactSensitive` governs log output, and an
 * operator turning log redaction off must not thereby turn transcript
 * redaction off.
 */
export function maskSecretShapes(text: string): string {
  if (!text) {
    return text;
  }
  // References are cut out and the gaps masked, rather than swapped for a
  // placeholder and put back: a placeholder is itself a value, and
  // `KEY=<placeholder>` matches the env-assignment pattern, so the mask eats the
  // placeholder and the reference cannot be restored. Proven by the #682 pins
  // before this was written the other way.
  let masked = "";
  let cursor = 0;
  VAULT_REFERENCE_PATTERN.lastIndex = 0;
  for (const match of text.matchAll(VAULT_REFERENCE_PATTERN)) {
    const start = match.index ?? 0;
    masked += redactSensitiveText(text.slice(cursor, start), { mode: "tools" });
    masked += match[0];
    cursor = start + match[0].length;
  }
  masked += redactSensitiveText(text.slice(cursor), { mode: "tools" });
  return masked;
}

/** Length at which an unbroken run of token characters is treated as a value. */
const SECRET_RUN_MIN_LENGTH = 24;

/**
 * The characters a credential is made of, and nothing else. A path, a URL, a
 * format string, a filename, a JSON body or a sentence all carry a character
 * outside this set -- a space, a slash, a dot, a brace -- which is what keeps
 * them readable on the card.
 */
const SECRET_RUN_PATTERN = /^[A-Za-z0-9_+=-]+$/u;

/**
 * Text a credential stands after: an assignment or a JSON field whose NAME says
 * the value is one (`PASSWORD=`, `"apiKey":`, `AWS_SECRET_ACCESS_KEY=`).
 * Inherits the shared assignment dictionary plus pre-existing quoted-literal suffix forms.
 */
const CREDENTIAL_ASSIGNMENT_SUFFIX = new RegExp(
  String.raw`(?:^|[\s;&|(,{[])["']?[A-Za-z0-9_.-]*(?:${CREDENTIAL_ENV_NAME_BODY}|(?:\b|_)(?:pass|auth))["']?\s*(?:=(?![=>])|:)\s*$`,
  "iu",
);

/** A flag whose NAME says the next word is a credential: `--password x`, `--api-key=x`. */
const CREDENTIAL_FLAG_SUFFIX =
  /(?:^|\s)--?(?:pw|pass|passwd|password|token|secret|api[-_]?key|apikey|key|auth|bearer|credentials?)(?:\s+|=\s*)?$/iu;

/**
 * The short form takes its value ATTACHED (`mysql -p'hunter2'`), which is what
 * separates it from `mkdir -p 'my dir'` -- where the same flag means something
 * else entirely and the literal must stay readable.
 */
const CREDENTIAL_SHORT_FLAG_SUFFIX = /(?:^|\s)-[pP]$/u;

/** `Authorization: Bearer <value>` with the value quoted on its own. */
const BEARER_SUFFIX = /\bbearer\s+$/iu;

const PWD_ASSIGNMENT_SUFFIX = /(?:^|[\s;&|(,{[])["']?[A-Za-z0-9_.-]+_pwd["']?\s*(?:=(?![=>])|:)\s*$/iu;

/** Does the text immediately before a literal say the literal is a credential? */
function looksLikeCredentialName(before: string, literalInner?: string): boolean {
  if (literalInner !== undefined) {
    if (VAULT_REF_VALUE_RE.test(literalInner)) {
      return false;
    }
    if (PWD_ASSIGNMENT_SUFFIX.test(before) && isWordLikeFilePath(literalInner)) {
      return false;
    }
  }
  return (
    CREDENTIAL_ASSIGNMENT_SUFFIX.test(before) ||
    CREDENTIAL_FLAG_SUFFIX.test(before) ||
    CREDENTIAL_SHORT_FLAG_SUFFIX.test(before) ||
    BEARER_SUFFIX.test(before)
  );
}

/**
 * Does this literal look like a credential in its own right?
 *
 * The dictionary answer is deliberately narrow: the shape must consume the
 * WHOLE literal (masking it leaves nothing but a mask). A URL carrying a token
 * in its query is changed by the dictionary too, and that literal must stay
 * readable with only the token masked -- which is what rendering it one level
 * down does.
 */
function looksLikeSecretValue(value: string): boolean {
  if (!value || /\s/u.test(value)) {
    return false;
  }
  const masked = maskSecretShapes(value);
  if (masked !== value && isMaskedToken(masked)) {
    return true;
  }
  return value.length >= SECRET_RUN_MIN_LENGTH && SECRET_RUN_PATTERN.test(value);
}

type LiteralRead = {
  /** The literal's content, without its quotes. */
  inner: string;
  /** Index just past the literal (past the closing quote when there is one). */
  nextIndex: number;
  terminated: boolean;
};

/**
 * Read one quoted literal starting at `start` (which holds the opening quote).
 *
 * Single quotes take everything literally to the next quote, as a POSIX shell
 * does. Double quotes honour backslash escapes, so `"a\"b"` is one literal.
 * An unterminated quote swallows the rest of the string: a command that omits
 * its closing quote must not thereby escape redaction. A readable literal is
 * put back without a closing quote, so `echo "it's fine"` still reads as
 * itself.
 */
function readLiteral(command: string, start: number, quote: string): LiteralRead {
  let inner = "";
  let index = start + 1;
  while (index < command.length) {
    const char = command[index];
    if (quote === '"' && char === "\\" && index + 1 < command.length) {
      inner += command.slice(index, index + 2);
      index += 2;
      continue;
    }
    if (char === quote) {
      return { inner, nextIndex: index + 1, terminated: true };
    }
    inner += char;
    index += 1;
  }
  return { inner, nextIndex: command.length, terminated: false };
}

function placeholderFor(quote: string, inner: string, terminated: boolean): string {
  const close = terminated ? quote : "";
  if (inner.length === 0) {
    return `${quote}${close}`;
  }
  return `${quote}<redacted ${inner.length} chars>${close}`;
}

/**
 * How far the nested rendering goes before it stops trusting the input. Real
 * commands nest one or two levels (`sh -lc "..."`, a JSON body inside it); a
 * command that nests eight is not a command an operator is reading, so the
 * cheap answer there is the placeholder.
 */
const MAX_LITERAL_DEPTH = 8;

function renderCommandSegment(command: string, depth: number): string {
  const parts: string[] = [];
  let plain = "";
  let sawContent = false;
  let lastNonWsEnd = 0;
  let index = 0;

  const flushPlain = (): void => {
    if (plain) {
      parts.push(maskSecretShapes(plain));
      plain = "";
    }
  };

  while (index < command.length) {
    const char = command[index];
    if (char === "\\" && index + 1 < command.length) {
      plain += command.slice(index, index + 2);
      sawContent = true;
      lastNonWsEnd = index + 2;
      index += 2;
      continue;
    }
    if (char === "'" || char === '"') {
      const literal = readLiteral(command, index, char);
      // The first token stays visible: when the program itself is quoted (a
      // path with spaces), that literal is kept, because the program is what an
      // operator needs to see and it is never the secret.
      // Slice back from the last non-whitespace character so arbitrary whitespace
      // padding cannot push a preceding flag/key/header out of the bounded window.
      const windowStart = Math.max(0, lastNonWsEnd - 256);
      const rawBefore = command.slice(windowStart, lastNonWsEnd);
      const paddedBefore =
        windowStart > 0 && /[A-Za-z0-9_.-]/u.test(command[windowStart - 1] ?? "") ? `x${rawBefore}` : rawBefore;
      const before = lastNonWsEnd < index ? `${paddedBefore} ` : paddedBefore;
      const redact =
        depth >= MAX_LITERAL_DEPTH ||
        (sawContent && (looksLikeCredentialName(before, literal.inner) || looksLikeSecretValue(literal.inner)));
      flushPlain();
      parts.push(
        redact
          ? placeholderFor(char, literal.inner, literal.terminated)
          : `${char}${renderCommandSegment(literal.inner, depth + 1)}${literal.terminated ? char : ""}`,
      );
      sawContent = true;
      lastNonWsEnd = literal.nextIndex;
      index = literal.nextIndex;
      continue;
    }
    if (!/\s/u.test(char)) {
      sawContent = true;
      lastNonWsEnd = index + 1;
    }
    plain += char;
    index += 1;
  }
  flushPlain();

  return parts.join("");
}

/** Render a command line for display, and the hash that identifies it. */
export function redactCommandText(command: string): { text: string; hash: string } {
  return { text: renderCommandSegment(command, 0), hash: hashCommandText(command) };
}

/** The rendered form that goes to a transcript, a card or a channel message. */
export function formatRedactedCommand(command: string): string {
  const { text, hash } = redactCommandText(command);
  return `${text} [#${hash}]`;
}
