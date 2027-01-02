import { randomUUID } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { makeAbortReason } from "../agents/abort-reason.js";
import { cliRunWasRefused, markCliOwnerRun } from "../agents/cli-owner-runs.js";
import type { ImageContent } from "../agents/command/types.js";
import { describeFailoverError } from "../agents/failover-error.js";
import { isModelFallbackFailureError } from "../agents/model-fallback-failure.js";
import { isBackgroundUseRefused } from "../agents/model-picks.js";
import { describeModelRefusalForHttp, isModelRefusedError } from "../agents/model-refused-error.js";
import { failureHadCliTurnRefusal, OUTSIDE_TURN_NO_ANSWER_MESSAGE } from "../agents/outside-turn-text.js";
import { didAgentRunAnswerSuccessfully } from "../agents/pi-embedded-helpers.js";
import type { ClientToolDefinition } from "../agents/pi-embedded-runner/run/params.js";
import { recordContactFailure, withContactReplies } from "../auto-reply/reply/failure-reply.js";
import { CONTACT_FAILURE_TEXT } from "../canon/contact-failure.js";
import {
  ROUTING_SURFACE_HEADER,
  TRANSPORT_HEADER,
  VOICE_CAMERA_HEADER,
  VOICE_TUNNEL_REQUEST_HEADER,
  readWireHeader,
} from "../canon/wire-headers.js";
import { createDefaultDeps } from "../cli/deps.js";
import { agentCommandFromIngress } from "../commands/agent.js";
import type { GatewayHttpChatCompletionsConfig } from "../config/types.gateway.js";
import { emitAgentEvent, getAgentRunContext, onAgentEvent } from "../infra/agent-events.js";
import { notePersonActivity } from "../infra/person-activity.js";
import { logInfo, logWarn } from "../logger.js";
import { estimateBase64DecodedBytes } from "../media/base64.js";
import {
  DEFAULT_INPUT_IMAGE_MAX_BYTES,
  DEFAULT_INPUT_IMAGE_MIMES,
  DEFAULT_INPUT_MAX_REDIRECTS,
  DEFAULT_INPUT_TIMEOUT_MS,
  extractImageContentFromSource,
  normalizeMimeList,
  type InputImageLimits,
  type InputImageSource,
} from "../media/input-files.js";
import { GatewayDrainingError, getGatewayDrainCause, isGatewayDraining } from "../process/command-queue.js";
import { buildAgentMainSessionKey, resolveAgentIdFromSessionKey } from "../routing/session-key.js";
import { defaultRuntime } from "../runtime.js";
import { type InputProvenance, isToolsLoadContinuationInputProvenance } from "../sessions/input-provenance.js";
import type { MessageOrigin } from "../sessions/message-origin.js";
import { hasModelWalkErrorText } from "../sessions/owner-failure-redaction.js";
import { OPENAI_HTTP_SOURCE_CHANNEL } from "../sessions/remote-author.js";
import type { InputSystemEntry } from "../sessions/system-entry.js";
import { markImagesTransient } from "../sessions/transient-images.js";
import {
  recordOperatorParticipation,
  shouldRecordStandardVoiceParticipation,
} from "../sidebar/operator-participation.js";
import { INTERNAL_MESSAGE_CHANNEL } from "../utils/message-channel.js";
import { TELEPHONY_TRANSPORT } from "../voice/live-session-origin.js";
import { getVoiceSession } from "../voice/sessions.js";
import { scheduleTelephonyHangup } from "../voice/telephony/exit.js";
import {
  getPhoneLineByApiKeyId,
  needsReregistration,
  PHONE_LINE_HELD_MESSAGE,
  REREGISTER_MESSAGE,
} from "../voice/telephony/line-store.js";
import { recordTelephonyReply, resolveTelephonyTurn, type TelephonyTurn } from "../voice/telephony/resolver.js";
import { TELEPHONY_TURN_ROUTING } from "../voice/telephony/routing-scope.js";
import { createSpokenStreamFilter, filterSpokenText, SAY_CLOSE, SAY_OPEN } from "../voice/telephony/spoken-stream.js";
import { isVoiceTunnelRequestMark } from "../voice/tunnel-request-marks.js";
import {
  abortCutVoiceRuns,
  resolveVoiceBotResume,
  trackLiveVoiceRun,
  VOICE_RESUME_HEADER,
  VOICE_RESUME_HEARD_HEADER,
} from "../voice/voice-resume.js";
import { noteGatewayInterruptedRun } from "./active-runs.js";
import { resolveAssistantStreamDeltaText } from "./agent-event-assistant-text.js";
import { buildAgentMessageFromConversationEntries, type ConversationEntry } from "./agent-prompt.js";
import type { AuthRateLimiter } from "./auth-rate-limit.js";
import type { ResolvedGatewayAuth } from "./auth.js";
import { peekAutoContinuationPending } from "./auto-continuation.js";
import { recordClientUsage } from "./client-usage-store.js";
import { emptyTurnField, resolveEmptyTurnReason } from "./empty-turn.js";
import { FOLD_PROJECT_HEADER, foldProjectRoutingProjectId } from "./fold-project-routing.js";
import { resolveHttpApiAppName, resolveSharedTokenHttpInputProvenance } from "./http-api-provenance.js";
import { sendJson, setSseHeaders, writeDone } from "./http-common.js";
import { handleGatewayPostJsonEndpoint } from "./http-endpoint-helpers.js";
import {
  FALLBACK_AGENT_ID,
  getHeader,
  resolveGatewayRequestContext,
  resolveQualifiedModelOverride,
  wireHeaderReader,
} from "./http-utils.js";
import { normalizeInputHostnameAllowlist } from "./input-allowlist.js";
import {
  LOCAL_RUNTIME_GATEWAY_HTTP_OPERATIONS,
  type LocalRuntimeGatewayCapabilityMetadata,
} from "./local-runtime-capability.js";
import { WRITE_SCOPE } from "./method-scopes.js";
import { isOwnerVisibilityHttpAuth } from "./owner-failure-visibility.js";
import { reportImplicitPassthroughModelFailure } from "./passthrough-model-alert.js";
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

type OpenAiHttpOptions = {
  auth: ResolvedGatewayAuth;
  config?: GatewayHttpChatCompletionsConfig;
  maxBodyBytes?: number;
  trustedProxies?: string[];
  allowRealIpFallback?: boolean;
  rateLimiter?: AuthRateLimiter;
};

// Map an HTTP status to the OpenAI-compatible error `type` string that
// openai_compat clients (e.g. Fold's indexer) key their retry/backoff on.
function openAiErrorTypeForStatus(status: number): string {
  switch (status) {
    case 400:
      return "invalid_request_error";
    case 401:
      return "authentication_error";
    case 403:
      return "permission_error";
    case 404:
      return "not_found_error";
    case 429:
      return "rate_limit_error";
    case 503:
      return "overloaded_error";
    default:
      return "api_error";
  }
}

// Turn a thrown chat-completion error into an OpenAI-compatible HTTP error.
//
// The old behaviour collapsed EVERY failure to `500 {message:"internal error",
// type:"api_error"}`, hiding the real cause. That made a transient upstream 5xx
// or rate-limit indistinguishable from a genuine runtime bug, so a client like
// Fold (which round-trips chunk summaries through /v1) could only log
// "Provider returned 500" with no way to tell a retryable blip from a hard
// failure -- and the real cause lived only in a near-silent logWarn.
//
// describeFailoverError classifies any error (FailoverError or raw) into a
// reason + status + code. We surface that: a real status (429/503/401/404/...)
// when one is known so the client can retry appropriately, the real message so
// the cause is visible, and the failover reason as `code`. Unknown errors still
// fall back to 500/api_error.

/**
 * The failure as the caller reads it: where a model that runs as a program here was refused for this request
 * (`agents/cli-owner-turn.ts`), one sentence, status and code that name no model, account, setting or kind of failure,
 * whoever the caller is (a streamed caller usually gets an empty answer instead when the run's lifecycle error closes
 * the stream first), while the owner is told why in his notices; any other failure as before. The log keeps the detail
 * either way.
 */
function failureForCaller(
  classified: OpenAiHttpErrorClassification,
  err: unknown,
  runId: string,
  ownerVisibility: boolean,
): OpenAiHttpErrorClassification {
  if (classified.body.error.code === "gateway_restarting") {
    return classified;
  }
  if (cliRunWasRefused(runId) || failureHadCliTurnRefusal(err)) {
    return {
      status: 503,
      body: {
        error: { message: OUTSIDE_TURN_NO_ANSWER_MESSAGE, type: openAiErrorTypeForStatus(503), code: "unavailable" },
      },
    };
  }
  if (!ownerVisibility && (isModelFallbackFailureError(err) || hasModelWalkErrorText(classified.body.error.message))) {
    return {
      ...classified,
      body: {
        error: {
          ...classified.body.error,
          message: CONTACT_FAILURE_TEXT,
        },
      },
    };
  }
  return classified;
}

/** The failure's words for the owner's card in the chat, whoever the caller is: never the sentence the caller reads. */
function failureForOwnersCard(err: unknown, runId: string): string {
  return failureForCaller(classifyOpenAiHttpError(err), err, runId, true).body.error.message;
}

/**
 * One sentence for both OpenAI-compatible surfaces (#509).
 *
 * Deliberately does not promise a return: this reason now covers a deliberate
 * SIGTERM stop as well as a restart, and an instance being taken down is not
 * coming back in a moment.
 */
export const GATEWAY_RESTARTING_MESSAGE =
  "Gateway is stopping or restarting; this turn did not complete. If the instance is restarting it will accept work again shortly.";

type OpenAiHttpErrorClassification = {
  status: number;
  retryAfterSeconds?: number;
  body: { error: { message: string; type: string; code?: string } };
};

