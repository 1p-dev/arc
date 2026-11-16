import * as http from "node:http";
import { zstdDecompressSync } from "node:zlib";
import {
  HARNESS_COOLDOWN_UNTIL_HEADER,
  HARNESS_RUN_HEADER,
  HARNESS_SCENARIO_HEADER,
  HARNESS_SESSION_HEADER,
} from "../../canon/wire-headers.js";
import {
  PLAYER_ONE_COMPACTION_CHECKPOINT_HEADINGS,
  PLAYER_ONE_COMPACTION_CACHE_CALL_PURPOSE_MARKER,
  PLAYER_ONE_COMPACTION_PURPOSE_MARKER,
  PLAYER_ONE_COMPACTION_REQUEST_OPEN_TAG,
  parseProvisionalCompactionEntryMarkers,
} from "../compaction-prompt.js";
import { SYSTEM_MESSAGE_MODEL_PREFIX } from "../system-message-context.js";
import { testHarnessContextWindow } from "./catalog.js";
import {
  HARNESS_NO_NEW_MESSAGES,
  TestHarnessState,
  type ActiveTestHarnessCooldown,
  type ClaimedTestHarnessStep,
  type TestHarnessCapture,
  type TestHarnessStep,
  type TestHarnessUsage,
  parseTestHarnessScenario,
} from "./scenario.js";
import { isBedrockWirePath, parseBedrockRequest, writeBedrockError, writeBedrockReply } from "./wire-bedrock.js";
import { isGoogleWirePath, parseGoogleRequest, writeGoogleError, writeGoogleReply } from "./wire-google.js";
import { isOllamaWirePath, parseOllamaRequest, writeOllamaError, writeOllamaReply } from "./wire-ollama.js";
import { requestItems, type HarnessReply, type WireProtocol } from "./wire-protocols.js";

type Logger = { info: (message: string) => void; warn: (message: string) => void };

const MAX_BODY_BYTES = 2 * 1024 * 1024;
const DEFAULT_REFUSAL = "This request was declined by the test harness.";

interface ResolvedUsage {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
}

/**
 * What one text-bearing step actually sends, settled once per request.
 *
 * The text is cut at the request's output cap when there is one, and
 * `truncated` says so; every wire then reports the cut the way its real
 * provider does (`finish_reason: "length"`, `status: "incomplete"`,
 * `stop_reason: "max_tokens"`), which pi maps to `stopReason: "length"`.
 * Settling it here, rather than in each body builder, keeps the usage count,
 * the streamed chunks and the stop reason describing the same text.
 */
interface ResolvedOutput extends ResolvedUsage {
  text: string;
  truncated: boolean;
}

interface WireRequest {
  body: Record<string, unknown>;
  rawBody: string;
  protocol: WireProtocol;
  modelId: string;
  stream: boolean;
  userText: string;
  /** The system instruction, wherever this wire carries it. */
  systemText: string;
  /**
   * The caller's output cap, in whichever field this wire carries it.
   *
   * Honoured, not merely recorded. A harness that returned the whole reply
   * regardless of the cap could not exercise the path where a provider cuts a
   * finished answer short -- which is exactly the path that discarded real
   * compaction work in old tracker #579 while every fixture stayed green.
   */
  maxOutputTokens?: number;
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
  if (Array.isArray(value)) {
    return value[0]?.trim() || undefined;
  }
  return value?.trim() || undefined;
}

