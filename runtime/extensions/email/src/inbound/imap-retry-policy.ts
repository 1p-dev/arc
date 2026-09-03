export type ImapFailureStage = "connect" | "mailbox" | "watch";

export type ImapFailureKind =
  | "authentication"
  | "configuration"
  | "transient"
  | "unknown";

export type ImapFailureSignal =
  | "server-authentication"
  | "local-credential-configuration"
  | "mailbox-configuration"
  | "transport"
  | "throttle"
  | "server-temporary"
  | "unknown";

export type ImapFailureClassification = {
  stage: ImapFailureStage;
  kind: ImapFailureKind;
  signal: ImapFailureSignal;
  code?: string;
  serverResponseCode?: string;
  minimumDelayMs?: number;
};

export type ImapRetryPolicy = {
  transientDelaysMs: readonly number[];
  unknownDelaysMs: readonly number[];
  cooldownThresholdMs: number;
  jitterRatio: number;
  stableAfterMs: number;
  /**
   * The point below which a watch-stage close is too fast to be a session
   * ending, and is treated as a failure again.
   *
   * A connection that logged in, opened the mailbox and reached the watch
   * stage has already proved the account works, and it has already drained,
   * so mail has been ingested. When such a connection ends cleanly with
   * nothing in flight the provider closed a session, and the monitor
   * reconnects at once without touching the retry ladder (#673).
   *
   * This is deliberately NOT a threshold for "healthy". Providers decide how
   * long a session lives and they are not consistent about it: on 2026-09-03
   * imap.gmail.com closed a 30m33s session on the operator-slug account and
   * then a 91s one two minutes later, both with nothing in flight. A
   * threshold pitched at what a healthy session ought to look like sat
   * between those two and sent the second one back down the backoff ladder.
   * So the floor is pitched at the other question -- is this fast enough to
   * be a hot loop? -- which has an answer that does not depend on the
   * provider. Below it, a server that accepts the login and drops the
   * connection immediately still reaches the bounded ladder and opens the
   * circuit, rather than reconnecting for ever.
   */
  watchCycleFloorMs: number;
};

export type ImapRetryDecision =
  | {
      action: "retry";
      kind: "transient" | "unknown";
      failureCount: number;
      maxFailures: number;
      baseDelayMs: number;
      jitterMs: number;
      minimumDelayMs: number;
      delayMs: number;
      retryAt: number;
    }
  | {
      action: "fail";
      kind: ImapFailureKind;
      failureCount: number;
      maxFailures: number;
      reason: "terminal" | "exhausted";
    };

const SECOND = 1_000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;

// Stay comfortably below Node's signed 32-bit timer ceiling. Provider hints
// above this still produce a full-day cooldown instead of overflowing to an
// immediate timer and hammering the server.
export const MAX_IMAP_RETRY_DELAY_MS = 24 * HOUR;

export const DEFAULT_IMAP_RETRY_POLICY: Readonly<ImapRetryPolicy> = Object.freeze({
  transientDelaysMs: Object.freeze([
    5 * SECOND,
    30 * SECOND,
    2 * MINUTE,
    10 * MINUTE,
    30 * MINUTE,
    1 * HOUR,
    3 * HOUR,
    6 * HOUR,
    12 * HOUR,
  ]),
  unknownDelaysMs: Object.freeze([1 * MINUTE, 15 * MINUTE]),
  cooldownThresholdMs: 30 * MINUTE,
  jitterRatio: 0.1,
  stableAfterMs: 5 * MINUTE,
  watchCycleFloorMs: 15 * SECOND,
});

type ErrorLike = {
  name?: unknown;
  message?: unknown;
  code?: unknown;
  serverResponseCode?: unknown;
  responseStatus?: unknown;
  responseText?: unknown;
  response?: unknown;
  authenticationFailed?: unknown;
  throttleReset?: unknown;
  cause?: unknown;
};

const AUTHENTICATION_RESPONSE_CODES = new Set([
  "AUTHENTICATIONFAILED",
  "AUTHORIZATIONFAILED",
  "EXPIRED",
]);

const CONFIGURATION_RESPONSE_CODES = new Set([
  "NONEXISTENT",
  "NOPERM",
  "PRIVACYREQUIRED",
]);

const MAILBOX_CONFIGURATION_RESPONSE_CODES = new Set([
  "CANNOT",
  "CLIENTBUG",
  "TRYCREATE",
]);

const TRANSIENT_RESPONSE_CODES = new Set([
  "INUSE",
  "SERVERBUG",
  "TEMPFAIL",
  "TRYLATER",
  "UNAVAILABLE",
]);

const TRANSIENT_ERROR_CODES = new Set([
  "CONNECT_TIMEOUT",
  "CLOSEDAFTERCONNECT",
  "CONNECTIONCLOSED",
  "ECONNECTION",
  "ECONNREFUSED",
  "ECONNRESET",
  "EAI_AGAIN",
  "ECLOSEDAFTERCONNECT",
  "ECONNECTIONCLOSED",
  "ECONNECTIONCLOSEDAFTERCONNECT",
  "EHOSTUNREACH",
  "EIDLE",
  "ENETUNREACH",
  "ENOCONNECTION",
  "ENOTFOUND",
  "EPIPE",
  "ESOCKET",
  "ETHROTTLE",
  "ETIMEOUT",
  "ETIMEDOUT",
  "GREETING_TIMEOUT",
  "NOCONNECTION",
  "UPGRADE_TIMEOUT",
]);

