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
  Usage,
} from "@earendil-works/pi-ai";
import { PROXY_UNSUPPORTED_HEADER } from "../canon/wire-headers.js";
import { curatedRequestShape, curatedSupportsForcedToolChoice } from "../catalog/curated-models.js";
import type { PlayerOneConfig } from "../config/config.js";
import { readJsonBodyWithLimit } from "../infra/http-body.js";
import { redactSensitiveText } from "../logging/redact.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { estimateBase64DecodedBytes, hasBase64CharsOnly } from "../media/base64.js";
import { DEFAULT_INPUT_IMAGE_MAX_BYTES, DEFAULT_INPUT_IMAGE_MIMES } from "../media/input-files.js";
import { CLAUDE_SIGN_IN_REFUSED, isClaudeSignInRefusal } from "./claude-sign-in-refusal.js";
import { recordClientUsage } from "./client-usage-store.js";
import { KEPT_FOR_PICK_API_KEY } from "./harness-pool/only-when-picked-text.js";
import { parseProtocolProxyModel } from "./protocol-proxy-endpoints.js";
import { ProtocolRequestError } from "./protocol-proxy-errors.js";
import {
  classifyProxyFailure,
  extractRetryAfterHeader,
  extractUpstreamStatus,
  type ProxyFailureLogDetails,
  proxyFailureUsageReason,
} from "./protocol-proxy-failure.js";
import {
  type ProtocolProxyCaller,
  resolveProtocolProxyModel,
  type ProtocolProxyModel,
} from "./protocol-proxy-inference.js";
import { logProxyEventOnce, PROXY_LOG_EVENTS } from "./protocol-proxy-log-events.js";
import { refuseSwitchedOffProvider } from "./protocol-proxy-provider-off.js";
import { emptyPromptSummary, summarisePrompt, type PromptPart, type PromptSummary } from "./usage-db/prompt-summary.js";
import { recordUsageEvent, type UsageOutcome } from "./usage-db/store.js";

/**
 * What the OpenAI-compatible and Anthropic-compatible proxy surfaces both
 * stand on: the request-shaped error, the JSON primitives, the image budget,
 * the per-api tool-choice and reasoning shaping, model resolution, the abort
 * scope and the usage recorder.
 *
 * It exists because the second wire arrived. Copying any of this into the
 * Anthropic handler would have duplicated facts that must never disagree
 * between two doors onto the same models -- the per-image and per-request
 * image caps, the #665 forced-tool-choice degradation, what counts as spend --
 * so they have one owner, and each wire owns only its own vocabulary.
 *
 * Bodies here moved verbatim out of `protocol-proxy-openai.ts`.
 */

const log = createSubsystemLogger("gateway/protocol-proxy");

/** Logs what a request asked for that was left out. Names only: never a value, a token or content. */
function logDroppedFields(wire: string, model: string, names: readonly string[]): void {
  const fields = names.join(",");
  logProxyEventOnce(PROXY_LOG_EVENTS.fieldDropped, `${wire}|${model}|${fields}`, { wire, model, fields });
}

/**
 * Names what a request asked for that was left out in the
 * `x-player-one-proxy-unsupported` response header, before any body is
 * written, and logs it. The one implementation for every surface that drops
 * a field (the Responses and Anthropic Messages handlers).
 */
export function announceDropped(res: ServerResponse, dropped: readonly string[], wire: string, model: string): void {
  if (dropped.length === 0 || res.headersSent) {
    return;
  }
  res.setHeader(PROXY_UNSUPPORTED_HEADER, dropped.join(","));
  logDroppedFields(wire, model, dropped);
}

/** The scoped key a call is billed to, as the usage recorder needs it. */
export type ProxyUsageKey = { id: string; name: string; storePreview?: boolean };

export const DEFAULT_MAX_BODY_BYTES = 20 * 1024 * 1024;
export const DEFAULT_UPSTREAM_TIMEOUT_MS = 120_000;
/**
 * How long a stream may go quiet before the connection is abandoned.
 *
 * Claude Code counts every byte a gateway relays and gives up on a stream that
 * says nothing for 300 seconds, and Codex CLI's own stream idle timeout is 300
 * seconds by default, so this endpoint's own ceiling sits under both and a
 * silent provider is ended here rather than by the client.
 */
