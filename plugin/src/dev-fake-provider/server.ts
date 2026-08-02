// Tiny OpenAI-compatible HTTP server for deterministic provider tests.
// Implements exactly one endpoint, POST /v1/chat/completions, in both
// non-streaming and streaming (SSE) forms. No auth -- bound to loopback only.
//
// Command grammar (parsed from the last user message, trimmed + lowercased):
//   time      -> "The current server time is <ISO timestamp>"
//   lorem N   -> N paragraphs of lorem ipsum, blank-line separated
//   tool <name> <json-object> -> one function call on the tool-128k model
//   <other>   -> echo the user message back verbatim
//
// Context-window enforcement: prompt tokens are estimated as
// ceil(JSON.stringify(messages).length / 4). If that exceeds the requested
// model's window the server returns HTTP 400 whose body carries the substring
// `context_window_exceeded`, which is what openclaw's
// isLikelyContextOverflowError matches to trigger auto-compaction.
//
// Pure helpers are exported for unit testing; the module imports node builtins
// only so it stays testable without a gateway.

import * as http from "node:http";

import { contextWindowFor, DEV_FAKE_TOOL_MODEL_ID } from "./catalog.js";
import { decideFailure, failureResponseFor, parseFailDirective } from "./failure-modes.js";

type Logger = { info: (m: string) => void; warn: (m: string) => void };

const LOREM_PARAGRAPH =
  "Lorem ipsum dolor sit amet, consectetur adipiscing elit, sed do eiusmod " +
  "tempor incididunt ut labore et dolore magna aliqua. Ut enim ad minim " +
  "veniam, quis nostrud exercitation ullamco laboris nisi ut aliquip ex ea " +
  "commodo consequat.";

const MAX_LOREM_PARAGRAPHS = 50;

interface ChatMessage {
  role?: string;
  content?: unknown;
  name?: string;
  tool_call_id?: string;
  tool_calls?: ChatToolCall[];
}

interface ChatToolDefinition {
  type?: string;
  function?: { name?: string };
}

interface ChatToolCall {
  id: string;
  type: "function";
  function: {
    name: string;
    arguments: string;
  };
}

interface ChatCompletionRequest {
  model?: string;
  messages?: ChatMessage[];
  stream?: boolean;
  tools?: ChatToolDefinition[];
}

export type DetectedCompactionRequest = "v2" | "legacy-pi";

/** Stable v2 purpose signal that Plan 03 must include in the compactor system instruction. */
export const EASY_COMPACTION_V2_SYSTEM_PURPOSE_MARKER = "easy-compaction-purpose:v2";
export const EASY_COMPACTION_V2_REQUEST_OPEN_TAG = '<easy-compaction-request version="2">';
export const DEV_FAKE_COMPACTION_FIXTURE_MARKER = "EASY_DEV_FAKE_COMPACTION_V2_FIXTURE";

// Provisional until the session locator owns the final marker grammar. Keep the
// parser behind this one constant so Plan 03 can replace the format without
// changing compaction detection or response construction.
export const PROVISIONAL_COMPACTION_ENTRY_MARKER_PATTERN = String.raw`<easy-entry entryId="([^"\r\n]{1,256})"(?: turnNo="\d{1,12}")? timestamp="\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})" nonce="[^"\r\n]{1,128}"\s*/>`;

const LEGACY_PI_SUMMARIZATION_SYSTEM_SIGNATURE =
  "You are a context summarization assistant.";
const LEGACY_PI_CONVERSATION_OPEN_TAG = "<conversation>";
const LEGACY_PI_CONVERSATION_CLOSE_TAG = "</conversation>";

export type ParsedToolCallCommand =
  | { ok: true; name: string; argumentsJson: string }
  | { ok: false; error: string };

type ToolSimulationDecision =
  | { kind: "tool_call"; call: ChatToolCall }
  | { kind: "reply"; reply: string };

/** Rough token estimate: ~4 chars per token over the serialised messages. */
export function estimatePromptTokens(messages: unknown): number {
  return Math.ceil(JSON.stringify(messages ?? []).length / 4);
}

function extractText(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((part) =>
        typeof part === "string" ? part : typeof (part as any)?.text === "string" ? (part as any).text : "",
      )
      .join(" ");
  }
  return "";
}

