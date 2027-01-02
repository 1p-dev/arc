import { isCallStackFault, formatUncaughtError } from "../../../infra/errors.js";
import { FailoverError, resolveFailoverStatus } from "../../failover-error.js";
import { log } from "../logger.js";

/** What the engine itself says of a mistake in code. `fetch failed` and `terminated` are network failures. */
const ENGINE_TYPE_ERROR =
  /^Cannot (?:read|set) propert|^Cannot destructure|^Cannot convert|is not (?:a function|iterable|a constructor)\b/;

function isCodeFault(error: unknown): error is Error {
  return (
    error instanceof RangeError ||
    error instanceof ReferenceError ||
    (error instanceof TypeError && error.cause === undefined && ENGINE_TYPE_ERROR.test(error.message))
  );
}

/**
 * The failure to throw for an error of Arc's own, so that no account is rested and no other account or model is tried.
 * A full call stack is always Arc's own. Any other mistake in code is only while no request went out: later it can come
 * from reading a provider's broken answer, and then the next model may well answer. Either way its stack is logged once
 * here, since every later reader has the message alone.
 */
export function ownFaultOf(params: {
  error: unknown;
  requestSent: boolean;
  runId: string;
  provider: string;
  model: string;
}): FailoverError | undefined {
  const { error } = params;
  const callStack = isCallStackFault(error);
  if (!callStack && !isCodeFault(error)) {
    return undefined;
  }
  const own = callStack || !params.requestSent;
  const stack = error instanceof Error ? formatUncaughtError(error) : "no stack: the model library passed on the text";
  log.error(`evt=own_fault runId=${params.runId} own=${own} requestSent=${params.requestSent} stack=${stack}`);
  return own
    ? new FailoverError(error instanceof Error ? error.message : String(error), {
        reason: "own_fault",
        provider: params.provider,
        model: params.model,
        status: resolveFailoverStatus("own_fault"),
        cause: error,
      })
    : undefined;
}
