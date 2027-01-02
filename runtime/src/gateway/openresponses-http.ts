/**
 * OpenResponses HTTP Handler
 *
 * Implements the OpenResponses `/v1/responses` endpoint for Player One Runtime.
 *
 * @see https://www.open-responses.com/
 */

import { randomUUID } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { ImageContent } from "../agents/command/types.js";
import { describeModelRefusalForHttp, isModelRefusedError } from "../agents/model-refused-error.js";
import type { ClientToolDefinition } from "../agents/pi-embedded-runner/run/params.js";
import { SESSION_KEY_HEADER, readWireHeader } from "../canon/wire-headers.js";
import { createDefaultDeps } from "../cli/deps.js";
import { agentCommandFromIngress } from "../commands/agent.js";
import type { GatewayHttpResponsesConfig } from "../config/types.gateway.js";
import { emitAgentEvent, getAgentRunContext, onAgentEvent } from "../infra/agent-events.js";
import { logWarn } from "../logger.js";
import { renderFileContextBlock } from "../media/file-context.js";
import {
  DEFAULT_INPUT_IMAGE_MAX_BYTES,
  DEFAULT_INPUT_IMAGE_MIMES,
  DEFAULT_INPUT_MAX_REDIRECTS,
  DEFAULT_INPUT_TIMEOUT_MS,
  extractFileContentFromSource,
  extractImageContentFromSource,
  normalizeMimeList,
  resolveInputFileLimits,
  type InputFileLimits,
  type InputImageLimits,
  type InputImageSource,
} from "../media/input-files.js";
import { getGatewayDrainCause, isGatewayDraining, isGatewayDrainingError } from "../process/command-queue.js";
import { defaultRuntime } from "../runtime.js";
import type { InputProvenance } from "../sessions/input-provenance.js";
import { OPENRESPONSES_HTTP_SOURCE_CHANNEL } from "../sessions/remote-author.js";
import { noteGatewayInterruptedRun } from "./active-runs.js";
import { resolveAssistantStreamDeltaText } from "./agent-event-assistant-text.js";
import type { AuthRateLimiter } from "./auth-rate-limit.js";
import type { ResolvedGatewayAuth } from "./auth.js";
import { emptyTurnField, resolveEmptyTurnReason } from "./empty-turn.js";
import { resolveHttpApiAppName, resolveSharedTokenHttpInputProvenance } from "./http-api-provenance.js";
import { sendJson, setSseHeaders, writeDone } from "./http-common.js";
import { handleGatewayPostJsonEndpoint } from "./http-endpoint-helpers.js";
import { resolveGatewayRequestContext, resolveQualifiedModelOverride, wireHeaderReader } from "./http-utils.js";
import { normalizeInputHostnameAllowlist } from "./input-allowlist.js";
import { WRITE_SCOPE } from "./method-scopes.js";
import {
  CreateResponseBodySchema,
  type CreateResponseBody,
  type OutputItem,
  type ResponseResource,
  type StreamingEvent,
  type Usage,
} from "./open-responses.schema.js";
import { GATEWAY_RESTARTING_MESSAGE } from "./openai-http.js";
import { buildAgentPrompt } from "./openresponses-prompt.js";
import { ensurePlatformCallerNewSessionEntry } from "./platform-caller-session.js";
import {
  checkPlatformCallerSessionAccess,
  consumePlatformCallerAgentTurnBudget,
  foldPlatformCallerUntrustedSystemText,
  resolvePlatformCallerHttpInputProvenance,
  sendPlatformCallerManageHttpError,
  sendPlatformCallerRateLimitHttpError,
} from "./platform-caller.js";
import { resolveActiveModelLabel, resolveServedModelLabel } from "./served-model-label.js";
import { loadSessionEntry } from "./session-utils.js";

type OpenResponsesHttpOptions = {
  auth: ResolvedGatewayAuth;
  maxBodyBytes?: number;
  config?: GatewayHttpResponsesConfig;
  trustedProxies?: string[];
  allowRealIpFallback?: boolean;
  rateLimiter?: AuthRateLimiter;
};

const DEFAULT_BODY_BYTES = 20 * 1024 * 1024;
const DEFAULT_MAX_URL_PARTS = 8;

// In-memory map from responseId -> sessionKey for previous_response_id continuity.
// Entries are evicted after 30 minutes to bound memory usage.
const RESPONSE_SESSION_TTL_MS = 30 * 60 * 1000;
const MAX_RESPONSE_SESSION_ENTRIES = 500;
type ResponseSessionScope = {
  agentId: string;
  user?: string;
  requestedSessionKey?: string;
};

type ResponseSessionEntry = ResponseSessionScope & {
  sessionKey: string;
  ts: number;
};

const responseSessionMap = new Map<string, ResponseSessionEntry>();

function normalizeResponseSessionScope(scope: ResponseSessionScope): ResponseSessionScope {
  const user = scope.user?.trim();
  const requestedSessionKey = scope.requestedSessionKey?.trim();
  return {
    agentId: scope.agentId,
    user: user || undefined,
    requestedSessionKey: requestedSessionKey || undefined,
  };
}

