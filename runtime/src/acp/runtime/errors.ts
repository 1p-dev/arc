export const ACP_ERROR_CODES = [
  "ACP_BACKEND_MISSING",
  "ACP_BACKEND_UNAVAILABLE",
  "ACP_BACKEND_UNSUPPORTED_CONTROL",
  "ACP_DISPATCH_DISABLED",
  "ACP_INVALID_RUNTIME_OPTION",
  "ACP_SESSION_INIT_FAILED",
  "ACP_TURN_FAILED",
] as const;

export type AcpRuntimeErrorCode = (typeof ACP_ERROR_CODES)[number];

export class AcpRuntimeError extends Error {
  readonly code: AcpRuntimeErrorCode;
  override readonly cause?: unknown;
  /** A coding harness's mid-turn end, in the harness client's own words (`AcpRuntimeEvent` error `endReason`). */
  readonly endReason?: string;
  /** A refusal the person can lift by another pick: the session's process ends, and its conversation is kept to resume. */
  readonly keepsSession?: true;
  /** The account limit that caused it and its reset, in words that name no computer or home. */
  readonly limitText?: string;
  /** A refusal Arc understands: its message says why and what to do, so a person reads it alone, without the code. */
  readonly knownRefusal?: true;
  /** Why no model could answer, as a failover code a durable queue waiter can act on (`outage-retry.ts`). */
  readonly failoverReason?: string;

  constructor(
    code: AcpRuntimeErrorCode,
    message: string,
    options?: {
      cause?: unknown;
      endReason?: string;
      keepsSession?: true;
      limitText?: string;
      knownRefusal?: true;
      failoverReason?: string;
    },
  ) {
    super(message);
    this.name = "AcpRuntimeError";
    this.code = code;
    this.cause = options?.cause;
    if (options?.endReason !== undefined) {
      this.endReason = options.endReason;
    }
    if (options?.keepsSession) {
      this.keepsSession = true;
    }
    if (options?.limitText !== undefined) {
      this.limitText = options.limitText;
    }
    if (options?.knownRefusal) {
      this.knownRefusal = true;
    }
    if (options?.failoverReason) {
      this.failoverReason = options.failoverReason;
    }
  }
}

export function isAcpRuntimeError(value: unknown): value is AcpRuntimeError {
  return value instanceof AcpRuntimeError;
}

export function toAcpRuntimeError(params: {
  error: unknown;
  fallbackCode: AcpRuntimeErrorCode;
  fallbackMessage: string;
}): AcpRuntimeError {
  if (params.error instanceof AcpRuntimeError) {
    return params.error;
  }
  if (params.error instanceof Error) {
    return new AcpRuntimeError(params.fallbackCode, params.error.message, {
      cause: params.error,
    });
  }
  return new AcpRuntimeError(params.fallbackCode, params.fallbackMessage, {
    cause: params.error,
  });
}

export async function withAcpRuntimeErrorBoundary<T>(params: {
  run: () => Promise<T>;
  fallbackCode: AcpRuntimeErrorCode;
  fallbackMessage: string;
}): Promise<T> {
  try {
    return await params.run();
  } catch (error) {
    throw toAcpRuntimeError({
      error,
      fallbackCode: params.fallbackCode,
      fallbackMessage: params.fallbackMessage,
    });
  }
}
