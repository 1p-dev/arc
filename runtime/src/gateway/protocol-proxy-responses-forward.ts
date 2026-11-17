import type { IncomingMessage, ServerResponse } from "node:http";
import { PROXY_UNSUPPORTED_HEADER } from "../canon/wire-headers.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import type { ProviderResponsesForward } from "../plugins/types.js";
import type { ProtocolProxyModel } from "./protocol-proxy-inference.js";
import {
  isRelayedResponseHeader,
  refusalForCaller,
  ResponsesReplyScanner,
  scopedResponsesSession,
  upstreamResponsesBody,
  upstreamResponsesHeaders,
} from "./protocol-proxy-responses-wire.js";
import { pinKey, pinProfile } from "./protocol-proxy-session-pin.js";
import {
  recordProxyCall,
  STREAM_IDLE_TIMEOUT_MS,
  STREAM_TOTAL_TIMEOUT_MS,
  type createIdleAbortScope,
  type JsonObject,
  type ProxyUsageKey,
} from "./protocol-proxy-shared.js";
import { StreamStalledError, type StreamWriter } from "./protocol-proxy-stream-writer.js";
import type { PromptSummary } from "./usage-db/prompt-summary.js";

const log = createSubsystemLogger("gateway/protocol-proxy-responses-forward");

/** The most of an upstream refusal that is read to clean it: a refusal is a small JSON document. */
const MAX_REFUSAL_BYTES = 64 * 1024;

/**
 * The OpenAI Responses route for a provider whose upstream speaks that wire
 * itself: forwarded, not translated. Which providers, and everything about
 * their upstream that is theirs, comes from the provider's own hook
 * (`ProviderResponsesForward`, plugins/types.ts); this file knows no provider.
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
 * the bytes the upstream sent, so a client that reads the upstream's own limit
 * or refusal wording reads it unchanged (`refusalForCaller` is the two things
 * it never sends on).
 *
 * One account serves a call, picked by the runtime's own order before this
 * runs and kept for the session while it is healthy (the account pin), and a
 * call is never moved to another account or another model: the same rule as on
 * the translating route.
 *
 * What goes wrong before the reply starts (the network, the sign-in) is thrown
 * to the handler, which answers 502 and records the call. After it starts, a
 * broken reply is the upstream's to have broken: the connection is dropped,
 * which a Codex client reads as a stream that ended early and retries, and
 * nothing of ours is written into the middle of the upstream's frames.
 */