/** Text of the last message with role "user" (empty string if none). */
export function lastUserText(messages: ChatMessage[] | undefined): string {
  if (!Array.isArray(messages)) return "";
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i]?.role === "user") return extractText(messages[i]?.content);
  }
  return "";
}

function hasSystemText(messages: ChatMessage[] | undefined, signature: string): boolean {
  return (
    Array.isArray(messages) &&
    messages.some(
      (message) => message?.role === "system" && extractText(message.content).includes(signature),
    )
  );
}

/** Detect an internal compactor call without trusting quoted user text alone. */
export function detectCompactionRequest(
  messages: ChatMessage[] | undefined,
): DetectedCompactionRequest | undefined {
  const requestText = lastUserText(messages);
  if (
    requestText.includes(EASY_COMPACTION_V2_REQUEST_OPEN_TAG) &&
    hasSystemText(messages, EASY_COMPACTION_V2_SYSTEM_PURPOSE_MARKER)
  ) {
    return "v2";
  }

  // TODO(compaction-v2): remove this migration branch after every managed
  // compactor call emits the v2 Easy envelope and purpose marker.
  if (
    requestText.includes(LEGACY_PI_CONVERSATION_OPEN_TAG) &&
    requestText.includes(LEGACY_PI_CONVERSATION_CLOSE_TAG) &&
    hasSystemText(messages, LEGACY_PI_SUMMARIZATION_SYSTEM_SIGNATURE)
  ) {
    return "legacy-pi";
  }

  return undefined;
}

/** Extract unique entry ids from the provisional marker grammar, in source order. */
export function extractProvisionalCompactionEntryIds(requestText: string): string[] {
  const pattern = new RegExp(PROVISIONAL_COMPACTION_ENTRY_MARKER_PATTERN, "g");
  const ids: string[] = [];
  const seen = new Set<string>();
  for (const match of requestText.matchAll(pattern)) {
    const entryId = match[1];
    if (entryId && !seen.has(entryId)) {
      seen.add(entryId);
      ids.push(entryId);
    }
  }
  return ids;
}

/** Build the bounded two-artifact fixture response for a detected compactor call. */
export function buildCompactionFixtureReply(messages: ChatMessage[] | undefined): string {
  const entryIds = extractProvisionalCompactionEntryIds(lastUserText(messages));
  const checkpoint = [
    "<easy-checkpoint>",
    "## Goal",
    "- Prove the Easy-managed compaction transport with a deterministic development fixture.",
    "",
    "## Progress",
    "- The fake provider detected an internal compactor request and returned both required artifacts.",
    "",
    "## Decisions",
    "- This output is a mechanics fixture, not a semantic summary of the source conversation.",
    "",
    "## Constraints/Rules",
    "- Do not use this output to assess semantic handoff quality.",
    "- The fixture does not copy the compactor prompt, tool schemas, or conversation content.",
    "",
    "## Pending user asks",
    "- None inferred because the development fixture does not inspect source meaning.",
    "",
    "## Next steps",
    "- Decode and validate this checkpoint and its companion report, then continue the runtime test.",
    "",
    "## Critical context",
    "- Context-window enforcement ran before compaction mode was selected.",
    "- Streaming and non-streaming requests receive the same bounded content.",
    "",
    "## Exact identifiers",
    `- Fixture marker: ${DEV_FAKE_COMPACTION_FIXTURE_MARKER}`,
    "- Source marker ids appear only in the companion report citation.",
    "</easy-checkpoint>",
  ].join("\n");

  const firstEntryId = entryIds[0];
  const lastEntryId = entryIds.at(-1);
  const reportLines = [
    "<easy-report>",
    "## Development fixture coverage",
    "- This mechanics-only report is not semantic analysis of the covered conversation.",
  ];
  if (firstEntryId && lastEntryId) {
    reportLines.push(
      `- Citation: ${JSON.stringify({ fromEntryId: firstEntryId, toEntryId: lastEntryId })}`,
    );
  } else {
    reportLines.push(
      "- No provisional entry markers were available for citation in this migration fixture.",
    );
  }
  reportLines.push("</easy-report>");

  return `${checkpoint}\n\n${reportLines.join("\n")}`;
}

