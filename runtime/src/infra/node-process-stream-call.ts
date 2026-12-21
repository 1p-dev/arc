/**
 * One call to a process stream verb on a computer, with a drop waited out.
 *
 * A computer's own refusal (`SIDEKICK_*`) is final and comes back as it is.
 * Anything else (not connected, the connection dropped, no answer) is tried
 * again once the computer is connected again, until the reconnect window has
 * passed: the stream on the computer survives a short drop, and a resend is
 * safe because every write carries its offset.
 */

import { SIDEKICK_STREAM_LIMIT } from "./sidekick-process-stream.js";

/** `NodeRegistry.invoke`, narrowed: the same shape the CDP relay takes. */
export type NodeProcessStreamInvoke = (params: {
  nodeId: string;
  command: string;
  params: unknown;
  timeoutMs: number;
}) => Promise<{
  ok: boolean;
  payload?: unknown;
  payloadJSON?: string | null;
  error?: { code?: string; message?: string } | null;
}>;

/** A refusal or a failure, with its code: the computer's (`SIDEKICK_*`) or the gateway's. */
export class NodeProcessStreamError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly details?: unknown,
  ) {
    super(message);
  }
}

export type NodeProcessStreamAnswer =
  | { ok: true; payload: Record<string, unknown> }
  | { ok: false; error: NodeProcessStreamError };

/**
 * Whether the gateway's node command policy lets this verb reach this
 * computer: `gateway.nodes.allowCommands`, `denyCommands` and what the node
 * declared, as `node.invoke` would have applied them.
 */
export type NodeProcessStreamAllowed = (
  nodeId: string,
  command: string,
) => { ok: true } | { ok: false; reason: string; code?: typeof NODE_NOT_CONNECTED };

/** The policy said no: as final as the computer's own refusal. */
export const NODE_COMMAND_NOT_ALLOWED = "NODE_COMMAND_NOT_ALLOWED";
/**
 * The computer was not connected when the call was made, so nothing was sent; the policy was never asked. Final, as
 * the policy's refusal was before it had a code of its own: a call made while the node is away does not wait for it.
 */
export const NODE_NOT_CONNECTED = "NODE_NOT_CONNECTED";

export type NodeProcessStreamCallOptions = {
  /**
   * Whether a call made while the computer is away waits for it to come back, inside the reconnect window. Yes by
   * default, since Sidekick keeps a stream through a short drop. An open (nothing is running there yet) and a stop (it
   * must never wait on a reconnect, at a gateway's close above all) pass false, and are answered at once.
   */
  waitForComputer?: boolean;
};

export type NodeProcessStreamCall = (
  command: string,
  params: Record<string, unknown>,
  timeoutMs: number,
  options?: NodeProcessStreamCallOptions,
) => Promise<NodeProcessStreamAnswer>;

const RECONNECT_POLL_MS = 500;

function payloadOf(res: Awaited<ReturnType<NodeProcessStreamInvoke>>): Record<string, unknown> {
  const raw = typeof res.payloadJSON === "string" && res.payloadJSON ? JSON.parse(res.payloadJSON) : res.payload;
  return raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
}

/** The computer, or the gateway's policy, said no; asking again changes nothing. */
export function isFinalStreamError(error: NodeProcessStreamError): boolean {
  return (
    error.code.startsWith("SIDEKICK_") || error.code === NODE_COMMAND_NOT_ALLOWED || error.code === NODE_NOT_CONNECTED
  );
}

/**
 * Whether `error` (or any error in its `.cause` chain) is Sidekick's per-connection stream-cap refusal
 * (`SIDEKICK_STREAM_LIMIT`), matched strictly by code.
 */