export function classifyOpenAiHttpError(err: unknown): OpenAiHttpErrorClassification {
  // A model refusal is a client error and must never read as 5xx: a
  // well-behaved client retries 5xx with backoff, so a typo in a model id used
  // to earn a retry storm instead of an immediate rejection (#533). Checked
  // before describeFailoverError, which has no way to recognize it.
  if (isModelRefusedError(err)) {
    const refusal = describeModelRefusalForHttp(err);
    return {
      status: refusal.status,
      body: {
        error: {
          message: refusal.message,
          type: openAiErrorTypeForStatus(refusal.status),
          code: refusal.code,
        },
      },
    };
  }
  // A job no person watches (Fold), on an account whose terms rule out
  // background use: a configuration answer the operator acts on, so 403 and
  // never 5xx, which a client would retry.
  if (isBackgroundUseRefused(err)) {
    return {
      status: 403,
      body: { error: { message: err.message, type: openAiErrorTypeForStatus(403), code: err.code } },
    };
  }
  const described = describeFailoverError(err);
  const status = described.status && described.status >= 400 ? described.status : 500;
  // A stop or restart landing mid-turn tears the run down with an abort, so
  // the proximate error says nothing about a restart and the caller is left
  // guessing -- the shape #509 reported as an empty success. An explicit drain
  // error is authoritative, and an otherwise-UNEXPLAINED failure during the
  // drain window is a restart too, which is the abort case this exists for.
  //
  // Deliberately not any failure during the window, and keyed on the REASON
  // rather than the 500 fallthrough: a classified error keeps its own reason
  // even when it carries no status of its own. A provider 429 that happens to
  // land mid-drain is still a rate limit, and relabelling it "restarting"
  // sends the next person reading the client's log hunting the wrong cause --
  // the whole point of this classifier being that a caller can tell one
  // failure from another.
  // Both checks sit after the refusal, which is thrown BEFORE dispatch and so
  // can never be a drain artefact.
  if (described.reason === "gateway_restarting" || (!described.reason && isGatewayDraining())) {
    return {
      status: 503,
      body: {
        error: {
          message: GATEWAY_RESTARTING_MESSAGE,
          type: openAiErrorTypeForStatus(503),
          code: "gateway_restarting",
        },
      },
    };
  }
  const message = status === 500 ? `internal error: ${described.message}` : described.message;
  return {
    status,
    retryAfterSeconds: resolveRetryAfterSeconds(status, described.retryAfterMs),
    body: {
      error: {
        message,
        type: openAiErrorTypeForStatus(status),
        code: described.reason ?? described.code,
      },
    },
  };
}

// `Retry-After` is only meaningful on the statuses that mean "come back later"
// (429 quota ceiling, 503 overload, 402 exhausted credit). Sending it on any
// other status invites a client to sit out a failure it should surface now.
const RETRY_AFTER_STATUSES = new Set([402, 429, 503]);

// A client that respects Retry-After stops hammering for exactly this long, so
// round UP: a floor would wake it a moment early, straight into the same
// ceiling. One day is the ceiling because a longer wait is better handled as a
// hard failure the operator sees than as a socket held open against a hint.
const MAX_RETRY_AFTER_SECONDS = 24 * 60 * 60;

function resolveRetryAfterSeconds(status: number, retryAfterMs: number | undefined): number | undefined {
  if (!RETRY_AFTER_STATUSES.has(status)) {
    return undefined;
  }
  if (typeof retryAfterMs !== "number" || !Number.isFinite(retryAfterMs) || retryAfterMs <= 0) {
    return undefined;
  }
  return Math.min(MAX_RETRY_AFTER_SECONDS, Math.max(1, Math.ceil(retryAfterMs / 1000)));
}

type OpenAiChatMessage = {
  role?: unknown;
  content?: unknown;
  name?: unknown;
};

type OpenAiChatCompletionRequest = {
  model?: unknown;
  stream?: unknown;
  messages?: unknown;
  user?: unknown;
  // Proxy mode (model === "proxy"): client-supplied tool definitions are
  // forwarded to the model and returned unexecuted as tool_calls, instead of
  // running Player One's server-side agent tool loop. See handleOpenAiHttpRequest.
  tools?: unknown;
  tool_choice?: unknown;
};

type OpenAiToolCall = {
  id: string;
  type: "function";
  function: { name: string; arguments: string };
};

type ProxyResult = {
  toolCalls: OpenAiToolCall[];
  content: string;
  usage: { prompt_tokens: number; completion_tokens: number; total_tokens: number };
};

const DEFAULT_OPENAI_CHAT_COMPLETIONS_BODY_BYTES = 20 * 1024 * 1024;
const IMAGE_ONLY_USER_MESSAGE = "User sent image(s) with no text.";
const DEFAULT_OPENAI_MAX_IMAGE_PARTS = 8;
const DEFAULT_OPENAI_MAX_TOTAL_IMAGE_BYTES = 20 * 1024 * 1024;
const DEFAULT_OPENAI_IMAGE_LIMITS: InputImageLimits = {
  allowUrl: false,
  allowedMimes: new Set(DEFAULT_INPUT_IMAGE_MIMES),
  maxBytes: DEFAULT_INPUT_IMAGE_MAX_BYTES,
  maxRedirects: DEFAULT_INPUT_MAX_REDIRECTS,
  timeoutMs: DEFAULT_INPUT_TIMEOUT_MS,
};

type ResolvedOpenAiChatCompletionsLimits = {
  maxBodyBytes: number;
  maxImageParts: number;
  maxTotalImageBytes: number;
  images: InputImageLimits;
};

function resolveOpenAiChatCompletionsLimits(
  config: GatewayHttpChatCompletionsConfig | undefined,
): ResolvedOpenAiChatCompletionsLimits {
  const imageConfig = config?.images;
  return {
    maxBodyBytes: config?.maxBodyBytes ?? DEFAULT_OPENAI_CHAT_COMPLETIONS_BODY_BYTES,
    maxImageParts:
      typeof config?.maxImageParts === "number"
        ? Math.max(0, Math.floor(config.maxImageParts))
        : DEFAULT_OPENAI_MAX_IMAGE_PARTS,
    maxTotalImageBytes:
      typeof config?.maxTotalImageBytes === "number"
        ? Math.max(1, Math.floor(config.maxTotalImageBytes))
        : DEFAULT_OPENAI_MAX_TOTAL_IMAGE_BYTES,
    images: {
      allowUrl: imageConfig?.allowUrl ?? DEFAULT_OPENAI_IMAGE_LIMITS.allowUrl,
      urlAllowlist: normalizeInputHostnameAllowlist(imageConfig?.urlAllowlist),
      allowedMimes: normalizeMimeList(imageConfig?.allowedMimes, DEFAULT_INPUT_IMAGE_MIMES),
      maxBytes: imageConfig?.maxBytes ?? DEFAULT_INPUT_IMAGE_MAX_BYTES,
      maxRedirects: imageConfig?.maxRedirects ?? DEFAULT_INPUT_MAX_REDIRECTS,
      timeoutMs: imageConfig?.timeoutMs ?? DEFAULT_INPUT_TIMEOUT_MS,
    },
  };
}

function writeSse(res: ServerResponse, data: unknown) {
  res.write(`data: ${JSON.stringify(data)}\n\n`);
}

export function buildAgentCommandInput(params: {
  prompt: { message: string; extraSystemPrompt?: string; images?: ImageContent[] };
  sessionKey: string;
  runId: string;
  messageChannel: string;
  senderIsOwner: boolean;
  /** Set for a turn of a live call the operator started: the authority of the connection that started it. */
  ownerAuthoritySource?: "connection";
  allowModelOverride: boolean;
  clientTools?: ClientToolDefinition[];
  routingSurface?: string;
  provider?: string;
  model?: string;
  allowCatalogModelOverride?: boolean;
  /** The routing scope this run declares; "telephony" carries the phone turn's defaults. */
  routingScope?: string;
  /** Fired when the caller disconnects before the turn finishes; the runner stops on it. */
  abortSignal: AbortSignal;
  /** Whose words the turn is, when not the operator's (#772): `http-api-provenance.ts`. */
  inputProvenance?: InputProvenance;
  /** The project the run is routed as instead of the session's filing (gateway/fold-project-routing.ts). */
  routingProjectId?: string;
  /** The turn's input is this typed entry, not the request's words (a voice-bot's resume, `voice/voice-resume.ts`). */
  inputSystemEntry?: InputSystemEntry;
  /** The caller speaks the reply aloud (phone lines). */
  replyIsSpoken?: boolean;
  /** The caller is told in full why an account pool stopped the turn (`callerReadsPoolRefusal`). */
  callerReadsPoolRefusal?: boolean;
}) {
  return {
    message: params.prompt.message,
    ...(params.inputSystemEntry ? { inputSystemEntry: params.inputSystemEntry } : {}),
    extraSystemPrompt: params.prompt.extraSystemPrompt,
    images: params.prompt.images,
    abortSignal: params.abortSignal,
    // Proxy mode forwards client tool definitions; the runner returns them as
    // pendingToolCalls (stopReason "tool_calls") instead of executing them.
    clientTools: params.clientTools && params.clientTools.length > 0 ? params.clientTools : undefined,
    sessionKey: params.sessionKey,
    runId: params.runId,
    deliver: false as const,
    ...(params.replyIsSpoken ? { replyIsSpoken: true as const } : {}),
    messageChannel: params.messageChannel,
    bestEffortDeliver: false as const,
    senderIsOwner: params.senderIsOwner,
    ...(params.callerReadsPoolRefusal ? { callerReadsPoolRefusal: true as const } : {}),
    ...(params.ownerAuthoritySource ? { ownerAuthoritySource: params.ownerAuthoritySource } : {}),
    ...(params.inputProvenance ? { inputProvenance: params.inputProvenance } : {}),
    allowModelOverride: params.allowModelOverride,
    provider: params.provider,
    model: params.model,
    allowCatalogModelOverride: params.allowCatalogModelOverride,
    allowPassthroughSession: true as const,
    // NEVER parse slash directives out of API payloads: callers embed
    // arbitrary content (Fold summarises files that legitimately CONTAIN
    // "/model ..." text), and a matched directive would poison the session's
    // model override (live hit: anthropic/switch from our own docs).
    parseInlineDirectives: false as const,
    // Model Router surface: "fold" gets its own routes (e.g. passthrough
    // chains), the voice tunnel declares "voice" (which is also a live call),
    // every other OpenAI-compat caller routes as "api".
    runContext: {
      routing: {
        surface: params.routingSurface,
        voiceMode: params.routingSurface === "voice" ? true : undefined,
        ...(params.routingScope ? { scope: params.routingScope } : {}),
        ...(params.routingProjectId ? { projectId: params.routingProjectId } : {}),
      },
    },
  };
}

