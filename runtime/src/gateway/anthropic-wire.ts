import type {
  Api,
  AssistantMessage,
  AssistantMessageEvent,
  Context,
  ImageContent,
  Message,
  Model,
  TextContent,
  Tool,
  ToolCall,
  ToolResultMessage,
  Usage,
} from "@earendil-works/pi-ai";
import { textFromUnknown } from "../shared/unknown-text.js";
import {
  addBase64Image,
  assistantMessage,
  hasImages,
  isObject,
  isSystemRole,
  normalizeToolSchema,
  optionalFiniteNumber,
  optionalPositiveInteger,
  ProtocolRequestError,
  requiredString,
  TOOL_NAME_PATTERN,
  asString,
  type ImageBudget,
  type JsonObject,
  type RawToolChoice,
} from "./protocol-proxy-shared.js";

/**
 * The Anthropic Messages wire, in both directions, as pure functions.
 *
 * This is the translating half of the Anthropic-compatible proxy: an
 * Anthropic request becomes the same internal `Context` the OpenAI-compatible
 * surface builds, and the reply becomes Anthropic Messages JSON or Anthropic
 * SSE. Everything here is a pure function over caller-supplied data, so the
 * mapping is testable without a socket, a model or a provider.
 *
 * The line between REFUSING a feature and DROPPING one with a warning is
 * whether losing it changes what the model can do. A server tool the caller
 * asked for would never execute, so asking the model to use it is a lie:
 * refuse. A `top_p` this transport cannot express only changes sampling: drop
 * it, name it in the warning header, and answer.
 *
 * The strict endpoint forwards to an Anthropic upstream and never comes here.
 */

// -- Errors -----------------------------------------------------------------

/**
 * Anthropic's error `type` for an HTTP status.
 *
 * The values are Anthropic's own vocabulary, not ours: a client that
 * recognises `overloaded_error` from the real API must recognise it here.
 */
export function anthropicErrorTypeForStatus(status: number): string {
  switch (status) {
    case 400:
      return "invalid_request_error";
    case 401:
      return "authentication_error";
    case 403:
      return "permission_error";
    case 404:
      return "not_found_error";
    case 413:
      return "request_too_large";
    case 429:
      return "rate_limit_error";
    case 503:
    case 529:
      return "overloaded_error";
    default:
      return "api_error";
  }
}

export function anthropicErrorBody(status: number, message: string): JsonObject {
  return { type: "error", error: { type: anthropicErrorTypeForStatus(status), message } };
}

// -- Warnings ---------------------------------------------------------------

/**
 * Every request feature this wire drops, plus the one budget it warns about,
 * and the name each is reported under.
 *
 * The names go on the response's `x-player-one-proxy-unsupported` header and into
 * the log line, so a caller whose prompt caching silently stopped working can
 * see that it did. The header already carries more than losses on the strict
 * endpoint, which announces `model-id-rewritten` there; `reasoning-budget`
 * joins it as the other thing a caller cannot see for themselves. Stable
 * strings: a client may match on them.
 */
export const ANTHROPIC_DROPPED_FEATURES = {
  thinking: "thinking-blocks",
  cacheControl: "cache-control",
  stopSequences: "stop-sequences",
  topP: "top-p",
  topK: "top-k",
  metadata: "metadata",
  serviceTier: "service-tier",
  contextManagement: "context-management",
  outputConfig: "output-config",
  mcpServers: "mcp-servers",
  container: "container",
  parallelToolUse: "parallel-tool-use",
  reasoningBudget: "reasoning-budget",
  // What the model's catalogue row says it refuses: a temperature left out, and
  // a forced tool choice sent as `auto`.
  temperature: "temperature",
  toolChoice: "tool-choice",
} as const;

/**
 * Output tokens a reply needs once thinking has taken its share.
 *
 * On this wire `max_tokens` caps thinking and answer together, so a reasoning
 * model handed a small cap can spend the whole of it thinking and return a
 * perfectly valid 200 with nothing in it. The number is pi's own reserve in
 * `adjustMaxTokensForThinking`: the floor below which an answer has no room.
 */
export const REASONING_OUTPUT_RESERVE_TOKENS = 1024;

