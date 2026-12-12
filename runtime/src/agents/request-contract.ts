// The catalogue's request contract (catalog/request-contract.ts), held on every
// request where it is sent.
//
// A model's row says what its request may carry: its effort ladder, the
// parameters it refuses, its output cap and whether it takes a forced tool
// choice. Each caller used to decide those for itself, and a new model broke
// the paths that guessed: pi-ai writes reasoning effort "none" for a call with
// no level, which GPT-6.2 Astra and Sol refuse ("Supported values are: 'low',
// 'medium', 'high', 'xhigh', and 'max'"), and writes an effort for xAI's
// grok-build-0.1, which refuses the field ("does not support parameter
// reasoningEffort"). So the rule is applied once, here, at the transport seam
// every stream passes through (pi-api-registry.ts, the protocol proxy's fixed
// transports, and the chat turn's own WebSocket, Ollama and Vertex streams),
// for every path at once: chat turns, subagents, compaction, titles, helper
// chats, the provider Test and proxied requests. A model change the catalogue
// knows is then a catalogue change, not a code change on each path.
//
// Each change is logged once per model and field (evt=request-contract-held):
// it is the same on every call. A model with no catalogue row is sent as its
// caller built it.

import type { StreamFn } from "@earendil-works/pi-agent-core";
import type { Api, Model, StreamOptions } from "@earendil-works/pi-ai";
import { curatedRequestContract, isCuratedModel, isCuratedProvider } from "../catalog/curated-models.js";
import { hasRouterEffortLimits, limitEffortSpecForRouterId } from "../catalog/effort-ladder.js";
import { type ContractChange, holdOptions, holdRequest, type RequestContract } from "../catalog/request-contract.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { createTaggedLogger, type TaggedLogger } from "../logging/tagged-log.js";
import { resolveEffectiveAnthropicThinkingTarget } from "./providers/delegated-effort.js";
import {
  getDiscoveredModelMetadata,
  normalizeVerifiedCanonicalRef,
  resolveCuratedCanonicalTarget,
} from "./providers/discovered-model-metadata.js";
import { splitCanonicalRef } from "./providers/discovered-model-metadata.js";
import { getCachedRouterCapabilities } from "./providers/router-capabilities.js";

/** A model as the contract reads it: its row is found by provider and id, its wire by api. */
export type ModelRef = Pick<Model<Api>, "api" | "provider" | "id">;

let contractLog: TaggedLogger | undefined;
/** One line per model and field for the life of the process. */
const noted = new Set<string>();

function note(model: ModelRef, changes: readonly ContractChange[]): void {
  for (const change of changes) {
    const ref = `${model.provider}/${model.id}`;
    const key = `${ref}\u0000${change.field}`;
    if (noted.has(key)) {
      continue;
    }
    noted.add(key);
    contractLog ??= createTaggedLogger(createSubsystemLogger("agents/request-contract"), "request-contract");
    contractLog.info(
      { evt: "request-contract-held", model: ref, field: change.field, change: change.detail },
      "the catalogue row says the model refuses what the request carried",
    );
  }
}

/**
 * Logs a change made to hold a request to `model`'s row by a wire's own shaper, as the contract's own changes are
 * logged: the strict Anthropic endpoint's thinking, on a body served as another model (protocol-proxy-anthropic-swap.ts).
 */
export function noteRequestContractHeld(model: ModelRef, changes: readonly ContractChange[]): void {
  note(model, changes);
}

function resolveContractForModel(model: ModelRef): RequestContract | undefined {
  const direct = curatedRequestContract(model.provider, model.id, model.api);
  if (direct) {
    return direct;
  }
  const curatedTarget = resolveCuratedCanonicalTarget(model.provider, model.id);
  if (curatedTarget) {
    return curatedRequestContract(curatedTarget.provider, curatedTarget.modelId, model.api);
  }
  const meta = getDiscoveredModelMetadata(model.provider, model.id);
  const discoveredRef = normalizeVerifiedCanonicalRef(meta?.canonicalRef);
  if (discoveredRef) {
    const caps = meta?.routerCapabilities ?? getCachedRouterCapabilities(model.provider);
    if (
      caps?.thinking === "dropped" ||
      (model.api === "anthropic-messages" && caps?.nativeAnthropicWire === "dropped")
    ) {
      return undefined;
    }
    const parsed = splitCanonicalRef(discoveredRef);
    if (parsed) {
      const contract = curatedRequestContract(parsed.provider, parsed.modelId, model.api);
      // A synthesized channel model id (e.g. Antigravity `-high`) is held to its effort ceiling.
      return contract && hasRouterEffortLimits(meta)
        ? { ...contract, effort: limitEffortSpecForRouterId(contract.effort, meta) }
        : contract;
    }
  }
  if (model.api !== "anthropic-messages") {
    return undefined;
  }
  const target = resolveEffectiveAnthropicThinkingTarget({ provider: model.provider, modelId: model.id });
  if (!target) {
    return undefined;
  }
  return curatedRequestContract(target.provider, target.modelId, model.api);
}