// Proxy mode: model id that triggers raw tool-forwarding. `proxy` routes through
// the passthrough agent (same provider/auth resolution) but forwards the
// request's `tools` to the model and returns the raw `tool_calls` for the
// caller (e.g. a coding CLI with its own tool loop) to execute locally.
const PROXY_MODEL = "proxy";

function isProxyModel(model: string): boolean {
  // Some OpenAI-compatible clients prefix the model with the
  // provider, sending `openai/proxy` on the wire. Strip a leading `openai/`
  // before matching so both `proxy` and `openai/proxy` (and `proxy/<x>`) work.
  const normalized = model.startsWith("openai/") ? model.slice("openai/".length) : model;
  return normalized === PROXY_MODEL || normalized.startsWith(`${PROXY_MODEL}/`);
}

// The OpenAI `tools` array is already shaped as ClientToolDefinition
// ({ type: "function", function: { name, description, parameters } }).
function extractProxyClientTools(payload: OpenAiChatCompletionRequest): ClientToolDefinition[] {
  return Array.isArray(payload.tools) ? (payload.tools as ClientToolDefinition[]) : [];
}

// tool_choice === "required" nudges the model to emit a tool call; a specific
// {function:{name}} narrows the forwarded set. Mirrors the OpenResponses path.
function applyProxyToolChoice(
  tools: ClientToolDefinition[],
  toolChoice: unknown,
): { tools: ClientToolDefinition[]; extraSystemPrompt?: string } {
  if (toolChoice === "none") {
    return { tools: [] };
  }
  if (toolChoice === "required" && tools.length > 0) {
    return {
      tools,
      extraSystemPrompt: "You must call one of the available tools before responding.",
    };
  }
  if (toolChoice && typeof toolChoice === "object") {
    const name = (toolChoice as { function?: { name?: unknown } }).function?.name;
    if (typeof name === "string") {
      const matched = tools.filter((tool) => tool.function?.name === name);
      if (matched.length > 0) {
        return {
          tools: matched,
          extraSystemPrompt: `You must call the \`${name}\` tool before responding.`,
        };
      }
    }
  }
  return { tools };
}

// Pull token usage off a completed agent run result. The runner stamps it on
// `meta.agentMeta.usage`; missing fields default to 0. Used both for the OpenAI
// `usage` response block and for per-client usage recording.
function extractAgentUsage(result: unknown): { input: number; output: number; total: number } {
  const meta = (result as { meta?: unknown } | null)?.meta;
  const agentMeta =
    meta && typeof meta === "object"
      ? (meta as { agentMeta?: { usage?: { input?: number; output?: number; total?: number } } }).agentMeta
      : undefined;
  const usage = agentMeta?.usage ?? {};
  const input = Math.max(0, usage.input ?? 0);
  const output = Math.max(0, usage.output ?? 0);
  return { input, output, total: Math.max(0, usage.total ?? input + output) };
}

// Identify the calling client for usage attribution. Fold is collapsed to a
// stable `fold` tag (it sets `X-Fold-Client: fold-indexer` today and a
// `User-Agent: fold/<version>` in newer releases) so the UI can give it a
// bespoke label + description. Every other caller (coding CLIs, voice bot, ad-hoc
// API clients) is keyed by its raw User-Agent so the dropdown can just show it;
// length is capped to bound the per-client store. Callers with no identifying
// header record under `unknown` rather than going untracked.
const MAX_CLIENT_TAG_LEN = 80;

function resolveClientUsageTag(req: IncomingMessage): string {
  const foldHeader = getHeader(req, "x-fold-client")?.trim();
  const ua = getHeader(req, "user-agent")?.trim();
  if (foldHeader || (ua && /^fold[\s/-]/i.test(ua))) {
    return "fold";
  }
  if (ua) {
    return ua.slice(0, MAX_CLIENT_TAG_LEN);
  }
  return "unknown";
}

// Model Router surface for this request. Authenticated internal callers (the
// voice tunnel, extensions) declare themselves via the routing-surface header;
// otherwise Fold's client tag maps to "fold" and everything else is "api".
const KNOWN_ROUTING_SURFACES = new Set(["ui", "fold", "cli", "voice", "extension", "api"]);

function resolveRoutingSurface(req: IncomingMessage, clientTag: string): string {
  const declared = getHeader(req, ROUTING_SURFACE_HEADER)?.trim().toLowerCase();
  if (declared && KNOWN_ROUTING_SURFACES.has(declared)) {
    return declared;
  }
  return clientTag === "fold" ? "fold" : "api";
}

export function resolveOpenAiRequestExecutionContext(params: {
  req: IncomingMessage;
  requestedModel: string | undefined;
  user: string | undefined;
  clientTag: string;
  localRuntimeCapability?: LocalRuntimeGatewayCapabilityMetadata;
  platformCaller?: Readonly<{ actor: string }>;
}): {
  model: string;
  proxyMode: boolean;
  agentId: string;
  sessionKey: string;
  messageChannel: string;
  routingSurface: string;
  senderIsOwner: boolean;
  allowModelOverride: boolean;
  provider?: string;
  modelOverride?: string;
  allowCatalogModelOverride: boolean;
  /** Set for the shared token's turns only: the capability and a phone line say who they are elsewhere. */
  inputProvenance?: InputProvenance;
} {
  const capability = params.localRuntimeCapability;
  const legacyProxyModel = params.requestedModel ? isProxyModel(params.requestedModel) : false;
  // #562: one derivation, shared with /v1/responses. The bare slash split this
  // replaces also mis-read `player-one/beta`, which names an AGENT, as provider
  // "player-one" model "beta".
  const qualified = legacyProxyModel ? undefined : resolveQualifiedModelOverride(params.requestedModel);
  const qualifiedProvider = qualified?.provider;
  const qualifiedModel = qualified?.model;
  const qualifiedOverride = Boolean(qualified);
  const requestedProxyMode = legacyProxyModel;
  const model =
    capability && !requestedProxyMode
      ? `agent:${capability.agentId}`
      : (params.requestedModel ?? (capability ? `agent:${capability.agentId}` : `agent:${FALLBACK_AGENT_ID}`));
  const proxyMode = requestedProxyMode;
  const routingModel = proxyMode || qualifiedOverride ? `agent:${FALLBACK_AGENT_ID}` : model;

  if (capability) {
    const agentId = proxyMode ? FALLBACK_AGENT_ID : capability.agentId;
    const baseSessionKey =
      proxyMode || !capability.sessionKey
        ? buildAgentMainSessionKey({
            agentId,
            mainKey: `openai:${randomUUID()}`,
          })
        : capability.sessionKey;
    return {
      model,
      proxyMode,
      agentId,
      sessionKey: proxyMode ? `${baseSessionKey}:proxy:${randomUUID()}` : baseSessionKey,
      messageChannel: "webchat",
      routingSurface: "cli",
      senderIsOwner: false,
      allowModelOverride: false,
      provider: undefined,
      modelOverride: undefined,
      allowCatalogModelOverride: false,
    };
  }

  const platformCaller = params.platformCaller;
  const context = resolveGatewayRequestContext({
    req: params.req,
    model: routingModel,
    user: params.user,
    // Keep software default sessions in the dedicated `software:` namespace so software cannot
    // pre-claim operator `openai-user:<user>` keys before the operator uses them (T-b491e53fd0ad).
    sessionPrefix: platformCaller ? "software:openai" : "openai",
    defaultMessageChannel: "webchat",
    useMessageChannelHeader: true,
  });
  const sessionKey = proxyMode ? `${context.sessionKey}:proxy:${randomUUID()}` : context.sessionKey;
  // A software caller (D-1126) is never the owner and always stamps its turn `origin: "api"`,
  // bypassing the operator voice-tunnel exception (`hasActiveVoiceCall`).
  const inputProvenance = platformCaller
    ? resolvePlatformCallerHttpInputProvenance({
        surface: OPENAI_HTTP_SOURCE_CHANNEL,
        actor: platformCaller.actor,
      })
    : resolveSharedTokenHttpInputProvenance({
        sessionKey,
        surface: OPENAI_HTTP_SOURCE_CHANNEL,
        appName: resolveHttpApiAppName({ req: params.req, user: params.user }),
      });
  return {
    model,
    proxyMode,
    agentId: context.agentId,
    sessionKey,
    messageChannel: context.messageChannel,
    routingSurface: resolveRoutingSurface(params.req, params.clientTag),
    senderIsOwner: platformCaller === undefined,
    allowModelOverride: true,
    provider: qualifiedOverride ? qualifiedProvider : undefined,
    modelOverride: qualifiedOverride ? qualifiedModel : undefined,
    allowCatalogModelOverride: qualifiedOverride,
    ...(inputProvenance ? { inputProvenance } : {}),
  };
}

/**
 * The project a passthrough turn is routed as, from the Fold project its
 * caller names (gateway/fold-project-routing.ts), or undefined for the
 * session's own routing. Only a caller holding the gateway's own token or
 * password may name one: an API key (pool-bound keys are their own route), a
 * trusted proxy, a phone line, a runtime capability or a software caller is
 * ignored, so an outside caller can't choose who pays. The turn runs as its
 * session key's agent, which a caller can name apart from the request's agent,
 * so both must be passthrough: another agent's chat keeps its own filing.
 */
export function resolveFoldRoutingProjectId(
  params: { req: IncomingMessage; gatewaySecret: boolean; telephony: boolean; agentId: string; sessionKey: string },
  resolve: (headerValue: string | undefined) => string | undefined = foldProjectRoutingProjectId,
): string | undefined {
  if (
    !params.gatewaySecret ||
    params.telephony ||
    params.agentId !== FALLBACK_AGENT_ID ||
    resolveAgentIdFromSessionKey(params.sessionKey) !== FALLBACK_AGENT_ID
  ) {
    return undefined;
  }
  const header = getHeader(params.req, FOLD_PROJECT_HEADER);
  return header === undefined ? undefined : resolve(header);
}

