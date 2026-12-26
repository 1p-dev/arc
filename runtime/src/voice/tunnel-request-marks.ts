/**
 * Requests Arc's own voice connection sends to the local `/v1/chat/completions` (`voice/tunnel.ts`), each marked with a
 * new random value that only this process holds while the request is open. The endpoint reads the mark to tell the
 * voice connection's request from any other caller's with the same token (`gateway/openai-http.ts`). Nothing a caller
 * sends can make one: a value the process did not issue, or one already ended, is no mark.
 */
import { randomUUID } from "node:crypto";
import { VOICE_TUNNEL_REQUEST_HEADER } from "../canon/wire-headers.js";

export { VOICE_TUNNEL_REQUEST_HEADER };

const open = new Set<string>();

/** A mark for one request, until `end` is called. */
export function beginVoiceTunnelRequest(): { mark: string; end: () => void } {
  const mark = randomUUID();
  open.add(mark);
  return { mark, end: () => open.delete(mark) };
}

/** Whether this header value is a mark of an open voice-connection request. */
export function isVoiceTunnelRequestMark(value: unknown): boolean {
  return typeof value === "string" && value.length > 0 && open.has(value);
}
