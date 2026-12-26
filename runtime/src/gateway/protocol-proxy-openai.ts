import { randomUUID } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import type {
  Api,
  AssistantMessage,
  Context,
  ImageContent,
  Message,
  Model,
  ProviderStreamOptions,
  TextContent,
  Tool,
  ToolCall,
  ToolResultMessage,
  Usage,
} from "@earendil-works/pi-ai";
import type { PlayerOneConfig } from "../config/config.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { resolveProviderResponsesForward } from "../plugins/provider-runtime.js";
import type { ProviderResponsesForward } from "../plugins/types.js";
import { textFromUnknown } from "../shared/unknown-text.js";
import { apiKeyModelRefusal, resolveProxyCallerPolicy } from "./harness-pool/api-key-policy.js";
import { proxyRequestTurnUseContext } from "./harness-pool/key-turn-context.js";
import { qualifyHarnessModel } from "./harness-pool/model-id.js";
import { poolStopError, withReadersRefusal } from "./harness-pool/no-account-why.js";
import { openHarnessPool, type HarnessPool } from "./harness-pool/pool.js";
import { resolveHarnessRequestModel } from "./harness-pool/request-model.js";
import { servedFromHarnessList } from "./harness-pool/translated.js";
import { sendJson, setSseHeaders } from "./http-common.js";
import {
  chatToolCall,
  customCallAsFunction,
  customToolChoiceAsFunction,
  customToolsAsFunctions,
} from "./protocol-proxy-custom-tools.js";
import { parseProtocolProxyModel } from "./protocol-proxy-endpoints.js";
import { proxyErrorFromAssistantMessage, readProxyStreamFailure } from "./protocol-proxy-failure.js";
import { listProtocolProxyModels, runProtocolProxyModel, type ProtocolProxyModel } from "./protocol-proxy-inference.js";
import { logProxyEventOnce, PROXY_LOG_EVENTS } from "./protocol-proxy-log-events.js";
import {
  noteTextFormat,
  nonFunctionToolRefusal,
  parsePromptCacheKey,
  scopePromptCacheKey,
  unsupportedInputItemRefusal,
  withoutHostedTools,
  type DroppedResponsesFeatures,
} from "./protocol-proxy-responses-compat.js";
import { forwardResponsesToOpenAi } from "./protocol-proxy-responses-forward.js";
import {
  refuseStatefulResponsesRequest,
  scopedResponsesSession,
  summariseResponsesPrompt,
} from "./protocol-proxy-responses-wire.js";
import { pinKey, pinnedProfileFor } from "./protocol-proxy-session-pin.js";
import {
  addBase64Image,
  announceDropped,
  applyReasoningEffort,
  assertRequestOpen,
  assistantMessage,
  contentText,
  createIdleAbortScope,
  DEFAULT_MAX_BODY_BYTES,
  hasImages,
  isObject,
  isSystemRole,
  narrowToolsForRefusedChoice,
  NON_STREAMING_TIMEOUT_MS,
  normalizeToolSchema,
  optionalFiniteNumber,
  optionalPositiveInteger,
  parseDataImage,
  parseToolArguments,
  providerFailureMessage,
  providerFailureRetryAfterHeader,
  providerFailureStatus,
  providerUpstreamStatus,
  ProtocolRequestError,
  readBody,
  recordProxyCall,
  requiredString,
  resolveRequestModel,
  resolveToolChoiceForApi,
  STREAM_IDLE_TIMEOUT_MS,
  STREAM_TOTAL_TIMEOUT_MS,
  summariseRequestPrompt,
  textAndToolCalls,
  TOOL_NAME_PATTERN,
  asString,
  type ImageBudget,
  type JsonObject,
  type ProxyUsageKey,
  type RawToolChoice,
} from "./protocol-proxy-shared.js";
import { createStreamWriter, guardFlush, StreamStalledError } from "./protocol-proxy-stream-writer.js";
import type { PromptSummary } from "./usage-db/prompt-summary.js";

const log = createSubsystemLogger("gateway/protocol-proxy-openai");

type RawOpenAiOptions = {
  cfg?: PlayerOneConfig;
  maxBodyBytes?: number;
  /** The scoped key that authorised the call, for usage attribution (#427). */
  apiKey?: ProxyUsageKey;
};

type ParsedRequest = {
  requestedModel: string;
  context: Context;
  stream: boolean;
  maxTokens?: number;
  temperature?: number;
  reasoningEffort?: "low" | "medium" | "high";
  toolChoice?: RawToolChoice;
  /** The caller's `prompt_cache_key`, when it is a plain identifier. */
  promptCacheKey?: string;
  /** Request features accepted and left out, to be named on the response. */
  dropped: DroppedResponsesFeatures;
};

type ParsedChatRequest = ParsedRequest & {
  /** The tools the caller declared as `custom`, whose calls go back to it as custom calls. */
  customNames: ReadonlySet<string>;
};

function parseTools(value: unknown): Tool[] | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (!Array.isArray(value)) {
    throw new ProtocolRequestError(400, `\`tools\` must be an array.`);
  }
  const tools: Tool[] = [];
  const names = new Set<string>();
  for (const [index, raw] of value.entries()) {
    if (!isObject(raw) || raw.type !== "function") {
      throw new ProtocolRequestError(400, nonFunctionToolRefusal(index, raw));
    }
    const nested = isObject(raw.function) ? raw.function : raw;
    const name = requiredString(nested.name, `tools[${index}].name`);
    if (!TOOL_NAME_PATTERN.test(name)) {
      throw new ProtocolRequestError(400, `Invalid function tool name "${name}".`);
    }
    if (names.has(name)) {
      throw new ProtocolRequestError(400, `Duplicate function tool name "${name}".`);
    }
    names.add(name);
    tools.push({
      name,
      description: asString(nested.description) ?? "",
      parameters: normalizeToolSchema(nested.parameters),
    });
  }
  return tools.length > 0 ? tools : undefined;
}

function parseToolChoice(value: unknown): RawToolChoice | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (value === "auto" || value === "none" || value === "required") {
    return value;
  }
  if (!isObject(value) || value.type !== "function") {
    throw new ProtocolRequestError(400, "Unsupported `tool_choice`.");
  }
  const nested = isObject(value.function) ? value.function : value;
  const name = requiredString(nested.name, "tool_choice.name");
  if (!TOOL_NAME_PATTERN.test(name)) {
    throw new ProtocolRequestError(400, `Invalid function tool name "${name}".`);
  }
  return { type: "function", name };
}

/** A string field carried as sent: empty is a value, only a non-string is missing. */
function verbatimString(value: unknown, label: string): string {
  if (typeof value !== "string") {
    throw new ProtocolRequestError(400, `Missing required field: \`${label}\`.`);
  }
  return value;
}