export type AnthropicDroppedFeature = (typeof ANTHROPIC_DROPPED_FEATURES)[keyof typeof ANTHROPIC_DROPPED_FEATURES];

class DroppedFeatures {
  readonly #names = new Set<AnthropicDroppedFeature>();

  add(name: AnthropicDroppedFeature): void {
    this.#names.add(name);
  }

  /** Sorted, so the header value is stable for the same request. */
  list(): AnthropicDroppedFeature[] {
    return [...this.#names].toSorted();
  }
}

// -- Request ----------------------------------------------------------------

export type ParsedAnthropicRequest = {
  requestedModel: string;
  context: Context;
  stream: boolean;
  maxTokens: number;
  temperature?: number;
  reasoningEffort?: "low" | "medium" | "high";
  toolChoice?: RawToolChoice;
  dropped: AnthropicDroppedFeature[];
};

/** Tool block types Anthropic executes on its own servers, which we cannot. */
const SERVER_TOOL_BLOCK_TYPES = new Set([
  "server_tool_use",
  "web_search_tool_result",
  "web_fetch_tool_result",
  "code_execution_tool_result",
  "bash_code_execution_tool_result",
  "text_editor_code_execution_tool_result",
  "mcp_tool_use",
  "mcp_tool_result",
]);

function noteCacheControl(raw: JsonObject, dropped: DroppedFeatures): void {
  if (raw.cache_control !== undefined) {
    dropped.add(ANTHROPIC_DROPPED_FEATURES.cacheControl);
  }
}

function parseSystem(value: unknown, dropped: DroppedFeatures): string | undefined {
  if (value === undefined || value === null) {
    return undefined;
  }
  if (typeof value === "string") {
    return value.trim() || undefined;
  }
  if (!Array.isArray(value)) {
    throw new ProtocolRequestError(400, "`system` must be text or an array of text blocks.");
  }
  const parts: string[] = [];
  for (const [index, raw] of value.entries()) {
    if (!isObject(raw) || raw.type !== "text") {
      throw new ProtocolRequestError(400, `system[${index}] must be a text block.`);
    }
    noteCacheControl(raw, dropped);
    const text = asString(raw.text)?.trim();
    if (text) {
      parts.push(text);
    }
  }
  return parts.length > 0 ? parts.join("\n\n") : undefined;
}

function parseImageBlock(raw: JsonObject, budget: ImageBudget, label: string): ImageContent {
  const source = isObject(raw.source) ? raw.source : undefined;
  if (source?.type === "url") {
    throw new ProtocolRequestError(400, "Remote image URLs are not accepted.");
  }
  if (source?.type !== "base64") {
    throw new ProtocolRequestError(400, `${label} must carry a base64 image source.`);
  }
  return addBase64Image({
    data: requiredString(source.data, `${label}.source.data`),
    mimeType: requiredString(source.media_type, `${label}.source.media_type`),
    budget,
    label,
  });
}

/**
 * Text and image blocks out of one Anthropic content array.
 *
 * Blocks that belong to a different message kind (`tool_use`, `tool_result`)
 * are the caller's business, not this function's: it is given the blocks that
 * carry content, and refuses anything it cannot carry across.
 */
function parseContentBlocks(params: {
  blocks: unknown[];
  budget: ImageBudget;
  label: string;
  dropped: DroppedFeatures;
  allowImages: boolean;
}): Array<TextContent | ImageContent> {
  const content: Array<TextContent | ImageContent> = [];
  for (const [index, raw] of params.blocks.entries()) {
    const label = `${params.label}[${index}]`;
    if (!isObject(raw)) {
      throw new ProtocolRequestError(400, `${label} is invalid.`);
    }
    noteCacheControl(raw, params.dropped);
    if (raw.type === "text") {
      content.push({ type: "text", text: requiredString(raw.text, `${label}.text`) });
      continue;
    }
    if (raw.type === "thinking" || raw.type === "redacted_thinking") {
      // Dropped rather than refused: the thinking a previous turn produced is
      // context, and every family this endpoint serves can answer without it.
      params.dropped.add(ANTHROPIC_DROPPED_FEATURES.thinking);
      continue;
    }
    if (raw.type === "image") {
      if (!params.allowImages) {
        throw new ProtocolRequestError(400, "Images are accepted only in user and tool-result content.");
      }
      content.push(parseImageBlock(raw, params.budget, label));
      continue;
    }
    if (raw.type === "document" || raw.type === "search_result" || raw.type === "container_upload") {
      throw new ProtocolRequestError(
        400,
        `\`${textFromUnknown(raw.type)}\` content is not supported by this endpoint.`,
      );
    }
    if (typeof raw.type === "string" && SERVER_TOOL_BLOCK_TYPES.has(raw.type)) {
      throw new ProtocolRequestError(400, `Server-side tool content (\`${raw.type}\`) is not supported here.`);
    }
    throw new ProtocolRequestError(400, `Unsupported content block "${textFromUnknown(raw.type ?? "unknown")}".`);
  }
  return content;
}

function toolResultContent(
  raw: JsonObject,
  budget: ImageBudget,
  label: string,
  dropped: DroppedFeatures,
): Array<TextContent | ImageContent> {
  const value = raw.content;
  if (typeof value === "string") {
    return [{ type: "text", text: value }];
  }
  if (value === undefined || value === null) {
    return [{ type: "text", text: "" }];
  }
  if (!Array.isArray(value)) {
    throw new ProtocolRequestError(400, `${label}.content must be text or a content array.`);
  }
  const content = parseContentBlocks({
    blocks: value,
    budget,
    label: `${label}.content`,
    dropped,
    allowImages: true,
  });
  return content.length > 0 ? content : [{ type: "text", text: "" }];
}

/**
 * The instruction text of one message, whatever shape its content arrived in.
 *
 * Only text comes back: instruction is what the system prompt holds, and the
 * internal form has nowhere to put an image that is not part of a turn.
 */
function instructionText(params: {
  content: unknown;
  budget: ImageBudget;
  label: string;
  dropped: DroppedFeatures;
}): string {
  if (typeof params.content === "string") {
    return params.content.trim();
  }
  if (!Array.isArray(params.content)) {
    throw new ProtocolRequestError(400, `${params.label} must be text or a content array.`);
  }
  return parseContentBlocks({
    blocks: params.content,
    budget: params.budget,
    label: params.label,
    dropped: params.dropped,
    allowImages: false,
  })
    .filter((part): part is TextContent => part.type === "text")
    .map((part) => part.text)
    .join("\n\n")
    .trim();
}

/**
 * An Anthropic conversation as the internal `Context`.
 *
 * The shapes differ in two structural ways that matter. Anthropic puts tool
 * results inside a user message, and the internal form gives each one its own
 * `toolResult` message, so a user turn carrying results is split -- one
 * message per result, in wire order, then whatever text and images remain.
 *
 * And instruction has one home here, the system prompt, while a client may put
 * it in either the top-level `system` or a `system`-role message. Claude Code
 * does the latter whenever it does not recognise the model id (#696), so both
 * arrive at the same field: the top-level `system` first, then each folded
 * message in wire order. Passing such a role on would be worse than useless,
 * because every upstream family on this wire refuses it.
 */
function anthropicMessagesToContext(params: {
  messages: unknown;
  model: Model<Api>;
  tools?: Tool[];
  systemPrompt?: string;
  dropped: DroppedFeatures;
}): Context {
  if (!Array.isArray(params.messages) || params.messages.length === 0) {
    throw new ProtocolRequestError(400, "`messages` must be a non-empty array.");
  }
  const budget: ImageBudget = { count: 0, bytes: 0 };
  const messages: Message[] = [];
  const instructions: string[] = [];
  const toolNames = new Map<string, string>();
  const baseTimestamp = Date.now();

  for (const [index, raw] of params.messages.entries()) {
    if (!isObject(raw)) {
      throw new ProtocolRequestError(400, `messages[${index}] is invalid.`);
    }
    const role = requiredString(raw.role, `messages[${index}].role`);
    const timestamp = baseTimestamp + index;
    const label = `messages[${index}].content`;
    if (isSystemRole(role)) {
      noteCacheControl(raw, params.dropped);
      const text = instructionText({ content: raw.content, budget, label, dropped: params.dropped });
      if (text) {
        instructions.push(text);
      }
      continue;
    }
    if (role !== "user" && role !== "assistant") {
      throw new ProtocolRequestError(400, `Unsupported message role "${role}".`);
    }
    if (typeof raw.content === "string") {
      if (role === "user") {
        messages.push({ role: "user", content: raw.content, timestamp });
      } else {
        messages.push(
          assistantMessage({
            model: params.model,
            content: [{ type: "text", text: raw.content }],
            timestamp,
          }),
        );
      }
      continue;
    }
    if (!Array.isArray(raw.content)) {
      throw new ProtocolRequestError(400, `${label} must be text or a content array.`);
    }

    if (role === "user") {
      const carried: unknown[] = [];
      for (const [blockIndex, block] of raw.content.entries()) {
        if (!isObject(block) || block.type !== "tool_result") {
          carried.push(block);
          continue;
        }
        const blockLabel = `${label}[${blockIndex}]`;
        noteCacheControl(block, params.dropped);
        const toolCallId = requiredString(block.tool_use_id, `${blockLabel}.tool_use_id`);
        const toolName = toolNames.get(toolCallId);
        if (!toolName) {
          throw new ProtocolRequestError(
            400,
            `${blockLabel}.tool_use_id "${toolCallId}" does not match any earlier tool_use block.`,
          );
        }
        messages.push({
          role: "toolResult",
          toolCallId,
          toolName,
          content: toolResultContent(block, budget, blockLabel, params.dropped),
          isError: block.is_error === true,
          timestamp,
        } satisfies ToolResultMessage);
      }
      if (carried.length > 0) {
        const content = parseContentBlocks({
          blocks: carried,
          budget,
          label,
          dropped: params.dropped,
          allowImages: true,
        });
        if (content.length > 0) {
          messages.push({ role: "user", content, timestamp });
        }
      }
      continue;
    }

    const blocks: Array<TextContent | ToolCall> = [];
    const plain: unknown[] = [];
    for (const [blockIndex, block] of raw.content.entries()) {
      if (!isObject(block) || block.type !== "tool_use") {
        plain.push(block);
        continue;
      }
      const blockLabel = `${label}[${blockIndex}]`;
      noteCacheControl(block, params.dropped);
      const id = requiredString(block.id, `${blockLabel}.id`);
      const name = requiredString(block.name, `${blockLabel}.name`);
      if (!isObject(block.input)) {
        throw new ProtocolRequestError(400, `${blockLabel}.input must be a JSON object.`);
      }
      toolNames.set(id, name);
      blocks.push({ type: "toolCall", id, name, arguments: block.input });
    }
    const text = parseContentBlocks({
      blocks: plain,
      budget,
      label,
      dropped: params.dropped,
      allowImages: false,
    });
    // Image blocks cannot reach here: parseContentBlocks refuses them for an
    // assistant turn, so everything left is text.
    const textBlocks = text.filter((part): part is TextContent => part.type === "text");
    messages.push(
      assistantMessage({
        model: params.model,
        content: [...textBlocks, ...blocks].length > 0 ? [...textBlocks, ...blocks] : [{ type: "text", text: "" }],
        timestamp,
      }),
    );
  }

  if (!messages.some((message) => message.role === "user" || message.role === "toolResult")) {
    throw new ProtocolRequestError(400, "At least one user or tool result message is required.");
  }
  if (hasImages(messages) && !params.model.input.includes("image")) {
    throw new ProtocolRequestError(400, "The selected model does not accept image input.");
  }
  const systemPrompt = [params.systemPrompt, ...instructions].filter(Boolean).join("\n\n");
  return {
    ...(systemPrompt ? { systemPrompt } : {}),
    messages,
    ...(params.tools ? { tools: params.tools } : {}),
  };
}

function parseAnthropicTools(value: unknown, dropped: DroppedFeatures): Tool[] | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (!Array.isArray(value)) {
    throw new ProtocolRequestError(400, "`tools` must be an array.");
  }
  const tools: Tool[] = [];
  const names = new Set<string>();
  for (const [index, raw] of value.entries()) {
    if (!isObject(raw)) {
      throw new ProtocolRequestError(400, `tools[${index}] is invalid.`);
    }
    noteCacheControl(raw, dropped);
    const type = asString(raw.type);
    if (type !== undefined && type !== "custom") {
      // A server tool runs on Anthropic's side. Nothing here can execute it,
      // and a model told it has one will call it and wait for ever.
      throw new ProtocolRequestError(400, `Server-side tool \`${type}\` is not supported by this endpoint.`);
    }
    const name = requiredString(raw.name, `tools[${index}].name`);
    if (!TOOL_NAME_PATTERN.test(name)) {
      throw new ProtocolRequestError(400, `Invalid tool name "${name}".`);
    }
    if (names.has(name)) {
      throw new ProtocolRequestError(400, `Duplicate tool name "${name}".`);
    }
    names.add(name);
    tools.push({
      name,
      description: asString(raw.description) ?? "",
      parameters: normalizeToolSchema(raw.input_schema),
    });
  }
  return tools.length > 0 ? tools : undefined;
}