export const STREAM_IDLE_TIMEOUT_MS = 240_000;
/**
 * The most a streaming call may run in total, however steadily it streams.
 *
 * The idle window ends a stream that goes quiet; it cannot end one that keeps
 * talking. A model stuck in a loop, or a caller that holds a stream open to
 * keep a provider account busy, is bounded by this instead. An hour is well
 * past the longest coding turn the clients wait for.
 */
export const STREAM_TOTAL_TIMEOUT_MS = 3_600_000;
/**
 * The whole-call bound for a request that streams nothing.
 *
 * A non-streaming call has no events to tell a slow answer from a dead one, so
 * it keeps a total ceiling. Ten minutes is the default client timeout of the
 * official OpenAI SDKs: a caller that gives up sooner disconnects and aborts
 * the call anyway, and a long reasoning turn still fits.
 */
export const NON_STREAMING_TIMEOUT_MS = 600_000;
/**
 * How long a response may stay open after its call was aborted before it is
 * destroyed.
 *
 * The idle and total timers only abort the call's signal, and every adapter
 * today ends its stream when that fires, which lets the handler finish. An
 * adapter that did not would leave the handler waiting on it with no deadline
 * of its own, and the caller's connection open. A handler that does finish
 * disposes the scope, which cancels this; one that has not finished within
 * these seconds is hung, and the connection is dropped.
 */
export const ABORT_BACKSTOP_MS = 5_000;
export const MAX_IMAGE_PARTS = 8;
export const MAX_TOTAL_IMAGE_BYTES = 20 * 1024 * 1024;
export const TOOL_NAME_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;
export const ALLOWED_IMAGE_MIMES = new Set<string>(DEFAULT_INPUT_IMAGE_MIMES);

export type JsonObject = Record<string, unknown>;

export type RawToolChoice = "auto" | "none" | "required" | { type: "function"; name: string };

export type ImageBudget = {
  count: number;
  bytes: number;
};

export { ProtocolRequestError } from "./protocol-proxy-errors.js";

export function isObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function asString(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

export function requiredString(value: unknown, label: string): string {
  const text = asString(value)?.trim();
  if (!text) {
    throw new ProtocolRequestError(400, `Missing required field: \`${label}\`.`);
  }
  return text;
}

export function optionalFiniteNumber(value: unknown, label: string): number | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new ProtocolRequestError(400, `\`${label}\` must be a finite number.`);
  }
  return value;
}

export function optionalPositiveInteger(value: unknown, label: string): number | undefined {
  const number = optionalFiniteNumber(value, label);
  if (number === undefined) {
    return undefined;
  }
  if (!Number.isInteger(number) || number <= 0) {
    throw new ProtocolRequestError(400, `\`${label}\` must be a positive integer.`);
  }
  return number;
}

export function emptyUsage(): Usage {
  return {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 0,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  };
}

