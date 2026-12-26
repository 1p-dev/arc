/**
 * A harness failure in plain words: what a turn, an open or a control says when the adapter refused it, failed, or
 * went. Pure. Without this the real cause (`Authentication required`, npm's fetch failure, Codex's usage notice) sat
 * in a JSON-RPC frame or the stderr tail and the person read an exit code.
 */

import { harnessDefinitionOf } from "../../canon/harnesses/index.js";
import { providerOfModelRef } from "../../canon/player-one-voice.js";
import { redactSensitiveText } from "../../logging/redact.js";
import { harnessSessionGoesThroughEndpoint, heldHarnessSessionKey } from "../../seat-keys/harness-session-registry.js";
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

/**
 * The auth lines that are an upstream refusing a credential (an HTTP 401, a key or token it calls invalid), as opposed to
 * the adapter saying it has no sign-in of its own (`Authentication required`, `not logged in`).
 */
const UPSTREAM_REFUSAL_PATTERNS: RegExp[] = [/\b401\b|\bunauthorized\b/i, /invalid (?:api key|credentials?|token)/i];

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

/**
 * A session Arc's endpoint routes to a provider account: its harness signs in to Arc with the session's key, and the
 * model calls go on under the account the endpoint picked. `name` is the model it was given (`provider/model`), when
 * known.
 */
export type HarnessFailureEndpoint = { name?: string };

/**
 * The endpoint route of `sessionKey` for a failure's words, or undefined for a session on its harness's own login.
 * Read from the endpoint key registry: the manager's route for the session, or the key it holds now.
 */
export function harnessFailureEndpoint(sessionKey: string): HarnessFailureEndpoint | undefined {
  const held = heldHarnessSessionKey(sessionKey);
  if (!held && !harnessSessionGoesThroughEndpoint(sessionKey)) {
    return undefined;
  }
  const models = held?.access?.models;
  const main = models?.main?.trim();
  const provider = models?.provider?.trim();
  const name = main
    ? provider && providerOfModelRef(main) !== provider
      ? `${provider}/${main}`
      : main
    : provider || undefined;
  return name ? { name } : {};
}

function isUpstreamRefusal(line: string): boolean {
  return UPSTREAM_REFUSAL_PATTERNS.some((pattern) => pattern.test(line));
}

function notAuthenticated(harness: string, endpoint: HarnessFailureEndpoint | undefined): string {
  if (endpoint) {
    // harness_setup readies the harness's own sign-in, which a routed session does not use: the refusal is the
    // provider's, of the account Arc's endpoint sent the call under.
    const route = endpoint.name ? `Arc's endpoint (${endpoint.name})` : "Arc's endpoint";
    return (
      `${harness} reaches its model through ${route}, and the provider refused the credential of the account the ` +
      `endpoint used. Check that account's key or sign-in in Arc's providers, then retry.`
    );
  }
  return `${harness} is not authenticated — run harness_setup and connect its account, then retry.`;
}

/**
 * A harness that is not signed in, or whose endpoint's account was refused, said plainly with the line that showed it;
 * undefined for any other failure. The texts are the adapter's answer, never its own output (`describeHarnessFailure`).
 */
export function describeHarnessAuthFailure(params: {
  harness: string;
  texts: readonly (string | undefined)[];
  /** The session's endpoint route (`harnessFailureEndpoint`); absent for a harness on its own login. */
  endpoint?: HarnessFailureEndpoint;
}): string | undefined {
  const underlying = firstAuthLine(params.texts);
  if (!underlying) {
    return undefined;
  }
  // Only an upstream's refusal is the endpoint account's: an adapter with no sign-in keeps the harness_setup words.
  const endpoint = isUpstreamRefusal(underlying) ? params.endpoint : undefined;
  return `${notAuthenticated(params.harness, endpoint)} Underlying error: ${redactSensitiveText(underlying)}`;
}