function parseAnthropicToolChoice(value: unknown, dropped: DroppedFeatures): RawToolChoice | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (!isObject(value)) {
    throw new ProtocolRequestError(400, "`tool_choice` must be an object.");
  }
  if (value.disable_parallel_tool_use !== undefined) {
    dropped.add(ANTHROPIC_DROPPED_FEATURES.parallelToolUse);
  }
  switch (value.type) {
    case "auto":
      return "auto";
    case "none":
      return "none";
    case "any":
      return "required";
    case "tool": {
      const name = requiredString(value.name, "tool_choice.name");
      if (!TOOL_NAME_PATTERN.test(name)) {
        throw new ProtocolRequestError(400, `Invalid tool name "${name}".`);
      }
      return { type: "function", name };
    }
    default:
      throw new ProtocolRequestError(
        400,
        `Unsupported \`tool_choice.type\` "${textFromUnknown(value.type ?? "unknown")}".`,
      );
  }
}

/**
 * An Anthropic thinking budget as the three-step effort dial every family here
 * understands. The thresholds are Anthropic's own documented budgets for a
 * light, a working and a deep think. The strict endpoint reads a budget the
 * same way when it holds a body to a row that takes no budget
 * (`protocol-proxy-anthropic-swap.ts`).
 */
export function effortOfThinkingBudget(budgetTokens: number): "low" | "medium" | "high" {
  return budgetTokens <= 4096 ? "low" : budgetTokens <= 16_384 ? "medium" : "high";
}