function requestContext(req: http.IncomingMessage): RequestContext {
  return {
    sessionId: headerValue(req, HARNESS_SESSION_HEADER),
    runId: headerValue(req, HARNESS_RUN_HEADER),
    explicitScenarioId: headerValue(req, HARNESS_SCENARIO_HEADER),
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

/**
 * The request body as text. Codex sends its body zstd-compressed (pi-ai's
 * Codex adapter, over HTTP), so a `content-encoding: zstd` body is decoded,
 * held to the same size bound as a plain one.
 */
async function readBody(req: http.IncomingMessage): Promise<string> {
  const raw = await new Promise<Buffer>((resolve, reject) => {
    const chunks: Buffer[] = [];
    let bytes = 0;
    req.on("data", (chunk: Buffer) => {
      bytes += chunk.length;
      if (bytes > MAX_BODY_BYTES) {
        reject(new Error(`request body exceeds ${MAX_BODY_BYTES} bytes`));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
  if (headerValue(req, "content-encoding")?.toLowerCase() === "zstd") {
    return zstdDecompressSync(raw, { maxOutputLength: MAX_BODY_BYTES }).toString("utf8");
  }
  return raw.toString("utf8");
}

function parseJsonObject(rawBody: string): Record<string, unknown> {
  const parsed = JSON.parse(rawBody) as unknown;
  if (!isRecord(parsed)) {
    throw new Error("request body must be a JSON object");
  }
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
  if (typeof content === "string") {
    return content;
  }
  if (!Array.isArray(content)) {
    return "";
  }
  return content
    .map((part) => {
      if (typeof part === "string") {
        return part;
      }
      if (!isRecord(part)) {
        return "";
      }
      if (typeof part.text === "string") {
        return part.text;
      }
      if (typeof part.input_text === "string") {
        return part.input_text;
      }
      return "";
    })
    .filter(Boolean)
    .join(" ");
}

function lastRoleText(items: unknown, role: string): string {
  if (!Array.isArray(items)) {
    return "";
  }
  for (let index = items.length - 1; index >= 0; index -= 1) {
    const item = items[index];
    if (!isRecord(item) || item.role !== role) {
      continue;
    }
    const text = textFromContent(item.content);
    if (text) {
      return cleanUserText(text);
    }
  }
  return "";
}

/**
 * What the harness takes its cue from: the default echo, a typed command, the
 * compaction envelope.
 *
 * The last thing a PARTY wrote, not the last user-role text. The platform puts
 * its own context AFTER the person's message, as a user-role block under the
 * model-bound label (`pi-embedded-runner/trailing-model-context.ts`), and a
 * harness that answered from that echoed the platform's words into the chat.
 * In a chat another instance started, the echo then crossed to it.
 *
 * Only within the newest input, the user-role items after the last item of any
 * other role. A turn the platform itself started holds nothing a party wrote
 * there, and its cue stays what it always was. Walking further back would
 * re-fire a command somebody typed turns ago on every later platform turn.
 */
function cueUserText(items: unknown): string {
  if (Array.isArray(items)) {
    for (let index = items.length - 1; index >= 0; index -= 1) {
      const item = items[index];
      if (!isRecord(item) || item.role !== "user") {
        break;
      }
      const text = textFromContent(item.content);
      if (text && !text.trimStart().startsWith(SYSTEM_MESSAGE_MODEL_PREFIX)) {
        return cleanUserText(text);
      }
    }
  }
  return lastRoleText(items, "user");
}

function lastResponsesUserText(input: unknown): string {
  if (typeof input === "string") {
    return cleanUserText(input);
  }
  return cueUserText(input);
}

/** Every text under `role` in a message list, oldest first, joined. */
function allRoleText(items: unknown, roles: readonly string[]): string {
  if (!Array.isArray(items)) {
    return "";
  }
  return items
    .filter((item): item is Record<string, unknown> => isRecord(item))
    .filter((item) => typeof item.role === "string" && roles.includes(item.role))
    .map((item) => textFromContent(item.content))
    .filter(Boolean)
    .join("\n");
}

/**
 * Every user-role message text a request carries, oldest first, RAW.
 *
 * Raw because the whole point of the echo is to show what the model was handed:
 * the mid-turn header and the team-chat marker are the evidence a delivery
 * arrived, and `cleanUserText` exists to strip exactly that kind of framing.
 */
function userMessageTexts(protocol: WireProtocol, body: unknown): string[] {
  const items = requestItems(protocol, body);
  if (typeof items === "string") {
    const text = items.trim();
    return text ? [text] : [];
  }
  if (!Array.isArray(items)) {
    return [];
  }
  return items
    .filter((item): item is Record<string, unknown> => isRecord(item))
    .filter((item) => item.role === "user")
    .map((item) => textFromContent(item.content).trim())
    .filter(Boolean);
}

/** Bound on the echoed text, so one long delivery cannot make an unbounded reply. */
const MAX_ECHO_CHARS = 8_000;

/**
 * The user messages in `current` that `previous` did not carry, as a multiset
 * difference: a message repeated once more than before is new, which is what a
 * repeated delivery actually is.
 */
export function echoNewMessagesText(current: readonly string[], previous: readonly string[]): string {
  const outstanding = new Map<string, number>();
  for (const text of previous) {
    outstanding.set(text, (outstanding.get(text) ?? 0) + 1);
  }
  const fresh: string[] = [];
  for (const text of current) {
    const seen = outstanding.get(text) ?? 0;
    if (seen > 0) {
      outstanding.set(text, seen - 1);
      continue;
    }
    fresh.push(text);
  }
  const joined = fresh.join("\n");
  return joined ? joined.slice(0, MAX_ECHO_CHARS) : HARNESS_NO_NEW_MESSAGES;
}

/** A positive integer cap from whichever field the wire uses, else absent. */
function outputCap(...values: unknown[]): number | undefined {
  for (const value of values) {
    if (typeof value === "number" && Number.isFinite(value) && value > 0) {
      return Math.floor(value);
    }
  }
  return undefined;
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
      userText: cueUserText(body.messages),
      systemText: allRoleText(body.messages, ["system", "developer"]),
      // pi picks the field per provider compat; a real OpenAI endpoint accepts
      // either, so the harness reads both rather than caring which pi chose.
      maxOutputTokens: outputCap(body.max_completion_tokens, body.max_tokens),
    };
  }
  const newer = isGoogleWirePath(pathname)
    ? parseGoogleRequest(pathname, body)
    : isOllamaWirePath(pathname)
      ? parseOllamaRequest(body)
      : isBedrockWirePath(pathname)
        ? parseBedrockRequest(pathname, body)
        : undefined;
  if (newer) {
    return { body, rawBody, ...newer, userText: cueUserText(requestItems(newer.protocol, body)) };
  }
  // Codex's requests are Responses requests on a path of their own.
  if (pathname === "/v1/responses" || isCodexWirePath(pathname)) {
    return {
      body,
      rawBody,
      protocol: "openai-responses",
      modelId,
      stream: body.stream !== false,
      userText: lastResponsesUserText(body.input),
      systemText: [
        typeof body.instructions === "string" ? body.instructions : "",
        allRoleText(body.input, ["system", "developer"]),
      ]
        .filter(Boolean)
        .join("\n"),
      maxOutputTokens: outputCap(body.max_output_tokens),
    };
  }
  return {
    body,
    rawBody,
    protocol: "anthropic-messages",
    modelId,
    stream: body.stream !== false,
    userText: cueUserText(body.messages),
    systemText: textFromContent(body.system),
    maxOutputTokens: outputCap(body.max_tokens),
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
    if (minutes > 0) {
      return { type: "cooldown", minutes: Math.min(minutes, 24 * 60) };
    }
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
  const malformed = command.match(/^MALFORMED(?:_TOOL|\s+TOOL)\s+([A-Za-z0-9_.:-]+)(?:\s+([\s\S]+))?$/i);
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
      if (isRecord(parsed)) {
        return { type: "tool_call", name: tool[1], arguments: parsed };
      }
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

/**
 * A Player One-managed compaction request, on any wire.
 *
 * Both halves are required: the purpose marker sits in the system instruction
 * and the envelope in the user text, so quoted user content alone cannot make
 * an ordinary turn look like a compactor call.
 */
function isCompactionRequest(wire: WireRequest): boolean {
  return (
    (wire.systemText.includes(PLAYER_ONE_COMPACTION_PURPOSE_MARKER) &&
      wire.userText.includes(PLAYER_ONE_COMPACTION_REQUEST_OPEN_TAG)) ||
    // A compaction call that reuses the turn's request keeps the agent's own
    // system prompt, so it is told by its instruction's marker anywhere in the
    // trailing user text, which on some wires also holds the tool results
    // before it. Looser than the first form: a test that quotes the marker in
    // its last user text is read as this call.
    wire.userText.includes(PLAYER_ONE_COMPACTION_CACHE_CALL_PURPOSE_MARKER)
  );
}

/**
 * The scenario key a COMPACTION request claims from, ahead of the session's
 * own. A test scripts the compactor without having to know, or control, which
 * agent turn happens to trigger it.
 */
export function compactionScenarioId(id: string | undefined): string | undefined {
  return id ? `${id}#compaction` : undefined;
}

function defaultStep(wire: WireRequest): TestHarnessStep {
  if (isCompactionRequest(wire)) {
    return { type: "checkpoint" };
  }
  return { type: "text", text: wire.userText || "Test harness response." };
}

const CHARS_PER_TOKEN = 4;

function estimateTokens(value: unknown): number {
  return Math.ceil(JSON.stringify(value ?? []).length / CHARS_PER_TOKEN);
}

const CHECKPOINT_PAD_LINE =
  "- Harness filler retained so the checkpoint reaches the requested size; it carries no state.";

/**
 * A checkpoint the runtime's decoder accepts, built from the request itself.
 *
 * Every bullet cites the first and last entry markers the source carries, in
 * the exact `{fromEntryId, toEntryId}` shape the validator parses; a source
 * with no markers (a divided chunk inside one agent lane) gets no citations,
 * which is what the instructions tell a real model to do there. The headings
 * are the canonical eight, each once. The text says plainly that it is a
 * mechanics fixture: nothing here summarises the conversation.
 */
function buildCheckpoint(wire: WireRequest, step: Extract<TestHarnessStep, { type: "checkpoint" }>): string {
  const markers = parseProvisionalCompactionEntryMarkers(wire.userText);
  const first = markers[0]?.entryId;
  const last = markers.at(-1)?.entryId;
  const cite = first && last ? ` ${JSON.stringify({ fromEntryId: first, toEntryId: last })}` : "";
  // One bullet per canonical heading, in the runtime's own order. The filler,
  // when asked for, sits under "## Critical context" so the cap cuts INSIDE a
  // finished artefact rather than before its structure is complete.
  const bullets: Record<(typeof PLAYER_ONE_COMPACTION_CHECKPOINT_HEADINGS)[number], string> = {
    "## Goal": "Prove the Player One-managed compaction path against the test harness provider.",
    "## Progress": "The harness recognised an internal compactor request and answered it with this checkpoint.",
    "## Decisions": "This output is a mechanics fixture, not a semantic summary of the source conversation.",
    "## Constraints/Rules": "Do not use this output to assess handoff quality.",
    "## Pending user asks": "None inferred because the harness does not read source meaning.",
    "## Next steps": "Decode and validate this checkpoint, then continue the runtime test.",
    "## Critical context": "Context-window enforcement ran before the response shape was selected.",
    "## Exact identifiers": "Source marker ids appear only in citations.",
  };
  const padTokens = step.padTokens ?? 0;
  const padLines =
    padTokens > 0
      ? Math.ceil(padTokens / Math.ceil((CHECKPOINT_PAD_LINE.length + cite.length + 1) / CHARS_PER_TOKEN))
      : 0;
  const lines: string[] = [];
  for (const heading of PLAYER_ONE_COMPACTION_CHECKPOINT_HEADINGS) {
    if (lines.length > 0) {
      lines.push("");
    }
    lines.push(...(step.shape === "headless" ? [] : [heading]), `- ${bullets[heading]}${cite}`);
    if (heading === "## Critical context") {
      for (let index = 0; index < padLines; index += 1) {
        lines.push(`${CHECKPOINT_PAD_LINE}${cite}`);
      }
    }
  }
  return lines.join("\n");
}

function outputText(wire: WireRequest, step: TestHarnessStep): string {
  if (step.type === "text") {
    return step.text;
  }
  if (step.type === "checkpoint") {
    return buildCheckpoint(wire, step);
  }
  if (step.type === "stall") {
    return step.text ?? `Harness stall completed after ${step.durationMs}ms.`;
  }
  if (step.type === "refusal") {
    return step.explanation ?? DEFAULT_REFUSAL;
  }
  if (step.type === "tool_call" || step.type === "malformed_tool_call") {
    return `${step.name} ${typeof step.arguments === "string" ? step.arguments : JSON.stringify(step.arguments ?? {})}`;
  }
  return "";
}

/** Steps whose reply is prose the cap can cut; calls and refusals are never cut. */
function isTextStep(step: TestHarnessStep): boolean {
  return step.type === "text" || step.type === "checkpoint" || step.type === "stall";
}

function resolveOutput(
  declared: TestHarnessUsage | undefined,
  wire: WireRequest,
  step: TestHarnessStep,
): ResolvedOutput {
  const full = outputText(wire, step);
  const cap = wire.maxOutputTokens;
  // Cut by the same estimate the harness reports as usage, so a test can
  // predict the cut from the cap alone: the kept text is the first cap tokens.
  const truncated = cap !== undefined && isTextStep(step) && full.length > cap * CHARS_PER_TOKEN;
  const text = truncated ? full.slice(0, cap * CHARS_PER_TOKEN) : full;
  return {
    text,
    truncated,
    inputTokens: declared?.inputTokens ?? estimateTokens(wire.body), // secret-scan-ok: usage count
    outputTokens: declared?.outputTokens ?? Math.ceil(text.length / CHARS_PER_TOKEN), // secret-scan-ok: usage count
    cacheReadTokens: declared?.cacheReadTokens ?? 0, // secret-scan-ok: usage count
    cacheWriteTokens: declared?.cacheWriteTokens ?? 0, // secret-scan-ok: usage count
  };
}

function stepUsage(step: TestHarnessStep): TestHarnessUsage | undefined {
  return "usage" in step ? step.usage : undefined;
}

function stepDelay(step: TestHarnessStep): number {
  if (step.type === "stall") {
    return Math.max(step.durationMs, step.delayMs ?? 0);
  }
  if (step.type === "disconnect") {
    return 0;
  }
  return "delayMs" in step ? (step.delayMs ?? 0) : 0;
}

function chunkDelay(step: TestHarnessStep): number {
  return "chunkDelayMs" in step ? (step.chunkDelayMs ?? 0) : 0;
}

/**
 * The streamed pieces of a text reply.
 *
 * `chunks: N` cuts the text into exactly N pieces (fewer only when the text is
 * shorter than N characters, which is the most it can be cut into). Without it
 * the old rule stands: whitespace pieces when a chunk delay is set, one piece
 * otherwise.
 */
function textChunks(step: TestHarnessStep, output: ResolvedOutput): string[] {
  const requested = "chunks" in step ? step.chunks : undefined;
  if (requested !== undefined && output.text.length > 0) {
    const count = Math.max(1, Math.min(requested, output.text.length));
    const pieces: string[] = [];
    for (let index = 0; index < count; index += 1) {
      const from = Math.round((index * output.text.length) / count);
      const to = Math.round(((index + 1) * output.text.length) / count);
      pieces.push(output.text.slice(from, to));
    }
    return pieces;
  }
  return chunkDelay(step) > 0 ? output.text.split(/(\s+)/).filter(Boolean) : [output.text];
}

async function wait(ms: number, res: http.ServerResponse): Promise<boolean> {
  if (ms <= 0) {
    return !res.destroyed;
  }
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

function toolArguments(step: Extract<TestHarnessStep, { type: "tool_call" | "malformed_tool_call" }>): string {
  if (typeof step.arguments === "string") {
    return step.arguments;
  }
  return JSON.stringify(step.arguments ?? {});
}

/** Object form of the arguments, for the inline (non-streamed) Anthropic shape. */
function inlineToolArguments(step: Extract<TestHarnessStep, { type: "tool_call" }>): Record<string, unknown> {
  if (typeof step.arguments !== "string") {
    return step.arguments ?? {};
  }
  try {
    const parsed = JSON.parse(step.arguments) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {};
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
  output: ResolvedOutput,
): Promise<void> {
  const id = randomId("chatcmpl");
  const base = {
    id,
    object: "chat.completion.chunk",
    created: Math.floor(Date.now() / 1000),
    model: wire.modelId,
  };
  const frame = (choices: unknown[], includeUsage = false) =>
    writeData(res, { ...base, choices, ...(includeUsage ? { usage: chatUsage(output) } : {}) });

  beginSse(res);
  if (!(await wait(stepDelay(step), res))) {
    return;
  }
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
    if (await wait(step.delayMs ?? 0, res)) {
      res.socket?.destroy();
    }
    return;
  }
  if (step.type === "tool_call" || step.type === "malformed_tool_call") {
    const call = {
      index: 0,
      id: step.id ?? randomId("call_harness"),
      type: "function",
      function: { name: step.name, arguments: toolArguments(step) },
    };
    frame([{ index: 0, delta: { role: "assistant", tool_calls: [call] }, finish_reason: "tool_calls" }]);
  } else if (step.type === "refusal") {
    frame([
      {
        index: 0,
        delta: { role: "assistant", refusal: output.text },
        finish_reason: "content_filter",
      },
    ]);
  } else {
    frame([{ index: 0, delta: { role: "assistant" }, finish_reason: null }]);
    const chunks = textChunks(step, output);
    for (let index = 0; index < chunks.length; index += 1) {
      if (index > 0 && !(await wait(chunkDelay(step), res))) {
        return;
      }
      const chunk = chunks[index];
      frame([{ index: 0, delta: { content: chunk }, finish_reason: null }]);
    }
    frame([{ index: 0, delta: {}, finish_reason: output.truncated ? "length" : "stop" }]);
  }
  frame([], true);
  res.write("data: [DONE]\n\n");
  res.end();
}

function chatBody(wire: WireRequest, step: TestHarnessStep, output: ResolvedOutput): unknown {
  let message: Record<string, unknown>;
  let finishReason = output.truncated ? "length" : "stop";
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
    message = { role: "assistant", content: null, refusal: output.text };
    finishReason = "content_filter";
  } else {
    message = { role: "assistant", content: output.text };
  }
  return {
    id: randomId("chatcmpl"),
    object: "chat.completion",
    created: Math.floor(Date.now() / 1000),
    model: wire.modelId,
    choices: [{ index: 0, message, finish_reason: finishReason }],
    usage: chatUsage(output),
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

/**
 * The terminal Responses event. A reply the cap cut arrives as
 * `response.incomplete` with `max_output_tokens` as the reason, which is what
 * the real API sends and what pi maps to `stopReason: "length"`.
 */
function responsesTerminal(output: ResolvedOutput) {
  if (output.truncated) {
    return {
      type: "response.incomplete",
      response: {
        status: "incomplete",
        incomplete_details: { reason: "max_output_tokens" },
        usage: responsesUsage(output),
      },
    };
  }
  return {
    type: "response.completed",
    response: { status: "completed", usage: responsesUsage(output) },
  };
}

async function streamResponses(res: http.ServerResponse, step: TestHarnessStep, output: ResolvedOutput): Promise<void> {
  beginSse(res);
  if (!(await wait(stepDelay(step), res))) {
    return;
  }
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
    if (await wait(step.delayMs ?? 0, res)) {
      res.socket?.destroy();
    }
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
    const content = [{ type: "refusal", refusal: output.text }];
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
    const chunks = textChunks(step, output);
    for (let index = 0; index < chunks.length; index += 1) {
      if (index > 0 && !(await wait(chunkDelay(step), res))) {
        return;
      }
      writeData(res, {
        type: "response.output_text.delta",
        item_id: itemId,
        output_index: outputIndex,
        content_index: contentIndex,
        delta: chunks[index],
        logprobs: [],
      });
    }
    const text = output.text;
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
        status: output.truncated ? "incomplete" : "completed",
      },
    });
  }
  writeData(res, responsesTerminal(output));
  res.write("data: [DONE]\n\n");
  res.end();
}

function responsesBody(step: TestHarnessStep, output: ResolvedOutput): unknown {
  const items =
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
            status: output.truncated ? "incomplete" : "completed",
            content:
              step.type === "refusal"
                ? [{ type: "refusal", refusal: output.text }]
                : [{ type: "output_text", text: output.text, annotations: [] }],
          },
        ];
  return {
    id: randomId("resp"),
    object: "response",
    status: output.truncated ? "incomplete" : "completed",
    ...(output.truncated ? { incomplete_details: { reason: "max_output_tokens" } } : {}),
    output: items,
    usage: responsesUsage(output),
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
  output: ResolvedOutput,
): Promise<void> {
  const usage = output;
  beginSse(res);
  if (!(await wait(stepDelay(step), res))) {
    return;
  }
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
    if (await wait(step.delayMs ?? 0, res)) {
      res.socket?.destroy();
    }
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
    const chunks = textChunks(step, output);
    for (let index = 0; index < chunks.length; index += 1) {
      if (index > 0 && !(await wait(chunkDelay(step), res))) {
        return;
      }
      writeAnthropicEvent(res, "content_block_delta", {
        type: "content_block_delta",
        index: 0,
        delta: { type: "text_delta", text: chunks[index] },
      });
    }
    writeAnthropicEvent(res, "content_block_stop", { type: "content_block_stop", index: 0 });
    writeAnthropicEvent(res, "message_delta", {
      type: "message_delta",
      delta: { stop_reason: output.truncated ? "max_tokens" : "end_turn", stop_sequence: null },
      usage: { output_tokens: usage.outputTokens }, // secret-scan-ok: protocol usage count
    });
  }
  writeAnthropicEvent(res, "message_stop", { type: "message_stop" });
  res.end();
}

function anthropicBody(wire: WireRequest, step: TestHarnessStep, output: ResolvedOutput): unknown {
  const usage = output;
  const isCall = step.type === "tool_call" || step.type === "malformed_tool_call";
  const content = isCall
    ? [
        {
          type: "tool_use",
          id: step.id ?? randomId("toolu"),
          name: step.name,
          input: step.arguments ?? {},
        },
      ]
    : [{ type: "text", text: output.text }];
  return {
    id: randomId("msg"),
    type: "message",
    role: "assistant",
    model: wire.modelId,
    content,
    stop_reason: isCall ? "tool_use" : output.truncated ? "max_tokens" : "end_turn",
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
    responseJson(res, spec.status, { type: "error", error: { type: spec.type, message: spec.message } }, headers);
    return;
  }
  if (protocol === "google-generative-ai") {
    writeGoogleError(res, spec.status, spec.message, headers);
    return;
  }
  if (protocol === "ollama") {
    writeOllamaError(res, spec.status, spec.message, headers);
    return;
  }
  if (protocol === "bedrock-converse-stream") {
    writeBedrockError(res, spec.status, spec.message, headers);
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
      message ?? `Test harness cooldown is active for another ${cooldown.retryAfterSeconds} seconds.`,
    ),
    {
      "retry-after": String(cooldown.retryAfterSeconds),
      [HARNESS_COOLDOWN_UNTIL_HEADER]: new Date(cooldown.until).toISOString(),
    },
  );
}

/** A truncated body, a body of the wrong shape, or no body at all -- all with a 200. */
function writeMalformedBody(res: http.ServerResponse, shape: "invalid-json" | "wrong-schema" | "empty"): void {
  if (shape === "empty") {
    res.writeHead(200, { "content-type": "application/json", "content-length": "0" });
    res.end();
    return;
  }
  const payload =
    shape === "wrong-schema"
      ? JSON.stringify({ harness: "wrong-schema", note: "no field any wire path defines" })
      : '{"id":"chatcmpl-harness","object":"chat.completion","choices":[{"index":0,"message":';
  res.writeHead(200, { "content-type": "application/json", "content-length": Buffer.byteLength(payload) });
  res.end(payload);
}

function overflowFailure(protocol: WireProtocol, estimate: number, window: number, modelId: string): FailureSpec {
  return {
    status: 400,
    type: "invalid_request_error",
    code: "context_window_exceeded",
    message: `Prompt of ~${estimate} tokens exceeds the context_window_exceeded limit of ${window} for model ${modelId}.`,
  };
}

const NEWER_WIRE_WRITERS: Partial<
  Record<WireProtocol, (res: http.ServerResponse, reply: HarnessReply) => Promise<void>>
> = {
  "google-generative-ai": writeGoogleReply,
  ollama: writeOllamaReply,
  "bedrock-converse-stream": writeBedrockReply,
};

/**
 * A step's reply in the terms the newer wires write: text in its streamed
 * pieces, or one tool call. A refusal is its explanation as text, since these
 * wires have no refusal of their own, and a disconnect streams partial pieces
 * as the chat wire's does.
 */
function harnessReply(wire: WireRequest, step: TestHarnessStep, output: ResolvedOutput): HarnessReply {
  const base = {
    modelId: wire.modelId,
    truncated: output.truncated,
    usage: output,
    delayMs: stepDelay(step),
    chunkDelayMs: chunkDelay(step),
  };
  if (step.type === "disconnect") {
    const count = Math.max(1, step.afterChunks ?? 1);
    return {
      ...base,
      pieces: Array.from({ length: count }, (_, index) => `partial-${index + 1}`),
      disconnectAfter: count,
      disconnectDelayMs: step.delayMs ?? 0,
    };
  }
  if (step.type === "tool_call" || step.type === "malformed_tool_call") {
    const args = step.type === "tool_call" ? inlineToolArguments(step) : {};
    return {
      ...base,
      pieces: [],
      toolCall: { id: step.id ?? randomId("call_harness"), name: step.name, arguments: args },
    };
  }
  return { ...base, pieces: textChunks(step, output) };
}

async function respondToWireRequest(
  res: http.ServerResponse,
  wire: WireRequest,
  step: TestHarnessStep,
  estimatedInputTokens: number,
  contextWindow: number | undefined,
  capture: Pick<TestHarnessCapture, "outputTruncated">,
): Promise<string | undefined> {
  if (step.type === "fail") {
    const failure = failureFromValue(step.status ?? step.mode, step.message);
    writeFailure(
      res,
      wire.protocol,
      failure,
      step.retryAfterSeconds === undefined ? undefined : { "retry-after": String(step.retryAfterSeconds) },
    );
    return failure.code;
  }
  if (step.type === "malformed_body") {
    const shape = step.shape ?? "invalid-json";
    writeMalformedBody(res, shape);
    return `malformed_body:${shape}`;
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
    writeFailure(res, wire.protocol, overflowFailure(wire.protocol, estimatedInputTokens, contextWindow, wire.modelId));
    return "context_window_exceeded";
  }
  const output = resolveOutput(stepUsage(step), wire, step);
  capture.outputTruncated = output.truncated;
  if (wire.protocol === "openai-chat") {
    if (wire.stream || step.type === "disconnect") {
      await streamChat(res, wire, step, output);
    } else {
      if (!(await wait(stepDelay(step), res))) {
        return;
      }
      responseJson(res, 200, chatBody(wire, step, output));
    }
    return;
  }
  if (wire.protocol === "openai-responses") {
    if (wire.stream || step.type === "disconnect") {
      await streamResponses(res, step, output);
    } else {
      if (!(await wait(stepDelay(step), res))) {
        return;
      }
      responseJson(res, 200, responsesBody(step, output));
    }
    return;
  }
  const newerWriter = NEWER_WIRE_WRITERS[wire.protocol];
  if (newerWriter) {
    await newerWriter(res, harnessReply(wire, step, output));
    return;
  }
  if (wire.stream || step.type === "disconnect") {
    await streamAnthropic(res, wire, step, output);
  } else {
    if (!(await wait(stepDelay(step), res))) {
      return;
    }
    responseJson(res, 200, anthropicBody(wire, step, output));
  }
}

function requestHeaders(req: http.IncomingMessage): Record<string, string | string[]> {
  const headers: Record<string, string | string[]> = {};
  for (const [name, value] of Object.entries(req.headers)) {
    if (typeof value === "string" || Array.isArray(value)) {
      headers[name] = value;
    }
  }
  return headers;
}

function decodeControlId(pathname: string, prefix: string): string | undefined {
  if (!pathname.startsWith(prefix)) {
    return undefined;
  }
  const encoded = pathname.slice(prefix.length);
  if (!encoded) {
    return undefined;
  }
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
      provider: "player-one-test-harness",
      endpoints: [
        "/v1/chat/completions",
        "/v1/responses",
        "/v1/messages",
        "/v1/codex/responses",
        "/v1beta/models/<model>:streamGenerateContent",
        "/api/chat",
        "/model/<model>/converse-stream",
      ],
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
      if (!scenario) {
        responseError(res, 404, `scenario not found: ${scenarioId}`);
      } else {
        responseJson(res, 200, scenario);
      }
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

/** Where pi-ai's Codex adapter posts, under a base URL with or without `/v1`. */
function isCodexWirePath(pathname: string): boolean {
  return pathname === "/v1/codex/responses" || pathname === "/codex/responses";
}

function isWirePath(pathname: string): boolean {
  return (
    pathname === "/v1/chat/completions" ||
    pathname === "/v1/responses" ||
    pathname === "/v1/messages" ||
    pathname === "/messages" ||
    isCodexWirePath(pathname) ||
    isGoogleWirePath(pathname) ||
    isOllamaWirePath(pathname) ||
    isBedrockWirePath(pathname)
  );
}

/**
 * The user messages of the last request captured under the first of these keys
 * that has one. The keys are tried in the order the capture is written under
 * them, so a scenario posted against an explicit id and a run driven by session
 * headers both find their own previous request.
 */
function previousUserMessageTexts(state: TestHarnessState, keys: readonly (string | undefined)[]): string[] {
  for (const key of keys) {
    if (!key) {
      continue;
    }
    const captures = state.getCaptures(key);
    const last = captures.at(-1);
    if (last) {
      return userMessageTexts(last.protocol, last.body);
    }
  }
  return [];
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
  // A compaction request looks first for a scenario posted against the
  // compaction-only key, so a test can script what the COMPACTOR gets without
  // knowing which turn triggers it. Ordinary turns never claim from that key
  // and fall through to the session, run and default scenarios as before.
  const compactionCandidates = isCompactionRequest(wire)
    ? [compactionScenarioId(context.sessionId), compactionScenarioId(context.runId)]
    : [];
  const candidates = [context.explicitScenarioId, ...compactionCandidates, context.sessionId, context.runId, "default"];
  let cooldown = state.getActiveCooldown(candidates);
  const claimed: ClaimedTestHarnessStep | undefined = cooldown ? undefined : state.claimStep(candidates);
  const chosen = claimed?.step ?? (cooldown ? undefined : commandStep(wire.userText)) ?? defaultStep(wire);
  // Read before the capture below is recorded: `recordCapture` pushes into the
  // stored array, so afterwards "the previous request" is this one.
  const step =
    chosen.type === "echo_new_messages"
      ? {
          ...chosen,
          type: "text" as const,
          text: echoNewMessagesText(
            userMessageTexts(wire.protocol, wire.body),
            previousUserMessageTexts(state, [
              context.explicitScenarioId,
              context.sessionId,
              context.runId,
              claimed?.scenarioId,
            ]),
          ),
        }
      : chosen;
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
    ...(wire.maxOutputTokens === undefined ? {} : { outputCap: wire.maxOutputTokens }),
    compactionRequest: isCompactionRequest(wire),
  };
  state.recordCapture(capture, [
    context.explicitScenarioId,
    context.sessionId,
    context.runId,
    claimed?.scenarioId ?? cooldown?.id,
    "all",
  ]);
  if (cooldown) {
    writeCooldown(res, wire.protocol, cooldown, step.type === "cooldown" ? step.message : undefined);
    capture.responseStatus = res.statusCode;
    capture.responseCode = "rate_limit_exceeded";
    return;
  }
  capture.responseCode = await respondToWireRequest(res, wire, step, estimatedInputTokens, contextWindow, capture);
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
        responseJson(res, 200, { ok: true, provider: "player-one-test-harness" });
        return;
      }
      if (url.pathname.startsWith("/control")) {
        if (await handleControl(req, res, url, state)) {
          return;
        }
      }
      if (isWirePath(url.pathname)) {
        await handleWire(req, res, url, state);
        return;
      }
      responseError(res, 404, `no route for ${req.method} ${url.pathname}`);
    })().catch((error) => {
      params?.logger?.warn(`[test-harness] request failed: ${error instanceof Error ? error.message : String(error)}`);
      if (!res.headersSent) {
        responseError(res, 500, "test harness request failed");
      } else if (!res.writableEnded) {
        res.end();
      }
    });
  });
  return { server, state };
}