function parseContent(params: {
  content: unknown;
  budget: ImageBudget;
  label: string;
  allowImages: boolean;
  /**
   * Carry text parts as sent, empty and with their whitespace. A tool's output
   * is the tool's own bytes, and the plain-string form is already carried that
   * way; an array of parts must not differ from it.
   */
  verbatimText?: boolean;
}): string | Array<TextContent | ImageContent> {
  if (typeof params.content === "string") {
    return params.content;
  }
  if (!Array.isArray(params.content)) {
    throw new ProtocolRequestError(400, `${params.label} must be text or a content array.`);
  }
  const content: Array<TextContent | ImageContent> = [];
  for (const [index, raw] of params.content.entries()) {
    if (!isObject(raw)) {
      throw new ProtocolRequestError(400, `${params.label}[${index}] is invalid.`);
    }
    if (raw.type === "text" || raw.type === "input_text" || raw.type === "output_text") {
      content.push({
        type: "text",
        text: params.verbatimText
          ? verbatimString(raw.text, `${params.label}[${index}].text`)
          : requiredString(raw.text, `${params.label}[${index}].text`),
      });
      continue;
    }
    if (raw.type === "image_url") {
      if (!params.allowImages) {
        throw new ProtocolRequestError(400, "Images are accepted only in user/tool input.");
      }
      const imageUrl = isObject(raw.image_url) ? raw.image_url.url : raw.image_url;
      const url = requiredString(imageUrl, `${params.label}[${index}].image_url`);
      content.push(parseDataImage(url, params.budget, `${params.label}[${index}]`));
      continue;
    }
    if (raw.type === "input_image") {
      if (!params.allowImages) {
        throw new ProtocolRequestError(400, "Images are accepted only in user/tool input.");
      }
      if (typeof raw.image_url === "string") {
        content.push(parseDataImage(raw.image_url, params.budget, `${params.label}[${index}]`));
        continue;
      }
      const source = isObject(raw.source) ? raw.source : undefined;
      if (source?.type === "url") {
        throw new ProtocolRequestError(400, "Remote image URLs are not accepted.");
      }
      if (source?.type !== "base64") {
        throw new ProtocolRequestError(400, `${params.label}[${index}] is invalid.`);
      }
      content.push(
        addBase64Image({
          data: requiredString(source.data, `${params.label}[${index}].source.data`),
          mimeType: requiredString(source.media_type, `${params.label}[${index}].source.media_type`),
          budget: params.budget,
          label: `${params.label}[${index}]`,
        }),
      );
      continue;
    }
    if (raw.type === "input_file") {
      throw new ProtocolRequestError(400, "File inputs are not supported by the raw endpoint.");
    }
    throw new ProtocolRequestError(400, `Unsupported content part "${textFromUnknown(raw.type ?? "unknown")}".`);
  }
  return content;
}

/** A function call's output: text, or the content array Codex sends when a tool returns an image. */
function toolOutputContent(value: unknown, budget: ImageBudget, label: string): Array<TextContent | ImageContent> {
  if (typeof value === "string") {
    return [{ type: "text", text: value }];
  }
  if (!Array.isArray(value)) {
    throw new ProtocolRequestError(400, `${label} must be text or a content array.`);
  }
  const parts = parseContent({ content: value, budget, label, allowImages: true, verbatimText: true });
  return typeof parts === "string" ? [{ type: "text", text: parts }] : parts;
}

function chatMessagesToContext(params: { messages: unknown; model: Model<Api>; tools?: Tool[] }): Context {
  if (!Array.isArray(params.messages) || params.messages.length === 0) {
    throw new ProtocolRequestError(400, `\`messages\` must be a non-empty array.`);
  }
  const budget: ImageBudget = { count: 0, bytes: 0 };
  const system: string[] = [];
  const messages: Message[] = [];
  const toolNames = new Map<string, string>();
  const baseTimestamp = Date.now();

  for (const [index, raw] of params.messages.entries()) {
    if (!isObject(raw)) {
      throw new ProtocolRequestError(400, `messages[${index}] is invalid.`);
    }
    const role = requiredString(raw.role, `messages[${index}].role`);
    const timestamp = baseTimestamp + index;
    if (isSystemRole(role)) {
      const content = parseContent({
        content: raw.content,
        budget,
        label: `messages[${index}].content`,
        allowImages: false,
      });
      const text = contentText(content).trim();
      if (text) {
        system.push(text);
      }
      continue;
    }
    if (role === "user") {
      messages.push({
        role: "user",
        content: parseContent({
          content: raw.content,
          budget,
          label: `messages[${index}].content`,
          allowImages: true,
        }),
        timestamp,
      });
      continue;
    }
    if (role === "assistant") {
      const blocks: Array<TextContent | ToolCall> = [];
      if (raw.content !== null && raw.content !== undefined) {
        const parsed = parseContent({
          content: raw.content,
          budget,
          label: `messages[${index}].content`,
          allowImages: false,
        });
        const text = contentText(parsed);
        if (text) {
          blocks.push({ type: "text", text });
        }
      }
      if (raw.tool_calls !== undefined) {
        if (!Array.isArray(raw.tool_calls)) {
          throw new ProtocolRequestError(400, `messages[${index}].tool_calls must be an array.`);
        }
        for (const [toolIndex, sentCall] of raw.tool_calls.entries()) {
          const rawCall = customCallAsFunction(sentCall, `messages[${index}].tool_calls[${toolIndex}]`);
          if (!isObject(rawCall) || !isObject(rawCall.function)) {
            throw new ProtocolRequestError(400, `messages[${index}].tool_calls[${toolIndex}] is invalid.`);
          }
          const id = requiredString(rawCall.id, `messages[${index}].tool_calls[${toolIndex}].id`);
          const name = requiredString(
            rawCall.function.name,
            `messages[${index}].tool_calls[${toolIndex}].function.name`,
          );
          toolNames.set(id, name);
          blocks.push({
            type: "toolCall",
            id,
            name,
            arguments: parseToolArguments(
              rawCall.function.arguments,
              `messages[${index}].tool_calls[${toolIndex}].function.arguments`,
            ),
          });
        }
      }
      if (blocks.length === 0) {
        blocks.push({ type: "text", text: "" });
      }
      messages.push(assistantMessage({ model: params.model, content: blocks, timestamp }));
      continue;
    }
    if (role === "tool") {
      const toolCallId = requiredString(raw.tool_call_id, `messages[${index}].tool_call_id`);
      const toolName = asString(raw.name)?.trim() || toolNames.get(toolCallId);
      if (!toolName) {
        throw new ProtocolRequestError(400, `messages[${index}] cannot resolve its function tool name.`);
      }
      const content = parseContent({
        content: raw.content,
        budget,
        label: `messages[${index}].content`,
        allowImages: true,
        verbatimText: true,
      });
      messages.push({
        role: "toolResult",
        toolCallId,
        toolName,
        content: typeof content === "string" ? [{ type: "text", text: content }] : content,
        isError: false,
        timestamp,
      } satisfies ToolResultMessage);
      continue;
    }
    throw new ProtocolRequestError(400, `Unsupported message role "${role}".`);
  }

  if (!messages.some((message) => message.role === "user" || message.role === "toolResult")) {
    throw new ProtocolRequestError(400, "At least one user or tool result message is required.");
  }
  if (hasImages(messages) && !params.model.input.includes("image")) {
    throw new ProtocolRequestError(400, "The selected model does not accept image input.");
  }
  return {
    ...(system.length > 0 ? { systemPrompt: system.join("\n\n") } : {}),
    messages,
    ...(params.tools ? { tools: params.tools } : {}),
  };
}