/**
 * The thinking a request asks for, as an effort (`effortOfThinkingBudget`).
 *
 * The budget itself comes back beside the effort, because it is the only
 * number in the request that says how much of `max_tokens` thinking intends to
 * take, and the caller is the one who named it.
 */
function parseThinking(value: unknown): { effort?: "low" | "medium" | "high"; budgetTokens?: number } {
  if (value === undefined || value === null) {
    return {};
  }
  if (!isObject(value)) {
    throw new ProtocolRequestError(400, "`thinking` must be an object.");
  }
  if (value.type === "disabled") {
    return {};
  }
  if (value.type === "adaptive") {
    return { effort: "medium" };
  }
  if (value.type !== "enabled") {
    throw new ProtocolRequestError(400, `Unsupported \`thinking.type\` "${textFromUnknown(value.type ?? "unknown")}".`);
  }
  const budgetTokens = optionalPositiveInteger(value.budget_tokens, "thinking.budget_tokens");
  if (budgetTokens === undefined) {
    return { effort: "medium" };
  }
  return { effort: effortOfThinkingBudget(budgetTokens), budgetTokens };
}

/** Body fields this wire accepts, drops with a warning, and does not read. */
const DROPPED_BODY_FIELDS: ReadonlyArray<readonly [string, AnthropicDroppedFeature]> = [
  ["stop_sequences", ANTHROPIC_DROPPED_FEATURES.stopSequences],
  ["top_p", ANTHROPIC_DROPPED_FEATURES.topP],
  ["top_k", ANTHROPIC_DROPPED_FEATURES.topK],
  ["metadata", ANTHROPIC_DROPPED_FEATURES.metadata],
  ["service_tier", ANTHROPIC_DROPPED_FEATURES.serviceTier],
  ["context_management", ANTHROPIC_DROPPED_FEATURES.contextManagement],
  ["output_config", ANTHROPIC_DROPPED_FEATURES.outputConfig],
  ["mcp_servers", ANTHROPIC_DROPPED_FEATURES.mcpServers],
  ["container", ANTHROPIC_DROPPED_FEATURES.container],
];

