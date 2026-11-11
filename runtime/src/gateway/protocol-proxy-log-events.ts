import { getTaggedLogger } from "../logging/tagged-log.js";

/**
 * The stable `evt=` names of what the LLM endpoint decides for a caller and
 * logs at info. Log sweeps and `logs_query` match them exactly, so a name never
 * changes once shipped. A leaf module, so the inference seam and the handlers
 * can both import it.
 */
export const PROXY_LOG_EVENTS = {
  /** A streaming caller stopped reading, and the stream was cut. */
  streamStalled: "llm-endpoint-stream-stalled",
} as const;

/** How long one distinct event is held back after it was logged, so a caller cannot make the journal fill. */
const REPEAT_AFTER_MS = 10 * 60_000;

/**
 * Logs one of the events above at info, once per `sig` in ten minutes.
 *
 * These are decisions a caller can cause on every request (a client that
 * stops reading, again and again), so a line per request would be routine
 * noise at info, and a key holder could produce one at will. `sig` names what
 * makes two lines the same (here the key and the model), and every one of
 * those is a finite set, so the journal gets a bounded number of lines per
 * window however often it happens. Never put a token, an account id or
 * content in `fields`.
 */
export function logProxyEventOnce(evt: string, sig: string, fields: Record<string, string>): void {
  getTaggedLogger("llm-endpoint").infoDedup({ evt, sig, ...fields }, undefined, REPEAT_AFTER_MS);
}
