import type { IncomingMessage, ServerResponse } from "node:http";
import type { Api, Model } from "@earendil-works/pi-ai";
import { providerConsumerLabel } from "../canon/provider-account-subject.js";
import { PROXY_UNSUPPORTED_HEADER } from "../canon/wire-headers.js";
import type { PlayerOneConfig } from "../config/config.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import type { ProviderResponsesForward } from "../plugins/types.js";
import { refusalForReader } from "./harness-pool/no-account-why.js";
import { noneTriedStop } from "./harness-pool/none-serves.js";
import type { HarnessPool } from "./harness-pool/pool.js";
import { attemptAccounts, type AttemptOutcome } from "./protocol-proxy-account-attempts.js";
import { createAccountWalk, type AccountAttempt, type AccountWalk } from "./protocol-proxy-account-walk.js";
import { carriesNonApiKeyCredential } from "./protocol-proxy-carried-credentials.js";
import { ProtocolRequestError } from "./protocol-proxy-errors.js";
import type { ProtocolProxyModel } from "./protocol-proxy-inference.js";
import { priceProtocolProxyModel } from "./protocol-proxy-pricing.js";
import { relayRefusal, sendLimit } from "./protocol-proxy-responses-answers.js";
import { sendResponsesAttempt, type ResponsesServed } from "./protocol-proxy-responses-attempt.js";
import {
  isRelayedResponseHeader,
  ResponsesReplyScanner,
  scopedResponsesSession,
  upstreamResponsesBody,
} from "./protocol-proxy-responses-wire.js";
import { pinKey, pinProfile } from "./protocol-proxy-session-pin.js";
import {
  isObject,
  recordProxyCall,
  STREAM_IDLE_TIMEOUT_MS,
  STREAM_TOTAL_TIMEOUT_MS,
  type createIdleAbortScope,
  type JsonObject,
  type ProxyCallFailure,
  type ProxyUsageKey,
} from "./protocol-proxy-shared.js";
import { StreamStalledError, type StreamWriter } from "./protocol-proxy-stream-writer.js";
import { buildVirtualResponsesHeaders, buildVirtualResponsesUrl } from "./protocol-proxy-virtual-transport.js";
import type { PromptSummary } from "./usage-db/prompt-summary.js";

const log = createSubsystemLogger("gateway/protocol-proxy-responses-forward");