const LOCAL_CREDENTIAL_ERROR_CODES = new Set([
  "EIMAPCREDENTIALS",
  "ERR_IMAP_CREDENTIALS",
  "MISSING_CREDENTIALS",
]);

const SAFE_DIAGNOSTIC_CODES = new Set([
  ...AUTHENTICATION_RESPONSE_CODES,
  ...CONFIGURATION_RESPONSE_CODES,
  ...MAILBOX_CONFIGURATION_RESPONSE_CODES,
  ...TRANSIENT_RESPONSE_CODES,
  ...TRANSIENT_ERROR_CODES,
  ...LOCAL_CREDENTIAL_ERROR_CODES,
]);

const TRANSIENT_MESSAGES = [
  /\b(?:connection|socket|network)\b[^\n]*(?:closed|lost|reset|refused|unavailable|failed)/i,
  /\b(?:econnreset|econnrefused|ehostunreach|enetunreach|epipe|etimedout|etimeout)\b/i,
  /failed to establish connection|connection not available|required time|timed?\s*out|timeout/i,
  /getaddrinfo|\bdns\b|\binactivity\b/i,
  /temporar(?:y|ily)|try again|server busy|maintenance|rate.?limit|throttl/i,
];

const DEFINITE_AUTHENTICATION_MESSAGES = [
  /\b(?:invalid|incorrect|bad)\s+(?:user(?:name)?|password|credentials?)\b/i,
  /\b(?:authentication|authorization)\s+(?:failed|failure|denied)\b/i,
  /\blogin\s+(?:failed|denied)\b|\bcredentials?\s+(?:rejected|expired)\b/i,
];

const LOCAL_CREDENTIAL_MESSAGES = [
  /failed to resolve SecretRef/i,
  /(?:imap|email)[^\n]*(?:password|credentials?)[^\n]*(?:not set|missing|empty)/i,
  /(?:password|credentials?)[^\n]*(?:not set|missing|empty)[^\n]*(?:imap|email)/i,
];

const MAILBOX_CONFIGURATION_MESSAGES = [
  /mailbox[^\n]*(?:does not exist|not found|permission denied|access denied)/i,
  /(?:permission|access) denied[^\n]*mailbox/i,
];

