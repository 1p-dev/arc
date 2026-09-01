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
import { curatedSupportsForcedToolChoice } from "../catalog/curated-models.js";
import type { OpenClawConfig } from "../config/config.js";
import { readJsonBodyWithLimit } from "../infra/http-body.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { estimateBase64DecodedBytes } from "../media/base64.js";
import { DEFAULT_INPUT_IMAGE_MAX_BYTES, DEFAULT_INPUT_IMAGE_MIMES } from "../media/input-files.js";
import { recordClientUsage } from "./client-usage-store.js";
import { sendJson, setSseHeaders, writeDone } from "./http-common.js";
import { parseProtocolProxyModel } from "./protocol-proxy-endpoints.js";
import {
  listProtocolProxyModels,
  resolveProtocolProxyModel,
  runProtocolProxyModel,
  type ProtocolProxyModel,
} from "./protocol-proxy-inference.js";
import {
  emptyPromptSummary,
  summarisePrompt,
  type PromptPart,
  type PromptSummary,
} from "./usage-db/prompt-summary.js";
import { recordUsageEvent, type UsageOutcome } from "./usage-db/store.js";

const log = createSubsystemLogger("gateway/protocol-proxy-openai");

const DEFAULT_MAX_BODY_BYTES = 20 * 1024 * 1024;
const DEFAULT_UPSTREAM_TIMEOUT_MS = 120_000;
const MAX_IMAGE_PARTS = 8;
const MAX_TOTAL_IMAGE_BYTES = 20 * 1024 * 1024;
const TOOL_NAME_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;
const ALLOWED_IMAGE_MIMES = new Set<string>(DEFAULT_INPUT_IMAGE_MIMES);

type JsonObject = Record<string, unknown>;

type RawOpenAiOptions = {
  cfg?: OpenClawConfig;
  maxBodyBytes?: number;
  /** The scoped key that authorised the call, for usage attribution (#427). */
  apiKey?: { id: string; name: string; storePreview?: boolean };
};

type ParsedRequest = {
  requestedModel: string;
  context: Context;
  stream: boolean;
  maxTokens?: number;
  temperature?: number;
  reasoningEffort?: "low" | "medium" | "high";
  toolChoice?: RawToolChoice;
};

type RawToolChoice = "auto" | "none" | "required" | { type: "function"; name: string };

type ImageBudget = {
  count: number;
  bytes: number;
};

class ProtocolRequestError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

function isObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asString(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function requiredString(value: unknown, label: string): string {
  const text = asString(value)?.trim();
  if (!text) {
    throw new ProtocolRequestError(400, `Missing required field: \`${label}\`.`);
  }
  return text;
}

function optionalFiniteNumber(value: unknown, label: string): number | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new ProtocolRequestError(400, `\`${label}\` must be a finite number.`);
  }
  return value;
}

function optionalPositiveInteger(value: unknown, label: string): number | undefined {
  const number = optionalFiniteNumber(value, label);
  if (number === undefined) {
    return undefined;
  }
  if (!Number.isInteger(number) || number <= 0) {
    throw new ProtocolRequestError(400, `\`${label}\` must be a positive integer.`);
  }
  return number;
}

function emptyUsage(): Usage {
  return {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 0,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  };
}

function parseToolArguments(value: unknown, label: string): Record<string, unknown> {
  if (isObject(value)) {
    return value;
  }
  if (typeof value !== "string") {
    throw new ProtocolRequestError(400, `${label} must be a JSON object or encoded object.`);
  }
  try {
    const parsed = JSON.parse(value) as unknown;
    if (!isObject(parsed)) {
      throw new Error("not an object");
    }
    return parsed;
  } catch {
    throw new ProtocolRequestError(400, `${label} must encode a JSON object.`);
  }
}

function normalizeToolSchema(value: unknown): Tool["parameters"] {
  const schema = isObject(value) ? value : {};
  if (Object.keys(schema).length === 0) {
    return { type: "object", properties: {} } as Tool["parameters"];
  }
  if (schema.type === "object") {
    return schema as Tool["parameters"];
  }
  if ("properties" in schema || "required" in schema) {
    return { ...schema, type: "object" } as Tool["parameters"];
  }
  throw new ProtocolRequestError(400, "Function tool parameters must use an object JSON schema.");
}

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
      throw new ProtocolRequestError(400, `tools[${index}] must be a function tool.`);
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

