import type { IncomingMessage, ServerResponse } from "node:http";
import { createSubsystemLogger } from "../logging/subsystem.js";
import type { ProtocolProxyModel } from "./protocol-proxy-inference.js";
import {
  isRelayedResponseHeader,
  ResponsesReplyScanner,
  summariseResponsesPrompt,
  upstreamResponsesBody,
  upstreamResponsesHeaders,
  responsesUrl,
} from "./protocol-proxy-responses-wire.js";
import {
  recordProxyCall,
  STREAM_IDLE_TIMEOUT_MS,
  STREAM_TOTAL_TIMEOUT_MS,
  type createIdleAbortScope,
  type JsonObject,
  type ProxyUsageKey,
} from "./protocol-proxy-shared.js";
import type { StreamWriter } from "./protocol-proxy-stream-writer.js";

export { forwardsResponsesUntouched } from "./protocol-proxy-responses-wire.js";

const log = createSubsystemLogger("gateway/protocol-proxy-responses-forward");

/**
 * The OpenAI Responses route for an OpenAI account's rows: forwarded, not
 * translated.
 *
 * What a Responses client such as Codex CLI sends is the wire the upstream
 * speaks, and it grows with every release: its own tool types (`custom` for the
 * patch tool, `namespace`, `tool_search`, `local_shell`, hosted tools), the
 * call and output items those produce, and reasoning items carrying encrypted
 * content that must come back for the next turn to continue. A translation
 * through the provider layer carries function tools and plain messages and
 * nothing else, so it would have to be taught each new form. This route keeps
 * no list, in the way the strict Anthropic route (`protocol-proxy-anthropic-strict.ts`)
 * keeps none: the body goes upstream as the caller wrote it with only the fields the
 * endpoint owns changed (`upstreamResponsesBody`), and the reply comes back as
 * the bytes the upstream sent, status and errors included, so a client that
 * reads the upstream's own limit or refusal wording reads it unchanged.
 *
 * One account serves a call, picked by the runtime's own order before this
 * runs, and a call is never moved to another account or another model: that is
 * the same rule as on the translating route.
 *
 * Errors the handler raises (the network failing, the caller going away, a
 * stalled reader) are the handler's own, so this throws them: it records the
 * calls it finished and leaves the rest to its caller.
 */
export async function forwardResponsesToOpenAi(params: {
  req: IncomingMessage;
  res: ServerResponse;
  body: JsonObject;
  resolved: ProtocolProxyModel;
  callingKey: ProxyUsageKey | undefined;
  abort: ReturnType<typeof createIdleAbortScope>;
  out: StreamWriter;
  startedAt: number;
}): Promise<void> {
  const { req, res, body, resolved, callingKey, abort, out } = params;
  const streaming = body.stream === true;
  if (streaming) {
    // A streaming call ends on silence: each chunk below restarts this window.
    // Steady output is bounded by the total ceiling instead.
    abort.arm(STREAM_IDLE_TIMEOUT_MS);
    abort.capTotal(STREAM_TOTAL_TIMEOUT_MS);
  }
  const upstreamBody = upstreamResponsesBody(body, resolved.model, callingKey);
  let headers: Record<string, string>;
  try {
    headers = upstreamResponsesHeaders({
      req,
      model: resolved.model,
      apiKey: resolved.apiKey, // secret-scan-ok: the row's credential going into the upstream call, never logged
      streaming,
      cacheKey: upstreamBody.cacheKey,
    });
  } catch (error) {
    log.warn(`responses forward not sent for ${resolved.id}: ${(error as Error).message}`);
    throw error;
  }
  // `redirect: "error"`: the credential goes to the one URL the row names and
  // is never re-sent wherever a reply points.
  const upstream = await fetch(responsesUrl(resolved.model), {
    method: "POST",
    headers,
    body: upstreamBody.json,
    signal: abort.signal,
    redirect: "error",
  });

  res.statusCode = upstream.status;
  for (const [name, value] of upstream.headers.entries()) {
    if (isRelayedResponseHeader(name)) {
      res.setHeader(name, value);
    }
  }
  res.flushHeaders?.();

  const isEventStream = (upstream.headers.get("content-type") ?? "").includes("text/event-stream");
  const scanner = new ResponsesReplyScanner();
  const decoder = new TextDecoder();
  let whole = "";
  if (upstream.body) {
    for await (const chunk of upstream.body as AsyncIterable<Uint8Array>) {
      out.onUpstreamEvent();
      // Forward first, always: measurement never delays or alters the reply.
      out.write(chunk);
      const text = decoder.decode(chunk, { stream: true });
      if (isEventStream) {
        scanner.sse(text);
      } else {
        whole += text;
      }
      // Between chunks, and never inside one.
      out.checkpoint();
    }
  }
  if (!isEventStream) {
    scanner.json(whole + decoder.decode());
  }
  out.end();

  recordProxyCall({
    apiKey: callingKey,
    resolved,
    usage: scanner.usage(resolved.model),
    outcome: upstream.ok && scanner.ended === "answered" ? "ok" : "error",
    streaming,
    startedAt: params.startedAt,
    prompt: summariseResponsesPrompt(body, callingKey),
  });
}
