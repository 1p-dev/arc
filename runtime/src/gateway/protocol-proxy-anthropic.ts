import { randomUUID } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { ProviderStreamOptions } from "@earendil-works/pi-ai";
import type { PlayerOneConfig } from "../config/config.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import {
  ANTHROPIC_DROPPED_FEATURES,
  AnthropicStreamRenderer,
  anthropicErrorBody,
  anthropicSseFrame,
  isEmptyMaxTokensReply,
  parseAnthropicMessagesRequest,
  renderAnthropicMessage,
  type AnthropicDroppedFeature,
} from "./anthropic-wire.js";
import { apiKeyModelRefusal, resolveProxyCallerPolicy } from "./harness-pool/api-key-policy.js";
import { proxyRequestTurnUseContext } from "./harness-pool/key-turn-context.js";
import { qualifyHarnessModel } from "./harness-pool/model-id.js";
import { poolStopError } from "./harness-pool/no-account-why.js";
import type { HarnessPool } from "./harness-pool/pool.js";
import { resolveHarnessRequestModel } from "./harness-pool/request-model.js";
import { servedFromHarnessList } from "./harness-pool/translated.js";
import { sendJson, setSseHeaders } from "./http-common.js";
import { parseProtocolProxyModel, type ProtocolProxyEndpoint, surfaceServesModel } from "./protocol-proxy-endpoints.js";
import { proxyErrorFromAssistantMessage, readProxyStreamFailure } from "./protocol-proxy-failure.js";
import { listProtocolProxyModels, runProtocolProxyModel, type ProtocolProxyModel } from "./protocol-proxy-inference.js";
import {
  announceDropped,
  applyReasoningEffort,
  assertRequestOpen,
  createAbortScope,
  DEFAULT_MAX_BODY_BYTES,
  forcedToolChoiceRefused,
  isObject,
  narrowToolsForRefusedChoice,
  providerFailureMessage,
  providerFailureRetryAfterHeader,
  providerFailureStatus,
  ProtocolRequestError,
  readBody,
  recordProxyCall,
  resolveRequestModel,
  resolveToolChoiceForApi,
  samplingParamRefused,
  STREAM_IDLE_TIMEOUT_MS,
  summariseRequestPrompt,
  type ProxyUsageKey,
} from "./protocol-proxy-shared.js";
import type { PromptSummary } from "./usage-db/prompt-summary.js";

const log = createSubsystemLogger("gateway/protocol-proxy-anthropic");

/**
 * The TRANSLATING Anthropic endpoint: the Anthropic Messages wire in front of
 * every model family this instance can serve.
 *
 * It is the Anthropic twin of `protocol-proxy-openai.ts` and shares everything
 * that is not wire vocabulary with it through `protocol-proxy-shared.ts`: the
 * same model resolution, the same image budget, the same abort scope, the same
 * usage recorder. Models are named `provider/model`, as on the OpenAI surface,
 * because a bare id is ambiguous across providers.
 *
 * The forwarding endpoint, which speaks the same wire but only to Anthropic
 * models, is `protocol-proxy-anthropic-strict.ts`. Nothing is shared between
 * them but this file's model listing, because a forwarder has no mapping.
 */

type AnthropicProxyOptions = {
  cfg?: PlayerOneConfig;
  maxBodyBytes?: number;
  /** The scoped key that authorised the call, for usage attribution (#427). */
  apiKey?: ProxyUsageKey;
};

/**
 * How often a live stream that has produced nothing emits a keep-alive.
 *
 * The internal event stream has no ping of its own, and a long thinking pause
 * on a model that streams nothing until it is finished would look to Claude
 * Code exactly like a dead connection.
 */
const STREAM_PING_INTERVAL_MS = 15_000;