export function isSidekickStreamLimitError(error: unknown): boolean {
  let current: unknown = error;
  for (let depth = 0; depth < 8 && current !== undefined && current !== null; depth += 1) {
    if (current instanceof NodeProcessStreamError && current.code === SIDEKICK_STREAM_LIMIT) {
      return true;
    }
    if (
      typeof current === "object" &&
      "code" in current &&
      (current as { code?: unknown }).code === SIDEKICK_STREAM_LIMIT
    ) {
      return true;
    }
    current = typeof current === "object" && "cause" in current ? (current as { cause?: unknown }).cause : undefined;
  }
  return false;
}

/** A call function for one computer, bound to its reconnect window and to whether the stream has ended. */
export function nodeProcessStreamCaller(params: {
  invoke: NodeProcessStreamInvoke;
  connected: (nodeId: string) => boolean;
  allowed?: NodeProcessStreamAllowed;
  nodeId: string;
  reconnectWindowMs: number;
  ended: () => boolean;
}): NodeProcessStreamCall {
  const { invoke, connected, allowed, nodeId, reconnectWindowMs, ended } = params;
  return async (command, callParams, timeoutMs, options) => {
    const giveUpAt = Date.now() + reconnectWindowMs;
    // A call made once the stream has ended (the kill `finish` sends) still
    // goes; one whose stream ends while it is under way never reaches the
    // computer after that, or a write held by a drop would land in a process
    // the user stopped, and renew its lease.
    const endedBefore = ended();
    const endedSince = () => !endedBefore && ended();
    const stoppedMeanwhile = (): NodeProcessStreamAnswer => ({
      ok: false,
      error: new NodeProcessStreamError("UNAVAILABLE", "the stream ended before the call was sent"),
    });
    if (options?.waitForComputer !== false && !connected(nodeId)) {
      // A short drop: Sidekick keeps the stream for its lease, so wait for the
      // computer as a call that lost its answer does, within the same window,
      // rather than let the policy's "not connected" end the stream. A stream
      // that ends meanwhile (a stop, a session's abort) stops the wait.
      while (!connected(nodeId) && Date.now() < giveUpAt && !endedSince()) {
        await new Promise((resolve) => setTimeout(resolve, RECONNECT_POLL_MS));
      }
      if (endedSince()) {
        return stoppedMeanwhile();
      }
      if (!connected(nodeId)) {
        return {
          ok: false,
          error: new NodeProcessStreamError("UNAVAILABLE", "the computer did not come back in time"),
        };
      }
    }
    // The policy is read on every call, so an operator's deny takes effect
    // on a stream already open.
    const verdict = allowed?.(nodeId, command);
    if (verdict && !verdict.ok) {
      return {
        ok: false,
        error:
          verdict.code === NODE_NOT_CONNECTED
            ? new NodeProcessStreamError(NODE_NOT_CONNECTED, `the computer is not connected: ${verdict.reason}`)
            : new NodeProcessStreamError(NODE_COMMAND_NOT_ALLOWED, `node command not allowed: ${verdict.reason}`),
      };
    }
    for (;;) {
      if (endedSince()) {
        return stoppedMeanwhile();
      }
      let error: NodeProcessStreamError;
      try {
        const res = await invoke({ nodeId, command, params: callParams, timeoutMs });
        const payload = payloadOf(res);
        if (res.ok) {
          return { ok: true, payload };
        }
        const inner = (payload.error ?? {}) as { code?: string; message?: string; details?: unknown };
        error = new NodeProcessStreamError(
          res.error?.code ?? inner.code ?? "UNAVAILABLE",
          res.error?.message ?? inner.message ?? "the computer did not answer",
          inner.details,
        );
      } catch (err) {
        error = new NodeProcessStreamError("UNAVAILABLE", err instanceof Error ? err.message : String(err));
      }
      if (isFinalStreamError(error) || ended() || Date.now() >= giveUpAt) {
        return { ok: false, error };
      }
      do {
        await new Promise((resolve) => setTimeout(resolve, RECONNECT_POLL_MS));
      } while (!connected(nodeId) && Date.now() < giveUpAt && !ended());
    }
  };
}