/** The provider as a sentence about its accounts names it. */
const accountOf = (provider: string): string =>
  provider === "openai-codex" ? "ChatGPT" : providerConsumerLabel(provider);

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
 * Which account serves is the shared walk's (`protocol-proxy-account-walk.ts`,
 * driven by `protocol-proxy-account-attempts.ts`), as on the strict Anthropic
 * route: the runtime's own order, an account refused for something another
 * account may not share is passed for the next, and a limit rests the account.
 * A session keeps its account while that account is healthy, since its
 * reasoning items are that account's: a harness's key through its pool's sticky
 * account (`harness-pool/sticky.ts`), any other key through the session pin
 * (`protocol-proxy-session-pin.ts`), which chose the account its model resolved
 * to. A later turn, which sends that reasoning back, rides a passing limit out on
 * its account rather than move to one that cannot read it; a limit that rests
 * the account still moves it. A call is never moved to another model. When the
 * pool has no account to serve until one returns, the caller gets a 429 with
 * `Retry-After`, in the provider's words for a spent window when it has some
 * (`limitAnswer`) and in OpenAI's error shape when not, never a 502.
 *
 * A refusal is classified before anything is relayed: an error reply, and a
 * stream that fails before its first output (`protocol-proxy-responses-lead.ts`).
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
  /** The calling key's pool (`harness-pool/pool.ts`): the inactive one for a key that is not a harness's. */
  pool: HarnessPool;
  cfg?: PlayerOneConfig;
  abort: ReturnType<typeof createIdleAbortScope>;
  out: StreamWriter;
  startedAt: number;
  prompt: PromptSummary;
  /** Told once the call is in the call log, so the handler does not record it a second time. */
  onRecorded: () => void;
}): Promise<void> {
  const { req, res, body, resolved, forward, callingKey, pool, abort, out } = params;
  const upstreamBody = upstreamResponsesBody(body, resolved.model, callingKey, forward);
  const streaming = upstreamBody.streaming;
  if (streaming) {
    // A streaming call ends on silence: each chunk below restarts this window.
    // Steady output is bounded by the total ceiling instead.
    abort.arm(STREAM_IDLE_TIMEOUT_MS);
    abort.capTotal(STREAM_TOTAL_TIMEOUT_MS);
  }
  // The credential goes to the row's own origin and nowhere else, whatever a
  // provider's hook says, and `redirect: "error"` keeps it from being re-sent
  // wherever a reply points.
  const url = forward.upstreamUrl(resolved.model);
  if (new URL(url).origin !== new URL(resolved.model.baseUrl).origin) {
    log.warn(`responses forward not sent for ${resolved.id}: the upstream URL leaves the row's origin`);
    throw new Error("the upstream URL leaves the row's origin");
  }
  const provider = resolved.model.provider;

  type ForwardedResponsesResult = ResponsesServed & {
    forward: ProviderResponsesForward;
    model: Model<Api>;
    unpricedCost?: Model<Api>["cost"];
    dropped: string[];
  };

  const send = async (account: AccountAttempt): Promise<AttemptOutcome<ForwardedResponsesResult>> => {
    if (account.virtualTransport) {
      const vt = account.virtualTransport;
      const virtualUrl = buildVirtualResponsesUrl(vt.baseUrl);
      if (!virtualUrl) {
        return {
          refusal: {
            status: 503,
            headers: new Headers({ "content-type": "application/json" }),
            body: JSON.stringify({ error: { message: "Virtual account Responses URL could not be built." } }),
          },
        };
      }
      const virtualBody = upstreamResponsesBody(body, resolved.model, callingKey, forward, vt.wireModelId);
      const outcome = await sendResponsesAttempt({
        req,
        url: virtualUrl,
        body: virtualBody,
        resolved,
        forward,
        apiKey: vt.token, // secret-scan-ok: resolved runtime credential
        signal: abort.signal,
        cfg: params.cfg,
        limitProvider: provider,
        isVirtualAttempt: true,
        virtualHeaders: buildVirtualResponsesHeaders(virtualBody.streaming, vt),
        onChunk: out.onUpstreamEvent,
      });
      if ("served" in outcome) {
        return {
          served: {
            ...outcome.served,
            forward,
            model: { ...resolved.model, baseUrl: vt.baseUrl },
            ...(resolved.unpricedCost ? { unpricedCost: resolved.unpricedCost } : {}),
            dropped: virtualBody.dropped,
          },
        };
      }
      return outcome;
    }

    const outcome = await sendResponsesAttempt({
      req,
      url,
      body: upstreamBody,
      resolved,
      forward,
      apiKey: account.apiKey, // secret-scan-ok: the account's credential going into the upstream call, never logged
      signal: abort.signal,
      cfg: params.cfg,
      limitProvider: resolved.model.provider,
      onChunk: out.onUpstreamEvent,
    });
    if ("served" in outcome) {
      return {
        served: {
          ...outcome.served,
          forward,
          model: resolved.model,
          ...(resolved.unpricedCost ? { unpricedCost: resolved.unpricedCost } : {}),
          dropped: upstreamBody.dropped,
        },
      };
    }
    return outcome;
  };
  const walk = createAccountWalk({
    provider,
    model: resolved.model,
    modelId: resolved.model.id,
    api: "openai-responses",
    cfg: params.cfg,
    ...(pool.store ? { store: pool.store } : {}),
    ...pool.walkOptions,
    // Any other key keeps the account its model resolved to: the session's pinned one while it is healthy.
    ...(!pool.caller && resolved.profileId ? { preferredProfile: resolved.profileId } : {}),
    apiKeyOnly: !carriesNonApiKeyCredential(resolved.model, params.cfg),
  });
  const attempts = (on: AccountWalk) =>
    attemptAccounts<ForwardedResponsesResult>({
      provider,
      modelId: resolved.model.id,
      cfg: params.cfg,
      pool,
      walk: on,
      modelCall: true,
      boundToAccount: carriesAccountState(body),
      attempt: (account) => send(account),
    }).catch((error: unknown) => {
      throw refusalForReader({ error, caller: pool.caller, ...(params.cfg ? { cfg: params.cfg } : {}) });
    });
  let result = await attempts(walk);
  if ("none" in result && !pool.walkOptions.listed && !pool.walkOptions.poolId) {
    // The walk found no account the selector hands out (a credential that is not an account of the store): the one
    // the model's resolution found serves, as it did before there was a walk, and is read like any other. Never for a
    // harness's key or a pool-bound API key: their pool/list is their whole boundary.
    result = await attempts(onlyAccount(walk, resolved));
  }

  const scanner = new ResponsesReplyScanner();
  const servedModel =
    "served" in result &&
    result.profileId &&
    (result.profileId !== resolved.profileId || result.served.model.provider !== resolved.model.provider)
      ? priceProtocolProxyModel(
          result.served.model,
          result.profileId,
          { agentDir: walk.agentDir, loadStore: () => walk.store },
          result.served.unpricedCost,
        )
      : "served" in result
        ? result.served.model
        : resolved.model;
  const record = (outcome: "ok" | "error" | "aborted", profileId?: string, failure?: ProxyCallFailure) => {
    recordProxyCall({
      apiKey: callingKey,
      resolved: profileId ? { ...resolved, profileId, model: servedModel } : resolved,
      usage: scanner.usage(servedModel),
      outcome,
      streaming,
      startedAt: params.startedAt,
      prompt: params.prompt,
      ...(failure ? { failure } : {}),
    });
    params.onRecorded();
    // A harness's key keeps its account through its pool; any other key's session through the pin.
    if (outcome === "ok" && !pool.caller) {
      pinProfile(pinKey(provider, scopedResponsesSession(body, callingKey)), profileId ?? resolved.profileId);
    }
  };

  if ("limit" in result) {
    sendLimit(res, out, result.limit, forward);
    record("error", undefined, { status: 429, body: result.limit.reason });
    return;
  }
  if ("refusal" in result) {
    relayRefusal({ refusal: result.refusal, res, out, resolved, forward });
    record("error", result.refusal.profileId, {
      status: result.refusal.status,
      destination: result.refusal.destination,
      profileId: result.refusal.profileId,
      body: result.refusal.body,
    });
    return;
  }
  if ("none" in result) {
    throw (
      noneTriedStop({ pool, model: resolved.model, wire: "openai", ...(params.cfg ? { cfg: params.cfg } : {}) }) ??
      new ProtocolRequestError(503, `No ${accountOf(provider)} account on this instance could serve this request.`)
    );
  }
  const { upstream, lead, forward: servedForward, dropped: servedDropped } = result.served;
  const servedBy = result.profileId;

  res.statusCode = upstream.status;
  for (const [name, value] of upstream.headers.entries()) {
    if (isRelayedResponseHeader(name, servedForward)) {
      res.setHeader(name, value);
    }
  }
  if (servedDropped.length > 0) {
    res.setHeader(PROXY_UNSUPPORTED_HEADER, servedDropped.join(","));
  }
  const contentType = upstream.headers.get("content-type");
  const isEventStream = lead !== undefined;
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
  const relay = (chunk: Uint8Array) => {
    // Forward first, always: measurement never delays or alters the reply.
    out.write(chunk);
    const text = decoder.decode(chunk, { stream: true });
    if (isEventStream) {
      scanner.sse(text);
    } else {
      whole += text;
    }
  };
  try {
    if (lead) {
      for (const chunk of lead.held) {
        relay(chunk);
      }
      out.checkpoint();
      while (!lead.ended) {
        const next = await lead.rest.next();
        if (next.done) {
          break;
        }
        out.onUpstreamEvent();
        relay(next.value);
        // Between chunks, and never inside one.
        out.checkpoint();
      }
    } else if (upstream.body) {
      for await (const chunk of upstream.body) {
        out.onUpstreamEvent();
        relay(chunk);
        out.checkpoint();
      }
    }
  } catch (error) {
    // A reply the model completed is `ok` whatever happens to its delivery: the
    // provider answered and billed (Codex closes the connection the moment it
    // has `response.completed`, and that close can land before the upstream's
    // own end).
    if (scanner.ended === "answered") {
      record("ok", servedBy);
      if (!res.destroyed) {
        out.end();
      }
      return;
    }
    record(abort.signal.aborted || error instanceof StreamStalledError ? "aborted" : "error", servedBy, {
      error,
      profileId: servedBy,
    });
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
  record(scanner.ended === "answered" ? "ok" : "error", servedBy);
}

/**
 * Whether the request carries state bound to the account it runs on: reasoning items from earlier turns, which only
 * the account that produced them can read back. Such a session rides a passing limit out where it is.
 */
function carriesAccountState(body: JsonObject): boolean {
  return Array.isArray(body.input) && body.input.some((item) => isObject(item) && item.type === "reasoning");
}

/** A walk that hands out the one account the model's resolution found, then ends. */
function onlyAccount(walk: AccountWalk, resolved: ProtocolProxyModel): AccountWalk {
  let given = false;
  return {
    ...walk,
    next: async () => {
      if (given) {
        return undefined;
      }
      given = true;
      return {
        ...(resolved.profileId ? { profileId: resolved.profileId } : {}),
        provider: resolved.model.provider,
        apiKey: resolved.apiKey, // secret-scan-ok: the resolved credential, never logged
        isProbe: false,
      };
    },
    attempts: () => (given ? 1 : 0),
  };
}
