import type { StreamFn } from "@earendil-works/pi-agent-core";
import type { ProviderHeaders } from "@earendil-works/pi-ai";
import {
  clampEffortLevel,
  curatedAnthropicAdaptiveThinking,
  curatedEffortSpec,
  curatedRequestShape,
  curatedThinkingBindingForModelId,
  type EffortLevel,
  makerModelId,
} from "../../catalog/curated-models.js";
import type { PlayerOneConfig } from "../../config/config.js";
import { resolveProviderMessagesForward } from "../../plugins/provider-runtime.js";
import type { ProviderMessagesForward } from "../../plugins/types.js";
import { streamSimple } from "../pi-api-registry.js";
import {
  type ProviderCapabilityLookupOptions,
  requiresOpenAiCompatibleAnthropicToolPayload,
  resolveProviderCapabilities,
  usesOpenAiFunctionAnthropicToolSchema,
  usesOpenAiStringModeAnthropicToolChoice,
} from "../provider-capabilities.js";
import { resolveEffectiveAnthropicThinkingTarget } from "../providers/delegated-effort.js";
import { resolveCuratedCanonicalTarget } from "../providers/discovered-model-metadata.js";
import {
  type AnthropicThinkingPlan,
  planAnthropicThinking,
  shapeAnthropicPayload,
  thinkingBlockBinding,
} from "./anthropic-request-shape.js";
import { log } from "./logger.js";
import { readStreamAgentId, streamWithPayloadPatch } from "./stream-payload-utils.js";

type MessagesForwardWithSignInStream = ProviderMessagesForward & {
  wrapSignInStreamFn?: (
    baseStreamFn: StreamFn | undefined,
    params?: { agentId?: string; betas?: readonly string[]; onWarn?: (message: string) => void },
  ) => StreamFn;
};

function messagesForwardFor(
  model: { provider?: string; api?: string },
  credential: unknown,
): MessagesForwardWithSignInStream | undefined {
  if (!credential) {
    return undefined;
  }
  return resolveProviderMessagesForward({
    provider: model.provider ?? "",
    api: model.api,
    credential,
  }) as MessagesForwardWithSignInStream | undefined;
}

type CacheRetention = "none" | "short" | "long";
type AnthropicToolPayloadResolverOptions = ProviderCapabilityLookupOptions;

function parseHeaderList(value: unknown): string[] {
  if (typeof value !== "string") {
    return [];
  }
  return value
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
}

function mergeAnthropicBetaHeader(headers: ProviderHeaders | undefined, betas: string[]): ProviderHeaders {
  const merged = { ...headers };
  const existingKey = Object.keys(merged).find((key) => key.toLowerCase() === "anthropic-beta");
  const existing = existingKey ? parseHeaderList(merged[existingKey]) : [];
  const values = Array.from(new Set([...existing, ...betas]));
  const key = existingKey ?? "anthropic-beta";
  merged[key] = values.join(",");
  return merged;
}

function hasOpenAiAnthropicToolPayloadCompatFlag(model: { compat?: unknown }): boolean {
  if (!model.compat || typeof model.compat !== "object" || Array.isArray(model.compat)) {
    return false;
  }

  return (model.compat as { requiresOpenAiAnthropicToolPayload?: unknown }).requiresOpenAiAnthropicToolPayload === true;
}

function requiresAnthropicToolPayloadCompatibilityForModel(
  model: {
    api?: unknown;
    provider?: unknown;
    compat?: unknown;
  },
  options?: AnthropicToolPayloadResolverOptions,
): boolean {
  if (model.api !== "anthropic-messages") {
    return false;
  }

  if (typeof model.provider === "string" && requiresOpenAiCompatibleAnthropicToolPayload(model.provider, options)) {
    return true;
  }
  return hasOpenAiAnthropicToolPayloadCompatFlag(model);
}

function usesOpenAiFunctionAnthropicToolSchemaForModel(
  model: {
    provider?: unknown;
    compat?: unknown;
  },
  options?: AnthropicToolPayloadResolverOptions,
): boolean {
  if (typeof model.provider === "string" && usesOpenAiFunctionAnthropicToolSchema(model.provider, options)) {
    return true;
  }
  return hasOpenAiAnthropicToolPayloadCompatFlag(model);
}

