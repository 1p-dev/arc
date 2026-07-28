import { EventEmitter } from "node:events";
import type { AgentMessage, AgentTool, StreamFn } from "@earendil-works/pi-agent-core";
import type { TSchema } from "@earendil-works/pi-ai";
import type { SessionManager } from "@earendil-works/pi-coding-agent";
import type { OpenClawConfig } from "../../config/config.js";
import { registerUnhandledRejectionHandler } from "../../infra/unhandled-rejections.js";
import { inheritPluginToolMeta } from "../../plugins/tool-provenance.js";
import { stripMessageDisplayMetadata } from "../../sessions/message-display.js";
import {
  buildTeamChatModelText,
  buildTeamChatTurnSystemPrompt,
  normalizeTeamChatRecord,
  type TeamChatRecord,
} from "../../sessions/team-chat.js";
import { resolveImageSanitizationLimits } from "../image-sanitization.js";
import type { ResolvedProviderAuth } from "../model-auth.js";
import {
  downgradeOpenAIFunctionCallReasoningPairs,
  downgradeOpenAIReasoningBlocks,
  isCompactionFailureError,
  isGoogleModelApi,
  sanitizeGoogleTurnOrdering,
  sanitizeSessionMessagesImages,
} from "../pi-embedded-helpers.js";
import { cleanToolSchemaForGemini } from "../pi-tools.schema.js";
import {
  sanitizeToolCallInputs,
  stripToolResultDetails,
  sanitizeToolUseResultPairing,
} from "../session-transcript-repair.js";
import { prepareSystemMessagesForModel } from "../system-message-context.js";
import type { TranscriptPolicy } from "../transcript-policy.js";
import { resolveTranscriptPolicy } from "../transcript-policy.js";
import {
  makeZeroUsageSnapshot,
  normalizeUsage,
  type AssistantUsageSnapshot,
  type UsageLike,
} from "../usage.js";
import { log } from "./logger.js";
import {
  getFinalSystemContextForCache,
  withFinalSystemContextForCache,
} from "./system-prompt-cache-context.js";
import { dropThinkingBlocks } from "./thinking.js";
import { describeUnknownError } from "./utils.js";

const GOOGLE_TURN_ORDERING_CUSTOM_TYPE = "google-turn-ordering-bootstrap";
const GOOGLE_SCHEMA_UNSUPPORTED_KEYWORDS = new Set([
  "patternProperties",
  "additionalProperties",
  "$schema",
  "$id",
  "$ref",
  "$defs",
  "definitions",
  "examples",
  "minLength",
  "maxLength",
  "minimum",
  "maximum",
  "multipleOf",
  "pattern",
  "format",
  "minItems",
  "maxItems",
  "uniqueItems",
  "minProperties",
  "maxProperties",
]);

type AssistantHistoryMessage = Extract<AgentMessage, { role: "assistant" }>;
type RawAssistantHistoryMessage = Omit<AssistantHistoryMessage, "content"> & { content?: unknown };