function sendAnthropicError(
  res: ServerResponse,
  status: number,
  message: string,
  opts?: { retryAfterHeader?: string },
): void {
  if (res.headersSent || res.destroyed) {
    res.destroy();
    return;
  }
  if (opts?.retryAfterHeader) {
    res.setHeader("Retry-After", opts.retryAfterHeader);
  }
  sendJson(res, status, anthropicErrorBody(status, message));
}

/**
 * Tell the caller, in the response itself, what could not be carried across.
 *
 * Set before anything is written, so a streaming reply announces its losses in
 * its headers rather than not at all.
 */
/**
 * The request's dropped features, with what the model's catalogue row says it
 * refuses: a temperature the proxy leaves out, and a forced tool choice it
 * sends as `auto` (the request shaper and resolveToolChoiceForApi do both).
 */
function withRowRefusals(
  model: ProtocolProxyModel["model"],
  parsed: ReturnType<typeof parseAnthropicMessagesRequest>,
): AnthropicDroppedFeature[] {
  const refused: AnthropicDroppedFeature[] = [];
  if (samplingParamRefused(model, "temperature", parsed.temperature)) {
    refused.push(ANTHROPIC_DROPPED_FEATURES.temperature);
  }
  if (forcedToolChoiceRefused(model, parsed.toolChoice)) {
    refused.push(ANTHROPIC_DROPPED_FEATURES.toolChoice);
  }
  return refused.length === 0 ? [...parsed.dropped] : [...new Set([...parsed.dropped, ...refused])].toSorted();
}

/**
 * The same header again, once the reply has proved the budget was too small.
 *
 * The request-time check only sees a budget the caller named; a model that
 * reasons whether or not it was asked to can still spend everything on
 * thinking. That is only knowable from the reply, and it is knowable in time:
 * nothing has been written yet on a non-streaming call. On a stream the same
 * fact reaches the client as `stop_reason: max_tokens` with no content.
 */
function announceReasoningBudget(
  res: ServerResponse,
  dropped: readonly AnthropicDroppedFeature[],
  model: string,
): void {
  const named = [...new Set([...dropped, ANTHROPIC_DROPPED_FEATURES.reasoningBudget])].toSorted();
  announceDropped(res, named, "anthropic", model);
}

/**
 * The models an Anthropic-wire endpoint will accept, in Anthropic's listing
 * shape.
 *
 * The strict endpoint names bare upstream ids, because that is what it
 * forwards; the translating one names `provider/model`, because that is what
 * it resolves. `created_at` is absent rather than invented: the catalogue does
 * not carry a release date for every row, and clients read `id` and
 * `display_name`.
 */
export async function handleProtocolProxyAnthropicModelsRequest(
  res: ServerResponse,
  opts: { cfg?: PlayerOneConfig; endpoint: ProtocolProxyEndpoint; apiKey?: { id?: string } },
): Promise<void> {
  // A harness session's key is listed the providers kept to harnesses (GitHub Copilot) too; any other key is not.
  const policy = resolveProxyCallerPolicy({ apiKeyId: opts.apiKey?.id, cfg: opts.cfg });
  if (policy.unreadable) {
    sendAnthropicError(res, 503, policy.inferenceBlockReason ?? "Bound account pool is temporarily unavailable.");
    return;
  }
  const models = policy.emptyModelList
    ? []
    : await listProtocolProxyModels(
        opts.cfg,
        {
          harness: policy.caller?.harness !== undefined,
          turnContext: proxyRequestTurnUseContext(opts.apiKey?.id, policy.caller),
          ...(policy.poolId ? { poolId: policy.poolId } : {}),
          ...(policy.allowedModels ? { allowedModels: policy.allowedModels } : {}),
        },
        opts.endpoint.translate ? undefined : { api: "anthropic-messages" },
      );
  const data = anthropicModelRows(models, opts.endpoint);
  sendJson(res, 200, {
    data,
    has_more: false,
    first_id: data[0]?.id ?? null,
    last_id: data.at(-1)?.id ?? null,
  });
}