function responsesInputToContext(params: {
  input: unknown;
  instructions: unknown;
  model: Model<Api>;
  tools?: Tool[];
  dropped: DroppedResponsesFeatures;
}): Context {
  const budget: ImageBudget = { count: 0, bytes: 0 };
  const system: string[] = [];
  const messages: Message[] = [];
  const toolNames = new Map<string, string>();
  const baseTimestamp = Date.now();
  const instructions = asString(params.instructions)?.trim();
  if (instructions) {
    system.push(instructions);
  }

  if (typeof params.input === "string") {
    messages.push({ role: "user", content: params.input, timestamp: baseTimestamp });
  } else if (Array.isArray(params.input)) {
    for (const [index, raw] of params.input.entries()) {
      if (!isObject(raw)) {
        throw new ProtocolRequestError(400, `input[${index}] is invalid.`);
      }
      if (raw.type === "item_reference") {
        throw new ProtocolRequestError(400, "Responses item references are not supported.");
      }
      if (raw.type === "reasoning") {
        // Opaque provider state (encrypted content) this endpoint holds none of.
        params.dropped.add("reasoning-items");
        continue;
      }
      if (raw.type === "function_call") {
        const id = asString(raw.call_id)?.trim() || asString(raw.id)?.trim() || `call_${randomUUID()}`;
        const name = requiredString(raw.name, `input[${index}].name`);
        toolNames.set(id, name);
        messages.push(
          assistantMessage({
            model: params.model,
            timestamp: baseTimestamp + index,
            content: [
              {
                type: "toolCall",
                id,
                name,
                arguments: parseToolArguments(raw.arguments, `input[${index}].arguments`),
              },
            ],
          }),
        );
        continue;
      }
      if (raw.type === "function_call_output") {
        const callId = requiredString(raw.call_id, `input[${index}].call_id`);
        const toolName = asString(raw.name)?.trim() || toolNames.get(callId);
        if (!toolName) {
          throw new ProtocolRequestError(400, `input[${index}] cannot resolve its function tool name.`);
        }
        messages.push({
          role: "toolResult",
          toolCallId: callId,
          toolName,
          content: toolOutputContent(raw.output, budget, `input[${index}].output`),
          isError: false,
          timestamp: baseTimestamp + index,
        });
        continue;
      }
      const role = asString(raw.role)?.trim();
      if (raw.type !== "message" && !role) {
        throw new ProtocolRequestError(400, unsupportedInputItemRefusal(index, raw));
      }
      if (!isSystemRole(role) && role !== "user" && role !== "assistant") {
        throw new ProtocolRequestError(400, `Unsupported Responses role "${String(role)}".`);
      }
      const content = parseContent({
        content: raw.content,
        budget,
        label: `input[${index}].content`,
        allowImages: role === "user",
      });
      if (isSystemRole(role)) {
        const text = contentText(content).trim();
        if (text) {
          system.push(text);
        }
      } else if (role === "assistant") {
        messages.push(
          assistantMessage({
            model: params.model,
            timestamp: baseTimestamp + index,
            content: [{ type: "text", text: contentText(content) }],
          }),
        );
      } else {
        messages.push({
          role: "user",
          content,
          timestamp: baseTimestamp + index,
        });
      }
    }
  } else {
    throw new ProtocolRequestError(400, `\`input\` must be text or an item array.`);
  }

  if (messages.length === 0) {
    throw new ProtocolRequestError(400, "Responses input is empty.");
  }
  if (hasImages(messages) && !params.model.input.includes("image")) {
    throw new ProtocolRequestError(400, "The selected model does not accept image input.");
  }
  return {
    ...(system.length > 0 ? { systemPrompt: system.join("\n\n") } : {}),
    messages,
    ...(params.tools ? { tools: params.tools } : {}),
  };
}

function parseReasoningEffort(value: unknown): "low" | "medium" | "high" | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (value === "low" || value === "medium" || value === "high") {
    return value;
  }
  throw new ProtocolRequestError(400, "Unsupported reasoning effort.");
}

function parseChatRequest(body: unknown, resolved: ProtocolProxyModel): ParsedChatRequest {
  if (!isObject(body)) {
    throw new ProtocolRequestError(400, "Request body must be a JSON object.");
  }
  if (body.n !== undefined && body.n !== 1) {
    throw new ProtocolRequestError(400, "Only `n: 1` is supported.");
  }
  if (body.store === true) {
    throw new ProtocolRequestError(400, "Stored completions are not supported.");
  }
  const { tools: functionTools, customNames } = customToolsAsFunctions(body.tools);
  const tools = parseTools(functionTools);
  return {
    requestedModel: requiredString(body.model, "model"),
    context: chatMessagesToContext({ messages: body.messages, model: resolved.model, tools }),
    stream: body.stream === true,
    maxTokens:
      optionalPositiveInteger(body.max_completion_tokens, "max_completion_tokens") ??
      optionalPositiveInteger(body.max_tokens, "max_tokens"),
    temperature: optionalFiniteNumber(body.temperature, "temperature"),
    reasoningEffort: parseReasoningEffort(body.reasoning_effort),
    toolChoice: parseToolChoice(customToolChoiceAsFunction(body.tool_choice)),
    promptCacheKey: parsePromptCacheKey(body.prompt_cache_key),
    dropped: new Set(),
    customNames,
  };
}

