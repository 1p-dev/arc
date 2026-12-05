import { randomUUID } from "node:crypto";
import type { AgentMessage, StreamFn } from "@earendil-works/pi-agent-core";
import type { ProviderHeaders } from "@earendil-works/pi-ai";
import { curatedContextWindow, curatedSystemRoleMessages } from "player-one/plugin-sdk/curated-models";
import {
  createAnthropicToolsCacheWrapper as createCoreAnthropicToolsCacheWrapper,
  streamSimple,
  streamWithPayloadPatch,
  SYSTEM_ENTRY_WIRE_STAMP,
} from "player-one/plugin-sdk/provider-stream";

function isAnthropicOAuthToken(apiKey: string | undefined): boolean {
  return Boolean(apiKey?.includes("sk-ant-oat"));
}

const ANTHROPIC_CONTEXT_1M_BETA = "context-1m-2025-08-07";
const NATIVE_1M_CONTEXT_TOKENS = 1_000_000;
const PI_AI_DEFAULT_ANTHROPIC_BETAS = [
  "fine-grained-tool-streaming-2025-05-14",
  "interleaved-thinking-2025-05-14",
] as const;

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

function hasNative1mContext(model: { provider?: string; id?: string; contextWindow?: number }): boolean {
  if (typeof model.contextWindow === "number" && model.contextWindow >= NATIVE_1M_CONTEXT_TOKENS) {
    return true;
  }
  const provider = model.provider?.trim();
  const id = model.id?.trim();
  if (!provider || !id) {
    return false;
  }
  const curatedWindow = curatedContextWindow(provider, id);
  return typeof curatedWindow === "number" && curatedWindow >= NATIVE_1M_CONTEXT_TOKENS;
}

function isAnthropicPublicApiBaseUrl(baseUrl: unknown): boolean {
  if (baseUrl == null) {
    return true;
  }
  if (typeof baseUrl !== "string" || !baseUrl.trim()) {
    return true;
  }
  try {
    return new URL(baseUrl).hostname.toLowerCase() === "api.anthropic.com";
  } catch {
    return baseUrl.toLowerCase().includes("api.anthropic.com");
  }
}

export function resolveAnthropicBetas(
  extraParams: Record<string, unknown> | undefined,
  provider: string,
  modelId: string,
  onWarn?: (message: string) => void,
): string[] | undefined {
  if (provider !== "anthropic") {
    return undefined;
  }
  const betas = new Set<string>();
  const configured = extraParams?.anthropicBeta;
  if (typeof configured === "string" && configured.trim()) {
    betas.add(configured.trim());
  } else if (Array.isArray(configured)) {
    for (const beta of configured) {
      if (typeof beta === "string" && beta.trim()) {
        betas.add(beta.trim());
      }
    }
  }

  if (extraParams?.context1m === true) {
    // The context-1m beta served the Claude 4 line. Every current Claude row
    // that has a 1M window serves it natively (the catalogue's contextWindow),
    // so the parameter asks for nothing (ruled 2026-09-24).
    onWarn?.(`ignoring context1m for ${provider}/${modelId}: its window is the catalogue's, served natively`);
  }

  return betas.size > 0 ? [...betas] : undefined;
}

/**
 * Public Anthropic API-key beta header wrapper (handles native-1M stripping and
 * pi-ai default beta preservation). OAuth subscription credentials are handled
 * separately by `subscription-stream.ts`.
 */
export function createAnthropicApiBetaHeadersWrapper(
  baseStreamFn: StreamFn | undefined,
  betas: readonly string[],
  onWarn?: (message: string) => void,
): StreamFn {
  const underlying = baseStreamFn ?? streamSimple;
  return (model, context, options) => {
    if (isAnthropicOAuthToken(options?.apiKey)) {
      return underlying(model, context, options);
    }
    const requestedContext1m = betas.includes(ANTHROPIC_CONTEXT_1M_BETA);
    const native1m = requestedContext1m && hasNative1mContext(model);
    const effectiveBetas = native1m ? betas.filter((beta) => beta !== ANTHROPIC_CONTEXT_1M_BETA) : betas;
    if (native1m) {
      onWarn?.(
        `ignoring ${ANTHROPIC_CONTEXT_1M_BETA} for ${model.provider}/${model.id}; 1M context is native by default`,
      );
    }
    if (effectiveBetas.length === 0) {
      return underlying(model, context, options);
    }
    const allBetas = [...new Set([...PI_AI_DEFAULT_ANTHROPIC_BETAS, ...effectiveBetas])];
    return underlying(model, context, {
      ...options,
      headers: mergeAnthropicBetaHeader(options?.headers, allBetas),
    });
  };
}