// Normalise the raw user text before command parsing. On the agent path the
// gateway/UI decorate the message with framing our grammar must ignore:
//   - a leading "Sender (untrusted metadata):" fenced-json envelope
//   - a bracketed timestamp, e.g. "[Tue 2026-06-02 17:27 GMT+2] "
//   - UI correlation comments, e.g. "<!-- clientId:<uuid> -->"
// Strip all three so `time` / `lorem N` / `fail <mode>` match the trailing
// command, and so the echo reply is the clean message. Raw API callers (curl)
// send none of this, so it is a no-op for them.
function cleanUserText(text: string): string {
  return text
    .replace(/Sender \(untrusted metadata\):\s*```json[\s\S]*?```/g, "")
    .replace(/<!--[\s\S]*?-->/g, "")
    .trim()
    .replace(/^\[[^\]]*\d{4}-\d{2}-\d{2}[^\]]*\]\s*/, "")
    .trim();
}

const HIDDEN_TIME_CONTEXT = /^\[system\]\s+time:[^\r\n]+?\s+\[\/system\]$/i;

/** Parse `tool <name> <json-object>` for the tool-capable fake model. */
export function parseToolCallCommand(text: string): ParsedToolCallCommand | undefined {
  const command = cleanUserText(text);
  if (!/^tool(?:\s|$)/i.test(command)) {
    return undefined;
  }
  const match = command.match(/^tool\s+([A-Za-z0-9_.:-]+)(?:\s+([\s\S]+))?$/i);
  if (!match) {
    return { ok: false, error: "Use: tool <name> <json-object>" };
  }

  const name = match[1];
  const rawArguments = match[2]?.trim() || "{}";
  try {
    const parsed = JSON.parse(rawArguments) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { ok: false, error: "Tool arguments must be a JSON object." };
    }
    return { ok: true, name, argumentsJson: JSON.stringify(parsed) };
  } catch {
    return { ok: false, error: "Tool arguments are not valid JSON." };
  }
}

function findLatestToolCommand(
  messages: ChatMessage[] | undefined,
): { index: number; command: ParsedToolCallCommand } | undefined {
  if (!Array.isArray(messages)) {
    return undefined;
  }
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (message?.role !== "user") {
      continue;
    }
    const text = cleanUserText(extractText(message.content));
    if (HIDDEN_TIME_CONTEXT.test(text)) {
      continue;
    }
    const command = parseToolCallCommand(text);
    return command ? { index, command } : undefined;
  }
  return undefined;
}

function findLatestToolResult(
  messages: ChatMessage[] | undefined,
  afterIndex: number,
): ChatMessage | undefined {
  if (!Array.isArray(messages)) {
    return undefined;
  }
  for (let index = messages.length - 1; index > afterIndex; index -= 1) {
    if (messages[index]?.role === "tool") {
      return messages[index];
    }
  }
  return undefined;
}

function toolResultText(message: ChatMessage): string {
  const text = extractText(message.content).trim();
  if (text) {
    return text;
  }
  if (message.content === undefined || message.content === null) {
    return "(empty result)";
  }
  try {
    return JSON.stringify(message.content);
  } catch {
    return String(message.content);
  }
}

function resolveToolSimulation(
  messages: ChatMessage[] | undefined,
  tools: ChatToolDefinition[] | undefined,
): ToolSimulationDecision | undefined {
  const latest = findLatestToolCommand(messages);
  if (!latest) {
    return undefined;
  }
  if (!latest.command.ok) {
    return { kind: "reply", reply: `Fake tool command error: ${latest.command.error}` };
  }

  const toolResult = findLatestToolResult(messages, latest.index);
  if (toolResult) {
    return {
      kind: "reply",
      reply: `Tool ${latest.command.name} returned:\n${toolResultText(toolResult)}`,
    };
  }

  const offered = new Set(
    (tools ?? [])
      .filter((tool) => tool?.type === "function")
      .map((tool) => tool.function?.name)
      .filter((name): name is string => Boolean(name)),
  );
  if (!offered.has(latest.command.name)) {
    return {
      kind: "reply",
      reply: `Fake tool model could not call "${latest.command.name}": the tool was not offered.`,
    };
  }

  return {
    kind: "tool_call",
    call: {
      id: `call_dev_fake_${Math.random().toString(36).slice(2, 14)}`,
      type: "function",
      function: {
        name: latest.command.name,
        arguments: latest.command.argumentsJson,
      },
    },
  };
}