/**
 * Whether the caller is told in full why an account pool stopped its turn: only the operator on their own live voice
 * call. Their call was started on a connection with owner authority (`startedByOrigin`), and the request is one this
 * gateway's own voice connection has open (`voice/tunnel-request-marks.ts`). The shared token alone says nothing about
 * who is asking: apps and the memory indexer hold it too, so they read the neutral sentence.
 */
export function callerReadsPoolRefusal(params: {
  voiceConnectionRequest: boolean;
  telephony: boolean;
  softwareCaller?: boolean;
  localRuntimeCapability?: boolean;
  proxyMode?: boolean;
  messageChannel: string;
  voiceCall: { startedByOrigin?: MessageOrigin; transport?: string } | undefined;
}): boolean {
  return (
    params.voiceConnectionRequest &&
    !params.telephony &&
    !params.softwareCaller &&
    !params.localRuntimeCapability &&
    !params.proxyMode &&
    params.messageChannel === INTERNAL_MESSAGE_CHANNEL &&
    params.voiceCall?.transport?.trim().toLowerCase() !== TELEPHONY_TRANSPORT &&
    params.voiceCall?.startedByOrigin === "operator"
  );
}

/**
 * The execution context of a phone turn. Surface voice (the live-call routes,
 * the channel-voice force-load), the line's agent, the chat the resolver
 * chose, and the authority the resolver decided: the operator's own number
 * in the main chat, or a call prepared from the owner's chat, runs as the
 * owner the way the browser call does; anyone else is non-owner whatever
 * they say (operator ruling, 2026-09-04). The model, the thinking level and
 * the abandoned-turn discard are the runner's, keyed on the "telephony"
 * routing scope this run declares (commands/agent.ts,
 * voice/telephony/routing-scope.ts), so the request body's `model` is ignored on
 * this path.
 */
function telephonyExecutionContext(turn: TelephonyTurn): ReturnType<typeof resolveOpenAiRequestExecutionContext> {
  return {
    model: `agent:${turn.agentId}`,
    proxyMode: false,
    agentId: turn.agentId,
    sessionKey: turn.sessionKey,
    messageChannel: "webchat",
    routingSurface: "voice",
    senderIsOwner: turn.senderIsOwner,
    allowModelOverride: false,
    provider: undefined,
    modelOverride: undefined,
    allowCatalogModelOverride: false,
  };
}

function recordCompletionUsage(clientTag: string | undefined, result: unknown): void {
  if (!clientTag) {
    return;
  }
  const usage = extractAgentUsage(result);
  recordClientUsage({ clientTag, input: usage.input, output: usage.output });
}

function resolveProxyResult(result: unknown): ProxyResult {
  const meta = (result as { meta?: unknown } | null)?.meta;
  const record =
    meta && typeof meta === "object"
      ? (meta as {
          stopReason?: string;
          pendingToolCalls?: Array<{ id?: string; name?: string; arguments?: string }>;
        })
      : {};
  const { input, output, total } = extractAgentUsage(result);
  const toolCalls: OpenAiToolCall[] =
    record.stopReason === "tool_calls" && Array.isArray(record.pendingToolCalls)
      ? record.pendingToolCalls.map((call) => ({
          id: call.id || `call_${randomUUID().replace(/-/g, "").slice(0, 24)}`,
          type: "function" as const,
          function: { name: call.name ?? "", arguments: call.arguments ?? "{}" },
        }))
      : [];
  return {
    toolCalls,
    content: agentResponseTextOrEmpty(result),
    usage: {
      prompt_tokens: input,
      completion_tokens: output,
      total_tokens: total,
    },
  };
}

function writeAssistantRoleChunk(res: ServerResponse, params: { runId: string; model: string }) {
  writeSse(res, {
    id: params.runId,
    object: "chat.completion.chunk",
    created: Math.floor(Date.now() / 1000),
    model: params.model,
    choices: [{ index: 0, delta: { role: "assistant" } }],
  });
}

function writeAssistantContentChunk(
  res: ServerResponse,
  params: {
    runId: string;
    model: string;
    content: string;
    finishReason: "stop" | null;
    /** Additive, non-OpenAI fields for this chunk (see empty-turn.ts). */
    extra?: Record<string, unknown>;
  },
) {
  writeSse(res, {
    id: params.runId,
    object: "chat.completion.chunk",
    created: Math.floor(Date.now() / 1000),
    model: params.model,
    ...params.extra,
    choices: [
      {
        index: 0,
        delta: { content: params.content },
        finish_reason: params.finishReason,
      },
    ],
  });
}

function writeAssistantToolCallsChunk(
  res: ServerResponse,
  params: { runId: string; model: string; toolCalls: OpenAiToolCall[] },
) {
  writeSse(res, {
    id: params.runId,
    object: "chat.completion.chunk",
    created: Math.floor(Date.now() / 1000),
    model: params.model,
    choices: [
      {
        index: 0,
        delta: {
          role: "assistant",
          tool_calls: params.toolCalls.map((call, index) => ({ index, ...call })),
        },
        finish_reason: "tool_calls",
      },
    ],
  });
}

function asMessages(val: unknown): OpenAiChatMessage[] {
  return Array.isArray(val) ? (val as OpenAiChatMessage[]) : [];
}

function extractTextContent(content: unknown): string {
  if (typeof content === "string") {
    return content;
  }
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (!part || typeof part !== "object") {
          return "";
        }
        const type = (part as { type?: unknown }).type;
        const text = (part as { text?: unknown }).text;
        const inputText = (part as { input_text?: unknown }).input_text;
        if (type === "text" && typeof text === "string") {
          return text;
        }
        if (type === "input_text" && typeof text === "string") {
          return text;
        }
        if (typeof inputText === "string") {
          return inputText;
        }
        return "";
      })
      .filter(Boolean)
      .join("\n");
  }
  return "";
}

function resolveImageUrlPart(part: unknown): string | undefined {
  if (!part || typeof part !== "object") {
    return undefined;
  }
  const imageUrl = (part as { image_url?: unknown }).image_url;
  if (typeof imageUrl === "string") {
    const trimmed = imageUrl.trim();
    return trimmed.length > 0 ? trimmed : undefined;
  }
  if (!imageUrl || typeof imageUrl !== "object") {
    return undefined;
  }
  const rawUrl = (imageUrl as { url?: unknown }).url;
  if (typeof rawUrl !== "string") {
    return undefined;
  }
  const trimmed = rawUrl.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function extractImageUrls(content: unknown): string[] {
  if (!Array.isArray(content)) {
    return [];
  }
  const urls: string[] = [];
  for (const part of content) {
    if (!part || typeof part !== "object") {
      continue;
    }
    if ((part as { type?: unknown }).type !== "image_url") {
      continue;
    }
    const url = resolveImageUrlPart(part);
    if (url) {
      urls.push(url);
    }
  }
  return urls;
}

type ActiveTurnContext = {
  activeTurnIndex: number;
  activeUserMessageIndex: number;
  urls: string[];
};

function parseImageUrlToSource(url: string): InputImageSource {
  const dataUriMatch = /^data:([^,]*?),(.*)$/is.exec(url);
  if (dataUriMatch) {
    const metadata = dataUriMatch[1]?.trim() ?? "";
    const data = dataUriMatch[2] ?? "";
    const metadataParts = metadata
      .split(";")
      .map((part) => part.trim())
      .filter(Boolean);
    const isBase64 = metadataParts.some((part) => part.toLowerCase() === "base64");
    if (!isBase64) {
      throw new Error("image_url data URI must be base64 encoded");
    }
    if (!data.trim()) {
      throw new Error("image_url data URI is missing payload data");
    }
    const mediaTypeRaw = metadataParts.find((part) => part.includes("/"));
    return {
      type: "base64",
      mediaType: mediaTypeRaw,
      data,
    };
  }
  return { type: "url", url };
}

function resolveActiveTurnContext(messagesUnknown: unknown): ActiveTurnContext {
  const messages = asMessages(messagesUnknown);
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const msg = messages[i];
    if (!msg || typeof msg !== "object") {
      continue;
    }
    const role = typeof msg.role === "string" ? msg.role.trim() : "";
    const normalizedRole = role === "function" ? "tool" : role;
    if (normalizedRole !== "user" && normalizedRole !== "tool") {
      continue;
    }
    return {
      activeTurnIndex: i,
      activeUserMessageIndex: normalizedRole === "user" ? i : -1,
      urls: normalizedRole === "user" ? extractImageUrls(msg.content) : [],
    };
  }
  return { activeTurnIndex: -1, activeUserMessageIndex: -1, urls: [] };
}

async function resolveImagesForRequest(
  activeTurnContext: Pick<ActiveTurnContext, "urls">,
  limits: ResolvedOpenAiChatCompletionsLimits,
): Promise<ImageContent[]> {
  const urls = activeTurnContext.urls;
  if (urls.length === 0) {
    return [];
  }
  if (urls.length > limits.maxImageParts) {
    throw new Error(`Too many image_url parts (${urls.length}; limit ${limits.maxImageParts})`);
  }

  const images: ImageContent[] = [];
  let totalBytes = 0;
  for (const url of urls) {
    const source = parseImageUrlToSource(url);
    if (source.type === "base64") {
      const sourceBytes = estimateBase64DecodedBytes(source.data);
      if (totalBytes + sourceBytes > limits.maxTotalImageBytes) {
        throw new Error(
          `Total image payload too large (${totalBytes + sourceBytes}; limit ${limits.maxTotalImageBytes})`,
        );
      }
    }

    const image = await extractImageContentFromSource(source, limits.images);
    totalBytes += estimateBase64DecodedBytes(image.data);
    if (totalBytes > limits.maxTotalImageBytes) {
      throw new Error(`Total image payload too large (${totalBytes}; limit ${limits.maxTotalImageBytes})`);
    }
    images.push(image);
  }
  return images;
}

export const __testOnlyOpenAiHttp = {
  resolveImagesForRequest,
  resolveOpenAiChatCompletionsLimits,
};

