import type { IncomingMessage } from "node:http";
import type { PlayerOneConfig } from "../config/config.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import type { ProviderResponsesForward } from "../plugins/types.js";
import { providerReadsLimit } from "./harness-pool/limit-signal.js";
import { routerUnreachableRefusal } from "./harness-pool/router-connection-health.js";
import type { AttemptOutcome } from "./protocol-proxy-account-attempts.js";
import type { ProtocolProxyModel } from "./protocol-proxy-inference.js";
import { readResponsesLead, type ResponsesLead } from "./protocol-proxy-responses-lead.js";
import { upstreamResponsesHeaders } from "./protocol-proxy-responses-wire.js";
import { virtualTransportNetworkRefusal } from "./protocol-proxy-virtual-transport.js";

const log = createSubsystemLogger("gateway/protocol-proxy-responses-forward");

/** The most of an upstream refusal that is read to classify and clean it: a refusal is a small JSON document. */
const MAX_REFUSAL_BYTES = 64 * 1024;

/** A call an account served: the upstream's reply, and for an event stream the opening read before any of it was relayed. */
export type ResponsesServed = { upstream: Response; lead?: ResponsesLead };

/**
 * One account's attempt at a forwarded Responses call (`protocol-proxy-responses-forward.ts`): sent, and classified
 * before a byte of it reaches the caller. An error reply is a refusal. A stream whose first event after its lifecycle
 * events is a failure the provider reads as a limit (`providerReadsLimit`, `harness-pool/limit-signal.ts`) is a
 * refusal too, as a 429, so the walk can try the next account; any other failure is the reply, and is relayed as the
 * upstream sent it.
 *
 * What goes wrong before the reply starts (the network, a credential the provider's hook refuses) is thrown.
 */
export async function sendResponsesAttempt(params: {
  req: IncomingMessage;
  url: string;
  body: { json: string; cacheKey: string | undefined; streaming: boolean };
  resolved: ProtocolProxyModel;
  forward: ProviderResponsesForward;
  /** The account's credential for this attempt. */
  apiKey: string;
  signal: AbortSignal;
  cfg?: PlayerOneConfig;
  /** The upstream provider family whose `readAccountLimit` hook reads refusals (upstream family for router accounts). */
  limitProvider?: string;
  /** True when this attempt targets a router-derived account so pre-response transport failures fail over cleanly. */
  isRouterAttempt?: boolean;
  /** True when this attempt targets a `profile.via` virtual account so pre-response failures classify via the adapter. */
  isVirtualAttempt?: boolean;
  /** Pre-built upstream headers for a `profile.via` virtual account (bypasses direct OAuth hooks like `deriveCodexAccountId`). */
  virtualHeaders?: Record<string, string>;
  /** The upstream sent something: it is alive. */
  onChunk: () => void;
}): Promise<AttemptOutcome<ResponsesServed>> {
  const { resolved, body } = params;
  let headers: Record<string, string>;
  if (params.virtualHeaders) {
    headers = params.virtualHeaders;
  } else {
    try {
      headers = upstreamResponsesHeaders({
        req: params.req,
        model: resolved.model,
        apiKey: params.apiKey, // secret-scan-ok: the account's credential going into the upstream call, never logged
        streaming: body.streaming,
        cacheKey: body.cacheKey,
        forward: params.forward,
      });
    } catch (error) {
      log.warn(`responses forward not sent for ${resolved.id}: ${(error as Error).message}`);
      throw error;
    }
  }
  let upstream: Response;
  try {
    upstream = await fetch(params.url, {
      method: "POST",
      headers,
      body: body.json,
      signal: params.signal,
      redirect: "error",
    });
  } catch (error) {
    if (params.isVirtualAttempt && !params.signal.aborted) {
      return { refusal: virtualTransportNetworkRefusal(error) };
    }
    if (params.isRouterAttempt && !params.signal.aborted) {
      return { refusal: routerUnreachableRefusal() };
    }
    throw error;
  }
  if (!upstream.ok) {
    return { refusal: { status: upstream.status, headers: upstream.headers, body: await readCapped(upstream) } };
  }
  if (!upstream.body || !repliesAsEventStream(upstream.headers.get("content-type"), body.streaming)) {
    return { served: { upstream } };
  }
  const lead = await readResponsesLead(upstream.body, params.onChunk);
  if (lead.failure) {
    // Read as the refusal it would be: a 429 carrying the failure's error. Only the provider's own word makes it one.
    const refusal = { status: 429, headers: upstream.headers, body: JSON.stringify({ error: lead.failure }) };
    if (
      providerReadsLimit({
        provider: params.limitProvider ?? resolved.model.provider,
        refusal,
        cfg: params.cfg,
        now: Date.now(),
      })
    ) {
      // Nothing of this stream reaches the caller: it is closed, and the call is a refusal like any other.
      try {
        await lead.rest.return?.();
      } catch {
        // A stream that will not close cleanly is dropped all the same; the refusal stands.
      }
      return { refusal };
    }
  }
  return { served: { upstream, lead } };
}

/**
 * Whether a successful reply is an SSE stream: what the upstream's content type
 * names, and when it names none, what the call asked for (`streaming`, read from
 * the body that went upstream). An upstream may stream without naming a type, and
 * read as one JSON document such a stream has no usage and no end, so an answered
 * call would be logged as failed with no tokens and its session never pinned to
 * the account. A type that is named is believed, whatever was asked for.
 */
function repliesAsEventStream(contentType: string | null, streaming: boolean): boolean {
  return contentType ? contentType.toLowerCase().includes("text/event-stream") : streaming;
}

/** A refusal's text, up to the cap; one cut at the cap is not a JSON document, and is answered generically. */
async function readCapped(upstream: Response): Promise<string> {
  const decoder = new TextDecoder();
  let text = "";
  let bytes = 0;
  if (upstream.body) {
    for await (const chunk of upstream.body) {
      bytes += chunk.length;
      if (bytes > MAX_REFUSAL_BYTES) {
        break;
      }
      text += decoder.decode(chunk, { stream: true });
    }
  }
  return text + decoder.decode();
}