function parseResponsesRequest(body: unknown, resolved: ProtocolProxyModel): ParsedRequest {
  if (!isObject(body)) {
    throw new ProtocolRequestError(400, "Request body must be a JSON object.");
  }
  if (body.store === true) {
    throw new ProtocolRequestError(400, "Stored Responses state is not supported.");
  }
  if (body.previous_response_id !== undefined) {
    throw new ProtocolRequestError(400, "previous_response_id is not supported; send the full input history.");
  }
  if (body.max_tool_calls !== undefined) {
    throw new ProtocolRequestError(400, "max_tool_calls is not supported.");
  }
  const reasoning = isObject(body.reasoning) ? body.reasoning : undefined;
  const dropped: DroppedResponsesFeatures = new Set();
  const tools = parseTools(withoutHostedTools(body.tools, dropped));
  noteTextFormat(body.text, dropped);
  return {
    requestedModel: requiredString(body.model, "model"),
    context: responsesInputToContext({
      input: body.input,
      instructions: body.instructions,
      model: resolved.model,
      tools,
      dropped,
    }),
    stream: body.stream === true,
    maxTokens: optionalPositiveInteger(body.max_output_tokens, "max_output_tokens"),
    temperature: optionalFiniteNumber(body.temperature, "temperature"),
    reasoningEffort: parseReasoningEffort(reasoning?.effort),
    toolChoice: parseToolChoice(body.tool_choice),
    promptCacheKey: parsePromptCacheKey(body.prompt_cache_key),
    dropped,
  };
}

function streamOptionsForRequest(params: {
  parsed: ParsedRequest;
  resolved: ProtocolProxyModel;
  signal: AbortSignal;
  /** The key that authorised the call: a caller's cache key is only ever sent scoped to it. */
  callingKey: ProxyUsageKey | undefined;
}): Omit<ProviderStreamOptions, "apiKey"> {
  const { parsed, resolved } = params;
  const options: ProviderStreamOptions = {
    signal: params.signal,
    timeoutMs: parsed.stream ? STREAM_IDLE_TIMEOUT_MS : NON_STREAMING_TIMEOUT_MS,
    maxRetries: 0,
    ...(parsed.maxTokens !== undefined ? { maxTokens: parsed.maxTokens } : {}),
    ...(parsed.temperature !== undefined ? { temperature: parsed.temperature } : {}),
    // With no key identity there is nothing to scope the caller's value to, so
    // none is sent.
    ...(parsed.promptCacheKey && params.callingKey
      ? { sessionId: scopePromptCacheKey(params.callingKey.id, parsed.promptCacheKey) }
      : {}),
  };
  const toolChoice = resolveToolChoiceForApi(resolved.model, parsed.toolChoice);
  if (toolChoice !== undefined) {
    options.toolChoice = toolChoice;
  }
  applyReasoningEffort(options, resolved.model.api, parsed.reasoningEffort);
  return options;
}

function openAiUsage(usage: Usage): {
  prompt_tokens: number;
  completion_tokens: number;
  total_tokens: number;
} {
  return {
    prompt_tokens: usage.input + usage.cacheRead + usage.cacheWrite,
    completion_tokens: usage.output,
    total_tokens: usage.totalTokens,
  };
}

function responsesUsage(usage: Usage): {
  input_tokens: number;
  output_tokens: number;
  total_tokens: number;
} {
  return {
    input_tokens: usage.input + usage.cacheRead + usage.cacheWrite,
    output_tokens: usage.output,
    total_tokens: usage.totalTokens,
  };
}

function finishReason(message: AssistantMessage): "stop" | "length" | "tool_calls" {
  if (message.stopReason === "length") {
    return "length";
  }
  if (message.stopReason === "toolUse") {
    return "tool_calls";
  }
  return "stop";
}

function openAiErrorTypeForStatus(status: number): string {
  return status === 403
    ? "permission_error"
    : status === 404
      ? "not_found_error"
      : status === 429
        ? "rate_limit_error"
        : status === 503
          ? "overloaded_error"
          : status >= 500
            ? "api_error"
            : "invalid_request_error";
}

function sendProtocolError(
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
  replyJson(res, status, { error: { message, type: openAiErrorTypeForStatus(status) } });
}

/**
 * The provider's own status beside the one the caller is given: a request the provider refused (a 400) reaches the
 * caller as a 502, so without it a harness's "Upstream inference failed" says nothing of whether the request or the
 * provider failed (#155, OpenCode on a Claude model). The provider's words stay out, since they can carry its paths.
 */
function logProviderFailure(resolved: ProtocolProxyModel, error: unknown): void {
  const upstream = providerUpstreamStatus(error);
  log.warn(
    `raw inference failed for ${resolved.id} (status ${providerFailureStatus(error)}${typeof upstream === "number" ? `, upstream ${upstream}` : ""})`,
  );
}

function logStreamStalled(resolved: ProtocolProxyModel | undefined, caller: ProxyUsageKey | undefined): void {
  const model = resolved?.id ?? "unknown";
  const key = caller?.id ?? "-";
  logProxyEventOnce(PROXY_LOG_EVENTS.streamStalled, `${key}|${model}`, { model, key });
}

const SSE_DONE = "data: [DONE]\n\n";

/** A whole JSON reply, under the flush deadline: a caller that never reads it cannot hold the body and the socket. */
function replyJson(res: ServerResponse, status: number, body: unknown): void {
  sendJson(res, status, body);
  guardFlush(res);
}

/**
 * Whether a failure is the caller not reading: it passed the buffer cap, or
 * the call was aborted (idle window, ceiling) while the response was backed up
 * past the socket's own buffer and still open. Neither can be told anything,
 * so the connection is dropped rather than given a closing frame.
 */
function callerStalled(error: unknown, signal: AbortSignal, res: ServerResponse): boolean {
  return error instanceof StreamStalledError || (signal.aborted && !res.destroyed && res.writableNeedDrain === true);
}

export async function handleProtocolProxyModelsRequest(
  res: ServerResponse,
  opts: Pick<RawOpenAiOptions, "cfg"> & { apiKey?: { id?: string } },
): Promise<void> {
  // A harness session's key is listed the providers kept to harnesses (GitHub Copilot) too; any other key is not.
  const policy = resolveProxyCallerPolicy({ apiKeyId: opts.apiKey?.id, cfg: opts.cfg });
  if (policy.unreadable) {
    sendProtocolError(res, 503, policy.inferenceBlockReason ?? "Bound account pool is temporarily unavailable.");
    return;
  }
  const models = policy.emptyModelList
    ? []
    : await listProtocolProxyModels(opts.cfg, {
        harness: policy.caller?.harness !== undefined,
        turnContext: proxyRequestTurnUseContext(opts.apiKey?.id, policy.caller),
        ...(policy.poolId ? { poolId: policy.poolId } : {}),
        ...(policy.allowedModels ? { allowedModels: policy.allowedModels } : {}),
      });
  sendJson(res, 200, {
    object: "list",
    data: models.map((entry) => ({
      id: entry.id,
      object: "model",
      created: 0,
      owned_by: entry.model.provider,
    })),
  });
}