function buildAgentPrompt(
  messagesUnknown: unknown,
  activeUserMessageIndex: number,
): {
  message: string;
  extraSystemPrompt?: string;
} {
  const messages = asMessages(messagesUnknown);

  const systemParts: string[] = [];
  const conversationEntries: ConversationEntry[] = [];

  for (const [i, msg] of messages.entries()) {
    if (!msg || typeof msg !== "object") {
      continue;
    }
    const role = typeof msg.role === "string" ? msg.role.trim() : "";
    const content = extractTextContent(msg.content).trim();
    const hasImage = extractImageUrls(msg.content).length > 0;
    if (!role) {
      continue;
    }
    if (role === "system" || role === "developer") {
      if (content) {
        systemParts.push(content);
      }
      continue;
    }

    const normalizedRole = role === "function" ? "tool" : role;
    if (normalizedRole !== "user" && normalizedRole !== "assistant" && normalizedRole !== "tool") {
      continue;
    }

    // Keep the image-only placeholder scoped to the active user turn so we don't
    // mention historical image-only turns whose bytes are intentionally not replayed.
    const messageContent =
      normalizedRole === "user" && !content && hasImage && i === activeUserMessageIndex
        ? IMAGE_ONLY_USER_MESSAGE
        : content;
    if (!messageContent) {
      continue;
    }

    const name = typeof msg.name === "string" ? msg.name.trim() : "";
    const sender =
      normalizedRole === "assistant"
        ? "Assistant"
        : normalizedRole === "user"
          ? "User"
          : name
            ? `Tool:${name}`
            : "Tool";

    conversationEntries.push({
      role: normalizedRole,
      entry: { sender, body: messageContent },
    });
  }

  const message = buildAgentMessageFromConversationEntries(conversationEntries);

  return {
    message,
    extraSystemPrompt: systemParts.length > 0 ? systemParts.join("\n\n") : undefined,
  };
}

function coerceRequest(val: unknown): OpenAiChatCompletionRequest {
  if (!val || typeof val !== "object") {
    return {};
  }
  return val as OpenAiChatCompletionRequest;
}

/** The run's own text, or "" when it produced none. */
export function agentResponseTextOrEmpty(result: unknown): string {
  const payloads = (result as { payloads?: Array<{ text?: string }> } | null)?.payloads;
  if (!Array.isArray(payloads) || payloads.length === 0) {
    return "";
  }
  return payloads
    .map((p) => (typeof p.text === "string" ? p.text : ""))
    .filter(Boolean)
    .join("\n\n");
}

/** The fixed failure sentence as a phone line speaks it: text outside a say block never reaches the caller. */
const SPOKEN_CONTACT_FAILURE = `${SAY_OPEN}${CONTACT_FAILURE_TEXT}${SAY_CLOSE}`;

/**
 * A phone turn's reply, before the spoken filter. The command's own delivery (`agents/command/delivery.ts`) usually put
 * the fixed sentence in place already and dropped the error mark, so the sentence is known by its words.
 */
function telephonyResponseText(result: unknown, sessionKey: string, runId: string): string {
  const { payloads } = telephonyContactReplies(result, sessionKey, runId);
  return agentResponseTextOrEmpty({
    payloads: payloads?.map((payload) =>
      payload.text === CONTACT_FAILURE_TEXT ? { ...payload, text: SPOKEN_CONTACT_FAILURE } : payload,
    ),
  });
}

function telephonyContactReplies(
  result: unknown,
  sessionKey: string,
  runId: string,
): { payloads?: Array<{ text?: string; isError?: boolean; isReasoning?: boolean }> } {
  const run = result as {
    payloads?: Array<{ text?: string; isError?: boolean; isReasoning?: boolean }>;
    meta?: Parameters<typeof didAgentRunAnswerSuccessfully>[0]["meta"];
  } | null;
  if (!Array.isArray(run?.payloads)) {
    return {};
  }
  if (!run.payloads.some((payload) => payload.isError)) {
    return { payloads: run.payloads };
  }
  const rawReason = run.payloads
    .find((payload) => payload.isError && payload.text?.trim() && payload.text !== CONTACT_FAILURE_TEXT)
    ?.text?.trim();
  if (rawReason) {
    recordContactFailure({ sessionKey, runId, error: run.meta?.error, message: rawReason });
  }
  const answered = run.meta ? didAgentRunAnswerSuccessfully({ payloads: run.payloads, meta: run.meta }) : false;
  return withContactReplies({ payloads: run.payloads }, answered);
}

