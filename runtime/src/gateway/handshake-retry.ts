import { isLoopbackHost } from "./net.js";

/** Maximum pre-connect retries for in-process loopback callers on a clean 1000 handshake timeout. */
export const LOOPBACK_HANDSHAKE_RETRY_MAX = 1;

/** Backoff delay before retrying a pre-connect loopback handshake timeout close. */
export const LOOPBACK_HANDSHAKE_RETRY_BACKOFF_MS = 500;

/**
 * True when the gateway closed the WebSocket with a clean 1000 "handshake timeout"
 * before `connect` was accepted. Only this close shape is eligible for a single
 * pre-connect retry because no request frame has been sent or processed yet.
 */
export function isPreConnectHandshakeTimeoutClose(code: number, reason: string): boolean {
  return code === 1000 && reason.trim().toLowerCase() === "handshake timeout";
}

/** True when a ws/wss URL targets a loopback host (127.0.0.1, ::1, localhost). */
export function isLoopbackGatewayUrl(url: string): boolean {
  try {
    return isLoopbackHost(new URL(url).hostname);
  } catch {
    return false;
  }
}
