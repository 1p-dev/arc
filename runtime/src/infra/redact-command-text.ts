/**
 * Rendering a command line for a place that keeps it.
 *
 * On 2026-09-03 an agent stored two secrets by running
 * `printf '%s' '<secret>' | ... vault import ...`, and the exec approval flow
 * wrote the whole command line into three system messages. The transcript on
 * disk, the UI and the search index all kept the secrets in the clear
 * (https://github.com/agency-agent/agency-agent/issues/682).
 *
 * The rule this module implements: a durable surface never receives the raw
 * command. It receives a rendering in which every quoted literal has become a
 * placeholder of the same length, known token shapes outside quotes are masked,
 * and a short hash of the raw command is appended so the approval request, its
 * decision and its completion still name the same command.
 *
 * The raw command is unaffected: the executor runs it, and the approval match
 * (`system-run-approval-binding.ts`) compares argv, not rendered text.
 *
 * Why every literal and not only the ones that look secret: you cannot tell
 * which literal holds the secret. A length or shape exemption is a hole for the
 * next secret that does not look like one. The cost is that an operator reading
 * an approval prompt sees the program, the pipeline, the subcommands and the
 * flags, but not the literal payloads -- which is the decision surface the
 * incident says we should have had.
 */

import crypto from "node:crypto";
import { redactSensitiveText } from "../logging/redact.js";

/** Characters of the sha256 kept in the rendered form. */
export const COMMAND_HASH_LENGTH = 8;

/**
 * Vault references are not secrets -- they are the thing an agent is supposed
 * to pass around instead of a secret -- and the incident's own useful output
 * was one. Masking runs on the gaps between them, so a `KEY=vault:{...}`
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
 * its closing quote must not thereby escape redaction.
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
 * Render a command line for display, and the hash that identifies it.
 *
 * The first token stays visible: when the program itself is quoted (a path with
 * spaces), that literal is kept, because the program is what an operator needs
 * to see and it is never the secret. Everything after it is redacted.
 */
export function redactCommandText(command: string): { text: string; hash: string } {
  const hash = hashCommandText(command);
  const parts: string[] = [];
  let plain = "";
  let sawContent = false;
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
      index += 2;
      continue;
    }
    if (char === "'" || char === '"') {
      const literal = readLiteral(command, index, char);
      const isProgram = !sawContent;
      flushPlain();
      parts.push(
        isProgram
          ? `${char}${maskSecretShapes(literal.inner)}${literal.terminated ? char : ""}`
          : placeholderFor(char, literal.inner, literal.terminated),
      );
      sawContent = true;
      index = literal.nextIndex;
      continue;
    }
    if (!/\s/u.test(char)) {
      sawContent = true;
    }
    plain += char;
    index += 1;
  }
  flushPlain();

  return { text: parts.join(""), hash };
}

/** The rendered form that goes to a transcript, a card or a channel message. */
export function formatRedactedCommand(command: string): string {
  const { text, hash } = redactCommandText(command);
  return `${text} [#${hash}]`;
}