function usesOpenAiStringModeAnthropicToolChoiceForModel(
  model: {
    provider?: unknown;
    compat?: unknown;
  },
  options?: AnthropicToolPayloadResolverOptions,
): boolean {
  if (typeof model.provider === "string" && usesOpenAiStringModeAnthropicToolChoice(model.provider, options)) {
    return true;
  }
  return hasOpenAiAnthropicToolPayloadCompatFlag(model);
}

function normalizeOpenAiFunctionAnthropicToolDefinition(tool: unknown): Record<string, unknown> | undefined {
  if (!tool || typeof tool !== "object" || Array.isArray(tool)) {
    return undefined;
  }

  const toolObj = tool as Record<string, unknown>;
  if (toolObj.function && typeof toolObj.function === "object") {
    return toolObj;
  }

  const rawName = typeof toolObj.name === "string" ? toolObj.name.trim() : "";
  if (!rawName) {
    return toolObj;
  }

  const functionSpec: Record<string, unknown> = {
    name: rawName,
    parameters:
      toolObj.input_schema && typeof toolObj.input_schema === "object"
        ? toolObj.input_schema
        : toolObj.parameters && typeof toolObj.parameters === "object"
          ? toolObj.parameters
          : { type: "object", properties: {} },
  };

  if (typeof toolObj.description === "string" && toolObj.description.trim()) {
    functionSpec.description = toolObj.description;
  }
  if (typeof toolObj.strict === "boolean") {
    functionSpec.strict = toolObj.strict;
  }

  return {
    type: "function",
    function: functionSpec,
  };
}

function normalizeOpenAiStringModeAnthropicToolChoice(toolChoice: unknown): unknown {
  if (!toolChoice || typeof toolChoice !== "object" || Array.isArray(toolChoice)) {
    return toolChoice;
  }

  const choice = toolChoice as Record<string, unknown>;
  if (choice.type === "auto") {
    return "auto";
  }
  if (choice.type === "none") {
    return "none";
  }
  if (choice.type === "required" || choice.type === "any") {
    return "required";
  }
  if (choice.type === "tool" && typeof choice.name === "string" && choice.name.trim()) {
    return {
      type: "function",
      function: { name: choice.name.trim() },
    };
  }

  return toolChoice;
}

export function resolveCacheRetention(
  extraParams: Record<string, unknown> | undefined,
  provider: string,
  modelId?: string,
): CacheRetention | undefined {
  const caps = resolveProviderCapabilities(provider);
  let isDirectDefaultShort =
    (caps.promptCachePolicy === "anthropic-native" && caps.anthropicRunToolPlan) ||
    caps.promptCachePolicy === "openai-responses";
  const hasExplicitOverride = extraParams?.cacheRetention !== undefined || extraParams?.cacheControlTtl !== undefined;
  const isExplicitOnly = caps.promptCachePolicy === "bedrock-converse" && hasExplicitOverride;

  if (!isDirectDefaultShort && !isExplicitOnly && modelId) {
    const curatedTarget = resolveCuratedCanonicalTarget(provider, modelId);
    if (curatedTarget) {
      const targetCaps = resolveProviderCapabilities(curatedTarget.provider);
      isDirectDefaultShort =
        (targetCaps.promptCachePolicy === "anthropic-native" && targetCaps.anthropicRunToolPlan) ||
        targetCaps.promptCachePolicy === "openai-responses";
    }
  }

  if (!isDirectDefaultShort && !isExplicitOnly) {
    return undefined;
  }

  const newVal = extraParams?.cacheRetention;
  if (newVal === "none" || newVal === "short" || newVal === "long") {
    return newVal;
  }

  const legacy = extraParams?.cacheControlTtl;
  if (legacy === "5m") {
    return "short";
  }
  if (legacy === "1h") {
    return "long";
  }

  return isDirectDefaultShort ? "short" : undefined;
}