function createResponseSessionScope(params: {
  req: IncomingMessage;
  agentId: string;
  user?: string;
}): ResponseSessionScope {
  return normalizeResponseSessionScope({
    agentId: params.agentId,
    user: params.user,
    // The same header the session key for the turn itself reads
    // (`resolveGatewayRequestContext` above). Reading a different one let two
    // clients share one scope, where either could reuse the other's
    // `previous_response_id`.
    requestedSessionKey: readWireHeader(wireHeaderReader(params.req), SESSION_KEY_HEADER),
  });
}

function matchesResponseSessionScope(entry: ResponseSessionEntry, scope: ResponseSessionScope): boolean {
  return (
    entry.agentId === scope.agentId &&
    entry.user === scope.user &&
    entry.requestedSessionKey === scope.requestedSessionKey
  );
}

function pruneExpiredResponseSessions(now: number) {
  while (responseSessionMap.size > 0) {
    const oldest = responseSessionMap.entries().next().value;
    if (!oldest) {
      return;
    }
    const [oldestKey, oldestValue] = oldest;
    if (now - oldestValue.ts <= RESPONSE_SESSION_TTL_MS) {
      return;
    }
    responseSessionMap.delete(oldestKey);
  }
}

function evictOverflowResponseSessions() {
  while (responseSessionMap.size > MAX_RESPONSE_SESSION_ENTRIES) {
    const oldestKey = responseSessionMap.keys().next().value;
    if (!oldestKey) {
      return;
    }
    responseSessionMap.delete(oldestKey);
  }
}

function storeResponseSession(responseId: string, sessionKey: string, scope: ResponseSessionScope, now = Date.now()) {
  // Reinsert existing keys so the map stays ordered by freshest timestamp.
  responseSessionMap.delete(responseId);
  responseSessionMap.set(responseId, { ...scope, sessionKey, ts: now });
  pruneExpiredResponseSessions(now);
  evictOverflowResponseSessions();
}

function lookupResponseSession(
  responseId: string | undefined,
  scope: ResponseSessionScope,
  now = Date.now(),
): string | undefined {
  if (!responseId) {
    return undefined;
  }
  const entry = responseSessionMap.get(responseId);
  if (!entry) {
    return undefined;
  }
  if (now - entry.ts > RESPONSE_SESSION_TTL_MS) {
    responseSessionMap.delete(responseId);
    return undefined;
  }
  if (!matchesResponseSessionScope(entry, scope)) {
    return undefined;
  }
  return entry.sessionKey;
}

export const __testing = {
  resetResponseSessionState() {
    responseSessionMap.clear();
  },
  storeResponseSessionAt(
    responseId: string,
    sessionKey: string,
    now: number,
    scope: ResponseSessionScope = { agentId: "main" },
  ) {
    storeResponseSession(responseId, sessionKey, normalizeResponseSessionScope(scope), now);
  },
  lookupResponseSessionAt(
    responseId: string | undefined,
    now: number,
    scope: ResponseSessionScope = { agentId: "main" },
  ) {
    return lookupResponseSession(responseId, normalizeResponseSessionScope(scope), now);
  },
  getResponseSessionIds() {
    return [...responseSessionMap.keys()];
  },
};

function writeSseEvent(res: ServerResponse, event: StreamingEvent) {
  res.write(`event: ${event.type}\n`);
  res.write(`data: ${JSON.stringify(event)}\n\n`);
}

type ResolvedResponsesLimits = {
  maxBodyBytes: number;
  maxUrlParts: number;
  files: InputFileLimits;
  images: InputImageLimits;
};

function resolveResponsesLimits(config: GatewayHttpResponsesConfig | undefined): ResolvedResponsesLimits {
  const files = config?.files;
  const images = config?.images;
  const fileLimits = resolveInputFileLimits(files);
  return {
    maxBodyBytes: config?.maxBodyBytes ?? DEFAULT_BODY_BYTES,
    maxUrlParts:
      typeof config?.maxUrlParts === "number" ? Math.max(0, Math.floor(config.maxUrlParts)) : DEFAULT_MAX_URL_PARTS,
    files: {
      ...fileLimits,
      urlAllowlist: normalizeInputHostnameAllowlist(files?.urlAllowlist),
    },
    images: {
      allowUrl: images?.allowUrl ?? true,
      urlAllowlist: normalizeInputHostnameAllowlist(images?.urlAllowlist),
      allowedMimes: normalizeMimeList(images?.allowedMimes, DEFAULT_INPUT_IMAGE_MIMES),
      maxBytes: images?.maxBytes ?? DEFAULT_INPUT_IMAGE_MAX_BYTES,
      maxRedirects: images?.maxRedirects ?? DEFAULT_INPUT_MAX_REDIRECTS,
      timeoutMs: images?.timeoutMs ?? DEFAULT_INPUT_TIMEOUT_MS,
    },
  };
}

function extractClientTools(body: CreateResponseBody): ClientToolDefinition[] {
  return (body.tools ?? []) as ClientToolDefinition[];
}