export async function handleProtocolProxyChatRequest(
  req: IncomingMessage,
  res: ServerResponse,
  opts: RawOpenAiOptions,
): Promise<void> {
  const abort = createIdleAbortScope(req, res, { initialMs: NON_STREAMING_TIMEOUT_MS });
  const out = createStreamWriter(res, { ms: STREAM_IDLE_TIMEOUT_MS, arm: abort.arm });
  const startedAt = Date.now();
  let resolved: ProtocolProxyModel | undefined;
  let servingPool: HarnessPool | undefined;
  let prompt: PromptSummary | undefined;
  let streaming = false;
  // The call is recorded once. A reply the model completed is `ok` whatever happens to its
  // delivery afterwards: the provider answered and billed, and the call log is about spend.
  let recorded = false;
  try {
    const body = await readBody(req, opts.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES);
    assertRequestOpen(abort.signal);
    // A harness's key names its model as on the Responses route: a bare id is read in its harness's pool, and one the
    // endpoint does not serve is served as its session's model (`harness-pool/request-model.ts`).
    const policy = resolveProxyCallerPolicy({ apiKeyId: opts.apiKey?.id, cfg: opts.cfg, modelRequest: true });
    const caller = policy.caller;
    if (policy.unreadable && policy.poolStop && caller) {
      throw poolStopError({ stop: policy.poolStop, wire: "openai", caller, ...(opts.cfg ? { cfg: opts.cfg } : {}) });
    }
    if (policy.unreadable) {
      throw new ProtocolRequestError(
        503,
        policy.inferenceBlockReason ?? "Bound account pool is temporarily unavailable.",
      );
    }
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
      throw poolStopError({ stop: policy.poolStop, wire: "openai", caller, ...(opts.cfg ? { cfg: opts.cfg } : {}) });
    }
    const callerPoolId = policy.poolId;
    resolved = await resolveHarnessRequestModel({
      request: body,
      caller,
      keyId: opts.apiKey?.id,
      cfg: opts.cfg,
      wire: "openai",
      ...(policy.effectivePool ? { effectivePool: policy.effectivePool } : {}),
      resolve: async (request) =>
        await resolveRequestModel(request, opts.cfg, undefined, {
          harness: caller?.harness !== undefined,
          turnContext: proxyRequestTurnUseContext(opts.apiKey?.id, caller),
          ...(callerPoolId ? { poolId: callerPoolId } : {}),
          ...(policy.allowedModels ? { allowedModels: policy.allowedModels } : {}),
        }),
    });
    // A harness's key is served from its harness's own list of accounts, holding its session/conversation pin, and falls
    // along its routing profile when no account there can serve the asked model now (`harness-pool/translated.ts`).
    resolved = await servedFromHarnessList({
      resolved,
      apiKeyId: opts.apiKey?.id,
      cfg: opts.cfg,
      ...(caller ? { caller } : {}),
      wire: "openai",
      ...(policy.effectivePool ? { effectivePool: policy.effectivePool } : {}),
      request: { headers: req.headers, body },
      onPool: (chosen) => {
        servingPool = chosen;
      },
      resolveModel: async (ref) =>
        await resolveRequestModel({ model: ref }, opts.cfg, undefined, {
          harness: caller?.harness !== undefined,
          turnContext: proxyRequestTurnUseContext(opts.apiKey?.id, caller),
          ...(callerPoolId ? { poolId: callerPoolId } : {}),
          ...(policy.allowedModels ? { allowedModels: policy.allowedModels } : {}),
        }),
    });
    assertRequestOpen(abort.signal);
    const parsed = parseChatRequest(body, resolved);
    prompt = summariseRequestPrompt(parsed.context, opts.apiKey);
    streaming = parsed.stream;
    if (parsed.stream) {
      // A streaming call ends on silence: each event below restarts this
      // window. Steady output is bounded by the total ceiling instead.
      abort.arm(STREAM_IDLE_TIMEOUT_MS);
      abort.capTotal(STREAM_TOTAL_TIMEOUT_MS);
    }
    const eventStream = runProtocolProxyModel({
      resolved,
      context: narrowToolsForRefusedChoice(resolved.model, parsed.toolChoice, parsed.context),
      options: streamOptionsForRequest({ parsed, resolved, signal: abort.signal, callingKey: opts.apiKey }),
    });
    if (!parsed.stream) {
      const message = await eventStream.result();
      if (message.stopReason === "error" || message.stopReason === "aborted") {
        throw proxyErrorFromAssistantMessage(message, readProxyStreamFailure(eventStream));
      }
      recorded = true;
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
      const { text, toolCalls } = textAndToolCalls(message);
      replyJson(res, 200, {
        id: `chatcmpl_${randomUUID()}`,
        object: "chat.completion",
        created: Math.floor(Date.now() / 1000),
        model: parsed.requestedModel,
        choices: [
          {
            index: 0,
            message: {
              role: "assistant",
              content: text || (toolCalls.length > 0 ? null : ""),
              ...(toolCalls.length > 0
                ? {
                    tool_calls: toolCalls.map((call) => chatToolCall(call, parsed.customNames)),
                  }
                : {}),
            },
            finish_reason: finishReason(message),
          },
        ],
        usage: openAiUsage(message.usage),
      });
      return;
    }

    const id = `chatcmpl_${randomUUID()}`;
    const created = Math.floor(Date.now() / 1000);
    const writeChunk = (choices: unknown[], usage?: ReturnType<typeof openAiUsage>) => {
      out.write(
        `data: ${JSON.stringify({
          id,
          object: "chat.completion.chunk",
          created,
          model: parsed.requestedModel,
          choices,
          ...(usage ? { usage } : {}),
        })}\n\n`,
      );
    };
    let streamStarted = false;
    const ensureStreamStarted = () => {
      if (streamStarted) {
        return;
      }
      streamStarted = true;
      setSseHeaders(res);
      writeChunk([{ index: 0, delta: { role: "assistant" }, finish_reason: null }]);
    };
    let toolCallIndex = 0;
    for await (const event of eventStream) {
      out.onUpstreamEvent();
      if (event.type === "error") {
        throw proxyErrorFromAssistantMessage(event.error, readProxyStreamFailure(eventStream));
      }
      ensureStreamStarted();
      if (event.type === "text_delta" && event.delta) {
        writeChunk([{ index: 0, delta: { content: event.delta }, finish_reason: null }]);
      } else if (event.type === "toolcall_end") {
        const call = chatToolCall(event.toolCall, parsed.customNames);
        writeChunk([{ index: 0, delta: { tool_calls: [{ index: toolCallIndex++, ...call }] }, finish_reason: null }]);
      } else if (event.type === "done") {
        recorded = true;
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
        writeChunk([{ index: 0, delta: {}, finish_reason: finishReason(event.message) }]);
        writeChunk([], openAiUsage(event.message.usage));
      }
      // Between events, and never inside the burst of frames one event writes.
      out.checkpoint();
    }
    ensureStreamStarted();
    out.write(SSE_DONE);
    out.end();
  } catch (error) {
    // A call that failed billed nothing, but it is exactly what someone auditing
    // a key needs to see, so it is logged as an event and kept out of spend.
    const stalled = callerStalled(error, abort.signal, res);
    if (!recorded) {
      recordProxyCall({
        apiKey: opts.apiKey, // secret-scan-ok: the key's identity record, not a credential
        resolved,
        outcome: abort.signal.aborted || stalled ? "aborted" : "error",
        streaming,
        startedAt,
        prompt,
        failure: { error, profileId: resolved?.profileId },
      });
      if (!(abort.signal.aborted || stalled) && resolved?.profileId && !(error instanceof ProtocolRequestError)) {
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
    }
    // Whatever the exit, the upstream call ends with this handler.
    abort.abort();
    if (error instanceof ProtocolRequestError) {
      sendProtocolError(res, error.status, error.message, {
        retryAfterHeader: providerFailureRetryAfterHeader(error),
      });
      return;
    }
    if (stalled) {
      // Nothing can be delivered to a caller that is not reading, and a closing
      // frame would only be one more thing held in memory: drop the connection.
      logStreamStalled(resolved, opts.apiKey);
      res.destroy();
      return;
    }
    if (resolved) {
      logProviderFailure(resolved, error);
    }
    const status = providerFailureStatus(error);
    const retryAfterHeader = status === 429 ? providerFailureRetryAfterHeader(error) : undefined;
    if (res.headersSent) {
      out.endWith(() => {
        out.write(
          `data: ${JSON.stringify({ error: { message: providerFailureMessage(status), type: openAiErrorTypeForStatus(status) } })}\n\n`,
        );
        out.write(SSE_DONE);
      });
      return;
    }
    sendProtocolError(res, status, providerFailureMessage(status), { retryAfterHeader });
  } finally {
    abort.dispose();
  }
}