export function annotateIncomingTeamChatUserMessagesForModel(
  messages: AgentMessage[],
): AgentMessage[] {
  let touched = false;
  const out: AgentMessage[] = [];
  for (const msg of messages) {
    if ((msg as { role?: unknown }).role !== "user") {
      out.push(msg);
      continue;
    }
    const teamChat = normalizeTeamChatRecord((msg as unknown as { teamChat?: unknown }).teamChat);
    if (!teamChat || teamChat.direction !== "incoming") {
      out.push(msg);
      continue;
    }
    const annotateText = (text: string, record: TeamChatRecord): string => {
      const metadataMarker = `[thread=${record.threadId}`;
      if (text.startsWith("[Team chat") && text.slice(0, 500).includes(metadataMarker)) {
        return text;
      }
      return buildTeamChatModelText(text, record);
    };
    const user = msg as Extract<AgentMessage, { role: "user" }>;
    if (typeof user.content === "string") {
      const nextText = annotateText(user.content, teamChat);
      if (nextText === user.content) {
        out.push(msg);
        continue;
      }
      touched = true;
      out.push({
        ...(msg as unknown as Record<string, unknown>),
        content: nextText,
      } as AgentMessage);
      continue;
    }
    if (!Array.isArray(user.content)) {
      out.push(msg);
      continue;
    }

    const textIndex = user.content.findIndex(
      (block) =>
        block &&
        typeof block === "object" &&
        (block as { type?: unknown }).type === "text" &&
        typeof (block as { text?: unknown }).text === "string",
    );

    if (textIndex >= 0) {
      const existing = user.content[textIndex] as { type: "text"; text: string };
      const nextText = annotateText(existing.text, teamChat);
      if (nextText === existing.text) {
        out.push(msg);
        continue;
      }
      const nextContent = [...user.content];
      nextContent[textIndex] = {
        ...existing,
        text: nextText,
      };
      touched = true;
      out.push({
        ...(msg as unknown as Record<string, unknown>),
        content: nextContent,
      } as AgentMessage);
      continue;
    }

    touched = true;
    out.push({
      ...(msg as unknown as Record<string, unknown>),
      content: [
        {
          type: "text",
          text: buildTeamChatModelText("", teamChat).trimEnd(),
        },
        ...user.content,
      ],
    } as AgentMessage);
  }
  return touched ? out : messages;
}

/** Annotate the current typed team-chat turn for the provider without changing persisted text. */
export function wrapStreamFnAnnotateIncomingTeamChat(
  baseFn: StreamFn,
  currentTeamChat?: TeamChatRecord,
  currentTeamChatRoutes?: () => readonly TeamChatRecord[],
): StreamFn {
  return (model, context, options) => {
    const contextMessages = context.messages as unknown as AgentMessage[];
    let sourceMessages = contextMessages;
    if (currentTeamChat?.direction === "incoming") {
      for (let index = sourceMessages.length - 1; index >= 0; index -= 1) {
        const message = sourceMessages[index];
        if ((message as { role?: unknown }).role !== "user") continue;
        if (!normalizeTeamChatRecord((message as unknown as { teamChat?: unknown }).teamChat)) {
          sourceMessages = [...sourceMessages];
          sourceMessages[index] = {
            ...(message as unknown as Record<string, unknown>),
            teamChat: currentTeamChat,
          } as unknown as AgentMessage;
        }
        break;
      }
    }
    const messages = annotateIncomingTeamChatUserMessagesForModel(sourceMessages);
    const teamChatSystemPrompt = [
      ...(currentTeamChat ? [currentTeamChat] : []),
      ...(currentTeamChatRoutes?.() ?? []),
    ]
      .map((record) => buildTeamChatTurnSystemPrompt(record))
      .filter((text): text is string => Boolean(text))
      .filter((text, index, all) => all.indexOf(text) === index)
      .join("\n");
    const systemPrompt = teamChatSystemPrompt
      ? context.systemPrompt?.trim()
        ? `${context.systemPrompt.trimEnd()}\n\n${teamChatSystemPrompt}`
        : teamChatSystemPrompt
      : context.systemPrompt;
    let providerContext =
      messages === contextMessages && systemPrompt === context.systemPrompt
        ? context
        : {
            ...context,
            messages: messages as unknown as typeof context.messages,
            systemPrompt,
          };
    if (teamChatSystemPrompt) {
      const existingFinalSystemContext = getFinalSystemContextForCache(context);
      const finalSystemContext = existingFinalSystemContext
        ? `${existingFinalSystemContext}\n\n${teamChatSystemPrompt}`
        : teamChatSystemPrompt;
      providerContext = withFinalSystemContextForCache(providerContext, finalSystemContext);
    }
    return baseFn(model, providerContext, options);
  };
}

