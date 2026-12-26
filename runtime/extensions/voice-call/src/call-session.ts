import crypto from "node:crypto";

/** The key of a caller's chat, or undefined for a number with no digits (withheld or anonymous). */
export function callerSessionKey(from: string | undefined): string | undefined {
  const digits = from?.replace(/\D/g, "");
  return digits ? `voice:${digits}` : undefined;
}

/**
 * The key of the chat a call runs in. A call with no digits in its number has a chat of its own, so withheld or
 * anonymous callers never share one.
 */
export function callSessionKey(call: { from: string; callId: string }): string {
  const safeCallId = call.callId.replace(/[^a-zA-Z0-9_-]/g, "") || crypto.randomUUID();
  return callerSessionKey(call.from) ?? `voice:call:${safeCallId}`;
}
