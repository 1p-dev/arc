import * as http from "node:http";
import { testHarnessContextWindow } from "./catalog.js";
import {
  TestHarnessState,
  type ActiveTestHarnessCooldown,
  type ClaimedTestHarnessStep,
  type TestHarnessCapture,
  type TestHarnessStep,
  type TestHarnessUsage,
  parseTestHarnessScenario,
} from "./scenario.js";

type Logger = { info: (message: string) => void; warn: (message: string) => void };
type WireProtocol = TestHarnessCapture["protocol"];

const MAX_BODY_BYTES = 2 * 1024 * 1024;
const DEFAULT_REFUSAL = "This request was declined by the test harness.";

interface ResolvedUsage {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
}

interface WireRequest {
  body: Record<string, unknown>;
  rawBody: string;
  protocol: WireProtocol;
  modelId: string;
  stream: boolean;
  userText: string;
}

interface RequestContext {
  sessionId?: string;
  runId?: string;
  explicitScenarioId?: string;
}

interface FailureSpec {
  status: number;
  type: string;
  code?: string;
  message: string;
  html?: string;
}

export interface TestHarnessServerHandle {
  server: http.Server;
  state: TestHarnessState;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function headerValue(req: http.IncomingMessage, name: string): string | undefined {
  const value = req.headers[name];
  if (Array.isArray(value)) return value[0]?.trim() || undefined;
  return value?.trim() || undefined;
}

function requestContext(req: http.IncomingMessage): RequestContext {
  return {
    sessionId: headerValue(req, "x-easy-harness-session"),
    runId: headerValue(req, "x-easy-harness-run"),
    explicitScenarioId: headerValue(req, "x-easy-harness-scenario"),
  };
}

function responseJson(
  res: http.ServerResponse,
  status: number,
  body: unknown,
  headers?: http.OutgoingHttpHeaders,
): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json",
    "content-length": Buffer.byteLength(payload),
    "cache-control": "no-store",
    ...headers,
  });
  res.end(payload);
}

function responseError(res: http.ServerResponse, status: number, message: string): void {
  responseJson(res, status, { error: { message } });
}

async function readBody(req: http.IncomingMessage): Promise<string> {
  return await new Promise<string>((resolve, reject) => {
    let body = "";
    let bytes = 0;
    req.setEncoding("utf8");
    req.on("data", (chunk: string) => {
      bytes += Buffer.byteLength(chunk);
      if (bytes > MAX_BODY_BYTES) {
        reject(new Error(`request body exceeds ${MAX_BODY_BYTES} bytes`));
        req.destroy();
        return;
      }
      body += chunk;
    });
    req.on("end", () => resolve(body));
    req.on("error", reject);
  });
}

function parseJsonObject(rawBody: string): Record<string, unknown> {
  const parsed = JSON.parse(rawBody) as unknown;
  if (!isRecord(parsed)) throw new Error("request body must be a JSON object");
  return parsed;
}

function cleanUserText(text: string): string {
  return text
    .replace(/Sender \(untrusted metadata\):\s*```json[\s\S]*?```/g, "")
    .replace(/<!--[\s\S]*?-->/g, "")
    .trim()
    .replace(/^\[[^\]]*\d{4}-\d{2}-\d{2}[^\]]*\]\s*/, "")
    .trim();
}

function textFromContent(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((part) => {
      if (typeof part === "string") return part;
      if (!isRecord(part)) return "";
      if (typeof part.text === "string") return part.text;
      if (typeof part.input_text === "string") return part.input_text;
      return "";
    })
    .filter(Boolean)
    .join(" ");
}

function lastRoleText(items: unknown, role: string): string {
  if (!Array.isArray(items)) return "";
  for (let index = items.length - 1; index >= 0; index -= 1) {
    const item = items[index];
    if (!isRecord(item) || item.role !== role) continue;
    const text = textFromContent(item.content);
    if (text) return cleanUserText(text);
  }
  return "";
}

function lastResponsesUserText(input: unknown): string {
  if (typeof input === "string") return cleanUserText(input);
  return lastRoleText(input, "user");
}

function parseWireRequest(pathname: string, rawBody: string): WireRequest {
  const body = parseJsonObject(rawBody);
  const modelId = typeof body.model === "string" ? body.model.trim() : "";
  if (pathname === "/v1/chat/completions") {
    return {
      body,
      rawBody,
      protocol: "openai-chat",
      modelId,
      stream: body.stream === true,
      userText: lastRoleText(body.messages, "user"),
    };
  }
  if (pathname === "/v1/responses") {
    return {
      body,
      rawBody,
      protocol: "openai-responses",
      modelId,
      stream: body.stream !== false,
      userText: lastResponsesUserText(body.input),
    };
  }
  return {
    body,
    rawBody,
    protocol: "anthropic-messages",
    modelId,
    stream: body.stream !== false,
    userText: lastRoleText(body.messages, "user"),
  };
}