/** One listing row per model the endpoint accepts, in its own id spelling. */
export function anthropicModelRows(
  models: readonly ProtocolProxyModel[],
  endpoint: ProtocolProxyEndpoint,
): Array<{ type: "model"; id: string; display_name: string }> {
  const rows = models
    .filter((entry) => surfaceServesModel(endpoint, entry.model))
    .map((entry) => ({
      type: "model" as const,
      id: endpoint.translate ? entry.id : entry.model.id,
      display_name: entry.model.name || entry.model.id,
    }));
  // A strict endpoint can see one upstream id from several providers; the
  // listing is a set of ids, so it says each one once.
  const seen = new Set<string>();
  return rows.filter((row) => (seen.has(row.id) ? false : (seen.add(row.id), true)));
}

function streamOptionsFor(params: {
  parsed: ReturnType<typeof parseAnthropicMessagesRequest>;
  resolved: ProtocolProxyModel;
  signal: AbortSignal;
}): Omit<ProviderStreamOptions, "apiKey"> {
  const { parsed, resolved } = params;
  const options: ProviderStreamOptions = {
    signal: params.signal,
    timeoutMs: STREAM_IDLE_TIMEOUT_MS,
    maxRetries: 0,
    maxTokens: parsed.maxTokens,
    ...(parsed.temperature !== undefined ? { temperature: parsed.temperature } : {}),
  };
  const toolChoice = resolveToolChoiceForApi(resolved.model, parsed.toolChoice);
  if (toolChoice !== undefined) {
    options.toolChoice = toolChoice;
  }
  applyReasoningEffort(options, resolved.model.api, parsed.reasoningEffort);
  return options;
}

/**
 * A keep-alive that only fires when the stream has gone quiet.
 *
 * Every real frame resets it, so a talkative provider never pays for a ping
 * and a silent one still proves the connection is alive.
 */
function createPingClock(res: ServerResponse): { touch: () => void; stop: () => void } {
  let timer: NodeJS.Timeout | undefined;
  const arm = () => {
    timer = setTimeout(() => {
      if (!res.writableEnded && !res.destroyed) {
        res.write(anthropicSseFrame({ type: "ping" }));
        arm();
      }
    }, STREAM_PING_INTERVAL_MS);
    timer.unref?.();
  };
  const stop = () => {
    if (timer) {
      clearTimeout(timer);
      timer = undefined;
    }
  };
  arm();
  return {
    touch: () => {
      stop();
      arm();
    },
    stop,
  };
}