/** Public Anthropic tools-cache wrapper owned by the bundled `anthropic` extension. */
export function createAnthropicPublicToolsCacheWrapper(baseStreamFn: StreamFn | undefined): StreamFn {
  return createCoreAnthropicToolsCacheWrapper(baseStreamFn);
}

// ---------------------------------------------------------------------------
// Mid-conversation system-role messages (direct Anthropic Messages API).
// ---------------------------------------------------------------------------

type AnthropicPayloadMessage = {
  role?: unknown;
  content?: unknown;
};

function isPayloadTextBlock(value: unknown): value is { type: "text"; text: string } {
  return (
    !!value &&
    typeof value === "object" &&
    (value as { type?: unknown }).type === "text" &&
    typeof (value as { text?: unknown }).text === "string"
  );
}

function tagConvertedSystemEntry(message: unknown, tag: string): AgentMessage | undefined {
  if (!message || typeof message !== "object" || Array.isArray(message)) {
    return undefined;
  }
  const raw = message as Record<string, unknown>;
  if (raw.role !== "user") {
    return undefined;
  }
  if (raw[SYSTEM_ENTRY_WIRE_STAMP] !== true) {
    return undefined;
  }
  if (typeof raw.content === "string") {
    if (!raw.content.trim()) {
      return undefined;
    }
    return { ...raw, content: `${tag}${raw.content}` } as unknown as AgentMessage;
  }
  if (!Array.isArray(raw.content)) {
    return undefined;
  }
  const blocks = [...raw.content];
  const textIndex = blocks.findIndex((block) => isPayloadTextBlock(block) && block.text.trim().length > 0);
  if (textIndex === -1) {
    return undefined;
  }
  const block = blocks[textIndex] as { type: "text"; text: string };
  blocks[textIndex] = { ...block, text: `${tag}${block.text}` };
  return { ...raw, content: blocks } as unknown as AgentMessage;
}

function moveCacheBreakpointOntoUserTurn(promoted: AnthropicPayloadMessage[], userTurn: AnthropicPayloadMessage): void {
  const marked = promoted
    .flatMap((message) => (Array.isArray(message.content) ? message.content : []))
    .filter(
      (block): block is { cache_control: Record<string, unknown> } =>
        !!block &&
        typeof block === "object" &&
        !!(block as { cache_control?: unknown }).cache_control &&
        typeof (block as { cache_control?: unknown }).cache_control === "object",
    );
  if (marked.length === 0) {
    return;
  }
  if (typeof userTurn.content === "string") {
    if (!userTurn.content) {
      return;
    }
    userTurn.content = [{ type: "text", text: userTurn.content }];
  }
  const target = Array.isArray(userTurn.content) ? userTurn.content.at(-1) : undefined;
  if (!target || typeof target !== "object" || Array.isArray(target)) {
    return;
  }
  const control = marked.find((block) => block.cache_control.ttl === "1h")?.cache_control ?? marked[0].cache_control;
  for (const block of marked) {
    delete (block as { cache_control?: unknown }).cache_control;
  }
  (target as Record<string, unknown>).cache_control = { ...control };
}

/**
 * Strip the request tag from every tagged payload message, then flip the
 * placement-legal ones to `role: "system"`. Exported for tests.
 */