/**
 * Holds a built request to `model`'s row, in place: for a body the runtime forwards as it is (the Responses forward
 * route, and the strict Anthropic endpoint's body served as another model). Returns the contract it was held to, or
 * undefined for a model with no row, whose request goes as it was built.
 */
export function holdRequestForModel(model: ModelRef, payload: unknown): RequestContract | undefined {
  const contract = resolveContractForModel(model);
  if (contract) {
    note(model, holdRequest(contract, payload));
  }
  return contract;
}

function isPromiseLike(value: unknown): value is PromiseLike<unknown> {
  return typeof (value as { then?: unknown } | undefined)?.then === "function";
}

/**
 * The stream options for `model` with its row's contract held: the caller's
 * own fields before the request is built, and the built request through an
 * `onPayload` that holds it twice, before the layers above see it (so a
 * payload log shows what is sent) and on whatever they return (so no layer can
 * put a refused value back). Unchanged for a model with no row.
 */
export function withRequestContract<TOptions extends StreamOptions>(
  model: ModelRef,
  options: TOptions | undefined,
): TOptions | undefined {
  const contract = resolveContractForModel(model);
  if (!contract) {
    return options;
  }
  const held = holdOptions(contract, options);
  note(model, held.changes);
  const apply = (payload: unknown) => note(model, holdRequest(contract, payload));
  const finalRequest = (next: unknown, built: unknown): unknown => {
    const request = next ?? built;
    apply(request);
    return request;
  };
  const upstream = held.options?.onPayload;
  return {
    ...held.options,
    onPayload: (payload: unknown, payloadModel: Model<Api>) => {
      apply(payload);
      const next = upstream?.(payload, payloadModel);
      return isPromiseLike(next)
        ? Promise.resolve(next).then((resolved) => finalRequest(resolved, payload))
        : finalRequest(next, payload);
    },
  } as TOptions;
}

const OPENAI_STRICT_TOOL_PROVIDERS = new Set(["openai", "openai-codex", "azure-openai", "azure-openai-responses"]);

function isDirectOpenAIBaseUrl(baseUrl: unknown): boolean {
  if (typeof baseUrl !== "string" || !baseUrl.trim()) {
    return false;
  }
  try {
    const host = new URL(baseUrl).hostname.toLowerCase();
    return host === "api.openai.com" || host === "chatgpt.com" || host.endsWith(".openai.azure.com");
  } catch {
    const normalized = baseUrl.toLowerCase();
    return (
      normalized.includes("api.openai.com") ||
      normalized.includes("chatgpt.com") ||
      normalized.includes(".openai.azure.com")
    );
  }
}

function isCuratedOpenAIResponsesModelId(modelId: unknown): boolean {
  if (typeof modelId !== "string") {
    return false;
  }
  const trimmed = modelId.trim();
  if (!trimmed) {
    return false;
  }
  if (isCuratedModel("openai", trimmed) || isCuratedModel("openai-codex", trimmed)) {
    return true;
  }
  const slash = trimmed.indexOf("/");
  if (slash > 0 && slash < trimmed.length - 1) {
    const bare = trimmed.slice(slash + 1);
    return isCuratedModel("openai", bare) || isCuratedModel("openai-codex", bare);
  }
  return false;
}

/**
 * Whether an outgoing Responses payload targets an OpenAI-family backend where
 * an omitted or `null` `strict` field on function tools defaults to server-side
 * strict mode (T-1212). Non-OpenAI `openai-responses` hosts (such as xAI or
 * Perplexity) stay untouched unless their row opts in via
 * `compat.supportsStrictMode: true`.
 *
 * Keep in step with `runtime/src/agents/providers/cliproxy-wire.ts`, which
 * keeps a zero-import mirror for standalone CLIProxyAPI wrapper calls under
 * `plugin-sdk/budgets/router-model-map.json`.
 */