export function parseAnthropicMessagesRequest(body: unknown, model: Model<Api>): ParsedAnthropicRequest {
  if (!isObject(body)) {
    throw new ProtocolRequestError(400, "Request body must be a JSON object.");
  }
  const dropped = new DroppedFeatures();
  for (const [field, name] of DROPPED_BODY_FIELDS) {
    if (body[field] !== undefined && body[field] !== null) {
      dropped.add(name);
    }
  }
  // Anthropic requires max_tokens on every request, so a caller that omits it
  // has a bug the real API would name; naming it here keeps the two agreeing.
  const maxTokens = optionalPositiveInteger(body.max_tokens, "max_tokens");
  if (maxTokens === undefined) {
    throw new ProtocolRequestError(400, "Missing required field: `max_tokens`.");
  }
  const tools = parseAnthropicTools(body.tools, dropped);
  const systemPrompt = parseSystem(body.system, dropped);
  const thinking = parseThinking(body.thinking);
  // A budget that cannot hold the thinking it asked for AND an answer is a
  // 200 with nothing in it, which reads to the caller exactly like a model
  // with nothing to say. Say so instead.
  if (thinking.effort !== undefined && maxTokens < REASONING_OUTPUT_RESERVE_TOKENS + (thinking.budgetTokens ?? 0)) {
    dropped.add(ANTHROPIC_DROPPED_FEATURES.reasoningBudget);
  }
  return {
    requestedModel: requiredString(body.model, "model"),
    context: anthropicMessagesToContext({
      messages: body.messages,
      model,
      tools,
      systemPrompt,
      dropped,
    }),
    stream: body.stream === true,
    maxTokens,
    temperature: optionalFiniteNumber(body.temperature, "temperature"),
    reasoningEffort: thinking.effort,
    toolChoice: parseAnthropicToolChoice(body.tool_choice, dropped),
    dropped: dropped.list(),
  };
}

