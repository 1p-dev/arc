/**
 * One call to a process stream verb on a computer, with a drop waited out.
 *
 * A computer's own refusal (`SIDEKICK_*`) is final and comes back as it is.
 * Anything else (not connected, the connection dropped, no answer) is tried
 * again once the computer is connected again, until the reconnect window has
 * passed: the stream on the computer survives a short drop, and a resend is
 * safe because every write carries its offset.
 */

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

export type NodeProcessStreamCall = (
  command: string,
  params: Record<string, unknown>,
  timeoutMs: number,
) => Promise<NodeProcessStreamAnswer>;

const RECONNECT_POLL_MS = 500;

function payloadOf(res: Awaited<ReturnType<NodeProcessStreamInvoke>>): Record<string, unknown> {
  const raw = typeof res.payloadJSON === "string" && res.payloadJSON ? JSON.parse(res.payloadJSON) : res.payload;
  return raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
}

/** The computer said no; asking again changes nothing. */
export function isFinalStreamError(error: NodeProcessStreamError): boolean {
  return error.code.startsWith("SIDEKICK_");
}

/** A call function for one computer, bound to its reconnect window and to whether the stream has ended. */
export function nodeProcessStreamCaller(params: {
  invoke: NodeProcessStreamInvoke;
  connected: (nodeId: string) => boolean;
  nodeId: string;
  reconnectWindowMs: number;
  ended: () => boolean;
}): NodeProcessStreamCall {
  const { invoke, connected, nodeId, reconnectWindowMs, ended } = params;
  return async (command, callParams, timeoutMs) => {
    const giveUpAt = Date.now() + reconnectWindowMs;
    for (;;) {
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