function applyToolChoice(params: { tools: ClientToolDefinition[]; toolChoice: CreateResponseBody["tool_choice"] }): {
  tools: ClientToolDefinition[];
  extraSystemPrompt?: string;
} {
  const { tools, toolChoice } = params;
  if (!toolChoice) {
    return { tools };
  }

  if (toolChoice === "none") {
    return { tools: [] };
  }

  if (toolChoice === "required") {
    if (tools.length === 0) {
      throw new Error("tool_choice=required but no tools were provided");
    }
    return {
      tools,
      extraSystemPrompt: "You must call one of the available tools before responding.",
    };
  }

  if (typeof toolChoice === "object" && toolChoice.type === "function") {
    const targetName = toolChoice.function?.name?.trim();
    if (!targetName) {
      throw new Error("tool_choice.function.name is required");
    }
    const matched = tools.filter((tool) => tool.function?.name === targetName);
    if (matched.length === 0) {
      throw new Error(`tool_choice requested unknown tool: ${targetName}`);
    }
    return {
      tools: matched,
      extraSystemPrompt: `You must call the ${targetName} tool before responding.`,
    };
  }

  return { tools };
}

export { buildAgentPrompt } from "./openresponses-prompt.js";

function createEmptyUsage(): Usage {
  return { input_tokens: 0, output_tokens: 0, total_tokens: 0 };
}

function toUsage(
  value:
    | {
        input?: number;
        output?: number;
        cacheRead?: number;
        cacheWrite?: number;
        total?: number;
      }
    | undefined,
): Usage {
  if (!value) {
    return createEmptyUsage();
  }
  const input = value.input ?? 0;
  const output = value.output ?? 0;
  const cacheRead = value.cacheRead ?? 0;
  const cacheWrite = value.cacheWrite ?? 0;
  const total = value.total ?? input + output + cacheRead + cacheWrite;
  return {
    input_tokens: Math.max(0, input),
    output_tokens: Math.max(0, output),
    total_tokens: Math.max(0, total),
  };
}

function extractUsageFromResult(result: unknown): Usage {
  const meta = (result as { meta?: { agentMeta?: { usage?: unknown } } } | null)?.meta;
  const usage = meta && typeof meta === "object" ? meta.agentMeta?.usage : undefined;
  return toUsage(
    usage as { input?: number; output?: number; cacheRead?: number; cacheWrite?: number; total?: number } | undefined,
  );
}

type PendingToolCall = { id: string; name: string; arguments: string };

function resolveStopReasonAndPendingToolCalls(meta: unknown): {
  stopReason: string | undefined;
  pendingToolCalls: PendingToolCall[] | undefined;
} {
  if (!meta || typeof meta !== "object") {
    return { stopReason: undefined, pendingToolCalls: undefined };
  }
  const record = meta as { stopReason?: string; pendingToolCalls?: PendingToolCall[] };
  return { stopReason: record.stopReason, pendingToolCalls: record.pendingToolCalls };
}

function createResponseResource(params: {
  id: string;
  model: string;
  status: ResponseResource["status"];
  output: OutputItem[];
  usage?: Usage;
  error?: { code: string; message: string };
  /** Why this response carries no text, when it carries none (#545). */
  emptyReason?: ReturnType<typeof resolveEmptyTurnReason>;
}): ResponseResource {
  return {
    id: params.id,
    object: "response",
    created_at: Math.floor(Date.now() / 1000),
    status: params.status,
    model: params.model,
    ...emptyTurnField(params.emptyReason),
    output: params.output,
    usage: params.usage ?? createEmptyUsage(),
    error: params.error,
  };
}

function createAssistantOutputItem(params: {
  id: string;
  text: string;
  status?: "in_progress" | "completed";
}): OutputItem {
  return {
    type: "message",
    id: params.id,
    role: "assistant",
    content: [{ type: "output_text", text: params.text }],
    status: params.status,
  };
}

function createFunctionCallOutputItem(params: {
  id: string;
  callId: string;
  name: string;
  arguments: string;
  status?: "in_progress" | "completed";
}): OutputItem {
  return {
    type: "function_call",
    id: params.id,
    call_id: params.callId,
    name: params.name,
    arguments: params.arguments,
    status: params.status,
  };
}

async function runResponsesAgentCommand(params: {
  message: string;
  images: ImageContent[];
  clientTools: ClientToolDefinition[];
  extraSystemPrompt: string;
  streamParams: { maxTokens: number } | undefined;
  sessionKey: string;
  runId: string;
  messageChannel: string;
  /** The provider/model the caller asked for, when they named one (#562). */
  provider: string | undefined;
  modelOverride: string | undefined;
  /** Whose words the turn is, when not the operator's (#772): `http-api-provenance.ts`. */
  inputProvenance: InputProvenance | undefined;
  /** False for software platform callers (D-1126); true for shared-token operator API callers. */
  senderIsOwner: boolean;
  deps: ReturnType<typeof createDefaultDeps>;
}) {
  return agentCommandFromIngress(
    {
      message: params.message,
      images: params.images.length > 0 ? params.images : undefined,
      clientTools: params.clientTools.length > 0 ? params.clientTools : undefined,
      extraSystemPrompt: params.extraSystemPrompt || undefined,
      streamParams: params.streamParams ?? undefined,
      sessionKey: params.sessionKey,
      runId: params.runId,
      deliver: false,
      messageChannel: params.messageChannel,
      bestEffortDeliver: false,
      senderIsOwner: params.senderIsOwner,
      ...(params.inputProvenance ? { inputProvenance: params.inputProvenance } : {}),
      allowModelOverride: true,
      // #562: the field was read for an `agent:<id>` prefix and otherwise
      // dropped, so allowModelOverride held a door open that nothing came
      // through. A model the caller names now reaches selection, which is also
      // what makes an unknown or closed one answer 404/403 rather than 200.
      provider: params.provider,
      model: params.modelOverride,
      allowCatalogModelOverride: Boolean(params.modelOverride),
      allowPassthroughSession: true,
      // API input is data, even when it happens to look like a slash command.
      parseInlineDirectives: false,
    },
    defaultRuntime,
    params.deps,
  );
}