function describeAssistantContentKind(content: unknown): string {
  if (Array.isArray(content)) {
    return "array";
  }
  if (content === null) {
    return "null";
  }
  return typeof content;
}

function canonicalizeAssistantHistoryMessages(params: {
  messages: AgentMessage[];
  sessionId: string;
}): AgentMessage[] {
  let touched = false;
  let repairedCount = 0;
  const repairedKinds = new Set<string>();
  const out: AgentMessage[] = [];

  for (const msg of params.messages) {
    if (!msg || typeof msg !== "object" || msg.role !== "assistant") {
      out.push(msg);
      continue;
    }

    const assistant = msg as RawAssistantHistoryMessage;
    if (Array.isArray(assistant.content)) {
      out.push(msg);
      continue;
    }

    // Session transcripts and custom stream boundaries have historically leaked
    // malformed assistant payloads. Repair them here so Pi replay only sees the
    // canonical array-based assistant content contract.
    const repairedText = typeof assistant.content === "string" ? assistant.content : "";
    out.push({
      ...(assistant as unknown as Record<string, unknown>),
      content: [{ type: "text", text: repairedText }],
    } as AgentMessage);
    touched = true;
    repairedCount += 1;
    repairedKinds.add(describeAssistantContentKind(assistant.content));
  }

  if (!touched) {
    return params.messages;
  }

  log.warn(
    `sanitizeSessionHistory: canonicalized ${repairedCount} malformed assistant message(s) before replay ` +
      `session=${params.sessionId} contentKinds=${Array.from(repairedKinds).join(",")}`,
  );
  return out;
}

function parseMessageTimestamp(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) {
    return value;
  }
  if (typeof value === "string") {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) {
      return parsed;
    }
  }
  return null;
}

function stripStaleAssistantUsageBeforeLatestCompaction(messages: AgentMessage[]): AgentMessage[] {
  let latestCompactionSummaryIndex = -1;
  let latestCompactionTimestamp: number | null = null;
  for (let i = 0; i < messages.length; i += 1) {
    const entry = messages[i];
    if (entry?.role !== "compactionSummary") {
      continue;
    }
    latestCompactionSummaryIndex = i;
    latestCompactionTimestamp = parseMessageTimestamp(
      (entry as { timestamp?: unknown }).timestamp ?? null,
    );
  }
  if (latestCompactionSummaryIndex === -1) {
    return messages;
  }

  const out = [...messages];
  let touched = false;
  for (let i = 0; i < out.length; i += 1) {
    const candidate = out[i] as
      | (AgentMessage & { usage?: unknown; timestamp?: unknown })
      | undefined;
    if (!candidate || candidate.role !== "assistant") {
      continue;
    }
    if (!candidate.usage || typeof candidate.usage !== "object") {
      continue;
    }

    const messageTimestamp = parseMessageTimestamp(candidate.timestamp);
    const staleByTimestamp =
      latestCompactionTimestamp !== null &&
      messageTimestamp !== null &&
      messageTimestamp <= latestCompactionTimestamp;
    const staleByLegacyOrdering = i < latestCompactionSummaryIndex;
    if (!staleByTimestamp && !staleByLegacyOrdering) {
      continue;
    }

    // pi-coding-agent expects assistant usage to always be present during context
    // accounting. Keep stale snapshots structurally valid, but zeroed out.
    const candidateRecord = candidate as unknown as Record<string, unknown>;
    out[i] = {
      ...candidateRecord,
      usage: makeZeroUsageSnapshot(),
    } as unknown as AgentMessage;
    touched = true;
  }
  return touched ? out : messages;
}