/** The words for a sign-in failure only the adapter's own output showed, which is read and never quoted. */
function authFromOutput(
  harness: string,
  stderr: string | undefined,
  endpoint: HarnessFailureEndpoint | undefined,
): string | undefined {
  const line = firstAuthLine([stderr]);
  return line ? notAuthenticated(harness, isUpstreamRefusal(line) ? endpoint : undefined) : undefined;
}

/** The usage notice a failed request carries in its own words, reset time included; none for any other failure. */
export function harnessUsageNoticeOf(error: unknown): string | undefined {
  return error instanceof HarnessRequestError ? codexUsageNotice(error.rpcData) : undefined;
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

/** The status and code of a provider's error that is about its server, not about the request: a 404 or any 5xx. */
const PROVIDER_SERVER_ERROR = /\b([A-Z][A-Z0-9_]*)\s+\(code\s+(404|5\d{2})\):/u;

/**
 * A provider's server error that ended a turn, from an adapter that reports those as a line of its own
 * (`acp.terminalErrorChunks`): these usually pass, and the session keeps its conversation, so the next step is a
 * message. Undefined for any other harness, line or code.
 */
function describeProviderServerError(harness: string, message: string): string | undefined {
  const definition = harnessDefinitionOf(harness);
  const line = message.trim();
  if (!definition?.acp.terminalErrorChunks?.patterns.some((pattern) => pattern.test(line))) {
    return undefined;
  }
  const [, status, code] = PROVIDER_SERVER_ERROR.exec(line) ?? [];
  if (!status || !code) {
    return undefined;
  }
  return (
    `${definition.displayName}'s provider answered with a server error (${status}, code ${code}), which usually passes, ` +
    `and the turn ended there. The conversation is kept: send a message to resume it. If it keeps coming back, choose ` +
    `another model. Underlying error: ${redactSensitiveText(line.slice(0, MAX_UNDERLYING_CHARS))}`
  );
}

/** Whether the adapter refused a control (set mode, set a config option) as one it lacks or a value it does not know. */
export function isHarnessControlRejection(error: unknown): boolean {
  return (
    error instanceof HarnessRequestError && error.rpcCode !== undefined && CONTROL_REJECTION_CODES.has(error.rpcCode)
  );
}

/**
 * The failure in words: a sign-in it lacks, a provider's server error, an adapter npm could not fetch, Codex's usage
 * notice, or the message.
 *
 * The adapter's own output (its stderr tail) is read to tell these apart and never quoted: the text goes to the
 * person, the transcript and the model, and a harness's output can hold anything it was given, which a pattern
 * cannot be trusted to mask (security review of `arc/ha-int` 60122f12a3, L13; lane E's rule for a stream's stderr).
 * It stays on the error (`HarnessRequestError.stderr`) for a person's diagnosis.
 */
export function describeHarnessFailure(params: {
  harness: string;
  command: string;
  error: unknown;
  /** The session's endpoint route (`harnessFailureEndpoint`); absent for a harness on its own login. */
  endpoint?: HarnessFailureEndpoint;
}): string {
  const error = params.error;
  const message = error instanceof Error ? error.message : String(error);
  const stderr = error instanceof HarnessRequestError ? error.stderr : undefined;
  const auth =
    describeHarnessAuthFailure({ harness: params.harness, texts: [message], endpoint: params.endpoint }) ??
    authFromOutput(params.harness, stderr, params.endpoint);
  if (auth) {
    return auth;
  }
  const serverError = describeProviderServerError(params.harness, message);
  if (serverError) {
    return serverError;
  }
  const fetch = [stderr, message]
    .map((text) =>
      text ? describeAdapterFetchFailure({ harness: params.harness, command: params.command, text }) : undefined,
    )
    .find(Boolean);
  if (fetch) {
    return fetch;
  }
  const usage = harnessUsageNoticeOf(error);
  if (usage && !message.includes(usage)) {
    return `${message}: ${usage}`;
  }
  return message;
}