function resolveToolChoiceForApi(
  model: Pick<Model<Api>, "api" | "provider" | "id">,
  choice: RawToolChoice | undefined,
): unknown | undefined {
  if (!choice) {
    return undefined;
  }
  const api = model.api;
  if (api === "azure-openai-responses") {
    throw new ProtocolRequestError(400, "`tool_choice` is not supported by this model.");
  }
  if (choice === "auto" || choice === "none") {
    return choice;
  }
  // From here the choice is forced ("required") or pinned to one tool. The
  // catalogue declares the models that refuse those shapes outright (Claude
  // Fable 5.1 answers 400 to both {"type":"any"} and {"type":"tool"} -- #665),
  // so degrade to "auto" rather than fail the request, the same remedy as
  // moonshot-stream-wrappers. The tools the caller sent stay forwarded in
  // full; only the forcing gives.
  if (!curatedSupportsForcedToolChoice(model.provider, model.id)) {
    log.debug?.(
      `degrading forced tool_choice to auto: ${model.provider}/${model.id} refuses forced tool use (#665)`,
    );
    return "auto";
  }
  if (choice === "required") {
    if (
      api === "anthropic-messages" ||
      api === "google-generative-ai" ||
      api === "google-vertex" ||
      api === "bedrock-converse-stream"
    ) {
      return "any";
    }
    return "required";
  }
  if (api === "anthropic-messages" || api === "bedrock-converse-stream") {
    return { type: "tool", name: choice.name };
  }
  if (api === "openai-completions" || api === "mistral-conversations") {
    return { type: "function", function: { name: choice.name } };
  }
  if (api === "openai-responses") {
    return { type: "function", name: choice.name };
  }
  throw new ProtocolRequestError(400, "Named `tool_choice` is not supported by this model.");
}

function validateBase64(data: string, label: string): void {
  if (!data || data.length % 4 === 1 || !/^[A-Za-z0-9+/]*={0,2}$/.test(data)) {
    throw new ProtocolRequestError(400, `${label} must contain valid base64 data.`);
  }
}

function addBase64Image(params: {
  data: string;
  mimeType: string;
  budget: ImageBudget;
  label: string;
}): ImageContent {
  const mimeType = params.mimeType.toLowerCase();
  if (!ALLOWED_IMAGE_MIMES.has(mimeType)) {
    throw new ProtocolRequestError(400, `Unsupported image MIME type "${mimeType}".`);
  }
  validateBase64(params.data, params.label);
  const bytes = estimateBase64DecodedBytes(params.data);
  if (bytes > DEFAULT_INPUT_IMAGE_MAX_BYTES) {
    throw new ProtocolRequestError(413, "Image payload exceeds the per-image limit.");
  }
  params.budget.count += 1;
  params.budget.bytes += bytes;
  if (params.budget.count > MAX_IMAGE_PARTS) {
    throw new ProtocolRequestError(413, "Too many image inputs.");
  }
  if (params.budget.bytes > MAX_TOTAL_IMAGE_BYTES) {
    throw new ProtocolRequestError(413, "Total image payload exceeds the request limit.");
  }
  return { type: "image", data: params.data, mimeType };
}

function parseDataImage(url: string, budget: ImageBudget, label: string): ImageContent {
  if (!url.startsWith("data:")) {
    throw new ProtocolRequestError(400, "Remote image URLs are not accepted.");
  }
  const comma = url.indexOf(",");
  if (comma < 0) {
    throw new ProtocolRequestError(400, `${label} is not a valid data URI.`);
  }
  const metadata = url.slice(5, comma).split(";");
  const mimeType = metadata[0]?.trim().toLowerCase() ?? "";
  if (!metadata.some((entry) => entry.trim().toLowerCase() === "base64")) {
    throw new ProtocolRequestError(400, `${label} must be base64 encoded.`);
  }
  return addBase64Image({
    data: url.slice(comma + 1),
    mimeType,
    budget,
    label,
  });
}