function normalizeAssistantUsageSnapshot(usage: unknown) {
  const normalized = normalizeUsage((usage ?? undefined) as UsageLike | undefined);
  if (!normalized) {
    return makeZeroUsageSnapshot();
  }
  const input = normalized.input ?? 0;
  const output = normalized.output ?? 0;
  const cacheRead = normalized.cacheRead ?? 0;
  const cacheWrite = normalized.cacheWrite ?? 0;
  const totalTokens = normalized.total ?? input + output + cacheRead + cacheWrite;
  const cost = normalizeAssistantUsageCost(usage);
  return {
    input,
    output,
    cacheRead,
    cacheWrite,
    totalTokens,
    ...(cost ? { cost } : {}),
  };
}

function normalizeAssistantUsageCost(usage: unknown): AssistantUsageSnapshot["cost"] | undefined {
  const base = makeZeroUsageSnapshot().cost;
  if (!usage || typeof usage !== "object") {
    return undefined;
  }
  const rawCost = (usage as { cost?: unknown }).cost;
  if (!rawCost || typeof rawCost !== "object") {
    return undefined;
  }
  const cost = rawCost as Record<string, unknown>;
  const inputRaw = toFiniteCostNumber(cost.input);
  const outputRaw = toFiniteCostNumber(cost.output);
  const cacheReadRaw = toFiniteCostNumber(cost.cacheRead);
  const cacheWriteRaw = toFiniteCostNumber(cost.cacheWrite);
  const totalRaw = toFiniteCostNumber(cost.total);
  if (
    inputRaw === undefined &&
    outputRaw === undefined &&
    cacheReadRaw === undefined &&
    cacheWriteRaw === undefined &&
    totalRaw === undefined
  ) {
    return undefined;
  }
  const input = inputRaw ?? base.input;
  const output = outputRaw ?? base.output;
  const cacheRead = cacheReadRaw ?? base.cacheRead;
  const cacheWrite = cacheWriteRaw ?? base.cacheWrite;
  const total = totalRaw ?? input + output + cacheRead + cacheWrite;
  return { input, output, cacheRead, cacheWrite, total };
}

function toFiniteCostNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function ensureAssistantUsageSnapshots(messages: AgentMessage[]): AgentMessage[] {
  if (messages.length === 0) {
    return messages;
  }

  let touched = false;
  const out = [...messages];
  for (let i = 0; i < out.length; i += 1) {
    const message = out[i] as (AgentMessage & { role?: unknown; usage?: unknown }) | undefined;
    if (!message || message.role !== "assistant") {
      continue;
    }
    const normalizedUsage = normalizeAssistantUsageSnapshot(message.usage);
    const usageCost =
      message.usage && typeof message.usage === "object"
        ? (message.usage as { cost?: unknown }).cost
        : undefined;
    const normalizedCost = normalizedUsage.cost;
    if (
      message.usage &&
      typeof message.usage === "object" &&
      (message.usage as { input?: unknown }).input === normalizedUsage.input &&
      (message.usage as { output?: unknown }).output === normalizedUsage.output &&
      (message.usage as { cacheRead?: unknown }).cacheRead === normalizedUsage.cacheRead &&
      (message.usage as { cacheWrite?: unknown }).cacheWrite === normalizedUsage.cacheWrite &&
      (message.usage as { totalTokens?: unknown }).totalTokens === normalizedUsage.totalTokens &&
      ((normalizedCost &&
        usageCost &&
        typeof usageCost === "object" &&
        (usageCost as { input?: unknown }).input === normalizedCost.input &&
        (usageCost as { output?: unknown }).output === normalizedCost.output &&
        (usageCost as { cacheRead?: unknown }).cacheRead === normalizedCost.cacheRead &&
        (usageCost as { cacheWrite?: unknown }).cacheWrite === normalizedCost.cacheWrite &&
        (usageCost as { total?: unknown }).total === normalizedCost.total) ||
        (!normalizedCost && usageCost === undefined))
    ) {
      continue;
    }
    out[i] = {
      ...(message as unknown as Record<string, unknown>),
      usage: normalizedUsage,
    } as AgentMessage;
    touched = true;
  }

  return touched ? out : messages;
}