export function createAnthropicToolPayloadCompatibilityWrapper(
  baseStreamFn: StreamFn | undefined,
  resolverOptions?: {
    config?: PlayerOneConfig;
    workspaceDir?: string;
    env?: NodeJS.ProcessEnv;
  },
): StreamFn {
  const underlying = baseStreamFn ?? streamSimple;
  return (model, context, streamOptions) => {
    const originalOnPayload = streamOptions?.onPayload;
    return underlying(model, context, {
      ...streamOptions,
      onPayload: (payload) => {
        if (
          payload &&
          typeof payload === "object" &&
          requiresAnthropicToolPayloadCompatibilityForModel(model, {
            config: resolverOptions?.config,
            workspaceDir: resolverOptions?.workspaceDir,
            env: resolverOptions?.env,
          })
        ) {
          const payloadObj = payload as Record<string, unknown>;
          if (
            Array.isArray(payloadObj.tools) &&
            usesOpenAiFunctionAnthropicToolSchemaForModel(model, {
              config: resolverOptions?.config,
              workspaceDir: resolverOptions?.workspaceDir,
              env: resolverOptions?.env,
            })
          ) {
            payloadObj.tools = payloadObj.tools
              .map((tool) => normalizeOpenAiFunctionAnthropicToolDefinition(tool))
              .filter((tool): tool is Record<string, unknown> => !!tool);
          }
          if (
            usesOpenAiStringModeAnthropicToolChoiceForModel(model, {
              config: resolverOptions?.config,
              workspaceDir: resolverOptions?.workspaceDir,
              env: resolverOptions?.env,
            })
          ) {
            payloadObj.tool_choice = normalizeOpenAiStringModeAnthropicToolChoice(payloadObj.tool_choice);
          }
        }
        return originalOnPayload?.(payload, model);
      },
    });
  };
}

/**
 * Generic `anthropic-messages` sign-in wire delegator.
 *
 * Delegates all provider-owned sign-in shaping (preamble, identity overlay,
 * tool-name guard, OAuth beta stripping, user-agent claim) to the active
 * provider extension's `messagesForward` hook (so custom rows like `my-claude`
 * and `plugins.enabled: false` still reach the extension's subscription wrapper
 * while core holds zero Anthropic subscription constants or logic).
 */
export function createAnthropicOAuthPreambleWrapper(
  baseStreamFn: StreamFn | undefined,
  options?: { agentId?: string; betas?: readonly string[] },
): StreamFn {
  const underlying = baseStreamFn ?? streamSimple;
  return (model, context, streamOptions) => {
    if (model.api !== "anthropic-messages" || !streamOptions?.apiKey) {
      return underlying(model, context, streamOptions);
    }
    const forward = messagesForwardFor(model, streamOptions.apiKey);
    if (!forward || forward.isSignInCredential?.(streamOptions.apiKey) !== true) {
      return underlying(model, context, streamOptions);
    }
    const agentId = options?.agentId ?? readStreamAgentId(streamOptions);
    if (forward.wrapSignInStreamFn) {
      return forward.wrapSignInStreamFn(underlying, {
        agentId,
        betas: options?.betas,
        onWarn: (message) => log.warn(message),
      })(model, context, streamOptions);
    }
    // Minimal fallback when a test stub supplies a plain ProviderMessagesForward
    // without `wrapSignInStreamFn`: apply only the hook's declared claim headers
    // and preamble.
    const claimed =
      forward.signInClaimHeaders?.({
        model,
        credential: streamOptions.apiKey, // secret-scan-ok: handed to provider hook, never logged
        headers: streamOptions.headers,
      }) ?? streamOptions.headers;
    const sendOptions = claimed === streamOptions.headers ? streamOptions : { ...streamOptions, headers: claimed };
    const preamble = forward.signInSystemPreamble;
    if (!preamble) {
      return underlying(model, context, sendOptions);
    }
    return streamWithPayloadPatch(underlying, model, context, sendOptions, (payloadObj) => {
      const existing = payloadObj.system;
      const userBlocks =
        typeof existing === "string"
          ? existing.trim()
            ? [{ type: "text", text: existing.trim() }]
            : []
          : Array.isArray(existing)
            ? existing.filter(
                (block) =>
                  block &&
                  typeof block === "object" &&
                  (block as { type?: unknown }).type === "text" &&
                  typeof (block as { text?: unknown }).text === "string" &&
                  (block as { text: string }).text !== preamble,
              )
            : [];
      payloadObj.system = [{ type: "text", text: preamble }, ...userBlocks];
    });
  };
}

