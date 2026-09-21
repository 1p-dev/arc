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
  return readJsonBytes(response.body);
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
export async function readWithDeadline(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  signal: AbortSignal,
): Promise<ReadableStreamReadResult<Uint8Array>> {
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(LIMITS.idleMs)]);
  deadline.throwIfAborted();
  let aborted: () => void = () => {};
  const interrupted = new Promise<never>((_resolve, reject) => {
    aborted = () => reject(new TransferError("interrupted"));
    deadline.addEventListener("abort", aborted, { once: true });
  });
  try {
    return await Promise.race([reader.read(), interrupted]);
  } finally {
    deadline.removeEventListener("abort", aborted);
  }
}
