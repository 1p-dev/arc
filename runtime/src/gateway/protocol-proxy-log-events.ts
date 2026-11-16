import { getTaggedLogger } from "../logging/tagged-log.js";

/**
 * The stable `evt=` names of what the LLM endpoint decides for a caller and
 * logs at info. Log sweeps and `logs_query` match them exactly, so a name never
 * changes once shipped. A leaf module, so the inference seam and the handlers
 * can both import it.
 */
export const PROXY_LOG_EVENTS = {
  /** A request field, tool or item was accepted and left out. */
  fieldDropped: "llm-endpoint-field-dropped",
  /** A connected sign-in could not be turned into a usable credential. */
  signInUnusable: "llm-endpoint-signin-unusable",
  /** A streaming caller stopped reading, and the stream was cut. */
  streamStalled: "llm-endpoint-stream-stalled",
} as const;

/** How long one distinct event is held back after it was logged, so a caller cannot make the journal fill. */
const REPEAT_AFTER_MS = 10 * 60_000;

/**
 * Logs one of the events above at info, once per `sig` in ten minutes.
 *
 * These are decisions a caller or a stock client causes on every request (a
 * Codex turn always carries `web_search`), so a line per request would be
 * routine noise at info, and a key holder could produce one at will. `sig`
 * names what makes two lines the same (the wire, model and names; the
 * provider and failure; the key), and every one of those is a finite set, so
 * the journal gets a bounded number of lines per window however often it
 * happens. Never put a token, an account id or content in `fields`.
 */
export function logProxyEventOnce(evt: string, sig: string, fields: Record<string, string>): void {
  getTaggedLogger("llm-endpoint").infoDedup({ evt, sig, ...fields }, undefined, REPEAT_AFTER_MS);
}