function failureFromValue(value: string | number | undefined, message?: string): FailureSpec {
  const raw = String(value ?? "server")
    .trim()
    .toLowerCase();
  const numeric = /^\d{3}$/.test(raw) ? Number.parseInt(raw, 10) : undefined;
  const status = numeric && numeric >= 400 && numeric <= 599 ? numeric : undefined;
  if (raw === "rate-limit" || raw === "rate_limit" || status === 429) {
    return {
      status: 429,
      type: "rate_limit_error",
      code: "rate_limit_exceeded",
      message: message ?? "Rate limit reached: too many requests (429).",
    };
  }
  if (raw === "overloaded" || status === 529) {
    return {
      status: 529,
      type: "overloaded_error",
      message: message ?? "The service is temporarily overloaded (529).",
    };
  }
  if (raw === "auth" || raw === "unauthorized" || status === 401 || status === 403) {
    return {
      status: status ?? 401,
      type: "authentication_error",
      code: "invalid_api_key",
      message: message ?? `Authentication failed (${status ?? 401}): invalid API key.`,
    };
  }
  if (raw === "billing" || status === 402) {
    return {
      status: 402,
      type: "billing_error",
      code: "insufficient_quota",
      message: message ?? "Payment required (402): insufficient credits.",
    };
  }
  if (raw === "timeout" || status === 408 || status === 504) {
    return {
      status: status ?? 504,
      type: "timeout_error",
      message: message ?? "Request timed out: deadline exceeded.",
    };
  }
  if (raw === "transport") {
    return {
      status: 503,
      type: "transport_error",
      message: message ?? "Service temporarily unavailable.",
      html:
        "<html><head><title>503 Service Temporarily Unavailable</title></head>" +
        "<body><h1>503 Service Temporarily Unavailable</h1><p>cloudflare</p></body></html>",
    };
  }
  return {
    status: status ?? 500,
    type: "server_error",
    message: message ?? `Test harness injected HTTP ${status ?? 500}.`,
  };
}

function commandStep(text: string): TestHarnessStep | undefined {
  const command = cleanUserText(text);
  const fail = command.match(/^FAIL\s+([^\s]+)(?:\s+([\s\S]+))?$/i);
  if (fail) {
    const status = /^\d{3}$/.test(fail[1]) ? Number.parseInt(fail[1], 10) : undefined;
    const validStatus = status !== undefined && status >= 400 && status <= 599 ? status : undefined;
    return {
      type: "fail",
      ...(validStatus === undefined ? { mode: fail[1].toLowerCase() } : { status: validStatus }),
      ...(fail[2] ? { message: fail[2] } : {}),
    };
  }
  const cooldown = command.match(/^COOLDOWN\s+(\d+(?:\.\d+)?)$/i);
  if (cooldown) {
    const minutes = Number.parseFloat(cooldown[1]);
    if (minutes > 0) return { type: "cooldown", minutes: Math.min(minutes, 24 * 60) };
  }
  const stall = command.match(/^STALL(?:\s+(\d+)(?:MS)?)?$/i);
  if (stall) {
    return {
      type: "stall",
      durationMs: Math.min(Number.parseInt(stall[1] ?? "1000", 10), 60_000),
    };
  }
  const disconnect = command.match(/^DISCONNECT(?:\s+(\d+))?$/i);
  if (disconnect) {
    return {
      type: "disconnect",
      afterChunks: Number.parseInt(disconnect[1] ?? "1", 10),
    };
  }
  const refusal = command.match(/^REFUSAL(?:\s+([\s\S]+))?$/i);
  if (refusal) {
    return { type: "refusal", stop: "refusal", explanation: refusal[1] ?? DEFAULT_REFUSAL };
  }
  const sensitive = command.match(/^SENSITIVE(?:\s+([\s\S]+))?$/i);
  if (sensitive) {
    return { type: "refusal", stop: "sensitive", explanation: sensitive[1] };
  }
  const malformed = command.match(
    /^MALFORMED(?:_TOOL|\s+TOOL)\s+([A-Za-z0-9_.:-]+)(?:\s+([\s\S]+))?$/i,
  );
  if (malformed) {
    return {
      type: "malformed_tool_call",
      name: malformed[1],
      arguments: malformed[2] ?? "{not-json",
    };
  }
  const tool = command.match(/^TOOL\s+([A-Za-z0-9_.:-]+)(?:\s+([\s\S]+))?$/i);
  if (tool) {
    const rawArguments = tool[2] ?? "{}";
    try {
      const parsed = JSON.parse(rawArguments) as unknown;
      if (isRecord(parsed)) return { type: "tool_call", name: tool[1], arguments: parsed };
    } catch {
      return { type: "malformed_tool_call", name: tool[1], arguments: rawArguments };
    }
    return { type: "malformed_tool_call", name: tool[1], arguments: rawArguments };
  }
  return undefined;
}