function parseContent(params: {
  content: unknown;
  budget: ImageBudget;
  label: string;
  allowImages: boolean;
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
        text: requiredString(raw.text, `${params.label}[${index}].text`),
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
          mimeType: requiredString(
            source.media_type,
            `${params.label}[${index}].source.media_type`,
          ),
          budget: params.budget,
          label: `${params.label}[${index}]`,
        }),
      );
      continue;
    }
    if (raw.type === "input_file") {
      throw new ProtocolRequestError(400, "File inputs are not supported by the raw endpoint.");
    }
    throw new ProtocolRequestError(
      400,
      `Unsupported content part "${String(raw.type ?? "unknown")}".`,
    );
  }
  return content;
}

function contentText(content: string | Array<TextContent | ImageContent>): string {
  return typeof content === "string"
    ? content
    : content
        .filter((part): part is TextContent => part.type === "text")
        .map((part) => part.text)
        .join("\n");
}

function hasImages(messages: Message[]): boolean {
  return messages.some((message) =>
    Array.isArray(message.content) ? message.content.some((part) => part.type === "image") : false,
  );
}

function assistantMessage(params: {
  model: Model<Api>;
  content: Array<TextContent | ToolCall>;
  timestamp: number;
}): AssistantMessage {
  const usesTools = params.content.some((part) => part.type === "toolCall");
  return {
    role: "assistant",
    content: params.content,
    api: params.model.api,
    provider: params.model.provider,
    model: params.model.id,
    usage: emptyUsage(),
    stopReason: usesTools ? "toolUse" : "stop",
    timestamp: params.timestamp,
  };
}