export function findUnsupportedSchemaKeywords(schema: unknown, path: string): string[] {
  if (!schema || typeof schema !== "object") {
    return [];
  }
  if (Array.isArray(schema)) {
    return schema.flatMap((item, index) =>
      findUnsupportedSchemaKeywords(item, `${path}[${index}]`),
    );
  }
  const record = schema as Record<string, unknown>;
  const violations: string[] = [];
  const properties =
    record.properties && typeof record.properties === "object" && !Array.isArray(record.properties)
      ? (record.properties as Record<string, unknown>)
      : undefined;
  if (properties) {
    for (const [key, value] of Object.entries(properties)) {
      violations.push(...findUnsupportedSchemaKeywords(value, `${path}.properties.${key}`));
    }
  }
  for (const [key, value] of Object.entries(record)) {
    if (key === "properties") {
      continue;
    }
    if (GOOGLE_SCHEMA_UNSUPPORTED_KEYWORDS.has(key)) {
      violations.push(`${path}.${key}`);
    }
    if (value && typeof value === "object") {
      violations.push(...findUnsupportedSchemaKeywords(value, `${path}.${key}`));
    }
  }
  return violations;
}

export function sanitizeToolsForGoogle<
  TSchemaType extends TSchema = TSchema,
  TResult = unknown,
>(params: {
  tools: AgentTool<TSchemaType, TResult>[];
  provider: string;
}): AgentTool<TSchemaType, TResult>[] {
  // Cloud Code Assist uses the OpenAPI 3.03 `parameters` field for both Gemini
  // AND Claude models.  This field does not support JSON Schema keywords such as
  // patternProperties, additionalProperties, $ref, etc.  We must clean schemas
  // for every provider that routes through this path.
  if (params.provider !== "google-gemini-cli") {
    return params.tools;
  }
  return params.tools.map((tool) => {
    if (!tool.parameters || typeof tool.parameters !== "object") {
      return tool;
    }
    return inheritPluginToolMeta(tool, {
      ...tool,
      parameters: cleanToolSchemaForGemini(
        tool.parameters as Record<string, unknown>,
      ) as TSchemaType,
    });
  });
}

export function logToolSchemasForGoogle(params: { tools: AgentTool[]; provider: string }) {
  if (params.provider !== "google-gemini-cli") {
    return;
  }
  const toolNames = params.tools.map((tool, index) => `${index}:${tool.name}`);
  const tools = sanitizeToolsForGoogle(params);
  log.info("google tool schema snapshot", {
    provider: params.provider,
    toolCount: tools.length,
    tools: toolNames,
  });
  for (const [index, tool] of tools.entries()) {
    const violations = findUnsupportedSchemaKeywords(tool.parameters, `${tool.name}.parameters`);
    if (violations.length > 0) {
      log.warn("google tool schema has unsupported keywords", {
        index,
        tool: tool.name,
        violations: violations.slice(0, 12),
        violationCount: violations.length,
      });
    }
  }
}

// Event emitter for unhandled compaction failures that escape try-catch blocks.
// Listeners can use this to trigger session recovery with retry.
const compactionFailureEmitter = new EventEmitter();

export type CompactionFailureListener = (reason: string) => void;

/**
 * Register a listener for unhandled compaction failures.
 * Called when auto-compaction fails in a way that escapes the normal try-catch,
 * e.g., when the summarization request itself exceeds the model's token limit.
 * Returns an unsubscribe function.
 */
export function onUnhandledCompactionFailure(cb: CompactionFailureListener): () => void {
  compactionFailureEmitter.on("failure", cb);
  return () => compactionFailureEmitter.off("failure", cb);
}

registerUnhandledRejectionHandler((reason) => {
  const message = describeUnknownError(reason);
  if (!isCompactionFailureError(message)) {
    return false;
  }
  log.error(`Auto-compaction failed (unhandled): ${message}`);
  compactionFailureEmitter.emit("failure", message);
  return true;
});