export async function forwardResponsesToOpenAi(params: {
  req: IncomingMessage;
  res: ServerResponse;
  body: JsonObject;
  resolved: ProtocolProxyModel;
  /** The provider's hook that claimed this request. */
  forward: ProviderResponsesForward;
  callingKey: ProxyUsageKey | undefined;
  abort: ReturnType<typeof createIdleAbortScope>;
  out: StreamWriter;
  startedAt: number;
  prompt: PromptSummary;
  /** Told once the call is in the call log, so the handler does not record it a second time. */
  onRecorded: () => void;
}): Promise<void> {
  const { req, res, body, resolved, forward, callingKey, abort, out } = params;
  const upstreamBody = upstreamResponsesBody(body, resolved.model, callingKey, forward);
  const streaming = upstreamBody.streaming;
  if (streaming) {
    // A streaming call ends on silence: each chunk below restarts this window.
    // Steady output is bounded by the total ceiling instead.
    abort.arm(STREAM_IDLE_TIMEOUT_MS);
    abort.capTotal(STREAM_TOTAL_TIMEOUT_MS);
  }
  let headers: Record<string, string>;
  try {
    headers = upstreamResponsesHeaders({
      req,
      model: resolved.model,
      apiKey: resolved.apiKey, // secret-scan-ok: the row's credential going into the upstream call, never logged
      streaming,
      cacheKey: upstreamBody.cacheKey,
      forward,
    });
  } catch (error) {
    log.warn(`responses forward not sent for ${resolved.id}: ${(error as Error).message}`);
    throw error;
  }
  // The credential goes to the row's own origin and nowhere else, whatever a
  // provider's hook says, and `redirect: "error"` keeps it from being re-sent
  // wherever a reply points.
  const url = forward.upstreamUrl(resolved.model);
  if (new URL(url).origin !== new URL(resolved.model.baseUrl).origin) {
    log.warn(`responses forward not sent for ${resolved.id}: the upstream URL leaves the row's origin`);
    throw new Error("the upstream URL leaves the row's origin");
  }
  const upstream = await fetch(url, {
    method: "POST",
    headers,
    body: upstreamBody.json,
    signal: abort.signal,
    redirect: "error",
  });

  const scanner = new ResponsesReplyScanner();
  const record = (outcome: "ok" | "error" | "aborted") => {
    recordProxyCall({
      apiKey: callingKey,
      resolved,
      usage: scanner.usage(resolved.model),
      outcome,
      streaming,
      startedAt: params.startedAt,
      prompt: params.prompt,
    });
    params.onRecorded();
    if (outcome === "ok") {
      pinProfile(pinKey(resolved.model.provider, scopedResponsesSession(body, callingKey)), resolved.profileId);
    }
  };

  if (!upstream.ok) {
    await relayRefusal({ upstream, res, out, resolved, forward });
    record("error");
    return;
  }

  res.statusCode = upstream.status;
  for (const [name, value] of upstream.headers.entries()) {
    if (isRelayedResponseHeader(name, forward)) {
      res.setHeader(name, value);
    }
  }
  if (upstreamBody.dropped.length > 0) {
    res.setHeader(PROXY_UNSUPPORTED_HEADER, upstreamBody.dropped.join(","));
  }
  const contentType = upstream.headers.get("content-type");
  const isEventStream = repliesAsEventStream(contentType, streaming);
  if (isEventStream) {
    res.setHeader("Cache-Control", "no-cache");
    // Named for the caller: a client or proxy that decides by the type, as this route does, reads the stream it is.
    if (!contentType) {
      res.setHeader("content-type", "text/event-stream");
    }
  }
  res.flushHeaders?.();

  const decoder = new TextDecoder();
  let whole = "";
  try {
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
  } catch (error) {
    // A reply the model completed is `ok` whatever happens to its delivery: the
    // provider answered and billed (Codex closes the connection the moment it
    // has `response.completed`, and that close can land before the upstream's
    // own end).
    if (scanner.ended === "answered") {
      record("ok");
      if (!res.destroyed) {
        out.end();
      }
      return;
    }
    record(abort.signal.aborted || error instanceof StreamStalledError ? "aborted" : "error");
    if (error instanceof StreamStalledError) {
      throw error;
    }
    res.destroy();
    return;
  }
  if (!isEventStream) {
    scanner.json(whole + decoder.decode());
  }
  out.end();
  record(scanner.ended === "answered" ? "ok" : "error");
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

/** The upstream's refusal, cleaned for the caller (`refusalForCaller`) and sent whole. */
async function relayRefusal(params: {
  upstream: Response;
  res: ServerResponse;
  out: StreamWriter;
  resolved: ProtocolProxyModel;
  forward: ProviderResponsesForward;
}): Promise<void> {
  const { upstream, res, out, resolved, forward } = params;
  const decoder = new TextDecoder();
  let text = "";
  let bytes = 0;
  if (upstream.body) {
    for await (const chunk of upstream.body as AsyncIterable<Uint8Array>) {
      bytes += chunk.length;
      if (bytes > MAX_REFUSAL_BYTES) {
        break;
      }
      text += decoder.decode(chunk, { stream: true });
    }
  }
  // A refusal cut at the cap is not a JSON document any more, so it parses as none and is answered generically.
  const cleaned = refusalForCaller({
    status: upstream.status,
    text: text + decoder.decode(),
    redact: forward.redactRefusalText,
  });
  if (cleaned.status !== upstream.status || cleaned.replaced) {
    log.warn(`responses forward: upstream ${upstream.status} for ${resolved.id}, answered ${cleaned.status}`);
  }
  res.statusCode = cleaned.status;
  for (const [name, value] of upstream.headers.entries()) {
    if (isRelayedResponseHeader(name, forward)) {
      res.setHeader(name, value);
    }
  }
  // What is sent is JSON, whatever the upstream's own header said.
  res.setHeader("content-type", "application/json");
  out.write(cleaned.text);
  out.end();
}