export async function handleOpenResponsesHttpRequest(
  req: IncomingMessage,
  res: ServerResponse,
  opts: OpenResponsesHttpOptions,
): Promise<boolean> {
  const limits = resolveResponsesLimits(opts.config);
  const maxBodyBytes =
    opts.maxBodyBytes ??
    (opts.config?.maxBodyBytes
      ? limits.maxBodyBytes
      : Math.max(limits.maxBodyBytes, limits.files.maxBytes * 2, limits.images.maxBytes * 2));
  const handled = await handleGatewayPostJsonEndpoint(req, res, {
    pathname: "/v1/responses",
    auth: opts.auth,
    trustedProxies: opts.trustedProxies,
    allowRealIpFallback: opts.allowRealIpFallback,
    rateLimiter: opts.rateLimiter,
    maxBodyBytes,
    allowAuthModeNone: false,
    platformCallerScope: WRITE_SCOPE,
    platformCallerRoute: "POST /v1/responses",
  });
  if (handled === false) {
    return false;
  }
  if (!handled) {
    return true;
  }

  // Validate request body with Zod
  const parseResult = CreateResponseBodySchema.safeParse(handled.body);
  if (!parseResult.success) {
    const issue = parseResult.error.issues[0];
    const message = issue ? `${issue.path.join(".")}: ${issue.message}` : "Invalid request body";
    sendJson(res, 400, {
      error: { message, type: "invalid_request_error" },
    });
    return true;
  }

  const payload: CreateResponseBody = parseResult.data;
  const stream = Boolean(payload.stream);
  const model = payload.model;
  // #562. Undefined when the caller addressed an agent or sent a bare name.
  const requestedOverride = resolveQualifiedModelOverride(model);
  const user = payload.user;

  // Extract images + files from input (Phase 2)
  let images: ImageContent[] = [];
  let fileContexts: string[] = [];
  let urlParts = 0;
  const markUrlPart = () => {
    urlParts += 1;
    if (urlParts > limits.maxUrlParts) {
      throw new Error(`Too many URL-based input sources: ${urlParts} (limit: ${limits.maxUrlParts})`);
    }
  };
  try {
    if (Array.isArray(payload.input)) {
      for (const item of payload.input) {
        if (item.type === "message" && typeof item.content !== "string") {
          for (const part of item.content) {
            if (part.type === "input_image") {
              const source = part.source as {
                type?: string;
                url?: string;
                data?: string;
                media_type?: string;
              };
              const sourceType = source.type === "base64" || source.type === "url" ? source.type : undefined;
              if (!sourceType) {
                throw new Error("input_image must have 'source.url' or 'source.data'");
              }
              if (sourceType === "url") {
                markUrlPart();
              }
              const imageSource: InputImageSource =
                sourceType === "url"
                  ? {
                      type: "url",
                      url: source.url ?? "",
                      mediaType: source.media_type,
                    }
                  : {
                      type: "base64",
                      data: source.data ?? "",
                      mediaType: source.media_type,
                    };
              const image = await extractImageContentFromSource(imageSource, limits.images);
              images.push(image);
              continue;
            }

            if (part.type === "input_file") {
              const source = part.source as {
                type?: string;
                url?: string;
                data?: string;
                media_type?: string;
                filename?: string;
              };
              const sourceType = source.type === "base64" || source.type === "url" ? source.type : undefined;
              if (!sourceType) {
                throw new Error("input_file must have 'source.url' or 'source.data'");
              }
              if (sourceType === "url") {
                markUrlPart();
              }
              const file = await extractFileContentFromSource({
                source:
                  sourceType === "url"
                    ? {
                        type: "url",
                        url: source.url ?? "",
                        mediaType: source.media_type,
                        filename: source.filename,
                      }
                    : {
                        type: "base64",
                        data: source.data ?? "",
                        mediaType: source.media_type,
                        filename: source.filename,
                      },
                limits: limits.files,
              });
              if (file.text?.trim()) {
                fileContexts.push(
                  renderFileContextBlock({
                    filename: file.filename,
                    content: file.text,
                  }),
                );
              } else if (file.images && file.images.length > 0) {
                fileContexts.push(
                  renderFileContextBlock({
                    filename: file.filename,
                    content: "[PDF content rendered to images]",
                    surroundContentWithNewlines: false,
                  }),
                );
              }
              if (file.images && file.images.length > 0) {
                images = images.concat(file.images);
              }
            }
          }
        }
      }
    }
  } catch (err) {
    logWarn(`openresponses: request parsing failed: ${String(err)}`);
    sendJson(res, 400, {
      error: { message: "invalid request", type: "invalid_request_error" },
    });
    return true;
  }

  const clientTools = extractClientTools(payload);
  let toolChoicePrompt: string | undefined;
  let resolvedClientTools = clientTools;
  try {
    const toolChoiceResult = applyToolChoice({
      tools: clientTools,
      toolChoice: payload.tool_choice,
    });
    resolvedClientTools = toolChoiceResult.tools;
    toolChoicePrompt = toolChoiceResult.extraSystemPrompt;
  } catch (err) {
    logWarn(`openresponses: tool configuration failed: ${String(err)}`);
    sendJson(res, 400, {
      error: { message: "invalid tool configuration", type: "invalid_request_error" },
    });
    return true;
  }
  // A software caller (D-1126) is never the owner and always stamps its turn `origin: "api"`,
  // bypassing the operator voice-tunnel exception (`hasActiveVoiceCall`).
  const platformCaller = handled.platformCaller;
  const resolved = resolveGatewayRequestContext({
    req,
    model,
    user,
    // Keep software default sessions in the dedicated `software:` namespace so software cannot
    // pre-claim operator `openresponses-user:<user>` keys before the operator uses them (T-b491e53fd0ad).
    sessionPrefix: platformCaller ? "software:openresponses" : "openresponses",
    defaultMessageChannel: "webchat",
    useMessageChannelHeader: false,
  });
  const responseSessionScope = createResponseSessionScope({
    req,
    agentId: resolved.agentId,
    user,
  });
  // Resolve session key: reuse previous_response_id only when it matches the
  // same agent/user/requested-session scope as the current request.
  const previousSessionKey = lookupResponseSession(payload.previous_response_id, responseSessionScope);
  const sessionKey = previousSessionKey ?? resolved.sessionKey;
  const messageChannel = resolved.messageChannel;
  const senderIsOwner = platformCaller === undefined;
  const inputProvenance = platformCaller
    ? resolvePlatformCallerHttpInputProvenance({
        surface: OPENRESPONSES_HTTP_SOURCE_CHANNEL,
        actor: platformCaller.actor,
      })
    : resolveSharedTokenHttpInputProvenance({
        sessionKey,
        surface: OPENRESPONSES_HTTP_SOURCE_CHANNEL,
        appName: resolveHttpApiAppName({ req, user }),
      });

  // Build prompt from input
  const prompt = buildAgentPrompt(payload.input);

  const fileContext = fileContexts.length > 0 ? fileContexts.join("\n\n") : undefined;
  const toolChoiceContext = toolChoicePrompt?.trim();

  if (!prompt.message) {
    sendJson(res, 400, {
      error: {
        message: "Missing user message in `input`.",
        type: "invalid_request_error",
      },
    });
    return true;
  }

  if (platformCaller) {
    const loaded = loadSessionEntry(sessionKey);
    const sessionAccess = checkPlatformCallerSessionAccess({
      cfg: loaded.cfg,
      actor: platformCaller.actor,
      sessionKey,
      canonicalKey: loaded.canonicalKey,
      entry: loaded.entry,
    });
    if (!sessionAccess.ok) {
      sendPlatformCallerManageHttpError(res, sessionAccess.message);
      return true;
    }
    const turnBudget = consumePlatformCallerAgentTurnBudget(platformCaller.actor);
    if (!turnBudget.allowed) {
      sendPlatformCallerRateLimitHttpError(res, turnBudget);
      return true;
    }
    if (sessionAccess.isNewSession) {
      const ensured = await ensurePlatformCallerNewSessionEntry({
        cfg: loaded.cfg,
        storePath: loaded.storePath,
        rawSessionKey: sessionKey,
        actor: platformCaller.actor,
      });
      if (!ensured.ok) {
        sendPlatformCallerManageHttpError(res, ensured.message);
        return true;
      }
    }
  }

  // Handle instructions + file context as extra system prompt for normal clients; for software
  // platform callers, fold them into the turn as untrusted external text with no `extraSystemPrompt`.
  const extraSystemPrompt = platformCaller
    ? ""
    : [payload.instructions, prompt.extraSystemPrompt, toolChoiceContext, fileContext].filter(Boolean).join("\n\n");
  const effectiveMessage = platformCaller
    ? foldPlatformCallerUntrustedSystemText({
        actor: platformCaller.actor,
        message: prompt.message,
        systemTexts: [payload.instructions, prompt.extraSystemPrompt, toolChoiceContext, fileContext],
      })
    : prompt.message;

  const responseId = `resp_${randomUUID()}`;
  // #489 (streaming half): a streamed response resource names the model
  // producing it at the moment it is built, so `response.completed` names the
  // model that finished the turn. `response.created` / `in_progress` are built
  // before anything has been dispatched and therefore still name the request:
  // that intra-response disagreement is the accepted gap, priced by the
  // operator ("just return the last model that served the request - if there's
  // a gap, that's fine"). Do not add buffering to close it.
  const activeModelLabel = () => resolveActiveModelLabel({ requested: model, context: getAgentRunContext(responseId) });
  const rememberResponseSession = () => storeResponseSession(responseId, sessionKey, responseSessionScope);
  const outputItemId = `msg_${randomUUID()}`;
  const deps = createDefaultDeps();
  const streamParams =
    typeof payload.max_output_tokens === "number" ? { maxTokens: payload.max_output_tokens } : undefined;

  if (!stream) {
    try {
      const result = await runResponsesAgentCommand({
        message: effectiveMessage,
        images,
        clientTools: resolvedClientTools,
        extraSystemPrompt,
        streamParams,
        sessionKey,
        runId: responseId,
        messageChannel,
        provider: requestedOverride?.provider,
        modelOverride: requestedOverride?.model,
        inputProvenance,
        senderIsOwner,
        deps,
      });

      const payloads = (result as { payloads?: Array<{ text?: string }> } | null)?.payloads;
      const usage = extractUsageFromResult(result);
      // #489: report the model that served the turn. On this surface the
      // request's `model` selects an AGENT and never a model (it reaches
      // `resolveAgentIdFromModel` and nothing else), so a caller naming a real
      // model has it silently ignored by routing and echoed back at them.
      // Agent aliases keep their label; anything else now says what ran.
      const responseModel = resolveServedModelLabel({ requested: model, result });
      const meta = (result as { meta?: unknown } | null)?.meta;
      const { stopReason, pendingToolCalls } = resolveStopReasonAndPendingToolCalls(meta);

      // If agent called a client tool, return function_call (and any assistant text) to caller
      if (stopReason === "tool_calls" && pendingToolCalls && pendingToolCalls.length > 0) {
        const functionCall = pendingToolCalls[0];
        const functionCallItemId = `call_${randomUUID()}`;

        const assistantText =
          Array.isArray(payloads) && payloads.length > 0
            ? payloads
                .map((p) => (typeof p.text === "string" ? p.text : ""))
                .filter(Boolean)
                .join("\n\n")
            : "";

        const output: OutputItem[] = [];
        if (assistantText) {
          output.push(
            createAssistantOutputItem({
              id: outputItemId,
              text: assistantText,
              status: "completed",
            }),
          );
        }
        output.push(
          createFunctionCallOutputItem({
            id: functionCallItemId,
            callId: functionCall.id,
            name: functionCall.name,
            arguments: functionCall.arguments,
          }),
        );

        const response = createResponseResource({
          id: responseId,
          model: responseModel,
          status: "incomplete",
          output,
          usage,
        });
        rememberResponseSession();
        sendJson(res, 200, response);
        return true;
      }

      const producedText =
        Array.isArray(payloads) && payloads.length > 0
          ? payloads
              .map((p) => (typeof p.text === "string" ? p.text : ""))
              .filter(Boolean)
              .join("\n\n")
          : "";

      // An abort resolves the run rather than rejecting it, so a turn ended by
      // a stop reaches here looking completed with nothing to say, and the
      // placeholder would go out as the answer (#509, seen live on mai).
      // Nothing was produced and the reason is known. Partial output is left
      // alone on purpose -- discarding text the caller can use is the worse
      // trade, and marking it is a wire-contract question.
      if (!producedText && isGatewayDraining()) {
        rememberResponseSession();
        sendJson(
          res,
          503,
          createResponseResource({
            id: responseId,
            model: responseModel,
            status: "failed",
            output: [],
            error: { code: "gateway_restarting", message: GATEWAY_RESTARTING_MESSAGE },
          }),
        );
        return true;
      }

      // Cut short AFTER producing something: the 200 and the partial text
      // stand, so the truth goes to the transcript rather than the wire (#546).
      const drainCause = getGatewayDrainCause();
      if (producedText && drainCause) {
        noteGatewayInterruptedRun({
          sessionKey,
          runId: responseId,
          interruptedBy: drainCause,
          deliveredChars: producedText.length,
        });
      }

      // #545: no fabricated sentence. Empty content plus a reason field, so a
      // caller can tell "produced nothing" from "said that".
      const content = producedText;
      const emptyReason = resolveEmptyTurnReason({ result, producedText: content });

      const response = createResponseResource({
        id: responseId,
        model: responseModel,
        status: "completed",
        emptyReason,
        output: [createAssistantOutputItem({ id: outputItemId, text: content, status: "completed" })],
        usage,
      });

      rememberResponseSession();
      sendJson(res, 200, response);
    } catch (err) {
      logWarn(`openresponses: non-stream response failed: ${String(err)}`);
      // A model refusal is the caller's error, not ours: answering 500 tells a
      // client to retry a typo forever (#533). Everything else keeps the
      // existing shape. `model` rather than the served label here on purpose --
      // nothing served, so there is nothing else to name.
      const refusal = isModelRefusedError(err) ? describeModelRefusalForHttp(err) : undefined;
      // A stop or restart landing mid-turn tears the run down with an abort,
      // so the proximate error says nothing about a restart and this surface
      // collapsed it to "internal error" (#509). An explicit drain error is
      // authoritative; the drain-window check is the same
      // otherwise-unexplained rule the chat-completions classifier uses, and
      // it happens to cover everything non-refusal here only because this
      // surface classifies nothing else yet. If it gains real classification,
      // this must move behind it, so a provider 429 mid-drain is not
      // relabelled a restart. After the refusal on purpose: that is thrown
      // before dispatch and can never be a drain artefact.
      const draining = !refusal && (isGatewayDrainingError(err) || isGatewayDraining());
      const response = createResponseResource({
        id: responseId,
        model,
        status: "failed",
        output: [],
        error: refusal
          ? { code: refusal.code, message: refusal.message }
          : draining
            ? { code: "gateway_restarting", message: GATEWAY_RESTARTING_MESSAGE }
            : { code: "api_error", message: "internal error" },
      });
      rememberResponseSession();
      sendJson(res, refusal?.status ?? (draining ? 503 : 500), response);
    }
    return true;
  }

  // ─────────────────────────────────────────────────────────────────────────
  // Streaming mode
  // ─────────────────────────────────────────────────────────────────────────

  setSseHeaders(res);

  let accumulatedText = "";
  let sawAssistantDelta = false;
  // Set when the run resolves with no text, so the final resource can say which
  // kind of empty it was rather than inventing a sentence (#545).
  let streamEmptyReason: ReturnType<typeof resolveEmptyTurnReason>;
  let closed = false;
  let unsubscribe = () => {};
  let finalUsage: Usage | undefined;
  let finalizeRequested: { status: ResponseResource["status"]; text: string } | null = null;

  const maybeFinalize = () => {
    if (closed) {
      return;
    }
    if (!finalizeRequested) {
      return;
    }
    if (!finalUsage) {
      return;
    }
    const usage = finalUsage;

    closed = true;
    unsubscribe();

    if (finalizeRequested.status === "failed") {
      const errorResponse = createResponseResource({
        id: responseId,
        model: activeModelLabel(),
        status: "failed",
        output: [],
        error: { code: "api_error", message: "internal error" },
        usage,
      });
      rememberResponseSession();
      writeSseEvent(res, { type: "response.failed", response: errorResponse });
      writeDone(res);
      res.end();
      return;
    }

    writeSseEvent(res, {
      type: "response.output_text.done",
      item_id: outputItemId,
      output_index: 0,
      content_index: 0,
      text: finalizeRequested.text,
    });

    writeSseEvent(res, {
      type: "response.content_part.done",
      item_id: outputItemId,
      output_index: 0,
      content_index: 0,
      part: { type: "output_text", text: finalizeRequested.text },
    });

    const completedItem = createAssistantOutputItem({
      id: outputItemId,
      text: finalizeRequested.text,
      status: "completed",
    });

    writeSseEvent(res, {
      type: "response.output_item.done",
      output_index: 0,
      item: completedItem,
    });

    const finalResponse = createResponseResource({
      id: responseId,
      model: activeModelLabel(),
      status: finalizeRequested.status,
      output: [completedItem],
      usage,
      emptyReason: streamEmptyReason ?? (finalizeRequested.text.trim().length === 0 ? "no_output" : undefined),
    });

    rememberResponseSession();
    writeSseEvent(res, { type: "response.completed", response: finalResponse });
    writeDone(res);
    res.end();
  };

  const requestFinalize = (status: ResponseResource["status"], text: string) => {
    if (finalizeRequested) {
      return;
    }
    finalizeRequested = { status, text };
    maybeFinalize();
  };

  // Send initial events
  const initialResponse = createResponseResource({
    id: responseId,
    model: activeModelLabel(),
    status: "in_progress",
    output: [],
  });

  writeSseEvent(res, { type: "response.created", response: initialResponse });
  writeSseEvent(res, { type: "response.in_progress", response: initialResponse });

  // Add output item
  const outputItem = createAssistantOutputItem({
    id: outputItemId,
    text: "",
    status: "in_progress",
  });

  writeSseEvent(res, {
    type: "response.output_item.added",
    output_index: 0,
    item: outputItem,
  });

  // Add content part
  writeSseEvent(res, {
    type: "response.content_part.added",
    item_id: outputItemId,
    output_index: 0,
    content_index: 0,
    part: { type: "output_text", text: "" },
  });

  unsubscribe = onAgentEvent((evt) => {
    if (evt.runId !== responseId) {
      return;
    }
    if (closed) {
      return;
    }

    if (evt.stream === "assistant") {
      const content = resolveAssistantStreamDeltaText(evt);
      if (!content) {
        return;
      }

      sawAssistantDelta = true;
      accumulatedText += content;

      writeSseEvent(res, {
        type: "response.output_text.delta",
        item_id: outputItemId,
        output_index: 0,
        content_index: 0,
        delta: content,
      });
      return;
    }

    if (evt.stream === "lifecycle") {
      const phase = evt.data?.phase;
      if (phase === "end" || (phase === "error" && evt.data?.fallbackPending !== true)) {
        const finalText = accumulatedText;
        const finalStatus = phase === "error" ? "failed" : "completed";
        requestFinalize(finalStatus, finalText);
      }
    }
  });

  req.on("close", () => {
    closed = true;
    unsubscribe();
  });

  void (async () => {
    try {
      const result = await runResponsesAgentCommand({
        message: effectiveMessage,
        images,
        clientTools: resolvedClientTools,
        extraSystemPrompt,
        streamParams,
        sessionKey,
        runId: responseId,
        messageChannel,
        provider: requestedOverride?.provider,
        modelOverride: requestedOverride?.model,
        inputProvenance,
        senderIsOwner,
        deps,
      });

      finalUsage = extractUsageFromResult(result);

      // Check for pending client tool calls BEFORE maybeFinalize() because the
      // lifecycle:end event may already have requested finalization.
      const resultAny = result as { payloads?: Array<{ text?: string }>; meta?: unknown };
      const meta = resultAny.meta;
      const { stopReason, pendingToolCalls } = resolveStopReasonAndPendingToolCalls(meta);

      if (!closed && stopReason === "tool_calls" && pendingToolCalls && pendingToolCalls.length > 0) {
        const functionCall = pendingToolCalls[0];
        const usage = finalUsage ?? createEmptyUsage();
        const finalText =
          accumulatedText ||
          (Array.isArray(resultAny.payloads)
            ? resultAny.payloads
                .map((p) => (typeof p.text === "string" ? p.text : ""))
                .filter(Boolean)
                .join("\n\n")
            : "");

        writeSseEvent(res, {
          type: "response.output_text.done",
          item_id: outputItemId,
          output_index: 0,
          content_index: 0,
          text: finalText,
        });
        writeSseEvent(res, {
          type: "response.content_part.done",
          item_id: outputItemId,
          output_index: 0,
          content_index: 0,
          part: { type: "output_text", text: finalText },
        });

        const completedItem = createAssistantOutputItem({
          id: outputItemId,
          text: finalText,
          status: "completed",
        });
        writeSseEvent(res, {
          type: "response.output_item.done",
          output_index: 0,
          item: completedItem,
        });

        const functionCallItemId = `call_${randomUUID()}`;
        const functionCallItem = createFunctionCallOutputItem({
          id: functionCallItemId,
          callId: functionCall.id,
          name: functionCall.name,
          arguments: functionCall.arguments,
        });
        writeSseEvent(res, {
          type: "response.output_item.added",
          output_index: 1,
          item: functionCallItem,
        });
        const completedFunctionCallItem = createFunctionCallOutputItem({
          id: functionCallItemId,
          callId: functionCall.id,
          name: functionCall.name,
          arguments: functionCall.arguments,
          status: "completed",
        });
        writeSseEvent(res, {
          type: "response.output_item.done",
          output_index: 1,
          item: completedFunctionCallItem,
        });

        const incompleteResponse = createResponseResource({
          id: responseId,
          model: activeModelLabel(),
          status: "incomplete",
          output: [completedItem, functionCallItem],
          usage,
        });
        closed = true;
        unsubscribe();
        rememberResponseSession();
        writeSseEvent(res, { type: "response.completed", response: incompleteResponse });
        writeDone(res);
        res.end();
        return;
      }

      maybeFinalize();

      if (closed) {
        return;
      }

      // Fallback: if no streaming deltas were received, send the full response as text
      if (!sawAssistantDelta) {
        const payloads = resultAny.payloads;
        const content =
          Array.isArray(payloads) && payloads.length > 0
            ? payloads
                .map((p) => (typeof p.text === "string" ? p.text : ""))
                .filter(Boolean)
                .join("\n\n")
            : "";
        // #545: the reason travels with the final resource, not as prose here.
        streamEmptyReason = resolveEmptyTurnReason({ result, producedText: content });

        accumulatedText = content;
        sawAssistantDelta = true;

        writeSseEvent(res, {
          type: "response.output_text.delta",
          item_id: outputItemId,
          output_index: 0,
          content_index: 0,
          delta: content,
        });
      }
    } catch (err) {
      logWarn(`openresponses: streaming response failed: ${String(err)}`);
      if (closed) {
        return;
      }

      finalUsage = finalUsage ?? createEmptyUsage();
      const errorResponse = createResponseResource({
        id: responseId,
        model: activeModelLabel(),
        status: "failed",
        output: [],
        error: { code: "api_error", message: "internal error" },
        usage: finalUsage,
      });

      // The failed event is the stream's last word: end it here, since the
      // lifecycle events only finish a stream that has a result to complete.
      closed = true;
      unsubscribe();
      rememberResponseSession();
      writeSseEvent(res, { type: "response.failed", response: errorResponse });
      writeDone(res);
      res.end();
      emitAgentEvent({
        runId: responseId,
        stream: "lifecycle",
        data: { phase: "error" },
      });
    } finally {
      if (!closed) {
        finalUsage = finalUsage ?? createEmptyUsage();
        if (finalizeRequested) {
          maybeFinalize();
        } else {
          // Emit lifecycle end to trigger completion
          emitAgentEvent({
            runId: responseId,
            stream: "lifecycle",
            data: { phase: "end" },
          });
        }
      }
    }
  })();

  return true;
}