function chatMessagesToContext(params: {
  messages: unknown;
  model: Model<Api>;
  tools?: Tool[];
}): Context {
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
    if (role === "system" || role === "developer") {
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
        for (const [toolIndex, rawCall] of raw.tool_calls.entries()) {
          if (!isObject(rawCall) || !isObject(rawCall.function)) {
            throw new ProtocolRequestError(
              400,
              `messages[${index}].tool_calls[${toolIndex}] is invalid.`,
            );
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
        throw new ProtocolRequestError(
          400,
          `messages[${index}] cannot resolve its function tool name.`,
        );
      }
      const content = parseContent({
        content: raw.content,
        budget,
        label: `messages[${index}].content`,
        allowImages: true,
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
        throw new ProtocolRequestError(400, "Stored reasoning items are not supported.");
      }
      if (raw.type === "function_call") {
        const id =
          asString(raw.call_id)?.trim() || asString(raw.id)?.trim() || `call_${randomUUID()}`;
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
          throw new ProtocolRequestError(
            400,
            `input[${index}] cannot resolve its function tool name.`,
          );
        }
        messages.push({
          role: "toolResult",
          toolCallId: callId,
          toolName,
          content: [{ type: "text", text: requiredString(raw.output, `input[${index}].output`) }],
          isError: false,
          timestamp: baseTimestamp + index,
        });
        continue;
      }
      const role = asString(raw.role)?.trim();
      if (raw.type !== "message" && !role) {
        throw new ProtocolRequestError(400, `Unsupported Responses input item at index ${index}.`);
      }
      if (role !== "system" && role !== "developer" && role !== "user" && role !== "assistant") {
        throw new ProtocolRequestError(400, `Unsupported Responses role "${String(role)}".`);
      }
      const content = parseContent({
        content: raw.content,
        budget,
        label: `input[${index}].content`,
        allowImages: role === "user",
      });
      if (role === "system" || role === "developer") {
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

function parseChatRequest(body: unknown, resolved: ProtocolProxyModel): ParsedRequest {
  if (!isObject(body)) {
    throw new ProtocolRequestError(400, "Request body must be a JSON object.");
  }
  if (body.n !== undefined && body.n !== 1) {
    throw new ProtocolRequestError(400, "Only `n: 1` is supported.");
  }
  if (body.store === true) {
    throw new ProtocolRequestError(400, "Stored completions are not supported.");
  }
  const tools = parseTools(body.tools);
  return {
    requestedModel: requiredString(body.model, "model"),
    context: chatMessagesToContext({ messages: body.messages, model: resolved.model, tools }),
    stream: body.stream === true,
    maxTokens:
      optionalPositiveInteger(body.max_completion_tokens, "max_completion_tokens") ??
      optionalPositiveInteger(body.max_tokens, "max_tokens"),
    temperature: optionalFiniteNumber(body.temperature, "temperature"),
    reasoningEffort: parseReasoningEffort(body.reasoning_effort),
    toolChoice: parseToolChoice(body.tool_choice),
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
    throw new ProtocolRequestError(
      400,
      "previous_response_id is not supported; send the full input history.",
    );
  }
  if (body.max_tool_calls !== undefined) {
    throw new ProtocolRequestError(400, "max_tool_calls is not supported.");
  }
  const reasoning = isObject(body.reasoning) ? body.reasoning : undefined;
  const tools = parseTools(body.tools);
  return {
    requestedModel: requiredString(body.model, "model"),
    context: responsesInputToContext({
      input: body.input,
      instructions: body.instructions,
      model: resolved.model,
      tools,
    }),
    stream: body.stream === true,
    maxTokens: optionalPositiveInteger(body.max_output_tokens, "max_output_tokens"),
    temperature: optionalFiniteNumber(body.temperature, "temperature"),
    reasoningEffort: parseReasoningEffort(reasoning?.effort),
    toolChoice: parseToolChoice(body.tool_choice),
  };
}

function streamOptionsForRequest(params: {
  parsed: ParsedRequest;
  resolved: ProtocolProxyModel;
  signal: AbortSignal;
}): Omit<ProviderStreamOptions, "apiKey"> {
  const { parsed, resolved } = params;
  const options: ProviderStreamOptions = {
    signal: params.signal,
    timeoutMs: DEFAULT_UPSTREAM_TIMEOUT_MS,
    maxRetries: 0,
    ...(parsed.maxTokens !== undefined ? { maxTokens: parsed.maxTokens } : {}),
    ...(parsed.temperature !== undefined ? { temperature: parsed.temperature } : {}),
  };
  const toolChoice = resolveToolChoiceForApi(resolved.model, parsed.toolChoice);
  if (toolChoice !== undefined) {
    options.toolChoice = toolChoice;
  }
  if (parsed.reasoningEffort) {
    if (
      resolved.model.api === "openai-completions" ||
      resolved.model.api === "openai-responses" ||
      resolved.model.api === "azure-openai-responses"
    ) {
      options.reasoningEffort = parsed.reasoningEffort;
    } else if (resolved.model.api === "anthropic-messages") {
      options.thinkingEnabled = true;
      options.effort = parsed.reasoningEffort;
    } else if (
      resolved.model.api === "google-generative-ai" ||
      resolved.model.api === "google-vertex"
    ) {
      options.thinking = { enabled: true, level: parsed.reasoningEffort };
    }
  }
  return options;
}

function textAndToolCalls(message: AssistantMessage): {
  text: string;
  toolCalls: ToolCall[];
} {
  const text = message.content
    .filter((part): part is TextContent => part.type === "text")
    .map((part) => part.text)
    .join("");
  const toolCalls = message.content.filter((part): part is ToolCall => part.type === "toolCall");
  return { text, toolCalls };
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

/**
 * Walk the prompt text of a parsed request without copying it.
 *
 * A generator, deliberately: the summariser folds each part into a count and a
 * hash and drops it, so a 20MB request is measured without ever holding a
 * second copy of itself.
 */
function* promptParts(context: Context): Generator<PromptPart> {
  let index = 0;
  if (context.systemPrompt) {
    yield { message: index++, role: "system", text: context.systemPrompt };
  }
  for (const message of context.messages) {
    const current = index++;
    const content = (message as { content?: unknown }).content;
    if (typeof content === "string") {
      yield { message: current, role: message.role, text: content };
      continue;
    }
    if (!Array.isArray(content)) {
      continue;
    }
    for (const part of content) {
      if (isObject(part) && part.type === "text" && typeof part.text === "string") {
        yield { message: current, role: message.role, text: part.text };
      }
    }
  }
}

/**
 * Summarise the prompt for the usage log: how big it was, a hash that groups
 * identical prompts, and a short excerpt of the last user message.
 *
 * The excerpt is what makes a log row recognisable to the person reading it, so
 * it is on by default, and off for any key whose owner turned it off. No
 * completion content is ever recorded: this is accounting with enough of the
 * request to identify it, not a transcript store.
 */
function summariseRequestPrompt(
  context: Context,
  apiKey: RawOpenAiOptions["apiKey"],
): PromptSummary {
  try {
    return summarisePrompt(promptParts(context), { preview: apiKey?.storePreview !== false });
  } catch {
    return emptyPromptSummary();
  }
}

/**
 * Record one call against the key that paid for it: the live ring the operator's
 * Background services panel reads, and the durable usage store.
 *
 * A completed call bills and lands in both. A failed or aborted call bills
 * nothing, so it is written to the event log for inspection but never counted
 * as spend -- see the rollup rule in usage-db/store.ts.
 *
 * Accounting is best-effort by design. This endpoint's job is inference, so a
 * metering fault degrades the numbers and never the request.
 */
function recordProxyCall(params: {
  apiKey: RawOpenAiOptions["apiKey"];
  resolved: ProtocolProxyModel | undefined;
  usage?: Usage;
  outcome: UsageOutcome;
  streaming: boolean;
  startedAt: number;
  prompt?: PromptSummary;
}): void {
  const key = params.apiKey;
  if (!key || !params.resolved) {
    return;
  }
  const { usage } = params;
  // The ring mirrors what the caller was told it spent, so it uses the same
  // prompt-token rollup as the response body; the store keeps the raw split.
  const promptTokens = usage ? usage.input + usage.cacheRead + usage.cacheWrite : 0;
  try {
    if (usage && params.outcome === "ok") {
      recordClientUsage({
        clientTag: key.name,
        kind: "api-key",
        input: promptTokens,
        output: usage.output,
      });
    }
    recordUsageEvent({
      source: "proxy-call",
      subjectId: key.id,
      model: params.resolved.id,
      outcome: params.outcome,
      streaming: params.streaming,
      durationMs: Date.now() - params.startedAt,
      prompt: params.prompt,
      tokens: {
        input: usage?.input ?? 0,
        output: usage?.output ?? 0,
        cacheRead: usage?.cacheRead ?? 0,
        cacheWrite: usage?.cacheWrite ?? 0,
        costUsd: usage?.cost?.total ?? 0,
      },
    });
    if (params.outcome === "ok") {
      log.info(
        `raw proxy call model=${params.resolved.id} key=${key.id} in=${promptTokens} out=${usage?.output ?? 0}`,
      );
    }
  } catch (error) {
    log.warn(`raw proxy usage accounting failed for key ${key.id}: ${String(error)}`);
  }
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

function sendProtocolError(res: ServerResponse, status: number, message: string): void {
  if (res.headersSent || res.destroyed) {
    res.destroy();
    return;
  }
  const type =
    status === 404
      ? "not_found_error"
      : status === 429
        ? "rate_limit_error"
        : status === 503
          ? "overloaded_error"
          : status >= 500
            ? "api_error"
            : "invalid_request_error";
  sendJson(res, status, { error: { message, type } });
}

function statusFromBodyError(code: string): number {
  return code === "PAYLOAD_TOO_LARGE" ? 413 : code === "REQUEST_BODY_TIMEOUT" ? 408 : 400;
}

async function readBody(req: IncomingMessage, maxBodyBytes: number): Promise<unknown> {
  const body = await readJsonBodyWithLimit(req, { maxBytes: maxBodyBytes });
  if (!body.ok) {
    throw new ProtocolRequestError(statusFromBodyError(body.code), body.error);
  }
  return body.value;
}

function providerFailureStatus(error: unknown): number {
  const status = (error as { status?: unknown })?.status;
  if (status === 429) {
    return 429;
  }
  if (status === 502 || status === 503 || status === 504 || status === 529) {
    return status === 529 ? 503 : status;
  }
  return 502;
}

function providerFailureMessage(status: number): string {
  if (status === 429) {
    return "Upstream provider rate limited the request.";
  }
  if (status === 503 || status === 504) {
    return "Upstream provider is unavailable.";
  }
  return "Upstream inference failed.";
}

function logProviderFailure(resolved: ProtocolProxyModel, error: unknown): void {
  log.warn(`raw inference failed for ${resolved.id} (status ${providerFailureStatus(error)})`);
}

function createAbortScope(
  req: IncomingMessage,
  res: ServerResponse,
): {
  signal: AbortSignal;
  dispose: () => void;
} {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), DEFAULT_UPSTREAM_TIMEOUT_MS);
  timer.unref?.();
  const onClose = () => {
    if (!res.writableEnded) {
      controller.abort();
    }
  };
  const onRequestAborted = () => controller.abort();
  if (req.aborted || res.destroyed) {
    controller.abort();
  }
  req.once("aborted", onRequestAborted);
  res.once("close", onClose);
  return {
    signal: controller.signal,
    dispose: () => {
      clearTimeout(timer);
      req.removeListener("aborted", onRequestAborted);
      res.removeListener("close", onClose);
    },
  };
}

function assertRequestOpen(signal: AbortSignal): void {
  if (signal.aborted) {
    throw new ProtocolRequestError(499, "Request was aborted.");
  }
}

async function resolveRequestModel(
  body: unknown,
  cfg?: OpenClawConfig,
): Promise<ProtocolProxyModel> {
  if (!isObject(body)) {
    throw new ProtocolRequestError(400, "Request body must be a JSON object.");
  }
  const requested = requiredString(body.model, "model");
  if (!parseProtocolProxyModel(requested)) {
    throw new ProtocolRequestError(400, "Model must be an exact qualified provider/model id.");
  }
  const resolved = await resolveProtocolProxyModel({ requested, cfg });
  if (!resolved) {
    throw new ProtocolRequestError(404, "Requested model is unavailable.");
  }
  return resolved;
}

export async function handleProtocolProxyModelsRequest(
  res: ServerResponse,
  opts: Pick<RawOpenAiOptions, "cfg">,
): Promise<void> {
  const models = await listProtocolProxyModels(opts.cfg);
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
  const abort = createAbortScope(req, res);
  const startedAt = Date.now();
  let resolved: ProtocolProxyModel | undefined;
  let prompt: PromptSummary | undefined;
  let streaming = false;
  try {
    const body = await readBody(req, opts.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES);
    assertRequestOpen(abort.signal);
    resolved = await resolveRequestModel(body, opts.cfg);
    assertRequestOpen(abort.signal);
    const parsed = parseChatRequest(body, resolved);
    prompt = summariseRequestPrompt(parsed.context, opts.apiKey);
    streaming = parsed.stream;
    const eventStream = runProtocolProxyModel({
      resolved,
      context: parsed.context,
      options: streamOptionsForRequest({ parsed, resolved, signal: abort.signal }),
    });
    if (!parsed.stream) {
      const message = await eventStream.result();
      if (message.stopReason === "error" || message.stopReason === "aborted") {
        throw new Error(message.errorMessage || "provider failed");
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
      const { text, toolCalls } = textAndToolCalls(message);
      sendJson(res, 200, {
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
                    tool_calls: toolCalls.map((call) => ({
                      id: call.id,
                      type: "function",
                      function: {
                        name: call.name,
                        arguments: JSON.stringify(call.arguments),
                      },
                    })),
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
    setSseHeaders(res);
    const writeChunk = (choices: unknown[], usage?: ReturnType<typeof openAiUsage>) => {
      res.write(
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
    writeChunk([{ index: 0, delta: { role: "assistant" }, finish_reason: null }]);
    let toolCallIndex = 0;
    for await (const event of eventStream) {
      if (event.type === "text_delta" && event.delta) {
        writeChunk([{ index: 0, delta: { content: event.delta }, finish_reason: null }]);
      } else if (event.type === "toolcall_end") {
        const call = event.toolCall;
        writeChunk([
          {
            index: 0,
            delta: {
              tool_calls: [
                {
                  index: toolCallIndex++,
                  id: call.id,
                  type: "function",
                  function: {
                    name: call.name,
                    arguments: JSON.stringify(call.arguments),
                  },
                },
              ],
            },
            finish_reason: null,
          },
        ]);
      } else if (event.type === "done") {
        recordProxyCall({
          apiKey: opts.apiKey,
          resolved,
          usage: event.message.usage,
          outcome: "ok",
          streaming: true,
          startedAt,
          prompt,
        });
        writeChunk([{ index: 0, delta: {}, finish_reason: finishReason(event.message) }]);
        writeChunk([], openAiUsage(event.message.usage));
      } else if (event.type === "error") {
        throw new Error(event.error.errorMessage || "provider failed");
      }
    }
    writeDone(res);
    res.end();
  } catch (error) {
    // A call that failed billed nothing, but it is exactly what someone auditing
    // a key needs to see, so it is logged as an event and kept out of spend.
    recordProxyCall({
      apiKey: opts.apiKey,
      resolved,
      outcome: abort.signal.aborted ? "aborted" : "error",
      streaming,
      startedAt,
      prompt,
    });
    if (error instanceof ProtocolRequestError) {
      sendProtocolError(res, error.status, error.message);
      return;
    }
    if (resolved) {
      logProviderFailure(resolved, error);
    }
    const status = providerFailureStatus(error);
    if (res.headersSent) {
      res.write(
        `data: ${JSON.stringify({
          error: { message: providerFailureMessage(status), type: "api_error" },
        })}\n\n`,
      );
      writeDone(res);
      res.end();
      return;
    }
    sendProtocolError(res, status, providerFailureMessage(status));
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

function createResponseEventWriter(res: ServerResponse): (event: JsonObject) => void {
  let sequenceNumber = 0;
  return (event) => {
    const sequenced = { ...event, sequence_number: ++sequenceNumber };
    res.write(`event: ${String(event.type)}\n`);
    res.write(`data: ${JSON.stringify(sequenced)}\n\n`);
  };
}

export async function handleProtocolProxyResponsesRequest(
  req: IncomingMessage,
  res: ServerResponse,
  opts: RawOpenAiOptions,
): Promise<void> {
  const abort = createAbortScope(req, res);
  const writeEvent = createResponseEventWriter(res);
  const startedAt = Date.now();
  let resolved: ProtocolProxyModel | undefined;
  let streamResponseId: string | undefined;
  let streamCreatedAt: number | undefined;
  let prompt: PromptSummary | undefined;
  let streaming = false;
  try {
    const body = await readBody(req, opts.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES);
    assertRequestOpen(abort.signal);
    resolved = await resolveRequestModel(body, opts.cfg);
    assertRequestOpen(abort.signal);
    const parsed = parseResponsesRequest(body, resolved);
    prompt = summariseRequestPrompt(parsed.context, opts.apiKey);
    streaming = parsed.stream;
    const eventStream = runProtocolProxyModel({
      resolved,
      context: parsed.context,
      options: streamOptionsForRequest({ parsed, resolved, signal: abort.signal }),
    });
    if (!parsed.stream) {
      const message = await eventStream.result();
      if (message.stopReason === "error" || message.stopReason === "aborted") {
        throw new Error(message.errorMessage || "provider failed");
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
      const id = `resp_${randomUUID()}`;
      sendJson(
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
        throw new Error(event.error.errorMessage || "provider failed");
      }
    }
    if (!finalMessage) {
      throw new Error("provider stream ended without a result");
    }
    recordProxyCall({
      apiKey: opts.apiKey,
      resolved,
      usage: finalMessage.usage,
      outcome: "ok",
      streaming: true,
      startedAt,
      prompt,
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
    writeDone(res);
    res.end();
  } catch (error) {
    // As above: failures are inspectable in the log and never counted as spend.
    recordProxyCall({
      apiKey: opts.apiKey,
      resolved,
      outcome: abort.signal.aborted ? "aborted" : "error",
      streaming,
      startedAt,
      prompt,
    });
    if (error instanceof ProtocolRequestError) {
      sendProtocolError(res, error.status, error.message);
      return;
    }
    if (resolved) {
      logProviderFailure(resolved, error);
    }
    const status = providerFailureStatus(error);
    if (res.headersSent) {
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
          error: { code: "upstream_error", message: providerFailureMessage(status) },
        },
      });
      writeDone(res);
      res.end();
      return;
    }
    sendProtocolError(res, status, providerFailureMessage(status));
  } finally {
    abort.dispose();
  }
}