export function shouldApplyOpenAIResponsesStrictDefault(model: {
  api?: unknown;
  provider?: unknown;
  id?: unknown;
  baseUrl?: unknown;
  compat?: unknown;
}): boolean {
  const compat =
    model.compat && typeof model.compat === "object" ? (model.compat as { supportsStrictMode?: unknown }) : undefined;
  if (compat?.supportsStrictMode === false) {
    return false;
  }
  if (model.api === "openai-codex-responses") {
    return true;
  }
  if (model.api !== "openai-responses") {
    return false;
  }
  if (compat?.supportsStrictMode === true) {
    return true;
  }
  if (typeof model.provider === "string" && OPENAI_STRICT_TOOL_PROVIDERS.has(model.provider.toLowerCase())) {
    return true;
  }
  if (isDirectOpenAIBaseUrl(model.baseUrl)) {
    return true;
  }
  if (
    typeof model.provider === "string" &&
    !isCuratedProvider(model.provider) &&
    isCuratedOpenAIResponsesModelId(model.id)
  ) {
    return true;
  }
  return false;
}

function normalizeResponsesFunctionToolStrictList(tools: unknown): void {
  if (!Array.isArray(tools)) {
    return;
  }
  for (const entry of tools) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      continue;
    }
    const tool = entry as Record<string, unknown>;
    if (tool.type === "function" && (tool.strict === undefined || tool.strict === null)) {
      tool.strict = false;
    }
  }
}

/**
 * Ensure every non-strict function tool in an OpenAI Responses / Codex Responses
 * payload carries an explicit `strict: false` (covering both top-level `tools`
 * and mid-session deferred `tool_search_output.tools` items). Explicit
 * `strict: true` (JSON-schema constrained sampling) and non-function tools are
 * left untouched.
 *
 * Keep in step with `runtime/src/agents/providers/cliproxy-wire.ts`.
 */
export function applyOpenAIResponsesFunctionToolsStrictDefault(payloadObj: Record<string, unknown>): void {
  normalizeResponsesFunctionToolStrictList(payloadObj.tools);
  if (!Array.isArray(payloadObj.input)) {
    return;
  }
  for (const item of payloadObj.input) {
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      continue;
    }
    const record = item as Record<string, unknown>;
    if (record.type === "tool_search_output") {
      normalizeResponsesFunctionToolStrictList(record.tools);
    }
  }
}

/**
 * Wraps `options.onPayload` at the transport seam so OpenAI Responses and Codex
 * Responses payloads (including non-curated ids, unsplit `cliproxy/gpt-*`, and
 * custom Responses connections through `getBuiltInApiProvider`) always send
 * explicit `strict: false` on non-strict function tools (T-1212). Applied twice
 * — before upstream `onPayload` hooks and again on their returned payload —
 * matching `withRequestContract`.
 */
export function withOpenAIResponsesStrictDefault<TOptions extends StreamOptions>(
  model: {
    api?: unknown;
    provider?: unknown;
    id?: unknown;
    baseUrl?: unknown;
    compat?: unknown;
  },
  options: TOptions | undefined,
): TOptions | undefined {
  if (!shouldApplyOpenAIResponsesStrictDefault(model)) {
    return options;
  }
  const apply = (payload: unknown): void => {
    if (payload && typeof payload === "object" && !Array.isArray(payload)) {
      applyOpenAIResponsesFunctionToolsStrictDefault(payload as Record<string, unknown>);
    }
  };
  const finalRequest = (next: unknown, built: unknown): unknown => {
    const request = next ?? built;
    apply(request);
    return request;
  };
  const upstream = options?.onPayload;
  return {
    ...options,
    onPayload: (payload: unknown, payloadModel: Model<Api>) => {
      apply(payload);
      const next = upstream?.(payload, payloadModel);
      return isPromiseLike(next)
        ? Promise.resolve(next).then((resolved) => finalRequest(resolved, payload))
        : finalRequest(next, payload);
    },
  } as TOptions;
}

/**
 * A stream that holds every request it sends to its row's contract: for a
 * transport that does not pass through the API registry (the chat turn's
 * OpenAI WebSocket, Ollama and Anthropic Vertex streams).
 */
export function withRequestContractStream(streamFn: StreamFn): StreamFn {
  return (model, context, options) =>
    streamFn(
      model,
      context,
      withOpenAIResponsesStrictDefault(
        model,
        withRequestContract(model, options as StreamOptions | undefined),
      ) as typeof options,
    );
}