export function parseToolArguments(value: unknown, label: string): Record<string, unknown> {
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

export function normalizeToolSchema(value: unknown): Tool["parameters"] {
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

export function resolveToolChoiceForApi(
  model: Pick<Model<Api>, "api" | "provider" | "id">,
  choice: RawToolChoice | undefined,
): unknown {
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
    log.debug?.(`degrading forced tool_choice to auto: ${model.provider}/${model.id} refuses forced tool use (#665)`);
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

/**
 * Whether the caller forced a tool choice the model refuses: the proxy then
 * sends `auto` (resolveToolChoiceForApi), and says so where its wire can.
 */
export function forcedToolChoiceRefused(
  model: Pick<Model<Api>, "provider" | "id">,
  choice: RawToolChoice | undefined,
): boolean {
  return (
    choice !== undefined &&
    choice !== "auto" &&
    choice !== "none" &&
    !curatedSupportsForcedToolChoice(model.provider, model.id)
  );
}

/**
 * The context a proxied request runs with when the caller named one tool and
 * the model refuses a forced tool choice: the tools narrowed to that one, so the
 * `auto` sent in its place can only call it or answer. Unchanged otherwise, and
 * when the named tool is not among the caller's tools.
 */
export function narrowToolsForRefusedChoice(
  model: Pick<Model<Api>, "provider" | "id">,
  choice: RawToolChoice | undefined,
  context: Context,
): Context {
  if (!choice || typeof choice !== "object" || !forcedToolChoiceRefused(model, choice)) {
    return context;
  }
  const tools = context.tools?.filter((tool) => tool.name === choice.name);
  return tools && tools.length > 0 ? { ...context, tools } : context;
}

/** Whether the model's row says it refuses the sampling parameter a proxied caller set. */
export function samplingParamRefused(
  model: Pick<Model<Api>, "provider" | "id">,
  param: "temperature" | "top_p" | "top_k",
  value: number | undefined,
): boolean {
  return value !== undefined && (curatedRequestShape(model.provider, model.id)?.refusedParams.includes(param) ?? false);
}

export function validateBase64(data: string, label: string): void {
  if (!data || data.length % 4 === 1 || !hasBase64CharsOnly(data)) {
    throw new ProtocolRequestError(400, `${label} must contain valid base64 data.`);
  }
}

export function addBase64Image(params: {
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

export function parseDataImage(url: string, budget: ImageBudget, label: string): ImageContent {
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

export function contentText(content: string | Array<TextContent | ImageContent>): string {
  return typeof content === "string"
    ? content
    : content
        .filter((part): part is TextContent => part.type === "text")
        .map((part) => part.text)
        .join("\n");
}

/**
 * Does a message's role mean "this is instruction, not conversation"?
 *
 * The internal `Context` has one place for instruction, the system prompt, so
 * every wire in front of it folds these roles into that field rather than
 * carrying them on as turns. Both proxy wires answer the question the same
 * way: a caller who reaches an OpenAI-shaped surface and an Anthropic-shaped
 * one with the same conversation gets the same prompt out of it.
 */
export function isSystemRole(role: string | undefined): boolean {
  return role === "system" || role === "developer";
}

export function hasImages(messages: Message[]): boolean {
  return messages.some((message) =>
    Array.isArray(message.content) ? message.content.some((part) => part.type === "image") : false,
  );
}

export function assistantMessage(params: {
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

export function textAndToolCalls(message: AssistantMessage): {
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
export function summariseRequestPrompt(context: Context, apiKey: ProxyUsageKey | undefined): PromptSummary {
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
export type ProxyEndpointRefusal = { ts: number; message: string };

const MAX_ENDPOINT_REFUSALS = 512;
const MAX_ENDPOINT_REFUSAL_CHARS = 500;
const endpointRefusalByKey = new Map<string, ProxyEndpointRefusal>();

export function readProxyEndpointRefusal(
  keyId: string,
  sinceMs: number,
  opts?: { clear?: true },
): ProxyEndpointRefusal | undefined {
  const recorded = endpointRefusalByKey.get(keyId);
  if (!recorded || recorded.ts < sinceMs) {
    return undefined;
  }
  if (opts?.clear) {
    endpointRefusalByKey.delete(keyId);
  }
  return recorded;
}

export function recordProxyCall(params: {
  apiKey: ProxyUsageKey | undefined;
  resolved: ProtocolProxyModel | undefined;
  usage?: Usage;
  outcome: UsageOutcome;
  streaming: boolean;
  startedAt: number;
  prompt?: PromptSummary;
  /** What is known of a failed call: the upstream status and where it went, or the error that stopped it. */
  failure?: ProxyCallFailure;
  now?: number;
}): void {
  const recordedAt = params.now ?? Date.now();
  const key = params.apiKey;
  if (key) {
    if (params.outcome === "error" && params.failure?.error instanceof ProtocolRequestError) {
      const redacted = redactSensitiveText(params.failure.error.message, { mode: "tools" }).trim();
      const message = redacted.slice(0, MAX_ENDPOINT_REFUSAL_CHARS).trim();
      endpointRefusalByKey.delete(key.id);
      if (message) {
        endpointRefusalByKey.set(key.id, { ts: recordedAt, message });
        const oldest =
          endpointRefusalByKey.size > MAX_ENDPOINT_REFUSALS ? endpointRefusalByKey.keys().next().value : undefined;
        if (oldest !== undefined) {
          endpointRefusalByKey.delete(oldest);
        }
      }
    } else if (params.outcome === "ok" || params.resolved) {
      endpointRefusalByKey.delete(key.id);
    }
  }
  if (!key || !params.resolved) {
    return;
  }
  // Classified once: the log line and the usage row say the same status and reason.
  const failure = params.outcome !== "ok" ? classifyProxyCallFailure(params.resolved, params.failure) : undefined;
  if (failure) {
    logFailedProxyCall(key.id, params.resolved, params.outcome, params.failure, failure);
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
      durationMs: recordedAt - params.startedAt,
      now: recordedAt,
      prompt: params.prompt,
      tokens: {
        input: usage?.input ?? 0,
        output: usage?.output ?? 0,
        cacheRead: usage?.cacheRead ?? 0,
        cacheWrite: usage?.cacheWrite ?? 0,
        costUsd: usage?.cost?.total ?? 0,
      },
      ...(failure?.upstreamStatus !== undefined ? { upstreamStatus: failure.upstreamStatus } : {}),
      ...(failure
        ? { errorReason: failure.refusal ?? proxyFailureUsageReason(failure, [params.resolved.apiKey]) } // secret-scan-ok: runtime credential passed for redaction
        : {}),
      // The account that served (or, on a failure, was tried), the same one the failure line names; stored hashed.
      accountProfileId: params.failure?.profileId ?? params.resolved.profileId,
    });
    if (params.outcome === "ok") {
      log.info(`raw proxy call model=${params.resolved.id} key=${key.id} in=${promptTokens} out=${usage?.output ?? 0}`);
    }
  } catch (error) {
    log.warn(`raw proxy usage accounting failed for key ${key.id}: ${String(error)}`);
  }
}

export type ProxyCallFailure = {
  status?: number;
  destination?: string;
  profileId?: string;
  error?: unknown;
  /** Raw upstream error body, read to work out the reason and the error code; never logged or stored. */
  body?: string;
};

/** Errors Arc raises itself before anything is sent: the call was refused locally, not by an upstream. */
function refusedLocally(error: unknown): boolean {
  const name = (error as { name?: unknown } | undefined)?.name;
  return (
    name === "OutboundTransportError" ||
    name === "BoundCredentialDestinationError" ||
    name === "ProtocolRequestError" ||
    (error as { cause?: { name?: unknown } } | undefined)?.cause?.name === "BoundCredentialDestinationError"
  );
}

/**
 * What the log line and the usage row say of a proxy call that did not complete: the upstream status, the reason, the
 * provider's error code and the destination, so upstream 429/401/5xx and network faults stay visible. None of the
 * error's text, which can quote what a person sent.
 */
function classifyProxyCallFailure(
  resolved: ProtocolProxyModel,
  failure: ProxyCallFailure | undefined,
): ProxyFailureLogDetails {
  const details = classifyProxyFailure({
    status: failure?.status,
    destination: failure?.destination,
    error: failure?.error,
    body: failure?.body,
    refusedLocally: failure?.error !== undefined && refusedLocally(failure.error),
    secrets: [resolved.apiKey], // secret-scan-ok: runtime credential passed for redaction
  });
  const refused = isClaudeSignInRefusal({
    ...failure,
    provider: resolved.model.provider,
    status: details.upstreamStatus,
    profileId: failure?.profileId ?? resolved.profileId,
  });
  return refused ? { ...details, refusal: CLAUDE_SIGN_IN_REFUSED } : details;
}

function logFailedProxyCall(
  keyId: string,
  resolved: ProtocolProxyModel,
  outcome: UsageOutcome,
  failure: ProxyCallFailure | undefined,
  details: ProxyFailureLogDetails,
): void {
  const profile = failure?.profileId ?? resolved.profileId ?? "-";
  const parts = [
    `raw proxy call failed model=${resolved.id}`,
    `key=${keyId}`,
    `outcome=${outcome}`,
    `profile=${profile}`,
    `destination=${details.destination}`,
    `upstreamStatus=${details.upstreamStatus ?? "-"}`,
    `reason=${details.reason}`,
  ];
  if (details.code) {
    parts.push(`code=${details.code}`);
  }
  const line = [...parts, ...(details.refusal ? [`refusal=${details.refusal}`] : [])].join(" ");
  // A caller that hung up is routine; anything else is a failure someone may need to explain.
  if (outcome === "aborted") {
    log.info(line);
  } else {
    log.warn(line);
  }
}

export function statusFromBodyError(code: string): number {
  return code === "PAYLOAD_TOO_LARGE" ? 413 : code === "REQUEST_BODY_TIMEOUT" ? 408 : 400;
}

export async function readBody(req: IncomingMessage, maxBodyBytes: number): Promise<unknown> {
  const body = await readJsonBodyWithLimit(req, { maxBytes: maxBodyBytes });
  if (!body.ok) {
    throw new ProtocolRequestError(statusFromBodyError(body.code), body.error);
  }
  return body.value;
}

export function providerUpstreamStatus(error: unknown): number | undefined {
  return extractUpstreamStatus(error);
}

export function providerFailureRetryAfterHeader(error: unknown): string | undefined {
  if (error instanceof ProtocolRequestError) {
    return error.retryAfterSeconds === undefined ? undefined : String(error.retryAfterSeconds);
  }
  return extractRetryAfterHeader(error);
}

export function providerFailureStatus(error: unknown): number {
  const status = extractUpstreamStatus(error);
  if (status === 429) {
    return 429;
  }
  if (status === 502 || status === 503 || status === 504 || status === 529) {
    return status === 529 ? 503 : status;
  }
  return 502;
}

export function providerFailureMessage(status: number): string {
  if (status === 429) {
    return "Upstream provider rate limited the request.";
  }
  if (status === 503 || status === 504) {
    return "Upstream provider is unavailable.";
  }
  return "Upstream inference failed.";
}

/**
 * Abort control for an upstream call: one signal, one re-armable deadline.
 *
 * The signal fires when the caller disconnects (the request is aborted or the
 * response closes before it ended), and when the deadline passes. `arm(ms)`
 * replaces the deadline, so a caller that sees the upstream alive calls it
 * again and the deadline becomes an idle timeout rather than a ceiling on the
 * whole call. `capTotal(ms)` adds a second deadline that nothing restarts, for
 * a streaming call, so steady output cannot hold it open for ever.
 *
 * Aborting the signal only asks the upstream call to stop. Once the scope has
 * aborted, `ABORT_BACKSTOP_MS` later the response is destroyed unless it has
 * finished or `dispose` has run, so a call whose adapter ignores the signal
 * cannot keep the connection open. Destroying the response does not end the
 * provider call itself; nothing here can. Every proxy surface stands on this
 * one function.
 */
export function createIdleAbortScope(
  req: IncomingMessage,
  res: ServerResponse,
  opts: { initialMs: number },
): {
  signal: AbortSignal;
  arm: (ms: number) => void;
  capTotal: (ms: number) => void;
  /** Aborts the upstream call now, whatever the timers and the close listener have done. */
  abort: () => void;
  dispose: () => void;
} {
  const controller = new AbortController();
  let timer: NodeJS.Timeout | undefined;
  let ceiling: NodeJS.Timeout | undefined;
  let backstop: NodeJS.Timeout | undefined;
  let disposed = false;
  const arm = (ms: number) => {
    if (timer) {
      clearTimeout(timer);
    }
    timer = setTimeout(() => controller.abort(), ms);
    timer.unref?.();
  };
  const capTotal = (ms: number) => {
    if (ceiling) {
      return;
    }
    ceiling = setTimeout(() => controller.abort(), ms);
    ceiling.unref?.();
  };
  const onClose = () => {
    if (!res.writableEnded) {
      controller.abort();
    }
  };
  const onRequestAborted = () => controller.abort();
  controller.signal.addEventListener(
    "abort",
    () => {
      if (disposed) {
        return;
      }
      backstop = setTimeout(() => {
        if (!res.writableFinished && !res.destroyed) {
          res.destroy();
        }
      }, ABORT_BACKSTOP_MS);
      backstop.unref?.();
    },
    { once: true },
  );
  if (req.aborted || res.destroyed) {
    controller.abort();
  }
  req.once("aborted", onRequestAborted);
  res.once("close", onClose);
  arm(opts.initialMs);
  return {
    signal: controller.signal,
    arm,
    capTotal,
    abort: () => controller.abort(),
    dispose: () => {
      disposed = true;
      if (timer) {
        clearTimeout(timer);
      }
      if (ceiling) {
        clearTimeout(ceiling);
      }
      if (backstop) {
        clearTimeout(backstop);
      }
      req.removeListener("aborted", onRequestAborted);
      res.removeListener("close", onClose);
    },
  };
}

/** A hard ceiling of `DEFAULT_UPSTREAM_TIMEOUT_MS` on the whole call. */
export function createAbortScope(req: IncomingMessage, res: ServerResponse) {
  return createIdleAbortScope(req, res, { initialMs: DEFAULT_UPSTREAM_TIMEOUT_MS });
}

export function assertRequestOpen(signal: AbortSignal): void {
  if (signal.aborted) {
    throw new ProtocolRequestError(499, "Request was aborted.");
  }
}

export async function resolveRequestModel(
  body: unknown,
  cfg?: PlayerOneConfig,
  preferredProfile?: string,
  /** The calling key: a harness session's may be served a provider kept to harnesses (GitHub Copilot). */
  caller: ProtocolProxyCaller = { harness: false },
): Promise<ProtocolProxyModel> {
  if (!isObject(body)) {
    throw new ProtocolRequestError(400, "Request body must be a JSON object.");
  }
  const requested = requiredString(body.model, "model");
  const named = parseProtocolProxyModel(requested);
  if (!named) {
    throw new ProtocolRequestError(400, "Model must be an exact qualified provider/model id.");
  }
  refuseSwitchedOffProvider({ provider: named.provider, modelId: named.model });
  const refused = { keptForPick: false };
  const resolved = await resolveProtocolProxyModel({
    requested,
    cfg,
    ...(preferredProfile ? { preferredProfile } : {}),
    caller,
    onKeptForPick: () => {
      refused.keptForPick = true;
    },
  });
  if (!resolved && refused.keptForPick && !caller.harness) {
    throw new ProtocolRequestError(403, KEPT_FOR_PICK_API_KEY);
  }
  if (!resolved) {
    throw new ProtocolRequestError(404, "Requested model is unavailable.");
  }
  return resolved;
}

/**
 * Ask for reasoning in the vocabulary the model's api actually speaks.
 *
 * Every wire in front of these models offers one three-step effort dial; each
 * provider family names it differently, and a family that has no dial simply
 * does not get one. Shared so the two proxy surfaces cannot drift on which
 * family reads which field.
 */
export function applyReasoningEffort(
  options: ProviderStreamOptions,
  api: Api,
  effort: "low" | "medium" | "high" | undefined,
): void {
  if (!effort) {
    return;
  }
  if (
    api === "openai-completions" ||
    api === "openai-responses" ||
    api === "openai-codex-responses" ||
    api === "azure-openai-responses"
  ) {
    options.reasoningEffort = effort;
  } else if (api === "anthropic-messages" || api === "bedrock-converse-stream") {
    // Bedrock's Converse rows read the same pair: the Bedrock request shaper
    // (bedrock-request-shape.ts) writes it as the row's own reasoning field.
    options.thinkingEnabled = true;
    options.effort = effort;
  } else if (api === "google-generative-ai" || api === "google-vertex") {
    options.thinking = { enabled: true, level: effort };
  }
}