// ---------------------------------------------------------------------------
// STOPGAP (#888): thinking blocks bound to the conversation prefix.
// ---------------------------------------------------------------------------

/** The beta that opens `thinking.block_binding`. */
const THINKING_BINDING_BETA = "thinking-binding-controls-2026-08-01";

/** STOPGAP (#888): the models that bind thinking blocks to the prefix; the row field `thinkingBinding` replaces this. */
export const THINKING_BINDING_STOPGAP_MODEL_IDS: ReadonlySet<string> = new Set([
  "claude-opus-5-5",
  "claude-fable-5-1",
  "claude-sonnet-5-5",
]);

/** A dated snapshot suffix, `-20260922` or `-2026-09-22`. */
const DATED_SNAPSHOT_SUFFIX = /^-(?:\d{8}|\d{4}-\d{2}-\d{2})$/;

/**
 * STOPGAP (#888): whether requests to this model, on an Anthropic Messages
 * provider, ask for a changed prefix's thinking blocks to be dropped. Matched
 * on the model maker's id in any provider's spelling: a gateway's
 * `<maker>/<id>` prefix goes, and a `.` reads as `-` (`claude-opus-5.5`).
 */
export function bindsThinkingToPrefixStopgap(modelId: string | undefined): boolean {
  if (!modelId) {
    return false;
  }
  const id = makerModelId(modelId);
  for (const base of THINKING_BINDING_STOPGAP_MODEL_IDS) {
    if (id === base || (id.startsWith(base) && DATED_SNAPSHOT_SUFFIX.test(id.slice(base.length)))) {
      return true;
    }
  }
  return false;
}

function withBindingStopgap(
  underlying: StreamFn,
  model: Parameters<StreamFn>[0],
  context: Parameters<StreamFn>[1],
  options: Parameters<StreamFn>[2],
): ReturnType<StreamFn> {
  const sendOptions = { ...options, headers: withAnthropicBeta(model, context, options, THINKING_BINDING_BETA) };
  return streamWithPayloadPatch(underlying, model, context, sendOptions, (payload) => {
    const thinking = payload.thinking as { type?: unknown; display?: unknown } | undefined;
    if (thinking !== undefined && thinking.type !== "adaptive" && thinking.type !== "enabled") {
      return;
    }
    const display = thinking && typeof thinking.display === "string" ? { display: thinking.display } : {};
    payload.thinking = { type: "adaptive", ...display, block_binding: thinkingBlockBinding() };
    delete payload.temperature;
    delete payload.top_p;
    delete payload.top_k;
  });
}

/**
 * The wire-level beta list pi-ai's Anthropic Messages client sends, plus any
 * sign-in betas declared by the active provider's `messagesForward` hook.
 */
function piAiClientBetas(
  model: Parameters<StreamFn>[0],
  context: Parameters<StreamFn>[1],
  options: Parameters<StreamFn>[2],
): string[] {
  const compat = (model.compat ?? {}) as { forceAdaptiveThinking?: boolean; supportsEagerToolInputStreaming?: boolean };
  const betas: string[] = [];
  const forward = messagesForwardFor(model, options?.apiKey);
  if (forward?.isSignInCredential?.(options?.apiKey) === true && forward.signInBetas?.length) {
    betas.push(...forward.signInBetas);
  }
  if (process.env.PLAYER_ONE_ANTHROPIC_CACHE_DIAGNOSIS === "1") {
    betas.push("cache-diagnosis-2026-04-07");
  }
  if ((context as { tools?: unknown[] }).tools?.length && compat.supportsEagerToolInputStreaming === false) {
    betas.push("fine-grained-tool-streaming-2025-05-14");
  }
  const interleaved = (options as { interleavedThinking?: boolean } | undefined)?.interleavedThinking ?? true;
  if (interleaved && compat.forceAdaptiveThinking !== true) {
    betas.push("interleaved-thinking-2025-05-14");
  }
  return betas;
}

