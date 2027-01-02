import { redactSensitiveText } from "../logging/redact.js";

export function extractErrorCode(err: unknown): string | undefined {
  if (!err || typeof err !== "object") {
    return undefined;
  }
  const code = (err as { code?: unknown }).code;
  if (typeof code === "string") {
    return code;
  }
  if (typeof code === "number") {
    return String(code);
  }
  return undefined;
}

/**
 * The code an error stamps on itself to say "this instance's configuration or
 * local environment is wrong", as opposed to "a remote service answered
 * badly". Owned here, beside {@link extractErrorCode}, because several readers
 * need the same literal: the uncaught-error formatter below, the
 * unhandled-rejection triage, and the model-fallback classifier.
 */
export const LOCAL_CONFIG_ERROR_CODE = "INVALID_CONFIG";

/**
 * Does this error POSITIVELY assert that it is a local configuration or
 * environment fault?
 *
 * The test is the code the thrower stamped on itself, never the absence of a
 * match against something else. That distinction is the whole point: an error
 * we merely fail to recognise may still be a provider's, and a provider error
 * must keep walking the model chain. Only an error that names itself a config
 * fault may cut the walk short (#715).
 *
 * Walks the `cause` chain, because a config fault raised deep in a call stack
 * is routinely re-thrown inside a wrapper that carries no code of its own.
 */
export function isLocalConfigError(err: unknown): boolean {
  return collectErrorGraphCandidates(err, (current) => [current.cause]).some(
    (candidate) => extractErrorCode(candidate) === LOCAL_CONFIG_ERROR_CODE,
  );
}

const CALL_STACK_TEXT = /^(?:RangeError: )?Maximum call stack size exceeded$/;

/** Did Arc run out of call stack? By the engine's exact text, thrown or passed on as text alone. */
export function isCallStackFault(err: unknown): boolean {
  const text = err instanceof Error ? err.message : err;
  return typeof text === "string" && CALL_STACK_TEXT.test(text.trim());
}

export function readErrorName(err: unknown): string {
  if (!err || typeof err !== "object") {
    return "";
  }
  const name = (err as { name?: unknown }).name;
  return typeof name === "string" ? name : "";
}

export function collectErrorGraphCandidates(
  err: unknown,
  resolveNested?: (current: Record<string, unknown>) => Iterable<unknown>,
): unknown[] {
  const queue: unknown[] = [err];
  const seen = new Set<unknown>();
  const candidates: unknown[] = [];

  while (queue.length > 0) {
    const current = queue.shift();
    if (current == null || seen.has(current)) {
      continue;
    }
    seen.add(current);
    candidates.push(current);

    if (!current || typeof current !== "object" || !resolveNested) {
      continue;
    }
    for (const nested of resolveNested(current as Record<string, unknown>)) {
      if (nested != null && !seen.has(nested)) {
        queue.push(nested);
      }
    }
  }

  return candidates;
}

/**
 * Type guard for NodeJS.ErrnoException (any error with a `code` property).
 */
export function isErrno(err: unknown): err is NodeJS.ErrnoException {
  return Boolean(err && typeof err === "object" && "code" in err);
}

/**
 * Check if an error has a specific errno code.
 */
export function hasErrnoCode(err: unknown, code: string): boolean {
  return isErrno(err) && err.code === code;
}

export function formatErrorMessage(err: unknown): string {
  let formatted: string;
  if (err instanceof Error) {
    formatted = err.message || err.name || "Error";
  } else if (typeof err === "string") {
    formatted = err;
  } else if (typeof err === "number" || typeof err === "boolean" || typeof err === "bigint") {
    formatted = String(err);
  } else {
    try {
      formatted = JSON.stringify(err);
    } catch {
      formatted = Object.prototype.toString.call(err);
    }
  }
  // Security: best-effort token redaction before returning/logging.
  return redactSensitiveText(formatted);
}

export function formatUncaughtError(err: unknown): string {
  if (extractErrorCode(err) === LOCAL_CONFIG_ERROR_CODE) {
    return formatErrorMessage(err);
  }
  if (err instanceof Error) {
    const stack = err.stack ?? err.message ?? err.name;
    return redactSensitiveText(stack);
  }
  return formatErrorMessage(err);
}
