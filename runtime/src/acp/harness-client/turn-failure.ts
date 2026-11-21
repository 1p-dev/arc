/**
 * A harness failure in plain words: what a turn, an open or a control says when the adapter refused it, failed, or
 * went. Pure. Without this the real cause (`Authentication required`, npm's fetch failure, Codex's usage notice) sat
 * in a JSON-RPC frame or the stderr tail and the person read an exit code.
 */

import { redactSensitiveText } from "../../logging/redact.js";
import { describeAdapterFetchFailure } from "./adapter-source.js";
import { HarnessRequestError } from "./connection.js";

const AUTH_FAILURE_PATTERNS: RegExp[] = [
  /authentication required/i,
  /not (?:logged in|authenticated|signed in)/i,
  /(?:please |re-?)(?:log ?in|sign ?in|authenticate)\b/i,
  /invalid (?:api key|credentials?|token)/i,
  /missing (?:api key|credentials?)/i,
  /\b401\b|\bunauthorized\b/i,
  /credentials? (?:not found|missing|expired|revoked)/i,
  /auth(?:entication|orization)? (?:required|expired|failed)/i,
  /oauth (?:token|login|session) (?:expired|invalid|missing)/i,
];

const MAX_UNDERLYING_CHARS = 200;
const MAX_USAGE_NOTICE_CHARS = 400;

/** JSON-RPC "Method not found" and "Invalid params": how an adapter refuses a control it lacks or a value it does not know. */
const CONTROL_REJECTION_CODES: ReadonlySet<number> = new Set([-32601, -32602]);

function firstAuthLine(texts: readonly (string | undefined)[]): string | undefined {
  for (const text of texts) {
    for (const line of (text ?? "").split(/\r?\n/)) {
      const trimmed = line.trim();
      if (trimmed && AUTH_FAILURE_PATTERNS.some((pattern) => pattern.test(trimmed))) {
        return trimmed.slice(0, MAX_UNDERLYING_CHARS);
      }
    }
  }
  return undefined;
}

function notAuthenticated(harness: string): string {
  return `${harness} is not authenticated — run harness_setup and connect its account, then retry.`;
}

/**
 * A harness that is not signed in, said plainly with the line that showed it; undefined for any other failure. The
 * texts are the adapter's answer, never its own output (`describeHarnessFailure`).
 */
export function describeHarnessAuthFailure(params: {
  harness: string;
  texts: readonly (string | undefined)[];
}): string | undefined {
  const underlying = firstAuthLine(params.texts);
  return underlying
    ? `${notAuthenticated(params.harness)} Underlying error: ${redactSensitiveText(underlying)}`
    : undefined;
}

/** Codex's own usage notice (with its reset time), which it puts in the error's data; already meant for people. */
function codexUsageNotice(data: unknown): string | undefined {
  if (typeof data !== "object" || data === null) {
    return undefined;
  }
  const fields = data as Record<string, unknown>;
  if (fields.codexErrorInfo !== "usageLimitExceeded" || typeof fields.message !== "string") {
    return undefined;
  }
  const notice = fields.message.trim().replace(/\s+/g, " ");
  return notice && notice.length <= MAX_USAGE_NOTICE_CHARS ? notice : undefined;
}

/** Whether the adapter refused a control (set mode, set a config option) as one it lacks or a value it does not know. */
export function isHarnessControlRejection(error: unknown): boolean {
  return (
    error instanceof HarnessRequestError && error.rpcCode !== undefined && CONTROL_REJECTION_CODES.has(error.rpcCode)
  );
}

/**
 * The failure in words: a sign-in it lacks, an adapter npm could not fetch, Codex's usage notice, or the message.
 *
 * The adapter's own output (its stderr tail) is read to tell these apart and never quoted: the text goes to the
 * person, the transcript and the model, and a harness's output can hold anything it was given, which a pattern
 * cannot be trusted to mask (security review of `arc/ha-int` 60122f12a3, L13; lane E's rule for a stream's stderr).
 * It stays on the error (`HarnessRequestError.stderr`) for a person's diagnosis.
 */
export function describeHarnessFailure(params: { harness: string; command: string; error: unknown }): string {
  const error = params.error;
  const message = error instanceof Error ? error.message : String(error);
  const stderr = error instanceof HarnessRequestError ? error.stderr : undefined;
  const auth =
    describeHarnessAuthFailure({ harness: params.harness, texts: [message] }) ??
    (firstAuthLine([stderr]) ? notAuthenticated(params.harness) : undefined);
  if (auth) {
    return auth;
  }
  const fetch = [stderr, message]
    .map((text) =>
      text ? describeAdapterFetchFailure({ harness: params.harness, command: params.command, text }) : undefined,
    )
    .find(Boolean);
  if (fetch) {
    return fetch;
  }
  const usage = error instanceof HarnessRequestError ? codexUsageNotice(error.rpcData) : undefined;
  if (usage && !message.includes(usage)) {
    return `${message}: ${usage}`;
  }
  return message;
}