/**
 * Map the last user message to a reply per the command grammar. `nowIso` is
 * injected so callers (and tests) control the timestamp.
 */
export function buildReply(messages: ChatMessage[] | undefined, nowIso: string): string {
  const text = cleanUserText(lastUserText(messages));
  const command = text.trim().toLowerCase();

  if (command === "time") return `The current server time is ${nowIso}`;

  const lorem = command.match(/^lorem\s+(\d+)$/);
  if (lorem) {
    const n = Math.min(Math.max(Number.parseInt(lorem[1], 10), 1), MAX_LOREM_PARAGRAPHS);
    return Array.from({ length: n }, () => LOREM_PARAGRAPH).join("\n\n");
  }

  // Echo the original message verbatim (preserve casing).
  return text;
}

function randomId(): string {
  // Server-side only -- Math.random is fine for a fake completion id.
  return "chatcmpl-" + Math.random().toString(36).slice(2, 14);
}

function nowUnix(): number {
  return Math.floor(Date.now() / 1000);
}

function writeJson(res: http.ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json",
    "content-length": Buffer.byteLength(payload),
  });
  res.end(payload);
}

/** OpenAI-style context-overflow error body (carries `context_window_exceeded`). */
export function overflowErrorBody(estimate: number, contextWindow: number, modelId: string) {
  return {
    error: {
      type: "invalid_request_error",
      code: "context_window_exceeded",
      message: `Prompt of ~${estimate} tokens exceeds the context_window_exceeded limit of ${contextWindow} for model ${modelId}.`,
    },
  };
}

function nonStreamingBody(modelId: string, reply: string, promptTokens: number) {
  const completionTokens = Math.ceil(reply.length / 4);
  return {
    id: randomId(),
    object: "chat.completion",
    created: nowUnix(),
    model: modelId,
    choices: [
      {
        index: 0,
        message: { role: "assistant", content: reply },
        finish_reason: "stop",
      },
    ],
    usage: {
      prompt_tokens: promptTokens,
      completion_tokens: completionTokens,
      total_tokens: promptTokens + completionTokens,
    },
  };
}

function toolCallCompletionTokens(call: ChatToolCall): number {
  return Math.ceil((call.function.name.length + call.function.arguments.length) / 4);
}

function nonStreamingToolCallBody(
  modelId: string,
  call: ChatToolCall,
  promptTokens: number,
) {
  const completionTokens = toolCallCompletionTokens(call); // secret-scan-ok: OpenAI usage count
  return {
    id: randomId(),
    object: "chat.completion",
    created: nowUnix(),
    model: modelId,
    choices: [
      {
        index: 0,
        message: { role: "assistant", content: null, tool_calls: [call] },
        finish_reason: "tool_calls",
      },
    ],
    usage: {
      prompt_tokens: promptTokens, // secret-scan-ok: OpenAI usage count
      completion_tokens: completionTokens, // secret-scan-ok: OpenAI usage count
      total_tokens: promptTokens + completionTokens, // secret-scan-ok: OpenAI usage count
    },
  };
}

function streamToolCall(
  res: http.ServerResponse,
  modelId: string,
  call: ChatToolCall,
  promptTokens: number,
): void {
  const id = randomId();
  const created = nowUnix();
  res.writeHead(200, {
    "content-type": "text/event-stream",
    "cache-control": "no-cache",
    connection: "keep-alive",
  });

  const frame = (choices: unknown[], usage?: unknown) => {
    const chunk: Record<string, unknown> = {
      id,
      object: "chat.completion.chunk",
      created,
      model: modelId,
      choices,
    };
    if (usage) chunk.usage = usage;
    res.write(`data: ${JSON.stringify(chunk)}\n\n`);
  };

  frame([
    {
      index: 0,
      delta: { role: "assistant", tool_calls: [{ index: 0, ...call }] },
      finish_reason: "tool_calls",
    },
  ]);
  const completionTokens = toolCallCompletionTokens(call); // secret-scan-ok: OpenAI usage count
  frame([], {
    prompt_tokens: promptTokens, // secret-scan-ok: OpenAI usage count
    completion_tokens: completionTokens, // secret-scan-ok: OpenAI usage count
    total_tokens: promptTokens + completionTokens, // secret-scan-ok: OpenAI usage count
  });
  res.write("data: [DONE]\n\n");
  res.end();
}