export async function handleProtocolProxyAnthropicMessagesRequest(
  req: IncomingMessage,
  res: ServerResponse,
  opts: AnthropicProxyOptions,
): Promise<void> {
  const abort = createAbortScope(req, res);
  const startedAt = Date.now();
  let resolved: ProtocolProxyModel | undefined;
  let servingPool: HarnessPool | undefined;
  let prompt: PromptSummary | undefined;
  let streaming = false;
  let ping: { touch: () => void; stop: () => void } | undefined;
  try {
    const body = await readBody(req, opts.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES);
    assertRequestOpen(abort.signal);
    // A harness's key names its model as on the OpenAI routes: a bare id is read in its session's models, one outside
    // its routing profile or one the endpoint does not serve is served as its session's model
    // (`harness-pool/model-id.ts`, `harness-pool/request-model.ts`). Claude Code on a model it does not describe still
    // names its own release's models now and then.
    const policy = resolveProxyCallerPolicy({ apiKeyId: opts.apiKey?.id, cfg: opts.cfg, modelRequest: true });
    const caller = policy.caller;
    if (policy.unreadable && policy.poolStop && caller) {
      throw poolStopError({ stop: policy.poolStop, wire: "anthropic", caller, ...(opts.cfg ? { cfg: opts.cfg } : {}) });
    }
    if (policy.unreadable) {
      throw new ProtocolRequestError(
        503,
        policy.inferenceBlockReason ?? "Bound account pool is temporarily unavailable.",
      );
    }
    const harness = {
      harness: caller?.harness !== undefined,
      turnContext: proxyRequestTurnUseContext(opts.apiKey?.id, caller),
      ...(policy.poolId ? { poolId: policy.poolId } : {}),
      ...(policy.allowedModels ? { allowedModels: policy.allowedModels } : {}),
    };
    if (isObject(body) && typeof body.model === "string") {
      const qualifiedModel = qualifyHarnessModel(body.model, caller, opts.cfg);
      body.model = qualifiedModel;
      const parsedModel = parseProtocolProxyModel(qualifiedModel);
      if (parsedModel) {
        const refused = apiKeyModelRefusal(policy.allowedModels, `${parsedModel.provider}/${parsedModel.model}`);
        if (refused) {
          throw new ProtocolRequestError(403, refused);
        }
      }
    }
    if (policy.inferenceBlockReason) {
      throw new ProtocolRequestError(503, policy.inferenceBlockReason);
    }
    if (policy.poolStop && caller) {
      throw poolStopError({ stop: policy.poolStop, wire: "anthropic", caller, ...(opts.cfg ? { cfg: opts.cfg } : {}) });
    }
    resolved = await resolveHarnessRequestModel({
      request: body,
      caller,
      keyId: opts.apiKey?.id,
      cfg: opts.cfg,
      wire: "anthropic",
      ...(policy.effectivePool ? { effectivePool: policy.effectivePool } : {}),
      resolve: async (request) => await resolveRequestModel(request, opts.cfg, undefined, harness),
    });
    // A harness's key is served from its harness's own list of accounts, holding its session/conversation pin, and falls
    // along its routing profile when no account there can serve the asked model now (`harness-pool/translated.ts`).
    resolved = await servedFromHarnessList({
      resolved,
      apiKeyId: opts.apiKey?.id,
      cfg: opts.cfg,
      ...(caller ? { caller } : {}),
      wire: "anthropic",
      ...(policy.effectivePool ? { effectivePool: policy.effectivePool } : {}),
      request: { headers: req.headers, body },
      onPool: (chosen) => {
        servingPool = chosen;
      },
      resolveModel: async (ref) => await resolveRequestModel({ model: ref }, opts.cfg, undefined, harness),
    });
    assertRequestOpen(abort.signal);
    const parsed = parseAnthropicMessagesRequest(body, resolved.model);
    const dropped = withRowRefusals(resolved.model, parsed);
    announceDropped(res, dropped, "anthropic", resolved.id);
    prompt = summariseRequestPrompt(parsed.context, opts.apiKey);
    streaming = parsed.stream;
    const eventStream = runProtocolProxyModel({
      resolved,
      context: narrowToolsForRefusedChoice(resolved.model, parsed.toolChoice, parsed.context),
      options: streamOptionsFor({ parsed, resolved, signal: abort.signal }),
    });

    if (!parsed.stream) {
      const message = await eventStream.result();
      if (message.stopReason === "error" || message.stopReason === "aborted") {
        throw proxyErrorFromAssistantMessage(message, readProxyStreamFailure(eventStream));
      }
      recordProxyCall({
        apiKey: opts.apiKey,
        resolved,
        usage: message.usage,
        outcome: "ok",
        streaming: false,
        startedAt,
        prompt,
      });
      const servedProfileId = resolved.profileId;
      await servingPool?.served(servedProfileId).catch((err) => {
        log.warn("harness pool served bookkeeping failed", {
          profileId: servedProfileId,
          error: err instanceof Error ? err.message : String(err),
        });
      });
      if (resolved.model.reasoning && isEmptyMaxTokensReply(message)) {
        announceReasoningBudget(res, dropped, resolved.id);
      }
      sendJson(res, 200, renderAnthropicMessage({ id: `msg_${randomUUID()}`, model: parsed.requestedModel, message }));
      return;
    }

    const renderer = new AnthropicStreamRenderer({
      messageId: `msg_${randomUUID()}`,
      model: parsed.requestedModel,
    });
    let streamStarted = false;
    const ensureStreamStarted = () => {
      if (streamStarted) {
        return;
      }
      streamStarted = true;
      setSseHeaders(res);
      for (const frame of renderer.start()) {
        res.write(anthropicSseFrame(frame));
      }
      ping = createPingClock(res);
    };
    for await (const event of eventStream) {
      if (event.type === "error") {
        throw proxyErrorFromAssistantMessage(event.error, readProxyStreamFailure(eventStream));
      }
      ensureStreamStarted();
      if (event.type === "done") {
        recordProxyCall({
          apiKey: opts.apiKey,
          resolved,
          usage: event.message.usage,
          outcome: "ok",
          streaming: true,
          startedAt,
          prompt,
        });
        const servedProfileId = resolved.profileId;
        await servingPool?.served(servedProfileId).catch((err) => {
          log.warn("harness pool served bookkeeping failed", {
            profileId: servedProfileId,
            error: err instanceof Error ? err.message : String(err),
          });
        });
      }
      const frames = renderer.push(event);
      if (frames.length === 0) {
        continue;
      }
      for (const frame of frames) {
        res.write(anthropicSseFrame(frame));
      }
      ping?.touch();
    }
    ensureStreamStarted();
    ping?.stop();
    // No `data: [DONE]`: the Anthropic wire ends at message_stop.
    res.end();
  } catch (error) {
    ping?.stop();
    // A call that failed billed nothing, but it is exactly what someone
    // auditing a key needs to see, so it is logged and kept out of spend.
    recordProxyCall({
      apiKey: opts.apiKey,
      resolved,
      outcome: abort.signal.aborted ? "aborted" : "error",
      streaming,
      startedAt,
      prompt,
      failure: { error, profileId: resolved?.profileId },
    });
    if (!abort.signal.aborted && resolved?.profileId && !(error instanceof ProtocolRequestError)) {
      try {
        const { reportTranslatedProxyFailure } = await import("./protocol-proxy-account-health.js");
        await reportTranslatedProxyFailure({
          error,
          resolved,
          servingPool,
          aborted: false,
          cfg: opts.cfg,
        });
      } catch (healthErr) {
        log.warn(`translated proxy account health reporting failed: ${String(healthErr)}`);
      }
    }
    const status = error instanceof ProtocolRequestError ? error.status : providerFailureStatus(error);
    const message = error instanceof ProtocolRequestError ? error.message : providerFailureMessage(status);
    const retryAfterHeader = status === 429 ? providerFailureRetryAfterHeader(error) : undefined;
    if (!(error instanceof ProtocolRequestError) && resolved) {
      log.warn(`anthropic proxy inference failed for ${resolved.id} (status ${status})`);
    }
    if (res.headersSent) {
      res.write(anthropicSseFrame(anthropicErrorBody(status, message) as { type: string }));
      res.end();
      return;
    }
    sendAnthropicError(res, status, message, { retryAfterHeader });
  } finally {
    abort.dispose();
  }
}

/**
 * Token counting on the translating endpoint, which cannot be done honestly.
 *
 * Every model family here tokenises differently and only Anthropic's own
 * models have a counting endpoint to ask, so a number returned from this path
 * would be a guess presented as a measurement. The Anthropic gateway protocol
 * treats the counting endpoint as optional and a client that does not find one
 * falls back to counting through the messages endpoint, which is correct.
 */
export function handleProtocolProxyAnthropicCountTokensUnsupported(res: ServerResponse): void {
  sendAnthropicError(
    res,
    404,
    "Token counting is not available on the translating endpoint: only Anthropic models can be counted exactly. Use the strict Anthropic endpoint, or let the client count through the messages endpoint.",
  );
}