export async function handleOpenAiHttpRequest(
  req: IncomingMessage,
  res: ServerResponse,
  opts: OpenAiHttpOptions,
): Promise<boolean> {
  const limits = resolveOpenAiChatCompletionsLimits(opts.config);
  const handled = await handleGatewayPostJsonEndpoint(req, res, {
    pathname: "/v1/chat/completions",
    localRuntimeOperation: LOCAL_RUNTIME_GATEWAY_HTTP_OPERATIONS.V1_CHAT_COMPLETIONS,
    auth: opts.auth,
    trustedProxies: opts.trustedProxies,
    allowRealIpFallback: opts.allowRealIpFallback,
    rateLimiter: opts.rateLimiter,
    maxBodyBytes: opts.maxBodyBytes ?? limits.maxBodyBytes,
    allowAuthModeNone: false,
    // A telephony provider presents a line key (api-keys scope `phone-line`).
    // This is the one route that admits it: the line, not the key, says which
    // agent answers, and every phone turn runs non-owner.
    acceptPhoneLineKey: true,
    platformCallerScope: WRITE_SCOPE,
    platformCallerRoute: "POST /v1/chat/completions",
  });
  if (handled === false) {
    return false;
  }
  if (!handled) {
    return true;
  }

  const ownerVisibility = isOwnerVisibilityHttpAuth({
    method: handled.platformCaller ? "platform-caller" : handled.apiKey ? "api-key" : undefined,
    apiKey: handled.apiKey,
    localRuntimeCapability: handled.localRuntimeCapability,
    phoneLineKey: handled.phoneLineKey,
  });

  const payload = coerceRequest(handled.body);
  const stream = Boolean(payload.stream);

  // A phone call. The resolver binds the request to its chat (first turn or
  // continuation) and hands back the turn to run; the rest of this handler
  // then runs it like any other turn, on this request's own run, with the
  // surface and authority below. The caller's words are an ordinary user
  // turn wearing the untrusted-sender envelope (operator ruling,
  // 2026-09-03); nothing about them is typed.
  let telephony: TelephonyTurn | undefined;
  if (handled.phoneLineKey) {
    const line = getPhoneLineByApiKeyId(handled.phoneLineKey.id);
    if (!line) {
      sendJson(res, 401, {
        error: {
          message: "This key is not bound to a phone line; register the line again.",
          type: "authentication_error",
          code: "phone_line_missing",
        },
      });
      return true;
    }
    if (needsReregistration(line)) {
      sendJson(res, 401, {
        error: { message: REREGISTER_MESSAGE, type: "authentication_error", code: "phone_line_reregister" },
      });
      return true;
    }
    // A line a full restore brought answers nothing until Go live.
    if (line.heldAt !== undefined) {
      sendJson(res, 503, {
        error: { message: PHONE_LINE_HELD_MESSAGE, type: openAiErrorTypeForStatus(503), code: "phone_line_held" },
      });
      return true;
    }
    const plan = await resolveTelephonyTurn({ line, body: handled.body });
    if (plan.kind === "refused") {
      sendJson(res, plan.status, {
        error: { message: plan.message, type: openAiErrorTypeForStatus(plan.status), code: plan.code },
      });
      return true;
    }
    telephony = plan;
  }
  // For shared-auth callers, a blank/omitted model means "defer to the runtime"
  // and routes to passthrough, never main. A local runtime capability instead
  // pins non-proxy requests to its issued agent below.
  const requestedModel = typeof payload.model === "string" && payload.model.trim() ? payload.model : undefined;
  const user = typeof payload.user === "string" ? payload.user : undefined;
  // Tag for per-client usage attribution (Fold's memory indexer, coding CLIs, etc).
  const clientTag = resolveClientUsageTag(req);
  const {
    model,
    proxyMode,
    agentId,
    sessionKey,
    messageChannel,
    routingSurface,
    senderIsOwner,
    allowModelOverride,
    provider,
    modelOverride,
    allowCatalogModelOverride,
    inputProvenance,
  } = telephony
    ? telephonyExecutionContext(telephony)
    : resolveOpenAiRequestExecutionContext({
        req,
        requestedModel,
        user,
        clientTag,
        localRuntimeCapability: handled.localRuntimeCapability,
        platformCaller: handled.platformCaller,
      });

  // Proxy mode: forward client tools, return raw tool_calls. Route through the
  // passthrough agent so provider/auth resolution is identical to a normal
  // single-turn completion; only the tool handling differs. The `model` value
  // is still echoed back verbatim in the response.
  let proxyClientTools: ClientToolDefinition[] = [];
  let proxyExtraSystemPrompt: string | undefined;
  if (proxyMode) {
    const choice = applyProxyToolChoice(extractProxyClientTools(payload), payload.tool_choice);
    proxyClientTools = choice.tools;
    proxyExtraSystemPrompt = choice.extraSystemPrompt;
  }

  // A phone turn runs only the newest caller utterance (the provider resends
  // the whole history every turn, and the chat already holds it), so the
  // history-stuffing prompt builder is bypassed; a turn with no user message
  // is a greeting turn, not a 400.
  const activeTurnContext = telephony
    ? { activeTurnIndex: -1, activeUserMessageIndex: -1, urls: [] }
    : resolveActiveTurnContext(payload.messages);
  const prompt = telephony
    ? { message: telephony.message, extraSystemPrompt: undefined }
    : buildAgentPrompt(payload.messages, activeTurnContext.activeUserMessageIndex);
  let images: ImageContent[] = [];
  try {
    images = await resolveImagesForRequest(activeTurnContext, limits);
  } catch (err) {
    logWarn(`openai-compat: invalid image_url content: ${String(err)}`);
    sendJson(res, 400, {
      error: {
        message: "Invalid image_url content in `messages`.",
        type: "invalid_request_error",
      },
    });
    return true;
  }
  // The caller's live camera on a call (the voice-bot's camera.py): the still goes to the model with this turn only
  // and is never written to the chat, so later turns do not carry it either (sessions/transient-images.ts).
  if (images.length > 0 && getHeader(req, VOICE_CAMERA_HEADER)?.trim() === "1") {
    images = markImagesTransient(images);
  }

  if (!telephony && !prompt.message && images.length === 0) {
    sendJson(res, 400, {
      error: {
        message: "Missing user message in `messages`.",
        type: "invalid_request_error",
      },
    });
    return true;
  }

  const softwareCaller = handled.platformCaller;
  if (softwareCaller) {
    const loaded = loadSessionEntry(sessionKey);
    const sessionAccess = checkPlatformCallerSessionAccess({
      cfg: loaded.cfg,
      actor: softwareCaller.actor,
      sessionKey,
      canonicalKey: loaded.canonicalKey,
      entry: loaded.entry,
    });
    if (!sessionAccess.ok) {
      sendPlatformCallerManageHttpError(res, sessionAccess.message);
      return true;
    }
    const turnBudget = consumePlatformCallerAgentTurnBudget(softwareCaller.actor);
    if (!turnBudget.allowed) {
      sendPlatformCallerRateLimitHttpError(res, turnBudget);
      return true;
    }
    if (sessionAccess.isNewSession) {
      const ensured = await ensurePlatformCallerNewSessionEntry({
        cfg: loaded.cfg,
        storePath: loaded.storePath,
        rawSessionKey: sessionKey,
        actor: softwareCaller.actor,
      });
      if (!ensured.ok) {
        sendPlatformCallerManageHttpError(res, ensured.message);
        return true;
      }
    }
  }

  const routingProjectId = resolveFoldRoutingProjectId({
    req,
    gatewaySecret: Boolean(handled.gatewaySecret),
    telephony: Boolean(telephony),
    agentId,
    sessionKey,
  });

  const runId = `chatcmpl_${randomUUID()}`;
  const deps = createDefaultDeps();

  // A voice-bot's own resume after a mid-reply reconnect (voice/voice-resume.ts): the turn runs on the typed entry,
  // never on the request's words, which are the caller's earlier ones. Refused (no live call on the chat, a Fast voice
  // call, another installation's chat), it answers with no reply rather than replay them as a new turn.
  const voiceResume = telephony
    ? undefined
    : await resolveVoiceBotResume({
        header: getHeader(req, VOICE_RESUME_HEADER),
        heard: getHeader(req, VOICE_RESUME_HEARD_HEADER),
        sessionKey,
        runId,
      });
  if (voiceResume === "refused") {
    logWarn(`openai-compat: voice resume refused on ${sessionKey}: no live call that can take it`);
    if (stream) {
      setSseHeaders(res);
      writeAssistantRoleChunk(res, { runId, model });
      writeAssistantContentChunk(res, { runId, model, content: "", finishReason: "stop" });
      writeDone(res);
      res.end();
    } else {
      sendJson(res, 200, {
        id: runId,
        object: "chat.completion",
        created: Math.floor(Date.now() / 1000),
        model,
        choices: [{ index: 0, message: { role: "assistant", content: "" }, finish_reason: "stop" }],
      });
    }
    return true;
  }

  // The caller going away is the only stop this surface has: a voice caller
  // barging in (the voice tunnel aborts its local fetch on the voice-bot's
  // `cancel`, voice/tunnel-requests.ts; a hang-up or a lost tunnel sends none,
  // and the run finishes), a phone provider cutting a turn short, an indexer
  // timing out. Each closes the connection, and until #523
  // the run finished regardless -- tool calls, model spend and the session
  // lane all held for a reply nobody would receive. Abort it the way the
  // agent RPC does
  // (dispatchAgentRunFromGateway): one controller, its signal on the ingress
  // options, aborted with a structured reason the runner persists.
  //
  // The disconnect signal is `res` closing while unfinished, NOT `req`
  // "close": the body was consumed before this point, so on Node 22 the
  // request has already auto-destroyed and emitted "close", and a listener
  // attached here never fires (the handler this replaces was dead code).
  // `res` "close" also follows our own end(), hence the writableEnded guard.
  const runAbort = new AbortController();
  let runSettled = false;
  res.once("close", () => {
    if (runSettled || runAbort.signal.aborted || res.writableEnded) {
      return;
    }
    runAbort.abort(makeAbortReason("connection_lost", "caller disconnected before the turn finished"));
    logWarn(`openai-compat: caller disconnected mid-turn; aborting run ${runId} on ${sessionKey}`);
  });
  // A live call's voice turn is tracked while its request is open, with its tools in flight, so a voice-bot's resume
  // after a reconnect mid-reply can stop it while it only writes text (voice/voice-resume.ts).
  const liveVoiceRun =
    routingSurface === "voice" && !telephony
      ? trackLiveVoiceRun({ sessionKey, runId, abort: (reason) => runAbort.abort(reason) })
      : undefined;
  const unsubscribeVoiceTools = liveVoiceRun
    ? onAgentEvent((evt) => {
        if (evt.stream !== "tool" || (evt.sessionKey ?? getAgentRunContext(evt.runId)?.sessionKey) !== sessionKey) {
          return;
        }
        const toolCallId = typeof evt.data?.toolCallId === "string" ? evt.data.toolCallId : undefined;
        if (!toolCallId) {
          return;
        }
        if (evt.data?.phase === "start") {
          liveVoiceRun.toolStarted(toolCallId);
        } else if (evt.data?.phase === "result") {
          liveVoiceRun.toolEnded(toolCallId);
        }
      })
    : undefined;
  if (voiceResume) {
    const cut = abortCutVoiceRuns(
      sessionKey,
      runId,
      makeAbortReason("superseded", "the call reconnected and the voice resumed the reply"),
    );
    logInfo(
      `openai-compat: voice resume on ${sessionKey}: the cut turn ${cut === "aborted" ? "was stopped" : cut === "tool_running" ? "has a tool running, so the resume waits for it" : "had ended"}`,
    );
  }
  // Record operator participation for standard (non-fast-voice) browser/Sidekick voice calls.
  // TODO(#1339): after D-1213 spoken-PIN verification lands, admit telephony calls only once
  // that call carries the verified spoken-PIN owner flag.
  const liveVoiceCall =
    !telephony && !softwareCaller && !handled.localRuntimeCapability && !proxyMode && !voiceResume
      ? getVoiceSession({ sessionKey })
      : undefined;
  const operatorsLiveCall = shouldRecordStandardVoiceParticipation({
    hasLiveVoiceCall: Boolean(liveVoiceCall),
    transport: liveVoiceCall?.transport,
    startedByOrigin: liveVoiceCall?.startedByOrigin,
    isTelephony: Boolean(telephony),
    isVoiceResume: Boolean(voiceResume),
    isSoftwareCaller: Boolean(softwareCaller),
    proxyMode,
  });
  // A live standard browser call the operator started, carried by Arc's own voice connection
  // (`voice/call-starter-origin.ts`, `voice/tunnel-request-marks.ts`): keeps the operator's turn origin for tools and
  // marks its run for a model that runs as a program here (`agents/cli-owner-runs.ts`), while non-voice-surface
  // requests, Fast voice calls, unmarked HTTP callers and any other call stay outside both.
  const operatorsVoiceTunnelTurn =
    operatorsLiveCall &&
    !telephony &&
    liveVoiceCall?.startedByOrigin === "operator" &&
    routingSurface === "voice" &&
    !liveVoiceCall?.realtimeMode &&
    handled.gatewaySecret &&
    senderIsOwner &&
    isVoiceTunnelRequestMark(readWireHeader(wireHeaderReader(req), VOICE_TUNNEL_REQUEST_HEADER));
  const ownerAuthoritySource = operatorsVoiceTunnelTurn ? ("connection" as const) : undefined;
  if (operatorsVoiceTunnelTurn) {
    // The operator speaking on a live standard voice call: a person using the install.
    notePersonActivity();
  }
  const releaseOwnerVoiceRun = operatorsVoiceTunnelTurn ? markCliOwnerRun(runId, { kind: "browser-voice" }) : undefined;
  if (operatorsLiveCall) {
    void recordOperatorParticipation({
      sessionKey,
      agentId,
      operatorId: liveVoiceCall?.startedByOperatorId,
    }).catch((error: unknown) => {
      logWarn(`voice operator participation index failed: ${error instanceof Error ? error.message : String(error)}`);
    });
  }
  const runAgent = async () => {
    try {
      return await agentCommandFromIngress(commandInput, defaultRuntime, deps);
    } finally {
      runSettled = true;
      unsubscribeVoiceTools?.();
      liveVoiceRun?.release();
      releaseOwnerVoiceRun?.();
    }
  };

  // Software platform callers never pass `extraSystemPrompt`; fold caller system/developer text
  // into the turn as untrusted external content instead (D-1126, T-b491e53fd0ad).
  const mergedExtraSystemPrompt = softwareCaller
    ? undefined
    : [prompt.extraSystemPrompt, proxyExtraSystemPrompt].filter(Boolean).join("\n\n") || undefined;
  const effectiveMessage = softwareCaller
    ? foldPlatformCallerUntrustedSystemText({
        actor: softwareCaller.actor,
        message: prompt.message,
        systemTexts: [prompt.extraSystemPrompt, proxyExtraSystemPrompt],
      })
    : prompt.message;
  const commandInput = buildAgentCommandInput({
    prompt: voiceResume
      ? { message: voiceResume.message }
      : {
          message: effectiveMessage,
          extraSystemPrompt: mergedExtraSystemPrompt,
          images: images.length > 0 ? images : undefined,
        },
    ...(voiceResume ? { inputSystemEntry: voiceResume.entry } : {}),
    sessionKey,
    runId,
    messageChannel,
    senderIsOwner,
    ...(ownerAuthoritySource ? { ownerAuthoritySource } : {}),
    allowModelOverride,
    clientTools: proxyMode ? proxyClientTools : undefined,
    routingSurface,
    provider,
    model: modelOverride,
    allowCatalogModelOverride,
    routingScope: telephony ? TELEPHONY_TURN_ROUTING.scope : undefined,
    ...(telephony ? { replyIsSpoken: true } : {}),
    ...(routingProjectId ? { routingProjectId } : {}),
    abortSignal: runAbort.signal,
    inputProvenance,
    callerReadsPoolRefusal: callerReadsPoolRefusal({
      voiceConnectionRequest: isVoiceTunnelRequestMark(
        readWireHeader(wireHeaderReader(req), VOICE_TUNNEL_REQUEST_HEADER),
      ),
      telephony: Boolean(telephony),
      softwareCaller: Boolean(softwareCaller),
      localRuntimeCapability: Boolean(handled.localRuntimeCapability),
      proxyMode,
      messageChannel,
      voiceCall: getVoiceSession({ sessionKey }),
    }),
  });

  if (!stream) {
    try {
      const result = await runAgent();
      recordCompletionUsage(clientTag, result);

      // #489: the response says which model SERVED the turn, not which one the
      // caller asked for. A qualified request that falls back to another model
      // used to come back 200 wearing the requested model's name. Agent
      // aliases and proxy mode keep their label (they never named a model).
      const responseModel = resolveServedModelLabel({ requested: model, proxyMode, result });

      if (proxyMode) {
        const proxy = resolveProxyResult(result);
        const hasToolCalls = proxy.toolCalls.length > 0;
        sendJson(res, 200, {
          id: runId,
          object: "chat.completion",
          created: Math.floor(Date.now() / 1000),
          model: responseModel,
          ...emptyTurnField(hasToolCalls ? undefined : resolveEmptyTurnReason({ result, producedText: proxy.content })),
          choices: [
            {
              index: 0,
              message: hasToolCalls
                ? { role: "assistant", content: null, tool_calls: proxy.toolCalls }
                : { role: "assistant", content: proxy.content },
              finish_reason: hasToolCalls ? "tool_calls" : "stop",
            },
          ],
          usage: proxy.usage,
        });
        return true;
      }

      let content = telephony ? telephonyResponseText(result, sessionKey, runId) : agentResponseTextOrEmpty(result);
      const usage = extractAgentUsage(result);
      if (telephony) {
        // The provider speaks this verbatim: take the in-band tags out, keep
        // what was actually said for the barge-in check, and hang up after
        // the goodbye when the agent asked to.
        const spoken = filterSpokenText(content);
        content = spoken.text;
        recordTelephonyReply(telephony.sessionKey, content, spoken.state.pin ? { pinArmed: true } : undefined);
        if (spoken.state.hangup) {
          scheduleTelephonyHangup({ session: telephony.session, spokenChars: spoken.state.spokenChars });
        }
      }

      // An abort resolves the run rather than rejecting it, so a turn ended by
      // a stop arrives here looking like a completed one with nothing to say
      // -- and the placeholder below would go out as the assistant's answer
      // with finish_reason "stop" (#509, seen live on mai). Nothing was
      // produced and the reason is known, so say it. Partial output is left
      // alone deliberately: discarding text the caller can use would be a
      // worse trade, and how to mark it is a wire-contract question.
      if (!content && isGatewayDraining()) {
        const drainErr = new GatewayDrainingError();
        const classified = classifyOpenAiHttpError(drainErr);
        if (telephony) {
          recordContactFailure({ sessionKey, runId, error: drainErr, message: classified.body.error.message });
          sendJson(res, classified.status, {
            error: { message: CONTACT_FAILURE_TEXT, type: classified.body.error.type, code: "unavailable" },
          });
          return true;
        }
        sendJson(res, classified.status, classified.body);
        return true;
      }

      // Cut short AFTER producing something: the 200 and the partial text
      // stand, so the wire response cannot carry the truth without breaking
      // the contract. Record it in the transcript instead (#546) -- the agent
      // sees on its next turn that the instance took the turn away rather than
      // the model choosing to stop, and how much the user already has.
      const drainCause = getGatewayDrainCause();
      if (content && drainCause) {
        noteGatewayInterruptedRun({
          sessionKey,
          runId,
          interruptedBy: drainCause,
          deliveredChars: content.length,
        });
      }

      sendJson(res, 200, {
        id: runId,
        object: "chat.completion",
        created: Math.floor(Date.now() / 1000),
        model: responseModel,
        // #545: the content is what the run produced. When that is nothing,
        // this says which kind of nothing instead of inventing a sentence.
        ...emptyTurnField(resolveEmptyTurnReason({ result, producedText: content })),
        choices: [
          {
            index: 0,
            message: { role: "assistant", content },
            finish_reason: "stop",
          },
        ],
        usage: {
          prompt_tokens: usage.input,
          completion_tokens: usage.output,
          total_tokens: usage.total,
        },
      });
    } catch (err) {
      await reportImplicitPassthroughModelFailure({
        requestedModel,
        agentId,
        sessionKey,
        messageChannel,
        error: err,
      });
      const classified = failureForCaller(classifyOpenAiHttpError(err), err, runId, ownerVisibility);
      logWarn(
        `openai-compat: chat completion failed (status=${classified.status} ` +
          `code=${classified.body.error.code ?? "none"}` +
          `${classified.retryAfterSeconds ? ` retryAfter=${classified.retryAfterSeconds}s` : ""}): ${String(err)}`,
      );
      if (telephony) {
        recordContactFailure({ sessionKey, runId, error: err, message: failureForOwnersCard(err, runId) });
        sendJson(res, classified.status, {
          error: { message: CONTACT_FAILURE_TEXT, type: classified.body.error.type, code: "unavailable" },
        });
      } else {
        if (classified.retryAfterSeconds) {
          res.setHeader("Retry-After", String(classified.retryAfterSeconds));
        }
        sendJson(res, classified.status, classified.body);
      }
    }
    return true;
  }

  setSseHeaders(res);

  let wroteRole = false;
  let sawAssistantDelta = false;
  let closed = false;
  // A phone call's stream is spoken as it arrives: in-band tags come out
  // before the provider hears them, buffered across chunk boundaries, and a
  // closed say block is followed by the line's flush token when it has one,
  // so the provider speaks the block now rather than with the sentence that
  // follows the tool call (mai, 2026-09-04: the opener was heard with the
  // answer). What was spoken is the filter's record, token and markers out.
  const spokenFilter = telephony ? createSpokenStreamFilter({ flushToken: telephony.line.flushToken }) : undefined;

  // Voice transport: a run that ends after `tools_load` schedules an
  // auto-bump continuation -- a NEW run on the same session that carries the
  // actual reply. The voice-bot only hears what flows through THIS response
  // stream, so closing at the primary run's end swallowed everything the
  // continuation said (the caller heard "let me pull that in" and then
  // silence). When the transport is voice, span the stream across pending
  // continuation runs: at run end, if the plugin's auto-continuation marker
  // is set for the session, keep the stream open, adopt the next run on the
  // same sessionKey, and stream its deltas too. The marker is set
  // synchronously by tools_load before the run ends and cleared on the
  // continuation run's lifecycle start, so it is reliably readable at end
  // time and gone by the continuation's own end (unless re-armed by a
  // chained load).
  const transportHeader = readWireHeader(wireHeaderReader(req), TRANSPORT_HEADER)?.toLowerCase() ?? "";
  // A phone call is a voice transport too: its provider only hears this stream.
  // A phone call is a voice transport too: its provider only hears this stream.
  const spanContinuations = (transportHeader === "voice" || Boolean(telephony)) && !proxyMode;
  if (spanContinuations) {
    logWarn(`openai-compat: voice stream open for ${sessionKey} (continuation spanning armed)`);
  }
  const MAX_CONTINUATION_SPANS = 5;
  // A continuation pays a full prompt build before its first event; generous
  // idle guard so a slow build does not get cut off, refreshed on activity.
  const CONTINUATION_IDLE_TIMEOUT_MS = 60_000;
  let activeRunId = runId;
  let spansUsed = 0;
  let awaitingContinuation = false;
  let continuationTimer: NodeJS.Timeout | null = null;
  // A continuation run can START before our end-handling runs: the bump is
  // delivered at tool-execution time (setImmediate), so the queued follow-up
  // can begin -- clearing the pending marker -- in the same dispatch window
  // as the primary run's end event. Remember it so the end decision can adopt
  // it even after the marker is gone.
  //
  // Lineage, not proximity: the only run this stream may follow is the
  // continuation ITS OWN run scheduled. The marker tools_load sets carries a
  // continuationId, and the continuation run's context carries the same id in
  // its provenance; nothing else on the session qualifies. On mai
  // (2026-09-03) a phone turn's stream adopted an unrelated Telegram run on
  // the same chat and waited on it for 45 seconds, because "another run on
  // my session" had been the test.
  let racedOtherRunId: string | null = null;
  let expectedContinuationId: string | undefined;
  const noteOwnContinuation = () => {
    if (!sessionKey) {
      return;
    }
    const pending = peekAutoContinuationPending(sessionKey);
    if (pending?.continuationId) {
      expectedContinuationId = pending.continuationId;
    }
  };
  const isOwnContinuation = (candidateRunId: string): boolean => {
    if (!expectedContinuationId) {
      return false;
    }
    const provenance = getAgentRunContext(candidateRunId)?.inputProvenance;
    return isToolsLoadContinuationInputProvenance(provenance) && provenance?.continuationId === expectedContinuationId;
  };

  const closeStream = () => {
    if (closed) {
      return;
    }
    closed = true;
    if (continuationTimer) {
      clearTimeout(continuationTimer);
      continuationTimer = null;
    }
    unsubscribe();
    if (spokenFilter && telephony) {
      const tail = spokenFilter.finish();
      if (tail) {
        if (!wroteRole) {
          wroteRole = true;
          writeAssistantRoleChunk(res, { runId, model: chunkModel(runId) });
        }
        writeAssistantContentChunk(res, { runId, model: chunkModel(runId), content: tail, finishReason: null });
      }
      recordTelephonyReply(
        telephony.sessionKey,
        spokenFilter.state.spokenText,
        spokenFilter.state.pin ? { pinArmed: true } : undefined,
      );
      if (spokenFilter.state.hangup) {
        scheduleTelephonyHangup({ session: telephony.session, spokenChars: spokenFilter.state.spokenChars });
      }
    }
    writeDone(res);
    res.end();
  };

  const armContinuationTimer = () => {
    if (continuationTimer) {
      clearTimeout(continuationTimer);
    }
    continuationTimer = setTimeout(closeStream, CONTINUATION_IDLE_TIMEOUT_MS);
  };

  const adoptRun = (nextRunId: string) => {
    awaitingContinuation = false;
    activeRunId = nextRunId;
    racedOtherRunId = null;
    armContinuationTimer();
    logWarn(
      `openai-compat: voice stream spanning continuation run ${nextRunId} (span ${spansUsed}/${MAX_CONTINUATION_SPANS})`,
    );
  };

  // A run on this stream finished cleanly: close, or span into a pending
  // auto-bump continuation. Idempotent while a continuation is awaited (the
  // lifecycle handler and the command-completion path can both land here).
  const handleRunEnd = () => {
    if (closed || awaitingContinuation) {
      return;
    }
    if (spanContinuations && spansUsed < MAX_CONTINUATION_SPANS && sessionKey) {
      noteOwnContinuation();
      // Our continuation already started (raced ahead of this end handling).
      if (racedOtherRunId) {
        spansUsed += 1;
        adoptRun(racedOtherRunId);
        return;
      }
      // Our continuation is scheduled but has not started yet. With nothing of
      // our own pending, the stream closes now, whatever else the chat is doing.
      if (expectedContinuationId && peekAutoContinuationPending(sessionKey)) {
        awaitingContinuation = true;
        spansUsed += 1;
        armContinuationTimer();
        logWarn(
          `openai-compat: voice stream awaiting continuation on ${sessionKey} (span ${spansUsed}/${MAX_CONTINUATION_SPANS})`,
        );
        return;
      }
    }
    closeStream();
  };

  /** Session key for an event, falling back to the run-context registry --
   *  some emitters do not stamp sessionKey onto the event itself. */
  const eventSessionKey = (evt: { runId: string; sessionKey?: string }): string | undefined =>
    evt.sessionKey ?? getAgentRunContext(evt.runId)?.sessionKey;

  // #489 (streaming half): each chunk names the model producing THAT chunk,
  // read from the run context of the runId the chunk carries -- not the
  // stream's active runId, because a continuation can run under a different id
  // and the label has to follow the producer. A run that has recorded no
  // dispatch reads as absent and falls back to the requested id, which is the
  // behavior that shipped before this.
  //
  // RESOLVING PER CHUNK IS REQUIRED, NOT INCIDENTAL, and it reads like a hot
  // path that wants memoising -- it was proposed once on those grounds. It
  // cannot be hoisted to one label per stream: a continuation runs under a
  // different runId, and a mid-stream fallback means chunks before and after it
  // were produced by different models, which is the case #489 exists for. The
  // test at openai-http.test.ts "labels each chunk with the dispatch producing
  // it, and follows a mid-stream switch" pins exactly that, so a memoising
  // "optimisation" reddens it. The cost being defended is a Map.get plus a pure
  // string build.
  const chunkModel = (forRunId: string) =>
    resolveActiveModelLabel({
      requested: model,
      proxyMode,
      context: getAgentRunContext(forRunId),
    });

  const unsubscribe = onAgentEvent((evt) => {
    if (closed) {
      return;
    }
    if (evt.runId !== activeRunId) {
      if (spanContinuations && eventSessionKey(evt) === sessionKey) {
        // Only our own continuation is ever followed; a run from another
        // channel or an unrelated turn on the same chat is not ours to wait on.
        noteOwnContinuation();
        if (isOwnContinuation(evt.runId)) {
          if (awaitingContinuation) {
            // The follow-up we were waiting for has started.
            adoptRun(evt.runId);
          } else {
            // It raced ahead of our end decision. Remember it for handleRunEnd.
            racedOtherRunId = evt.runId;
          }
        }
      }
      if (evt.runId !== activeRunId) {
        return;
      }
    }
    noteOwnContinuation();

    if (evt.stream === "assistant") {
      // Proxy mode controls its own output entirely (tool_calls or final text
      // emitted after the run completes); skip incremental assistant deltas so
      // partial pre-tool-call text doesn't leak to the caller.
      if (proxyMode) {
        return;
      }
      const rawContent = resolveAssistantStreamDeltaText(evt) ?? "";
      if (!rawContent) {
        return;
      }
      const content = spokenFilter ? spokenFilter.push(rawContent) : rawContent;
      sawAssistantDelta = true;
      if (!content) {
        // Held back (a possible tag straddling this chunk) or a tag itself.
        return;
      }

      if (!wroteRole) {
        wroteRole = true;
        writeAssistantRoleChunk(res, { runId, model: chunkModel(evt.runId) });
      }
      if (continuationTimer) {
        armContinuationTimer();
      }
      writeAssistantContentChunk(res, {
        runId,
        model: chunkModel(evt.runId),
        content,
        finishReason: null,
      });
      return;
    }

    if (evt.stream === "lifecycle") {
      const phase = evt.data?.phase;
      if (phase === "error") {
        if (!telephony) {
          closeStream();
        }
        return;
      }
      if (phase === "end") {
        handleRunEnd();
      }
    }
  });

  res.on("close", () => {
    if (closed) {
      // Our own end(). The run-abort listener above skips it the same way.
      return;
    }
    // The caller went away mid-stream: stop writing. The listener registered
    // with the run aborts the turn itself.
    closed = true;
    if (continuationTimer) {
      clearTimeout(continuationTimer);
      continuationTimer = null;
    }
    unsubscribe();
    // A barge-in on a phone call is exactly this path: the provider cancels
    // the request while it is still speaking what we streamed. The next turn
    // compares the provider's copy against what we said, so what was said
    // must be recorded here too, not only on a clean close (mai, 2026-09-03:
    // the interruption entry never landed because the aborted reply was never
    // recorded). Nothing spoken leaves the previous reply in place.
    if (spokenFilter && telephony) {
      spokenFilter.finish();
      const spoken = spokenFilter.state.spokenText;
      if (spoken.trim()) {
        recordTelephonyReply(telephony.sessionKey, spoken, spokenFilter.state.pin ? { pinArmed: true } : undefined);
      } else if (spokenFilter.state.pin) {
        recordTelephonyReply(telephony.sessionKey, "", { pinArmed: true });
      }
    }
  });

  void (async () => {
    try {
      const result = await runAgent();
      recordCompletionUsage(clientTag, result);

      if (closed) {
        return;
      }

      if (proxyMode) {
        const proxy = resolveProxyResult(result);
        if (proxy.toolCalls.length > 0) {
          writeAssistantToolCallsChunk(res, {
            runId,
            model: chunkModel(runId),
            toolCalls: proxy.toolCalls,
          });
        } else {
          if (!wroteRole) {
            wroteRole = true;
            writeAssistantRoleChunk(res, { runId, model: chunkModel(runId) });
          }
          writeAssistantContentChunk(res, {
            runId,
            model: chunkModel(runId),
            content: proxy.content,
            finishReason: "stop",
          });
        }
        sawAssistantDelta = true;
      } else if (!sawAssistantDelta) {
        // No deltas from the primary run. If a continuation is pending (the
        // run ended at a tools_load with no spoken preamble), stay quiet --
        // the continuation carries the reply; writing the placeholder
        // fallback here would be spoken aloud on voice.
        const continuationAhead =
          awaitingContinuation ||
          (spanContinuations &&
            spansUsed < MAX_CONTINUATION_SPANS &&
            !!sessionKey &&
            !!peekAutoContinuationPending(sessionKey));
        if (!continuationAhead) {
          if (!wroteRole) {
            wroteRole = true;
            writeAssistantRoleChunk(res, { runId, model: chunkModel(runId) });
          }

          const wholeReply = telephony
            ? telephonyResponseText(result, sessionKey, runId)
            : agentResponseTextOrEmpty(result);
          const content = spokenFilter ? spokenFilter.push(wholeReply) : wholeReply;

          sawAssistantDelta = true;
          writeAssistantContentChunk(res, {
            runId,
            model: chunkModel(runId),
            content,
            finishReason: null,
            // Empty content on a chunk is honest but silent; the reason says
            // which kind of empty it was (#545).
            extra: emptyTurnField(resolveEmptyTurnReason({ result, producedText: content })),
          });
        }
      }
    } catch (err) {
      await reportImplicitPassthroughModelFailure({
        requestedModel,
        agentId,
        sessionKey,
        messageChannel,
        error: err,
      });
      // SSE headers are already flushed, so the HTTP status can't change here.
      // Surface the classified cause in the streamed content + the warn log so
      // the failure is diagnosable instead of an opaque "internal error".
      const classified = failureForCaller(classifyOpenAiHttpError(err), err, runId, ownerVisibility);
      logWarn(
        `openai-compat: streaming chat completion failed (status=${classified.status} ` +
          `code=${classified.body.error.code ?? "none"}` +
          `${classified.retryAfterSeconds ? ` retryAfter=${classified.retryAfterSeconds}s` : ""}): ${String(err)}`,
      );
      if (telephony) {
        recordContactFailure({ sessionKey, runId, error: err, message: failureForOwnersCard(err, runId) });
      }
      if (closed) {
        return;
      }
      if (telephony && !wroteRole) {
        wroteRole = true;
        writeAssistantRoleChunk(res, { runId, model: chunkModel(runId) });
      }
      writeAssistantContentChunk(res, {
        runId,
        model: chunkModel(runId),
        content: telephony ? CONTACT_FAILURE_TEXT : `Error: ${classified.body.error.message}`,
        finishReason: "stop",
      });
      emitAgentEvent({
        runId,
        stream: "lifecycle",
        data: { phase: "error" },
      });
      // A failed command never spans into a continuation -- close outright
      // (the emitted error event may not match an adopted runId).
      closeStream();
    } finally {
      // The primary command resolving is run end; let handleRunEnd decide
      // whether to close or span into a pending continuation. It no-ops if
      // the lifecycle handler already decided.
      handleRunEnd();
    }
  })();

  return true;
}