export function promoteTaggedAnthropicSystemRoleMessages(payload: Record<string, unknown>, tag: string): void {
  const messages = payload.messages;
  if (!Array.isArray(messages)) {
    return;
  }

  const tagged = new Set<number>();
  for (let index = 0; index < messages.length; index += 1) {
    const message = messages[index] as AnthropicPayloadMessage;
    if (!message || typeof message !== "object" || message.role !== "user") {
      continue;
    }
    if (typeof message.content === "string") {
      if (message.content.startsWith(tag)) {
        message.content = message.content.slice(tag.length);
        tagged.add(index);
      }
      continue;
    }
    if (!Array.isArray(message.content)) {
      continue;
    }
    let found = false;
    let textOnly = true;
    for (const block of message.content) {
      if (!isPayloadTextBlock(block)) {
        textOnly = false;
        continue;
      }
      if (block.text.startsWith(tag)) {
        block.text = block.text.slice(tag.length);
        found = true;
      }
    }
    if (found && textOnly) {
      tagged.add(index);
    }
  }
  if (tagged.size === 0) {
    return;
  }

  let index = 0;
  while (index < messages.length) {
    if (!tagged.has(index)) {
      index += 1;
      continue;
    }
    let end = index;
    while (tagged.has(end + 1)) {
      end += 1;
    }
    const previous = index > 0 ? (messages[index - 1] as AnthropicPayloadMessage) : undefined;
    const next = end + 1 < messages.length ? (messages[end + 1] as AnthropicPayloadMessage) : undefined;
    const followsUserTurn = previous !== undefined && previous.role === "user";
    const precedesAssistantOrEnd = next === undefined || next.role === "assistant";
    if (previous && followsUserTurn && precedesAssistantOrEnd) {
      for (let i = index; i <= end; i += 1) {
        (messages[i] as AnthropicPayloadMessage).role = "system";
      }
      moveCacheBreakpointOntoUserTurn(messages.slice(index, end + 1) as AnthropicPayloadMessage[], previous);
    }
    index = end + 1;
  }
}

export function createAnthropicSystemRoleMessagesWrapper(
  baseStreamFn: StreamFn | undefined,
  onDebug?: (message: string) => void,
): StreamFn {
  const underlying = baseStreamFn ?? streamSimple;
  return (model, context, options) => {
    if (
      model.api !== "anthropic-messages" ||
      model.provider !== "anthropic" ||
      !isAnthropicPublicApiBaseUrl(model.baseUrl) ||
      !curatedSystemRoleMessages("anthropic", model.id ?? "")
    ) {
      return underlying(model, context, options);
    }
    const messages = (context as { messages?: unknown }).messages;
    if (!Array.isArray(messages)) {
      return underlying(model, context, options);
    }
    const tag = `[[oc-system-role:${randomUUID()}]]`;
    let taggedCount = 0;
    const nextMessages = messages.map((message) => {
      const taggedMessage = tagConvertedSystemEntry(message, tag);
      if (taggedMessage) {
        taggedCount += 1;
        return taggedMessage;
      }
      return message;
    });
    if (taggedCount === 0) {
      return underlying(model, context, options);
    }
    const nextContext = {
      ...(context as unknown as Record<string, unknown>),
      messages: nextMessages,
    } as unknown as typeof context;
    return streamWithPayloadPatch(underlying, model, nextContext, options, (payloadObj) => {
      promoteTaggedAnthropicSystemRoleMessages(payloadObj, tag);
      const promoted = Array.isArray(payloadObj.messages)
        ? payloadObj.messages.filter((message) => (message as AnthropicPayloadMessage | undefined)?.role === "system")
            .length
        : 0;
      onDebug?.(
        `anthropic system-role messages: candidates=${taggedCount} promoted=${promoted} model=${model.provider}/${model.id}`,
      );
    });
  };
}

/** Compose public Anthropic API-key stream wrappers (tools cache, API beta headers, system-role messages). */
export function wrapAnthropicPublicStreamFn(params: {
  streamFn: StreamFn | undefined;
  provider: string;
  modelId: string;
  extraParams?: Record<string, unknown>;
  onWarn?: (message: string) => void;
  onDebug?: (message: string) => void;
}): StreamFn {
  const betas = resolveAnthropicBetas(params.extraParams, params.provider, params.modelId, params.onWarn);
  let streamFn = createAnthropicPublicToolsCacheWrapper(params.streamFn);
  if (betas?.length) {
    streamFn = createAnthropicApiBetaHeadersWrapper(streamFn, betas, params.onWarn);
  }
  return createAnthropicSystemRoleMessagesWrapper(streamFn, params.onDebug);
}