// -- Response ---------------------------------------------------------------

export function anthropicStopReason(message: AssistantMessage): "end_turn" | "max_tokens" | "tool_use" {
  if (message.stopReason === "length") {
    return "max_tokens";
  }
  if (message.stopReason === "toolUse") {
    return "tool_use";
  }
  return "end_turn";
}

/**
 * Did this reply run out of budget before it said anything?
 *
 * A reasoning model that spends the whole of `max_tokens` thinking answers 200
 * with `stop_reason: max_tokens` and an empty text block, which is a valid
 * reply and an invisible failure. The caller is told, on the same header the
 * dropped features use.
 */
export function isEmptyMaxTokensReply(message: AssistantMessage): boolean {
  if (anthropicStopReason(message) !== "max_tokens") {
    return false;
  }
  return !message.content.some((part) =>
    part.type === "toolCall" ? true : part.type === "text" && part.text.trim().length > 0,
  );
}

/**
 * Token counts in Anthropic's four fields.
 *
 * `input_tokens` excludes cache traffic on Anthropic's wire and in the
 * internal shape alike, so the fields line up one for one and the rollup the
 * OpenAI surface does (`input + cacheRead + cacheWrite`) must NOT be repeated
 * here -- it would double-count the cache against every caller.
 */
export function anthropicUsage(usage: Usage): JsonObject {
  return {
    input_tokens: usage.input,
    output_tokens: usage.output,
    cache_read_input_tokens: usage.cacheRead,
    cache_creation_input_tokens: usage.cacheWrite,
  };
}

function anthropicContentBlocks(message: AssistantMessage): JsonObject[] {
  const blocks: JsonObject[] = [];
  const text = message.content
    .filter((part): part is TextContent => part.type === "text")
    .map((part) => part.text)
    .join("");
  const toolCalls = message.content.filter((part): part is ToolCall => part.type === "toolCall");
  if (text || toolCalls.length === 0) {
    blocks.push({ type: "text", text });
  }
  for (const call of toolCalls) {
    blocks.push({ type: "tool_use", id: call.id, name: call.name, input: call.arguments });
  }
  return blocks;
}

