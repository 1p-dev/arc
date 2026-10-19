import { withTimeout } from "../infra/timeout.js";
import { LIMITS, TransferError, safeReason } from "./contract.js";
import type { InstanceTransferPorts, TransferFetchInit } from "./ports.js";
import { readJsonBytes } from "./validation.js";

export function transferUrl(manifestUrl: string, operation: string): string {
  return new URL(operation, manifestUrl).toString();
}
export async function request(
  ports: InstanceTransferPorts,
  peerId: string,
  url: string,
  init: Omit<TransferFetchInit, "redirect">,
): Promise<Response> {
  const response = await ports.signedFetch(peerId, url, { ...init, redirect: "error" });
  // Guarded transports must reject redirects, but a port accidentally returning one cannot bypass this check.
  if (response.redirected || (response.status >= 300 && response.status < 400)) {
    await response.body?.cancel();
    throw new TransferError("invalid_offer");
  }
  return response;
}
export async function responseBytes(response: Response): Promise<Buffer> {
  if (!response.body) {
    throw new TransferError("interrupted");
  }
  return readJsonBytes(chunksOf(response.body));
}
/**
 * A response body as the async iterable readJsonBytes takes. Node's stream is
 * iterable already, but the DOM typing the plugin-sdk declaration build uses
 * does not say so; reading through the reader is true under both.
 */
async function* chunksOf(body: ReadableStream<Uint8Array>): AsyncIterable<Uint8Array> {
  const reader = body.getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) {
        return;
      }
      yield value;
    }
  } finally {
    reader.releaseLock();
  }
}
export async function responseFailure(response: Response): Promise<TransferError> {
  try {
    const bytes = await responseBytes(response);
    const value = JSON.parse(bytes.toString("utf8")) as { error?: unknown };
    return new TransferError(safeReason(value.error));
  } catch {
    return new TransferError(response.status === 429 ? "busy" : response.status >= 500 ? "unavailable" : "interrupted");
  } finally {
    await response.body?.cancel().catch(() => {});
  }
}
/** Only operation deadlines: retries and maintenance are exclusively driven by touch(). */
export const requestSignal = (signal: AbortSignal) => AbortSignal.any([signal, AbortSignal.timeout(LIMITS.requestMs)]);
/** One read within the idle deadline. An abort or the deadline during the wait reads as an interrupted transfer. */
export async function readWithDeadline(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  signal: AbortSignal,
): Promise<Awaited<ReturnType<typeof reader.read>>> {
  // An operation already aborted fails with its own reason, as before.
  signal.throwIfAborted();
  let idle: AbortSignal | undefined;
  try {
    return await withTimeout(
      (deadline) => {
        idle = deadline;
        return reader.read();
      },
      { timeoutMs: LIMITS.idleMs, signal, label: "transfer read" },
    );
  } catch (error) {
    if ((idle?.aborted && error === idle.reason) || (signal.aborted && error === signal.reason)) {
      throw new TransferError("interrupted");
    }
    throw error;
  }
}