export function parseTestHarnessCommand(text: string): TestHarnessStep | undefined {
  return commandStep(text);
}

function defaultStep(wire: WireRequest): TestHarnessStep {
  return { type: "text", text: wire.userText || "Test harness response." };
}

function estimateTokens(value: unknown): number {
  return Math.ceil(JSON.stringify(value ?? []).length / 4);
}

function outputText(step: TestHarnessStep): string {
  if (step.type === "text") return step.text;
  if (step.type === "stall")
    return step.text ?? `Harness stall completed after ${step.durationMs}ms.`;
  if (step.type === "refusal") return step.explanation ?? DEFAULT_REFUSAL;
  if (step.type === "tool_call" || step.type === "malformed_tool_call") {
    return `${step.name} ${typeof step.arguments === "string" ? step.arguments : JSON.stringify(step.arguments ?? {})}`;
  }
  return "";
}

function resolveUsage(
  declared: TestHarnessUsage | undefined,
  wire: WireRequest,
  step: TestHarnessStep,
): ResolvedUsage {
  const output = outputText(step);
  return {
    inputTokens: declared?.inputTokens ?? estimateTokens(wire.body), // secret-scan-ok: usage count
    outputTokens: declared?.outputTokens ?? Math.ceil(output.length / 4), // secret-scan-ok: usage count
    cacheReadTokens: declared?.cacheReadTokens ?? 0, // secret-scan-ok: usage count
    cacheWriteTokens: declared?.cacheWriteTokens ?? 0, // secret-scan-ok: usage count
  };
}

function stepUsage(step: TestHarnessStep): TestHarnessUsage | undefined {
  return "usage" in step ? step.usage : undefined;
}

function stepDelay(step: TestHarnessStep): number {
  if (step.type === "stall") return Math.max(step.durationMs, step.delayMs ?? 0);
  if (step.type === "disconnect") return 0;
  return "delayMs" in step ? (step.delayMs ?? 0) : 0;
}

function chunkDelay(step: TestHarnessStep): number {
  return "chunkDelayMs" in step ? (step.chunkDelayMs ?? 0) : 0;
}

function textChunks(step: TestHarnessStep): string[] {
  const text = outputText(step);
  return chunkDelay(step) > 0 ? text.split(/(\s+)/).filter(Boolean) : [text];
}

async function wait(ms: number, res: http.ServerResponse): Promise<boolean> {
  if (ms <= 0) return !res.destroyed;
  await new Promise((resolve) => setTimeout(resolve, ms));
  return !res.destroyed;
}

function beginSse(res: http.ServerResponse): void {
  res.writeHead(200, {
    "content-type": "text/event-stream",
    "cache-control": "no-cache, no-store",
    connection: "keep-alive",
  });
}

function writeData(res: http.ServerResponse, data: unknown): void {
  res.write(`data: ${JSON.stringify(data)}\n\n`);
}

function writeAnthropicEvent(res: http.ServerResponse, event: string, data: unknown): void {
  res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
}

function randomId(prefix: string): string {
  return `${prefix}_${Math.random().toString(36).slice(2, 14)}`;
}

function toolArguments(
  step: Extract<TestHarnessStep, { type: "tool_call" | "malformed_tool_call" }>,
): string {
  if (typeof step.arguments === "string") return step.arguments;
  return JSON.stringify(step.arguments ?? {});
}