type CustomEntryLike = { type?: unknown; customType?: unknown; data?: unknown };

type ModelSnapshotEntry = {
  timestamp: number;
  provider?: string;
  modelApi?: string | null;
  modelId?: string;
  credentialType?: ResolvedProviderAuth["mode"];
};

const MODEL_SNAPSHOT_CUSTOM_TYPE = "model-snapshot";

function readLastModelSnapshot(sessionManager: SessionManager): ModelSnapshotEntry | null {
  try {
    const entries = sessionManager.getEntries();
    for (let i = entries.length - 1; i >= 0; i--) {
      const entry = entries[i] as CustomEntryLike & { provider?: unknown; modelId?: unknown };
      // pi-native `model_change` records (written when a session opens with
      // model overrides) count as prior state too — otherwise the first run
      // appends a same-value snapshot right after one, and the transcript
      // readers surface that duplicate as a spurious top-of-chat divider.
      if (entry?.type === "model_change") {
        return {
          timestamp: 0,
          provider: typeof entry.provider === "string" ? entry.provider : undefined,
          modelId: typeof entry.modelId === "string" ? entry.modelId : undefined,
        };
      }
      if (entry?.type !== "custom" || entry?.customType !== MODEL_SNAPSHOT_CUSTOM_TYPE) {
        continue;
      }
      const data = entry?.data as ModelSnapshotEntry | undefined;
      if (data && typeof data === "object") {
        return data;
      }
    }
  } catch {
    return null;
  }
  return null;
}

function appendModelSnapshot(sessionManager: SessionManager, data: ModelSnapshotEntry): void {
  try {
    sessionManager.appendCustomEntry(MODEL_SNAPSHOT_CUSTOM_TYPE, data);
  } catch {
    // ignore persistence failures
  }
}

function isSameModelSnapshot(a: ModelSnapshotEntry, b: ModelSnapshotEntry): boolean {
  // provider+modelId only: the transcript readers render dividers off that
  // pair alone, and pi-native model_change records carry no modelApi — a
  // modelApi-only difference would just write a snapshot no reader shows.
  const normalize = (value?: string | null) => value ?? "";
  return (
    normalize(a.provider) === normalize(b.provider) && normalize(a.modelId) === normalize(b.modelId)
  );
}

// Thinking-level twin of the model snapshot above: one custom record per
// effective-level change, written at run time — the point where a patched /
// directive-set level actually takes effect. The gateway transcript reader
// (session-utils.fs.ts) surfaces changes as effort-switch dividers exactly
// like model_change, covering every writer (picker/sessions.patch, /think,
// sessionOverrides) because the RUN, not the setter, records it. (pi's native
// `thinking_level_change` records only appear via interactive setThinkingLevel,
// which the embedded runner does not use — it passes the level per run.)
const THINKING_SNAPSHOT_CUSTOM_TYPE = "thinking-snapshot";

type ThinkingSnapshotEntry = { timestamp: number; thinkingLevel?: string };

function readLastThinkingSnapshotLevel(sessionManager: SessionManager): string | null {
  try {
    const entries = sessionManager.getEntries();
    for (let i = entries.length - 1; i >= 0; i--) {
      const entry = entries[i] as CustomEntryLike & { thinkingLevel?: unknown };
      // pi-native records count as prior state — see readLastModelSnapshot.
      if (entry?.type === "thinking_level_change" && typeof entry.thinkingLevel === "string") {
        return entry.thinkingLevel;
      }
      if (entry?.type !== "custom" || entry?.customType !== THINKING_SNAPSHOT_CUSTOM_TYPE) {
        continue;
      }
      const data = entry?.data as ThinkingSnapshotEntry | undefined;
      if (data && typeof data === "object" && typeof data.thinkingLevel === "string") {
        return data.thinkingLevel;
      }
    }
  } catch {
    return null;
  }
  return null;
}