async function streamChat(
  res: http.ServerResponse,
  modelId: string,
  reply: string,
  promptTokens: number,
  delayMs = 0,
): Promise<void> {
  const id = randomId();
  const created = nowUnix();
  res.writeHead(200, {
    "content-type": "text/event-stream",
    "cache-control": "no-cache",
    connection: "keep-alive",
  });

  const frame = (choices: unknown[], usage?: unknown) => {
    const chunk: Record<string, unknown> = {
      id,
      object: "chat.completion.chunk",
      created,
      model: modelId,
      choices,
    };
    if (usage) chunk.usage = usage;
    res.write(`data: ${JSON.stringify(chunk)}\n\n`);
  };

  // Opening role delta, then one delta per whitespace-separated token. A
  // delayMs > 0 (the `slow` command) paces the tokens so a client can abort
  // mid-stream -- bail out if the socket closes (an abort) so we don't keep
  // writing to a dead response.
  frame([{ index: 0, delta: { role: "assistant" }, finish_reason: null }]);
  const words = reply.length > 0 ? reply.split(/(\s+)/) : [];
  for (const word of words) {
    if (word.length === 0) continue;
    if (delayMs > 0) {
      if (res.writableEnded || res.destroyed) return;
      await new Promise((r) => setTimeout(r, delayMs));
    }
    frame([{ index: 0, delta: { content: word }, finish_reason: null }]);
  }
  frame([{ index: 0, delta: {}, finish_reason: "stop" }]);

  const completionTokens = Math.ceil(reply.length / 4);
  frame([], {
    prompt_tokens: promptTokens,
    completion_tokens: completionTokens,
    total_tokens: promptTokens + completionTokens,
  });
  res.write("data: [DONE]\n\n");
  res.end();
}

function handleChatCompletions(
  rawBody: string,
  res: http.ServerResponse,
  opts?: { override?: string | null; count?: number; logger?: Logger },
): void {
  const logger = opts?.logger;
  let req: ChatCompletionRequest;
  try {
    req = JSON.parse(rawBody) as ChatCompletionRequest;
  } catch {
    writeJson(res, 400, {
      error: { type: "invalid_request_error", message: "request body is not valid JSON" },
    });
    return;
  }

  // Failure injection: a per-request override (?fail / header), an in-band
  // `fail <mode>` user-message directive, or the env fail-every cadence. Decided
  // here so the message directive can be read from the parsed body.
  const messageDirective = parseFailDirective(cleanUserText(lastUserText(req.messages)));
  const failMode = decideFailure({
    override: opts?.override ?? null,
    messageDirective,
    count: opts?.count ?? 0,
  });
  if (failMode) {
    logger?.info(`[dev-fake] injecting failure: mode=${failMode}`);
    writeFailure(res, failMode);
    return;
  }

  const modelId = (req.model ?? "").trim();
  const contextWindow = contextWindowFor(modelId);
  if (contextWindow === undefined) {
    writeJson(res, 400, {
      error: {
        type: "invalid_request_error",
        code: "model_not_found",
        message: `Unknown model ${modelId || "(none)"} for provider easy-dev-fake.`,
      },
    });
    return;
  }

  const promptTokens = estimatePromptTokens(req.messages);
  if (promptTokens > contextWindow) {
    logger?.info(
      `[dev-fake] overflow: model=${modelId} est=${promptTokens} > window=${contextWindow}`,
    );
    writeJson(res, 400, overflowErrorBody(promptTokens, contextWindow, modelId));
    return;
  }

  const compactionRequest = detectCompactionRequest(req.messages);
  if (compactionRequest) {
    const reply = buildCompactionFixtureReply(req.messages);
    logger?.info(`[dev-fake] compaction fixture: shape=${compactionRequest}`);
    if (req.stream) {
      void streamChat(res, modelId, reply, promptTokens);
    } else {
      writeJson(res, 200, nonStreamingBody(modelId, reply, promptTokens));
    }
    return;
  }

  if (modelId === DEV_FAKE_TOOL_MODEL_ID) {
    const decision = resolveToolSimulation(req.messages, req.tools);
    if (decision?.kind === "tool_call") {
      logger?.info(`[dev-fake] simulating tool call: ${decision.call.function.name}`);
      if (req.stream) {
        streamToolCall(res, modelId, decision.call, promptTokens);
      } else {
        writeJson(res, 200, nonStreamingToolCallBody(modelId, decision.call, promptTokens));
      }
      return;
    }
    if (decision?.kind === "reply") {
      if (req.stream) {
        void streamChat(res, modelId, decision.reply, promptTokens);
      } else {
        writeJson(res, 200, nonStreamingBody(modelId, decision.reply, promptTokens));
      }
      return;
    }
  }

  // `slow` / `slow <seconds>`: stream a long reply paced out over N seconds
  // (default 10, capped 60) so a client can abort it mid-stream -- the only way
  // to exercise the abort path against this otherwise-instant provider.
  const slowSeconds = parseSlowCommand(cleanUserText(lastUserText(req.messages)));
  if (slowSeconds !== null && req.stream) {
    const reply = Array.from({ length: 30 }, () => LOREM_PARAGRAPH).join("\n\n");
    const wordCount = Math.max(1, reply.split(/\s+/).length);
    const delayMs = Math.max(10, Math.floor((slowSeconds * 1000) / wordCount));
    logger?.info(`[dev-fake] slow stream: ~${slowSeconds}s over ${wordCount} tokens`);
    void streamChat(res, modelId, reply, promptTokens, delayMs);
    return;
  }

  const reply = buildReply(req.messages, new Date().toISOString());
  if (req.stream) {
    void streamChat(res, modelId, reply, promptTokens);
  } else {
    writeJson(res, 200, nonStreamingBody(modelId, reply, promptTokens));
  }
}