/** Object form of the arguments, for the inline (non-streamed) Anthropic shape. */
function inlineToolArguments(
  step: Extract<TestHarnessStep, { type: "tool_call" }>,
): Record<string, unknown> {
  if (typeof step.arguments !== "string") return step.arguments ?? {};
  try {
    const parsed = JSON.parse(step.arguments) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

function chatUsage(usage: ResolvedUsage) {
  return {
    prompt_tokens: usage.inputTokens, // secret-scan-ok: protocol usage count
    completion_tokens: usage.outputTokens, // secret-scan-ok: protocol usage count
    total_tokens: usage.inputTokens + usage.outputTokens, // secret-scan-ok: protocol usage count
    prompt_tokens_details: { cached_tokens: usage.cacheReadTokens }, // secret-scan-ok: protocol usage count
    cache_creation_input_tokens: usage.cacheWriteTokens, // secret-scan-ok: protocol usage count
  };
}

async function streamChat(
  res: http.ServerResponse,
  wire: WireRequest,
  step: TestHarnessStep,
  usage: ResolvedUsage,
): Promise<void> {
  const id = randomId("chatcmpl");
  const base = {
    id,
    object: "chat.completion.chunk",
    created: Math.floor(Date.now() / 1000),
    model: wire.modelId,
  };
  const frame = (choices: unknown[], includeUsage = false) =>
    writeData(res, { ...base, choices, ...(includeUsage ? { usage: chatUsage(usage) } : {}) });

  beginSse(res);
  if (!(await wait(stepDelay(step), res))) return;
  if (step.type === "disconnect") {
    const count = Math.max(1, step.afterChunks ?? 1);
    for (let index = 0; index < count; index += 1) {
      frame([
        {
          index: 0,
          delta: { ...(index === 0 ? { role: "assistant" } : {}), content: `partial-${index + 1}` },
          finish_reason: null,
        },
      ]);
    }
    if (await wait(step.delayMs ?? 0, res)) res.socket?.destroy();
    return;
  }
  if (step.type === "tool_call" || step.type === "malformed_tool_call") {
    const call = {
      index: 0,
      id: step.id ?? randomId("call_harness"),
      type: "function",
      function: { name: step.name, arguments: toolArguments(step) },
    };
    frame([
      { index: 0, delta: { role: "assistant", tool_calls: [call] }, finish_reason: "tool_calls" },
    ]);
  } else if (step.type === "refusal") {
    frame([
      {
        index: 0,
        delta: { role: "assistant", refusal: outputText(step) },
        finish_reason: "content_filter",
      },
    ]);
  } else {
    frame([{ index: 0, delta: { role: "assistant" }, finish_reason: null }]);
    const chunks = textChunks(step);
    for (let index = 0; index < chunks.length; index += 1) {
      if (index > 0 && !(await wait(chunkDelay(step), res))) return;
      const chunk = chunks[index];
      frame([{ index: 0, delta: { content: chunk }, finish_reason: null }]);
    }
    frame([{ index: 0, delta: {}, finish_reason: "stop" }]);
  }
  frame([], true);
  res.write("data: [DONE]\n\n");
  res.end();
}

function chatBody(wire: WireRequest, step: TestHarnessStep, usage: ResolvedUsage): unknown {
  let message: Record<string, unknown>;
  let finishReason = "stop";
  if (step.type === "tool_call" || step.type === "malformed_tool_call") {
    message = {
      role: "assistant",
      content: null,
      tool_calls: [
        {
          id: step.id ?? randomId("call_harness"),
          type: "function",
          function: { name: step.name, arguments: toolArguments(step) },
        },
      ],
    };
    finishReason = "tool_calls";
  } else if (step.type === "refusal") {
    message = { role: "assistant", content: null, refusal: outputText(step) };
    finishReason = "content_filter";
  } else {
    message = { role: "assistant", content: outputText(step) };
  }
  return {
    id: randomId("chatcmpl"),
    object: "chat.completion",
    created: Math.floor(Date.now() / 1000),
    model: wire.modelId,
    choices: [{ index: 0, message, finish_reason: finishReason }],
    usage: chatUsage(usage),
  };
}

function responsesUsage(usage: ResolvedUsage) {
  return {
    input_tokens: usage.inputTokens, // secret-scan-ok: protocol usage count
    output_tokens: usage.outputTokens, // secret-scan-ok: protocol usage count
    total_tokens: usage.inputTokens + usage.outputTokens, // secret-scan-ok: protocol usage count
    input_tokens_details: {
      cached_tokens: usage.cacheReadTokens, // secret-scan-ok: protocol usage count
      cache_creation_tokens: usage.cacheWriteTokens, // secret-scan-ok: protocol usage count
    },
  };
}

function responsesCompleted(usage: ResolvedUsage) {
  return {
    type: "response.completed",
    response: { status: "completed", usage: responsesUsage(usage) },
  };
}

async function streamResponses(
  res: http.ServerResponse,
  step: TestHarnessStep,
  usage: ResolvedUsage,
): Promise<void> {
  beginSse(res);
  if (!(await wait(stepDelay(step), res))) return;
  if (step.type === "disconnect") {
    const itemId = randomId("msg");
    writeData(res, {
      type: "response.output_item.added",
      item: {
        type: "message",
        id: itemId,
        role: "assistant",
        content: [],
        status: "in_progress",
      },
    });
    writeData(res, {
      type: "response.content_part.added",
      item_id: itemId,
      output_index: 0,
      content_index: 0,
      part: { type: "output_text", text: "", annotations: [] },
    });
    const count = Math.max(1, step.afterChunks ?? 1);
    for (let index = 0; index < count; index += 1) {
      writeData(res, {
        type: "response.output_text.delta",
        item_id: itemId,
        output_index: 0,
        content_index: 0,
        delta: `partial-${index + 1}`,
      });
    }
    if (await wait(step.delayMs ?? 0, res)) res.socket?.destroy();
    return;
  }
  if (step.type === "tool_call" || step.type === "malformed_tool_call") {
    const callId = step.id ?? randomId("call_harness");
    const itemId = randomId("fc");
    const args = toolArguments(step);
    writeData(res, {
      type: "response.output_item.added",
      item: { type: "function_call", id: itemId, call_id: callId, name: step.name, arguments: "" },
    });
    writeData(res, { type: "response.function_call_arguments.delta", delta: args });
    writeData(res, {
      type: "response.output_item.done",
      item: {
        type: "function_call",
        id: itemId,
        call_id: callId,
        name: step.name,
        arguments: args,
      },
    });
  } else if (step.type === "refusal") {
    const itemId = randomId("msg");
    const content = [{ type: "refusal", refusal: outputText(step) }];
    writeData(res, {
      type: "response.output_item.added",
      item: { type: "message", id: itemId, role: "assistant", content: [], status: "in_progress" },
    });
    writeData(res, {
      type: "response.output_item.done",
      item: { type: "message", id: itemId, role: "assistant", content, status: "completed" },
    });
  } else {
    const itemId = randomId("msg");
    const outputIndex = 0;
    const contentIndex = 0;
    writeData(res, {
      type: "response.output_item.added",
      output_index: outputIndex,
      item: { type: "message", id: itemId, role: "assistant", content: [], status: "in_progress" },
    });
    writeData(res, {
      type: "response.content_part.added",
      item_id: itemId,
      output_index: outputIndex,
      content_index: contentIndex,
      part: { type: "output_text", text: "", annotations: [] },
    });
    const chunks = textChunks(step);
    for (let index = 0; index < chunks.length; index += 1) {
      if (index > 0 && !(await wait(chunkDelay(step), res))) return;
      writeData(res, {
        type: "response.output_text.delta",
        item_id: itemId,
        output_index: outputIndex,
        content_index: contentIndex,
        delta: chunks[index],
        logprobs: [],
      });
    }
    const text = outputText(step);
    const part = { type: "output_text", text, annotations: [] };
    writeData(res, {
      type: "response.output_text.done",
      item_id: itemId,
      output_index: outputIndex,
      content_index: contentIndex,
      text,
      logprobs: [],
    });
    writeData(res, {
      type: "response.content_part.done",
      item_id: itemId,
      output_index: outputIndex,
      content_index: contentIndex,
      part,
    });
    writeData(res, {
      type: "response.output_item.done",
      output_index: outputIndex,
      item: {
        type: "message",
        id: itemId,
        role: "assistant",
        content: [part],
        status: "completed",
      },
    });
  }
  writeData(res, responsesCompleted(usage));
  res.write("data: [DONE]\n\n");
  res.end();
}

function responsesBody(step: TestHarnessStep, usage: ResolvedUsage): unknown {
  const output =
    step.type === "tool_call" || step.type === "malformed_tool_call"
      ? [
          {
            type: "function_call",
            id: randomId("fc"),
            call_id: step.id ?? randomId("call_harness"),
            name: step.name,
            arguments: toolArguments(step),
          },
        ]
      : [
          {
            type: "message",
            id: randomId("msg"),
            role: "assistant",
            status: "completed",
            content:
              step.type === "refusal"
                ? [{ type: "refusal", refusal: outputText(step) }]
                : [{ type: "output_text", text: outputText(step), annotations: [] }],
          },
        ];
  return {
    id: randomId("resp"),
    object: "response",
    status: "completed",
    output,
    usage: responsesUsage(usage),
  };
}

function anthropicStart(wire: WireRequest, usage: ResolvedUsage) {
  return {
    type: "message_start",
    message: {
      id: randomId("msg"),
      type: "message",
      role: "assistant",
      content: [],
      model: wire.modelId,
      stop_reason: null,
      stop_sequence: null,
      usage: {
        input_tokens: usage.inputTokens, // secret-scan-ok: protocol usage count
        output_tokens: 0,
        cache_read_input_tokens: usage.cacheReadTokens, // secret-scan-ok: protocol usage count
        cache_creation_input_tokens: usage.cacheWriteTokens, // secret-scan-ok: protocol usage count
      },
    },
  };
}

async function streamAnthropic(
  res: http.ServerResponse,
  wire: WireRequest,
  step: TestHarnessStep,
  usage: ResolvedUsage,
): Promise<void> {
  beginSse(res);
  if (!(await wait(stepDelay(step), res))) return;
  writeAnthropicEvent(res, "message_start", anthropicStart(wire, usage));
  if (step.type === "disconnect") {
    writeAnthropicEvent(res, "content_block_start", {
      type: "content_block_start",
      index: 0,
      content_block: { type: "text", text: "" },
    });
    const count = Math.max(1, step.afterChunks ?? 1);
    for (let index = 0; index < count; index += 1) {
      writeAnthropicEvent(res, "content_block_delta", {
        type: "content_block_delta",
        index: 0,
        delta: { type: "text_delta", text: `partial-${index + 1}` },
      });
    }
    if (await wait(step.delayMs ?? 0, res)) res.socket?.destroy();
    return;
  }
  if (step.type === "refusal") {
    writeAnthropicEvent(res, "message_delta", {
      type: "message_delta",
      delta: {
        stop_reason: step.stop ?? "refusal",
        stop_sequence: null,
        ...(step.stop === "sensitive"
          ? {}
          : {
              stop_details: {
                type: "refusal",
                category: "test_harness",
                explanation: step.explanation ?? DEFAULT_REFUSAL,
              },
            }),
      },
      usage: { output_tokens: usage.outputTokens }, // secret-scan-ok: protocol usage count
    });
  } else if (step.type === "tool_call" || step.type === "malformed_tool_call") {
    // Relays that do not stream tool arguments put the whole object on
    // content_block_start and emit no input_json_delta. Reproduce that shape
    // verbatim so the runtime's handling of it stays covered.
    const inline = step.type === "tool_call" && step.argumentsDelivery === "inline";
    writeAnthropicEvent(res, "content_block_start", {
      type: "content_block_start",
      index: 0,
      content_block: {
        type: "tool_use",
        id: step.id ?? randomId("toolu"),
        name: step.name,
        input: inline ? inlineToolArguments(step) : {},
      },
    });
    if (!inline) {
      writeAnthropicEvent(res, "content_block_delta", {
        type: "content_block_delta",
        index: 0,
        delta: { type: "input_json_delta", partial_json: toolArguments(step) },
      });
    }
    writeAnthropicEvent(res, "content_block_stop", { type: "content_block_stop", index: 0 });
    writeAnthropicEvent(res, "message_delta", {
      type: "message_delta",
      delta: { stop_reason: "tool_use", stop_sequence: null },
      usage: { output_tokens: usage.outputTokens }, // secret-scan-ok: protocol usage count
    });
  } else {
    writeAnthropicEvent(res, "content_block_start", {
      type: "content_block_start",
      index: 0,
      content_block: { type: "text", text: "" },
    });
    const chunks = textChunks(step);
    for (let index = 0; index < chunks.length; index += 1) {
      if (index > 0 && !(await wait(chunkDelay(step), res))) return;
      writeAnthropicEvent(res, "content_block_delta", {
        type: "content_block_delta",
        index: 0,
        delta: { type: "text_delta", text: chunks[index] },
      });
    }
    writeAnthropicEvent(res, "content_block_stop", { type: "content_block_stop", index: 0 });
    writeAnthropicEvent(res, "message_delta", {
      type: "message_delta",
      delta: { stop_reason: "end_turn", stop_sequence: null },
      usage: { output_tokens: usage.outputTokens }, // secret-scan-ok: protocol usage count
    });
  }
  writeAnthropicEvent(res, "message_stop", { type: "message_stop" });
  res.end();
}

function anthropicBody(wire: WireRequest, step: TestHarnessStep, usage: ResolvedUsage): unknown {
  const content =
    step.type === "tool_call" || step.type === "malformed_tool_call"
      ? [
          {
            type: "tool_use",
            id: step.id ?? randomId("toolu"),
            name: step.name,
            input: step.arguments ?? {},
          },
        ]
      : [{ type: "text", text: outputText(step) }];
  return {
    id: randomId("msg"),
    type: "message",
    role: "assistant",
    model: wire.modelId,
    content,
    stop_reason:
      step.type === "tool_call" || step.type === "malformed_tool_call" ? "tool_use" : "end_turn",
    stop_sequence: null,
    usage: {
      input_tokens: usage.inputTokens, // secret-scan-ok: protocol usage count
      output_tokens: usage.outputTokens, // secret-scan-ok: protocol usage count
      cache_read_input_tokens: usage.cacheReadTokens, // secret-scan-ok: protocol usage count
      cache_creation_input_tokens: usage.cacheWriteTokens, // secret-scan-ok: protocol usage count
    },
  };
}

function writeFailure(
  res: http.ServerResponse,
  protocol: WireProtocol,
  spec: FailureSpec,
  headers?: http.OutgoingHttpHeaders,
): void {
  if (spec.html) {
    res.writeHead(spec.status, {
      "content-type": "text/html",
      "content-length": Buffer.byteLength(spec.html),
      ...headers,
    });
    res.end(spec.html);
    return;
  }
  if (protocol === "anthropic-messages") {
    responseJson(
      res,
      spec.status,
      { type: "error", error: { type: spec.type, message: spec.message } },
      headers,
    );
    return;
  }
  responseJson(
    res,
    spec.status,
    {
      error: { type: spec.type, ...(spec.code ? { code: spec.code } : {}), message: spec.message },
    },
    headers,
  );
}

function writeCooldown(
  res: http.ServerResponse,
  protocol: WireProtocol,
  cooldown: ActiveTestHarnessCooldown,
  message?: string,
): void {
  writeFailure(
    res,
    protocol,
    failureFromValue(
      429,
      message ??
        `Test harness cooldown is active for another ${cooldown.retryAfterSeconds} seconds.`,
    ),
    {
      "retry-after": String(cooldown.retryAfterSeconds),
      "x-easy-harness-cooldown-until": new Date(cooldown.until).toISOString(),
    },
  );
}

function overflowFailure(
  protocol: WireProtocol,
  estimate: number,
  window: number,
  modelId: string,
): FailureSpec {
  return {
    status: 400,
    type: "invalid_request_error",
    code: "context_window_exceeded",
    message: `Prompt of ~${estimate} tokens exceeds the context_window_exceeded limit of ${window} for model ${modelId}.`,
  };
}

async function respondToWireRequest(
  res: http.ServerResponse,
  wire: WireRequest,
  step: TestHarnessStep,
  estimatedInputTokens: number,
  contextWindow: number | undefined,
): Promise<string | undefined> {
  if (step.type === "fail") {
    const failure = failureFromValue(step.status ?? step.mode, step.message);
    writeFailure(res, wire.protocol, failure);
    return failure.code;
  }
  if (contextWindow === undefined) {
    writeFailure(res, wire.protocol, {
      status: 400,
      type: "invalid_request_error",
      code: "model_not_found",
      message: `Unknown test harness model ${wire.modelId || "(none)"}.`,
    });
    return "model_not_found";
  }
  if (estimatedInputTokens > contextWindow) {
    writeFailure(
      res,
      wire.protocol,
      overflowFailure(wire.protocol, estimatedInputTokens, contextWindow, wire.modelId),
    );
    return "context_window_exceeded";
  }
  const usage = resolveUsage(stepUsage(step), wire, step);
  if (wire.protocol === "openai-chat") {
    if (wire.stream || step.type === "disconnect") await streamChat(res, wire, step, usage);
    else {
      if (!(await wait(stepDelay(step), res))) return;
      responseJson(res, 200, chatBody(wire, step, usage));
    }
    return;
  }
  if (wire.protocol === "openai-responses") {
    if (wire.stream || step.type === "disconnect") await streamResponses(res, step, usage);
    else {
      if (!(await wait(stepDelay(step), res))) return;
      responseJson(res, 200, responsesBody(step, usage));
    }
    return;
  }
  if (wire.stream || step.type === "disconnect") await streamAnthropic(res, wire, step, usage);
  else {
    if (!(await wait(stepDelay(step), res))) return;
    responseJson(res, 200, anthropicBody(wire, step, usage));
  }
}

function requestHeaders(req: http.IncomingMessage): Record<string, string | string[]> {
  const headers: Record<string, string | string[]> = {};
  for (const [name, value] of Object.entries(req.headers)) {
    if (typeof value === "string" || Array.isArray(value)) headers[name] = value;
  }
  return headers;
}

function decodeControlId(pathname: string, prefix: string): string | undefined {
  if (!pathname.startsWith(prefix)) return undefined;
  const encoded = pathname.slice(prefix.length);
  if (!encoded) return undefined;
  try {
    return decodeURIComponent(encoded);
  } catch {
    return undefined;
  }
}

async function handleControl(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  url: URL,
  state: TestHarnessState,
): Promise<boolean> {
  if (url.pathname === "/control" && req.method === "GET") {
    responseJson(res, 200, {
      provider: "easy-test-harness",
      endpoints: ["/v1/chat/completions", "/v1/responses", "/v1/messages"],
      commands: [
        "FAIL 401",
        "COOLDOWN <minutes>",
        "STALL 350",
        "DISCONNECT",
        "REFUSAL",
        "SENSITIVE",
        "TOOL <name> <json>",
        "MALFORMED_TOOL <name> <raw>",
      ],
    });
    return true;
  }
  const scenarioId = decodeControlId(url.pathname, "/control/scenarios/");
  if (scenarioId) {
    if (req.method === "GET") {
      const scenario = state.getScenario(scenarioId);
      if (!scenario) responseError(res, 404, `scenario not found: ${scenarioId}`);
      else responseJson(res, 200, scenario);
      return true;
    }
    if (req.method === "DELETE") {
      const deleted = state.deleteScenario(scenarioId);
      responseJson(res, 200, { id: scenarioId, deleted });
      return true;
    }
    if (req.method === "PUT" || req.method === "POST") {
      try {
        const body = parseJsonObject(await readBody(req));
        const scenario = parseTestHarnessScenario(body);
        state.setScenario(scenarioId, scenario);
        responseJson(res, 201, { id: scenarioId, total: scenario.steps.length });
      } catch (error) {
        responseError(res, 400, error instanceof Error ? error.message : String(error));
      }
      return true;
    }
  }
  const requestId = decodeControlId(url.pathname, "/control/requests/");
  if (requestId) {
    if (req.method === "GET") {
      responseJson(res, 200, { id: requestId, requests: state.getCaptures(requestId) });
      return true;
    }
    if (req.method === "DELETE") {
      const deleted = state.clearCaptures(requestId);
      responseJson(res, 200, { id: requestId, deleted });
      return true;
    }
  }
  const clearId = decodeControlId(url.pathname, "/control/state/");
  if (clearId && req.method === "DELETE") {
    state.clear(clearId);
    responseJson(res, 200, { id: clearId, cleared: true });
    return true;
  }
  return false;
}

function isWirePath(pathname: string): boolean {
  return (
    pathname === "/v1/chat/completions" ||
    pathname === "/v1/responses" ||
    pathname === "/v1/messages" ||
    pathname === "/messages"
  );
}

async function handleWire(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  url: URL,
  state: TestHarnessState,
): Promise<void> {
  if (req.method !== "POST") {
    responseError(res, 405, `method not allowed: ${req.method}`);
    return;
  }
  let rawBody: string;
  let wire: WireRequest;
  try {
    rawBody = await readBody(req);
    wire = parseWireRequest(url.pathname, rawBody);
  } catch (error) {
    responseError(res, 400, error instanceof Error ? error.message : String(error));
    return;
  }
  const context = requestContext(req);
  const estimatedInputTokens = estimateTokens(wire.body); // secret-scan-ok -- deterministic token estimate
  const contextWindow = testHarnessContextWindow(wire.modelId);
  const candidates = [context.explicitScenarioId, context.sessionId, context.runId, "default"];
  let cooldown = state.getActiveCooldown(candidates);
  const claimed: ClaimedTestHarnessStep | undefined = cooldown
    ? undefined
    : state.claimStep(candidates);
  const step =
    claimed?.step ?? (cooldown ? undefined : commandStep(wire.userText)) ?? defaultStep(wire);
  if (!cooldown && step.type === "cooldown") {
    const cooldownId = claimed?.scenarioId ?? candidates.find(Boolean) ?? "default";
    cooldown = state.startCooldown(cooldownId, step.minutes);
  }
  const capture: TestHarnessCapture = {
    id: randomId("capture"),
    receivedAt: new Date().toISOString(),
    protocol: wire.protocol,
    method: req.method,
    path: url.pathname + url.search,
    headers: requestHeaders(req),
    rawHeaders: [...req.rawHeaders],
    rawBody,
    body: wire.body,
    sessionId: context.sessionId,
    runId: context.runId,
    scenarioId: claimed?.scenarioId ?? cooldown?.id,
    scenarioStep: claimed?.index,
    estimatedInputTokens,
    contextWindow,
  };
  state.recordCapture(capture, [
    context.explicitScenarioId,
    context.sessionId,
    context.runId,
    claimed?.scenarioId ?? cooldown?.id,
    "all",
  ]);
  if (cooldown) {
    writeCooldown(
      res,
      wire.protocol,
      cooldown,
      step.type === "cooldown" ? step.message : undefined,
    );
    capture.responseStatus = res.statusCode;
    capture.responseCode = "rate_limit_exceeded";
    return;
  }
  capture.responseCode = await respondToWireRequest(
    res,
    wire,
    step,
    estimatedInputTokens,
    contextWindow,
  );
  capture.responseStatus = res.statusCode;
}

export function createTestHarnessServer(params?: {
  state?: TestHarnessState;
  logger?: Logger;
}): TestHarnessServerHandle {
  const state = params?.state ?? new TestHarnessState();
  const server = http.createServer((req, res) => {
    void (async () => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      if (url.pathname === "/health" && req.method === "GET") {
        responseJson(res, 200, { ok: true, provider: "easy-test-harness" });
        return;
      }
      if (url.pathname.startsWith("/control")) {
        if (await handleControl(req, res, url, state)) return;
      }
      if (isWirePath(url.pathname)) {
        await handleWire(req, res, url, state);
        return;
      }
      responseError(res, 404, `no route for ${req.method} ${url.pathname}`);
    })().catch((error) => {
      params?.logger?.warn(
        `[test-harness] request failed: ${error instanceof Error ? error.message : String(error)}`,
      );
      if (!res.headersSent) responseError(res, 500, "test harness request failed");
      else if (!res.writableEnded) res.end();
    });
  });
  return { server, state };
}