type ResponseOutput = JsonObject;

function responseOutput(message: AssistantMessage): ResponseOutput[] {
  const { text, toolCalls } = textAndToolCalls(message);
  const output: ResponseOutput[] = [];
  if (text || toolCalls.length === 0) {
    output.push({
      type: "message",
      id: `msg_${randomUUID()}`,
      role: "assistant",
      status: message.stopReason === "length" ? "incomplete" : "completed",
      content: [{ type: "output_text", text, annotations: [] }],
    });
  }
  for (const call of toolCalls) {
    output.push({
      type: "function_call",
      id: `fc_${randomUUID()}`,
      call_id: call.id,
      name: call.name,
      arguments: JSON.stringify(call.arguments),
      status: "completed",
    });
  }
  return output;
}

function responseResource(params: {
  id: string;
  model: string;
  message: AssistantMessage;
  output: ResponseOutput[];
  createdAt?: number;
}): JsonObject {
  const incomplete = params.message.stopReason === "length";
  return {
    id: params.id,
    object: "response",
    created_at: params.createdAt ?? Math.floor(Date.now() / 1000),
    status: incomplete ? "incomplete" : "completed",
    model: params.model,
    output: params.output,
    usage: responsesUsage(params.message.usage),
    ...(incomplete ? { incomplete_details: { reason: "max_output_tokens" } } : {}),
  };
}

function createResponseEventWriter(write: (chunk: string) => void): (event: JsonObject) => void {
  let sequenceNumber = 0;
  return (event) => {
    const sequenced = { ...event, sequence_number: ++sequenceNumber };
    write(`event: ${String(event.type)}\n`);
    write(`data: ${JSON.stringify(sequenced)}\n\n`);
  };
}