/** Parse a `slow` / `slow <seconds>` command; returns the seconds (default 10, cap 60) or null. */
export function parseSlowCommand(text: string): number | null {
  const m = text.trim().toLowerCase().match(/^slow(?:\s+(\d+))?$/);
  if (!m) return null;
  const n = m[1] ? Number.parseInt(m[1], 10) : 10;
  return Math.min(Math.max(n, 1), 60);
}

/** Write an injected failure response (JSON or verbatim HTML) at the given status. */
function writeFailure(res: http.ServerResponse, mode: string): void {
  const { status, contentType, body } = failureResponseFor(
    mode as Parameters<typeof failureResponseFor>[0],
  );
  if (contentType === "html") {
    const html = typeof body === "string" ? body : String(body);
    res.writeHead(status, {
      "content-type": "text/html",
      "content-length": Buffer.byteLength(html),
    });
    res.end(html);
    return;
  }
  writeJson(res, status, body);
}

/** Build the bare HTTP server. Caller is responsible for listen()/close(). */
export function createDevFakeServer(logger?: Logger): http.Server {
  // Per-server request counter, used by the fail-every cadence (see failure-modes.ts).
  let chatRequestCount = 0;
  return http.createServer((req, res) => {
    const url = req.url ?? "";
    if (req.method !== "POST" || !url.startsWith("/v1/chat/completions")) {
      writeJson(res, 404, {
        error: { type: "invalid_request_error", message: `no route for ${req.method} ${url}` },
      });
      return;
    }
    // A per-request override (?fail=<mode> or x-dev-fake-fail header) lets a test
    // provoke a specific failure deterministically; otherwise the env fail-every
    // cadence applies. Resolved before reading the body -- failure ignores it.
    const overrideHeader = req.headers["x-dev-fake-fail"];
    let overrideQuery: string | null = null;
    try {
      overrideQuery = new URL(url, "http://localhost").searchParams.get("fail");
    } catch {
      overrideQuery = null;
    }
    const override =
      overrideQuery ?? (Array.isArray(overrideHeader) ? overrideHeader[0] : overrideHeader) ?? null;
    chatRequestCount += 1;
    const count = chatRequestCount;
    let body = "";
    req.setEncoding("utf8");
    req.on("data", (chunk) => {
      body += chunk;
    });
    req.on("end", () => {
      try {
        handleChatCompletions(body, res, { override, count, logger });
      } catch (err) {
        logger?.warn(`[dev-fake] handler error: ${err instanceof Error ? err.message : String(err)}`);
        if (!res.headersSent) {
          writeJson(res, 500, {
            error: { type: "server_error", message: "fake provider handler failed" },
          });
        } else {
          res.end();
        }
      }
    });
  });
}