function appendThinkingSnapshot(sessionManager: SessionManager, thinkingLevel: string): void {
  try {
    sessionManager.appendCustomEntry(THINKING_SNAPSHOT_CUSTOM_TYPE, {
      timestamp: Date.now(),
      thinkingLevel,
    } satisfies ThinkingSnapshotEntry);
  } catch {
    // ignore persistence failures
  }
}

function hasGoogleTurnOrderingMarker(sessionManager: SessionManager): boolean {
  try {
    return sessionManager
      .getEntries()
      .some(
        (entry) =>
          (entry as CustomEntryLike)?.type === "custom" &&
          (entry as CustomEntryLike)?.customType === GOOGLE_TURN_ORDERING_CUSTOM_TYPE,
      );
  } catch {
    return false;
  }
}

function markGoogleTurnOrderingMarker(sessionManager: SessionManager): void {
  try {
    sessionManager.appendCustomEntry(GOOGLE_TURN_ORDERING_CUSTOM_TYPE, {
      timestamp: Date.now(),
    });
  } catch {
    // ignore marker persistence failures
  }
}

export function applyGoogleTurnOrderingFix(params: {
  messages: AgentMessage[];
  modelApi?: string | null;
  sessionManager: SessionManager;
  sessionId: string;
  warn?: (message: string) => void;
}): { messages: AgentMessage[]; didPrepend: boolean } {
  if (!isGoogleModelApi(params.modelApi)) {
    return { messages: params.messages, didPrepend: false };
  }
  const first = params.messages[0] as { role?: unknown; content?: unknown } | undefined;
  if (first?.role !== "assistant") {
    return { messages: params.messages, didPrepend: false };
  }
  const sanitized = sanitizeGoogleTurnOrdering(params.messages);
  const didPrepend = sanitized !== params.messages;
  if (didPrepend && !hasGoogleTurnOrderingMarker(params.sessionManager)) {
    const warn = params.warn ?? ((message: string) => log.warn(message));
    warn(`google turn ordering fixup: prepended user bootstrap (sessionId=${params.sessionId})`);
    markGoogleTurnOrderingMarker(params.sessionManager);
  }
  return { messages: sanitized, didPrepend };
}