export async function handleProtocolProxyResponsesRequest(
  req: IncomingMessage,
  res: ServerResponse,
  opts: RawOpenAiOptions,
): Promise<void> {
  const abort = createIdleAbortScope(req, res, { initialMs: NON_STREAMING_TIMEOUT_MS });
  const out = createStreamWriter(res, { ms: STREAM_IDLE_TIMEOUT_MS, arm: abort.arm });
  const writeEvent = createResponseEventWriter(out.write);
  const startedAt = Date.now();
  let resolved: ProtocolProxyModel | undefined;
  let servingPool: HarnessPool | undefined;
  let forwarded = false;
  let streamResponseId: string | undefined;
  let streamCreatedAt: number | undefined;
  let prompt: PromptSummary | undefined;
  let streaming = false;
  // The call is recorded once. A reply the model completed is `ok` whatever happens to its
  // delivery afterwards: the provider answered and billed, and the call log is about spend.
  let recorded = false;
  try {
    const body = await readBody(req, opts.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES);
    assertRequestOpen(abort.signal);
    // A harness's key may name its model as the harness knows it, with no provider: it is read in the harness's pool
    // (`harness-pool/model-id.ts`). Any other key's model is taken exactly as sent.
    const policy = resolveProxyCallerPolicy({ apiKeyId: opts.apiKey?.id, cfg: opts.cfg, modelRequest: true });
    const caller = policy.caller;
    if (policy.unreadable && policy.poolStop && caller) {
      throw poolStopError({ stop: policy.poolStop, wire: "openai", caller, ...(opts.cfg ? { cfg: opts.cfg } : {}) });
    }
    if (policy.unreadable) {
      throw new ProtocolRequestError(
        503,
        policy.inferenceBlockReason ?? "Bound account pool is temporarily unavailable.",
      );
    }
    if (isObject(body) && typeof body.model === "string") {
      body.model = qualifyHarnessModel(body.model, caller, opts.cfg);
    }
    // A session keeps the account that served it while that account is healthy (its reasoning is that account's): a
    // harness's key through its pool's sticky account, any other key through the session pin.
    const requested =
      isObject(body) && typeof body.model === "string" ? parseProtocolProxyModel(body.model) : undefined;
    if (requested) {
      const refused = apiKeyModelRefusal(policy.allowedModels, `${requested.provider}/${requested.model}`);
      if (refused) {
        throw new ProtocolRequestError(403, refused);
      }
    }
    if (policy.inferenceBlockReason) {
      throw new ProtocolRequestError(503, policy.inferenceBlockReason);
    }
    const session = isObject(body) ? scopedResponsesSession(body, opts.apiKey) : undefined;
    const openPool = (provider: string, modelId: string, only?: { asksOnly: true }) =>
      withReadersRefusal({ caller, ...(opts.cfg ? { cfg: opts.cfg } : {}) }, () =>
        openHarnessPool({
          ...only,
          apiKeyId: opts.apiKey?.id,
          provider,
          modelId,
          cfg: opts.cfg,
          ...(caller ? { caller } : {}),
          ...(policy.effectivePool ? { effectivePool: policy.effectivePool } : {}),
          request: { headers: req.headers, body },
        }),
      );
    // Opened before the stop below: a chat whose own account is gone from the pool has a refusal of its own.
    let pool = requested
      ? openPool(requested.provider, requested.model, policy.poolStop ? { asksOnly: true } : undefined)
      : undefined;
    if (policy.poolStop && caller) {
      throw poolStopError({ stop: policy.poolStop, wire: "openai", caller, ...(opts.cfg ? { cfg: opts.cfg } : {}) });
    }
    const rawKeeps = pool?.caller
      ? pool.walkOptions.preferredProfile
      : pinnedProfileFor(pinKey(requested?.provider, session));
    const keeps =
      rawKeeps && pool?.walkOptions.listed && !pool.walkOptions.listed.includes(rawKeeps) ? undefined : rawKeeps;
    const callerPoolId = pool?.walkOptions.poolId ?? policy.poolId;
    // A harness's key naming a model the endpoint does not serve is served the model its session was started on
    // (`harness-pool/request-model.ts`); any other key's 404 stands.
    resolved = await resolveHarnessRequestModel({
      request: body,
      caller,
      keyId: opts.apiKey?.id,
      cfg: opts.cfg,
      wire: "openai",
      ...(policy.effectivePool ? { effectivePool: policy.effectivePool } : {}),
      resolve: async (request) =>
        await resolveRequestModel(request, opts.cfg, keeps, {
          harness: caller?.harness !== undefined,
          turnContext: proxyRequestTurnUseContext(opts.apiKey?.id, caller),
          ...(callerPoolId ? { poolId: callerPoolId } : {}),
          ...(policy.allowedModels ? { allowedModels: policy.allowedModels } : {}),
        }),
    });
    assertRequestOpen(abort.signal);
    if (caller && requested && resolved.model.id !== requested.model) {
      // Another model serves in place of the one named: the pool is judged for the one that is sent.
      pool = openPool(resolved.model.provider, resolved.model.id);
    }
    // A provider whose upstream speaks this wire itself says so, and the request goes upstream as the caller wrote it.
    // A hook that cannot be resolved or answered is no hook: the request is translated, as it was before there were any.
    let forward: ProviderResponsesForward | undefined;
    try {
      forward = isObject(body)
        ? resolveProviderResponsesForward({ provider: resolved.model.provider, config: opts.cfg })
        : undefined;
      if (isObject(body) && forward && !forward.forwards({ model: resolved.model, body: Object.freeze({ ...body }) })) {
        forward = undefined;
      }
    } catch (error) {
      log.warn(`responses forward hook failed for ${resolved.id}: ${error instanceof Error ? error.name : "unknown"}`);
      forward = undefined;
    }
    if (isObject(body) && forward && pool) {
      refuseStatefulResponsesRequest(body);
      streaming = body.stream === true;
      prompt = summariseResponsesPrompt(body, opts.apiKey);
      forwarded = true;
      await forwardResponsesToOpenAi({
        req,
        res,
        body,
        resolved,
        forward,
        callingKey: opts.apiKey,
        pool,
        cfg: opts.cfg,
        abort,
        out,
        startedAt,
        prompt,
        onRecorded: () => {
          recorded = true;
        },
      });
      return;
    }
    // Translated: a harness's key is served from its harness's own list of accounts all the same.
    resolved = await servedFromHarnessList({
      resolved,
      apiKeyId: opts.apiKey?.id,
      cfg: opts.cfg,
      ...(caller ? { caller } : {}),
      wire: "openai",
      ...(policy.effectivePool ? { effectivePool: policy.effectivePool } : {}),
      request: { headers: req.headers, body },
      ...(pool && requested?.provider === resolved.model.provider ? { pool } : {}),
      onPool: (chosen) => {
        servingPool = chosen;
      },
      resolveModel: async (ref) =>
        await resolveRequestModel({ model: ref }, opts.cfg, undefined, {
          harness: caller?.harness !== undefined,
          turnContext: proxyRequestTurnUseContext(opts.apiKey?.id, caller),
          ...(callerPoolId ? { poolId: callerPoolId } : {}),
          ...(policy.allowedModels ? { allowedModels: policy.allowedModels } : {}),
        }),
    });
    const parsed = parseResponsesRequest(body, resolved);
    announceDropped(res, [...parsed.dropped].toSorted(), "responses", resolved.id);
    prompt = summariseRequestPrompt(parsed.context, opts.apiKey);
    streaming = parsed.stream;
    if (parsed.stream) {
      // A streaming call ends on silence: each event below restarts this
      // window. Steady output is bounded by the total ceiling instead.
      abort.arm(STREAM_IDLE_TIMEOUT_MS);
      abort.capTotal(STREAM_TOTAL_TIMEOUT_MS);
    }
    const eventStream = runProtocolProxyModel({
      resolved,
      context: narrowToolsForRefusedChoice(resolved.model, parsed.toolChoice, parsed.context),
      options: streamOptionsForRequest({ parsed, resolved, signal: abort.signal, callingKey: opts.apiKey }),
    });
    if (!parsed.stream) {
      const message = await eventStream.result();
      if (message.stopReason === "error" || message.stopReason === "aborted") {
        throw proxyErrorFromAssistantMessage(message, readProxyStreamFailure(eventStream));
      }
      recorded = true;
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
      const id = `resp_${randomUUID()}`;
      replyJson(
        res,
        200,
        responseResource({
          id,
          model: parsed.requestedModel,
          message,
          output: responseOutput(message),
        }),
      );
      return;
    }

    const responseId = `resp_${randomUUID()}`;
    const messageId = `msg_${randomUUID()}`;
    const createdAt = Math.floor(Date.now() / 1000);
    streamResponseId = responseId;
    streamCreatedAt = createdAt;
    const initial = {
      id: responseId,
      object: "response",
      created_at: createdAt,
      status: "in_progress",
      model: parsed.requestedModel,
      output: [],
      usage: { input_tokens: 0, output_tokens: 0, total_tokens: 0 },
    };
    setSseHeaders(res);
    writeEvent({ type: "response.created", response: initial });
    writeEvent({ type: "response.in_progress", response: initial });
    let textStarted = false;
    let textOutputIndex: number | undefined;
    let nextOutputIndex = 0;
    let accumulatedText = "";
    let finalMessage: AssistantMessage | undefined;
    const outputByIndex: ResponseOutput[] = [];

    for await (const event of eventStream) {
      out.onUpstreamEvent();
      if (event.type === "text_delta") {
        if (!textStarted) {
          textStarted = true;
          textOutputIndex = nextOutputIndex++;
          writeEvent({
            type: "response.output_item.added",
            output_index: textOutputIndex,
            item: {
              type: "message",
              id: messageId,
              role: "assistant",
              status: "in_progress",
              content: [],
            },
          });
          writeEvent({
            type: "response.content_part.added",
            item_id: messageId,
            output_index: textOutputIndex,
            content_index: 0,
            part: { type: "output_text", text: "", annotations: [] },
          });
        }
        accumulatedText += event.delta;
        writeEvent({
          type: "response.output_text.delta",
          item_id: messageId,
          output_index: textOutputIndex,
          content_index: 0,
          delta: event.delta,
        });
      } else if (event.type === "toolcall_end") {
        const call = event.toolCall;
        const outputIndex = nextOutputIndex++;
        const item = {
          type: "function_call",
          id: `fc_${randomUUID()}`,
          call_id: call.id,
          name: call.name,
          arguments: JSON.stringify(call.arguments),
          status: "completed",
        };
        outputByIndex[outputIndex] = item;
        writeEvent({
          type: "response.output_item.added",
          output_index: outputIndex,
          item: { ...item, status: "in_progress", arguments: "" },
        });
        writeEvent({
          type: "response.function_call_arguments.delta",
          item_id: item.id,
          output_index: outputIndex,
          delta: item.arguments,
        });
        writeEvent({
          type: "response.function_call_arguments.done",
          item_id: item.id,
          output_index: outputIndex,
          name: call.name,
          arguments: item.arguments,
        });
        writeEvent({
          type: "response.output_item.done",
          output_index: outputIndex,
          item,
        });
      } else if (event.type === "done") {
        finalMessage = event.message;
      } else if (event.type === "error") {
        throw proxyErrorFromAssistantMessage(event.error, readProxyStreamFailure(eventStream));
      }
      // Between events, and never inside the burst of frames one event writes.
      out.checkpoint();
    }
    if (!finalMessage) {
      throw new Error("provider stream ended without a result");
    }
    recorded = true;
    recordProxyCall({
      apiKey: opts.apiKey,
      resolved,
      usage: finalMessage.usage,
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
    if (textStarted || outputByIndex.length === 0) {
      if (textOutputIndex === undefined) {
        textOutputIndex = nextOutputIndex++;
      }
      const item = {
        type: "message",
        id: messageId,
        role: "assistant",
        status: finalMessage.stopReason === "length" ? "incomplete" : "completed",
        content: [{ type: "output_text", text: accumulatedText, annotations: [] }],
      };
      if (!textStarted) {
        writeEvent({
          type: "response.output_item.added",
          output_index: textOutputIndex,
          item: { ...item, status: "in_progress", content: [] },
        });
        writeEvent({
          type: "response.content_part.added",
          item_id: messageId,
          output_index: textOutputIndex,
          content_index: 0,
          part: { type: "output_text", text: "", annotations: [] },
        });
      }
      writeEvent({
        type: "response.output_text.done",
        item_id: messageId,
        output_index: textOutputIndex,
        content_index: 0,
        text: accumulatedText,
      });
      writeEvent({
        type: "response.content_part.done",
        item_id: messageId,
        output_index: textOutputIndex,
        content_index: 0,
        part: { type: "output_text", text: accumulatedText, annotations: [] },
      });
      writeEvent({
        type: "response.output_item.done",
        output_index: textOutputIndex,
        item,
      });
      outputByIndex[textOutputIndex] = item;
    }
    const output = outputByIndex.filter((item): item is ResponseOutput => item !== undefined);
    writeEvent({
      type: finalMessage.stopReason === "length" ? "response.incomplete" : "response.completed",
      response: responseResource({
        id: responseId,
        model: parsed.requestedModel,
        message: finalMessage,
        output,
        createdAt,
      }),
    });
    out.write(SSE_DONE);
    out.end();
  } catch (error) {
    // As above: failures are inspectable in the log and never counted as spend.
    const stalled = callerStalled(error, abort.signal, res);
    if (!recorded) {
      recordProxyCall({
        apiKey: opts.apiKey, // secret-scan-ok: the key's identity record, not a credential
        resolved,
        outcome: abort.signal.aborted || stalled ? "aborted" : "error",
        streaming,
        startedAt,
        prompt,
        failure: { error, profileId: resolved?.profileId },
      });
      if (
        !forwarded &&
        !(abort.signal.aborted || stalled) &&
        resolved?.profileId &&
        !(error instanceof ProtocolRequestError)
      ) {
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
    }
    // Whatever the exit, the upstream call ends with this handler.
    abort.abort();
    if (error instanceof ProtocolRequestError) {
      sendProtocolError(res, error.status, error.message, {
        retryAfterHeader: providerFailureRetryAfterHeader(error),
      });
      return;
    }
    if (stalled) {
      // Nothing can be delivered to a caller that is not reading, and a closing
      // frame would only be one more thing held in memory: drop the connection.
      logStreamStalled(resolved, opts.apiKey);
      res.destroy();
      return;
    }
    if (resolved) {
      logProviderFailure(resolved, error);
    }
    const status = providerFailureStatus(error);
    const retryAfterHeader = status === 429 ? providerFailureRetryAfterHeader(error) : undefined;
    if (res.headersSent) {
      out.endWith(() => {
        writeEvent({
          type: "response.failed",
          response: {
            id: streamResponseId ?? `resp_${randomUUID()}`,
            object: "response",
            created_at: streamCreatedAt ?? Math.floor(Date.now() / 1000),
            status: "failed",
            model: resolved?.id ?? "unknown",
            output: [],
            usage: { input_tokens: 0, output_tokens: 0, total_tokens: 0 },
            error: {
              code: status === 429 ? "rate_limit_exceeded" : "upstream_error",
              message: providerFailureMessage(status),
            },
          },
        });
        out.write(SSE_DONE);
      });
      return;
    }
    sendProtocolError(res, status, providerFailureMessage(status), { retryAfterHeader });
  } finally {
    abort.dispose();
  }
}