export function renderAnthropicMessage(params: { id: string; model: string; message: AssistantMessage }): JsonObject {
  return {
    id: params.id,
    type: "message",
    role: "assistant",
    model: params.model,
    content: anthropicContentBlocks(params.message),
    stop_reason: anthropicStopReason(params.message),
    stop_sequence: null,
    usage: anthropicUsage(params.message.usage),
  };
}

// -- Streaming --------------------------------------------------------------

export type AnthropicSseEvent = JsonObject & { type: string };

/** One SSE frame in Anthropic's shape: a named event and its JSON payload. */
export function anthropicSseFrame(event: AnthropicSseEvent): string {
  return `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`;
}

/**
 * Internal stream events as Anthropic's SSE event sequence.
 *
 * A reducer rather than a pipe, so the whole event grammar can be driven from
 * a test without a socket: hand it internal events, read the frames back.
 *
 * Tool calls arrive whole. The internal stream only knows a call's id and name
 * once it has finished parsing it, so a tool block is emitted as start, one
 * `input_json_delta` carrying the complete arguments, and stop. Clients
 * accumulate `partial_json` and parse at `content_block_stop`, so a single
 * delta is a complete and correct stream -- it is the incremental view that is
 * missing, and the beta that asks for it is off by default behind a gateway.
 */
export class AnthropicStreamRenderer {
  readonly #messageId: string;
  readonly #model: string;
  readonly #open = new Set<number>();

  constructor(params: { messageId: string; model: string }) {
    this.#messageId = params.messageId;
    this.#model = params.model;
  }

  start(): AnthropicSseEvent[] {
    return [
      {
        type: "message_start",
        message: {
          id: this.#messageId,
          type: "message",
          role: "assistant",
          model: this.#model,
          content: [],
          stop_reason: null,
          stop_sequence: null,
          // Real input counts are not known until the provider reports them,
          // which is at the end; the full usage rides `message_delta`.
          usage: { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
        },
      },
    ];
  }

  #blockStart(index: number, block: JsonObject): AnthropicSseEvent {
    this.#open.add(index);
    return { type: "content_block_start", index, content_block: block };
  }

  #blockStop(index: number): AnthropicSseEvent {
    this.#open.delete(index);
    return { type: "content_block_stop", index };
  }

  push(event: AssistantMessageEvent): AnthropicSseEvent[] {
    switch (event.type) {
      case "text_start":
        return [this.#blockStart(event.contentIndex, { type: "text", text: "" })];
      case "text_delta":
        return [
          {
            type: "content_block_delta",
            index: event.contentIndex,
            delta: { type: "text_delta", text: event.delta },
          },
        ];
      case "text_end":
        return [this.#blockStop(event.contentIndex)];
      case "thinking_start":
        return [this.#blockStart(event.contentIndex, { type: "thinking", thinking: "" })];
      case "thinking_delta":
        return [
          {
            type: "content_block_delta",
            index: event.contentIndex,
            delta: { type: "thinking_delta", thinking: event.delta },
          },
        ];
      case "thinking_end":
        return [this.#blockStop(event.contentIndex)];
      case "toolcall_end": {
        const call = event.toolCall;
        return [
          this.#blockStart(event.contentIndex, { type: "tool_use", id: call.id, name: call.name, input: {} }),
          {
            type: "content_block_delta",
            index: event.contentIndex,
            delta: { type: "input_json_delta", partial_json: JSON.stringify(call.arguments) },
          },
          this.#blockStop(event.contentIndex),
        ];
      }
      case "done":
        return [
          // Defensive: a block left open hangs a client waiting for its stop.
          ...[...this.#open].toSorted((a, b) => a - b).map((index) => this.#blockStop(index)),
          {
            type: "message_delta",
            delta: { stop_reason: anthropicStopReason(event.message), stop_sequence: null },
            usage: anthropicUsage(event.message.usage),
          },
          { type: "message_stop" },
        ];
      default:
        return [];
    }
  }

  /** The frame a mid-stream failure is reported with. */
  errorEvent(status: number, message: string): AnthropicSseEvent {
    return anthropicErrorBody(status, message) as AnthropicSseEvent;
  }
}