export async function sanitizeSessionHistory(params: {
  messages: AgentMessage[];
  modelApi?: string | null;
  modelId?: string;
  provider?: string;
  credentialType?: ResolvedProviderAuth["mode"];
  /** Session-level ThinkLevel this run executes with (user vocabulary, e.g. "adaptive"). */
  thinkingLevel?: string;
  config?: OpenClawConfig;
  sessionManager: SessionManager;
  sessionId: string;
  policy?: TranscriptPolicy;
}): Promise<AgentMessage[]> {
  // Keep docs/reference/transcript-hygiene.md in sync with any logic changes here.
  const policy =
    params.policy ??
    resolveTranscriptPolicy({
      modelApi: params.modelApi,
      provider: params.provider,
      modelId: params.modelId,
    });
  // Strip aborted assistant messages so the model does not see partial
  // cancelled responses and try to resume them on the next user message.
  // The abort notice ("[Response interrupted by user]") is a separate
  // transcript entry injected by the chat.abort handler -- it survives
  // this filter and tells the LLM what happened.
  const withoutAborted = params.messages.filter(
    (m) => !(m as unknown as Record<string, unknown>).openclawAbort,
  );
  // Every typed system entry is agent context. Convert legacy assistant-role
  // notices and user-role entries into the same labelled user-context shape;
  // UI visibility remains a separate concern.
  const withSystemMessages = prepareSystemMessagesForModel(withoutAborted);
  const withoutDisplayMetadata = withSystemMessages.map(stripMessageDisplayMetadata);
  const withInterSessionMarkers =
    annotateIncomingTeamChatUserMessagesForModel(withoutDisplayMetadata);
  const canonicalizedAssistantHistory = canonicalizeAssistantHistoryMessages({
    messages: withInterSessionMarkers,
    sessionId: params.sessionId,
  });
  const sanitizedImages = await sanitizeSessionMessagesImages(
    canonicalizedAssistantHistory,
    "session:history",
    {
      sanitizeMode: policy.sanitizeMode,
      sanitizeToolCallIds: policy.sanitizeToolCallIds,
      toolCallIdMode: policy.toolCallIdMode,
      preserveSignatures: policy.preserveSignatures,
      sanitizeThoughtSignatures: policy.sanitizeThoughtSignatures,
      ...resolveImageSanitizationLimits(params.config),
    },
  );
  const droppedThinking = policy.dropThinkingBlocks
    ? dropThinkingBlocks(sanitizedImages)
    : sanitizedImages;
  const sanitizedToolCalls = sanitizeToolCallInputs(droppedThinking);
  const repairedTools = policy.repairToolUseResultPairing
    ? sanitizeToolUseResultPairing(sanitizedToolCalls)
    : sanitizedToolCalls;
  const sanitizedToolResults = stripToolResultDetails(repairedTools);
  const sanitizedCompactionUsage = ensureAssistantUsageSnapshots(
    stripStaleAssistantUsageBeforeLatestCompaction(sanitizedToolResults),
  );

  const isOpenAIResponsesApi =
    params.modelApi === "openai-responses" || params.modelApi === "openai-codex-responses";
  const hasSnapshot = Boolean(params.provider || params.modelApi || params.modelId);
  const priorSnapshot = hasSnapshot ? readLastModelSnapshot(params.sessionManager) : null;
  const modelChanged = priorSnapshot
    ? !isSameModelSnapshot(priorSnapshot, {
        timestamp: 0,
        provider: params.provider,
        modelApi: params.modelApi,
        modelId: params.modelId,
      })
    : false;
  const sanitizedOpenAI = isOpenAIResponsesApi
    ? downgradeOpenAIFunctionCallReasoningPairs(
        downgradeOpenAIReasoningBlocks(sanitizedCompactionUsage),
      )
    : sanitizedCompactionUsage;

  if (hasSnapshot && (!priorSnapshot || modelChanged)) {
    appendModelSnapshot(params.sessionManager, {
      timestamp: Date.now(),
      provider: params.provider,
      modelApi: params.modelApi,
      modelId: params.modelId,
      credentialType: params.credentialType,
    });
  }

  if (params.thinkingLevel !== undefined) {
    const priorThinking = readLastThinkingSnapshotLevel(params.sessionManager);
    if (priorThinking !== params.thinkingLevel) {
      appendThinkingSnapshot(params.sessionManager, params.thinkingLevel);
    }
  }

  // NOTE: trailing-assistant prefill stripping deliberately does NOT happen
  // here. At attempt start a trailing assistant turn is normal (the new user
  // prompt has not been appended yet), and stripping it would delete the
  // previous reply from history. The strip lives in
  // wrapStreamFnSanitizeMalformedToolCalls, which sees the exact per-call
  // provider payload.

  if (!policy.applyGoogleTurnOrdering) {
    return sanitizedOpenAI;
  }

  // Google models use the full wrapper with logging and session markers.
  if (isGoogleModelApi(params.modelApi)) {
    return applyGoogleTurnOrderingFix({
      messages: sanitizedOpenAI,
      modelApi: params.modelApi,
      sessionManager: params.sessionManager,
      sessionId: params.sessionId,
    }).messages;
  }

  // Strict OpenAI-compatible providers (vLLM, Gemma, etc.) also reject
  // conversations that start with an assistant turn (e.g. delivery-mirror
  // messages after /new).  Apply the same ordering fix without the
  // Google-specific session markers.  See #38962.
  return sanitizeGoogleTurnOrdering(sanitizedOpenAI);
}