/** `options.headers` with `beta` added to its anthropic-beta list, keeping every beta the request already sends. */
function withAnthropicBeta(
  model: Parameters<StreamFn>[0],
  context: Parameters<StreamFn>[1],
  options: Parameters<StreamFn>[2],
  beta: string,
): ProviderHeaders {
  const headers = options?.headers;
  const hasList = Object.keys(headers ?? {}).some((key) => key.toLowerCase() === "anthropic-beta");
  const usesVertexTransport = resolveProviderCapabilities(model.provider).usesAnthropicVertexTransport;
  const own = !hasList && !usesVertexTransport ? piAiClientBetas(model, context, options) : [];
  return mergeAnthropicBetaHeader(headers, [...own, beta]);
}

/**
 * Shapes an agent run's `anthropic-messages` request from the catalogue row
 * (`anthropic-request-shape.ts`), keyed purely on wire API and catalogue facts.
 */
export function createAnthropicEffortWrapper(
  baseStreamFn: StreamFn | undefined,
  thinkingLevel: string | undefined,
  options?: {
    keepThinkingWithoutLevel?: boolean;
    cfg?: PlayerOneConfig;
    canonicalRef?: string;
  },
): StreamFn {
  const underlying = baseStreamFn ?? streamSimple;
  const keep = options?.keepThinkingWithoutLevel === true && thinkingLevel === undefined;
  return (model, context, streamOptions) => {
    if (model.api !== "anthropic-messages") {
      return underlying(model, context, streamOptions);
    }
    const target = resolveEffectiveAnthropicThinkingTarget({
      provider: model.provider ?? "",
      modelId: model.id ?? "",
      ...(options?.canonicalRef ? { canonicalRef: options.canonicalRef } : {}),
      ...(options?.cfg !== undefined ? { cfg: options.cfg } : {}),
    });
    const effectiveProvider = target?.provider ?? model.provider;
    const effectiveModelId = target?.modelId ?? model.id ?? "";
    const spec = target?.spec;
    if (!spec || (!spec.levels.includes("adaptive") && spec.adaptive !== true)) {
      const binds =
        bindsThinkingToPrefixStopgap(model.id) || curatedThinkingBindingForModelId(model.id ?? "") === "prefix";
      return binds
        ? withBindingStopgap(underlying, model, context, streamOptions)
        : underlying(model, context, streamOptions);
    }
    const shape = curatedRequestShape(effectiveProvider, effectiveModelId);
    const level = clampEffortLevel((thinkingLevel ?? spec.default) as EffortLevel, spec);
    const plan: AnthropicThinkingPlan = keep ? { kind: "keep" } : planAnthropicThinking(level, spec, shape);
    const binds =
      shape?.thinkingBinding === "prefix" ||
      bindsThinkingToPrefixStopgap(model.id) ||
      bindsThinkingToPrefixStopgap(effectiveModelId);
    const sendOptions =
      binds && plan.kind === "adaptive"
        ? { ...streamOptions, headers: withAnthropicBeta(model, context, streamOptions, THINKING_BINDING_BETA) }
        : streamOptions;
    const ref = `${model.provider}/${model.id}`;
    return streamWithPayloadPatch(underlying, model, context, sendOptions, (payloadObj) =>
      shapeAnthropicPayload(payloadObj, { ref, plan, shape, binds }),
    );
  };
}

export function createBedrockNoCacheWrapper(baseStreamFn: StreamFn | undefined): StreamFn {
  const underlying = baseStreamFn ?? streamSimple;
  return (model, context, options) =>
    underlying(model, context, {
      ...options,
      cacheRetention: "none",
    });
}

/**
 * Whether a Bedrock model id names a Claude model. A catalogue row answers
 * from its own facts (`compat.anthropicAdaptiveThinking`); an id the catalogue
 * does not carry falls back to Bedrock's naming (`[<geo>.]anthropic.claude-...`).
 */
export function isAnthropicBedrockModel(modelId: string): boolean {
  if (curatedEffortSpec("amazon-bedrock", modelId)) {
    return curatedAnthropicAdaptiveThinking("amazon-bedrock", modelId);
  }
  const normalized = modelId.toLowerCase();
  return normalized.includes("anthropic.claude") || normalized.includes("anthropic/claude");
}