function text(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function normaliseCode(value: unknown): string | undefined {
  const valueText = text(value).trim();
  return valueText ? valueText.toUpperCase().replace(/[\s-]+/g, "_") : undefined;
}

/**
 * Error code fields are provider-controlled. Preserve only identifiers the
 * classifier knows; collapsing everything else prevents arbitrary provider
 * text from reaching structured diagnostics or logs.
 */
export function safeImapDiagnosticCode(value: unknown): string | undefined {
  const code = normaliseCode(value);
  if (!code) return undefined;
  return SAFE_DIAGNOSTIC_CODES.has(code) ? code : "OTHER";
}

function errorChain(error: unknown): ErrorLike[] {
  const chain: ErrorLike[] = [];
  const seen = new Set<unknown>();
  let current: unknown = error;
  while (current && typeof current === "object" && !seen.has(current) && chain.length < 5) {
    seen.add(current);
    const item = current as ErrorLike;
    chain.push(item);
    current = item.cause;
  }
  return chain;
}

function firstCode(chain: ErrorLike[], field: "code" | "serverResponseCode"): string | undefined {
  for (const item of chain) {
    const code = normaliseCode(item[field]);
    if (code) return code;
  }
  return undefined;
}

function combinedMessage(chain: ErrorLike[]): string {
  return chain
    .flatMap((item) => [text(item.message), text(item.responseText), text(item.response)])
    .filter(Boolean)
    .join("\n");
}

function matchesAny(message: string, patterns: readonly RegExp[]): boolean {
  return patterns.some((pattern) => pattern.test(message));
}

function throttleResetMs(chain: ErrorLike[]): number | undefined {
  for (const item of chain) {
    const value = item.throttleReset;
    const parsed = typeof value === "number" ? value : typeof value === "string" ? Number(value) : NaN;
    if (Number.isFinite(parsed) && parsed > 0) return Math.ceil(parsed);
  }
  return undefined;
}

/**
 * Classify one IMAP failure without trusting ImapFlow's `authenticationFailed`
 * marker by itself. ImapFlow attaches that marker to some connection-stage
 * failures, so a timeout or closed socket must remain retryable.
 */
export function classifyImapFailure(
  error: unknown,
  stage: ImapFailureStage,
): ImapFailureClassification {
  const chain = errorChain(error);
  const code = firstCode(chain, "code");
  const serverResponseCode = firstCode(chain, "serverResponseCode");
  const message = combinedMessage(chain);
  const names = chain.map((item) => normaliseCode(item.name)).filter(Boolean);
  const minimumDelayMs = throttleResetMs(chain);

  if (serverResponseCode && AUTHENTICATION_RESPONSE_CODES.has(serverResponseCode)) {
    return {
      stage,
      kind: "authentication",
      signal: "server-authentication",
      code,
      serverResponseCode,
    };
  }

  if (
    names.includes("SECRETRESOLUTIONERROR") ||
    (code !== undefined && LOCAL_CREDENTIAL_ERROR_CODES.has(code)) ||
    matchesAny(message, LOCAL_CREDENTIAL_MESSAGES)
  ) {
    return {
      stage,
      kind: "configuration",
      signal: "local-credential-configuration",
      code,
      serverResponseCode,
    };
  }

  if (
    (serverResponseCode !== undefined && CONFIGURATION_RESPONSE_CODES.has(serverResponseCode)) ||
    (stage === "mailbox" &&
      serverResponseCode !== undefined &&
      MAILBOX_CONFIGURATION_RESPONSE_CODES.has(serverResponseCode)) ||
    (stage === "mailbox" && matchesAny(message, MAILBOX_CONFIGURATION_MESSAGES))
  ) {
    return {
      stage,
      kind: "configuration",
      signal: "mailbox-configuration",
      code,
      serverResponseCode,
    };
  }

  if (minimumDelayMs !== undefined || code === "ETHROTTLE") {
    return {
      stage,
      kind: "transient",
      signal: "throttle",
      code,
      serverResponseCode,
      minimumDelayMs,
    };
  }

  if (
    (serverResponseCode !== undefined && TRANSIENT_RESPONSE_CODES.has(serverResponseCode)) ||
    chain.some((item) => normaliseCode(item.responseStatus) === "BYE")
  ) {
    return {
      stage,
      kind: "transient",
      signal: "server-temporary",
      code,
      serverResponseCode,
      minimumDelayMs,
    };
  }

  if (
    (code !== undefined && TRANSIENT_ERROR_CODES.has(code)) ||
    names.some((name) => name !== undefined && TRANSIENT_ERROR_CODES.has(name)) ||
    matchesAny(message, TRANSIENT_MESSAGES)
  ) {
    return {
      stage,
      kind: "transient",
      signal: "transport",
      code,
      serverResponseCode,
      minimumDelayMs,
    };
  }

  if (matchesAny(message, DEFINITE_AUTHENTICATION_MESSAGES)) {
    return {
      stage,
      kind: "authentication",
      signal: "server-authentication",
      code,
      serverResponseCode,
    };
  }

  return {
    stage,
    kind: "unknown",
    signal: "unknown",
    code,
    serverResponseCode,
  };
}

export function isTerminalImapFailure(classification: ImapFailureClassification): boolean {
  return classification.kind === "authentication" || classification.kind === "configuration";
}

export function decideImapRetry(input: {
  classification: ImapFailureClassification;
  failureCount: number;
  nowMs?: number;
  random?: () => number;
  policy?: Readonly<ImapRetryPolicy>;
}): ImapRetryDecision {
  const { classification, failureCount } = input;
  if (!Number.isSafeInteger(failureCount) || failureCount < 1) {
    throw new RangeError("failureCount must be a positive integer");
  }

  const policy = input.policy ?? DEFAULT_IMAP_RETRY_POLICY;
  if (isTerminalImapFailure(classification)) {
    return {
      action: "fail",
      kind: classification.kind,
      failureCount,
      maxFailures: 1,
      reason: "terminal",
    };
  }

  const kind = classification.kind as "transient" | "unknown";
  const delays = kind === "transient" ? policy.transientDelaysMs : policy.unknownDelaysMs;
  const maxFailures = delays.length + 1;

  if (failureCount > delays.length) {
    return {
      action: "fail",
      kind,
      failureCount,
      maxFailures,
      reason: "exhausted",
    };
  }

  const baseDelayMs = Math.min(
    MAX_IMAP_RETRY_DELAY_MS,
    Math.max(0, delays[failureCount - 1] ?? 0),
  );
  const sampledRandom = input.random?.() ?? Math.random();
  const randomValue = Number.isFinite(sampledRandom)
    ? Math.min(1, Math.max(0, sampledRandom))
    : 0;
  const jitterMs = Math.floor(baseDelayMs * Math.max(0, policy.jitterRatio) * randomValue);
  const minimumDelayMs = Math.min(
    MAX_IMAP_RETRY_DELAY_MS,
    Math.max(0, classification.minimumDelayMs ?? 0),
  );
  const delayMs = Math.min(
    MAX_IMAP_RETRY_DELAY_MS,
    Math.max(baseDelayMs + jitterMs, minimumDelayMs),
  );
  const nowMs = input.nowMs ?? Date.now();
  if (!Number.isFinite(nowMs) || nowMs < 0) {
    throw new RangeError("nowMs must be a non-negative finite number");
  }

  return {
    action: "retry",
    kind,
    failureCount,
    maxFailures,
    baseDelayMs,
    jitterMs,
    minimumDelayMs,
    delayMs,
    retryAt: nowMs + delayMs,
  };
}
