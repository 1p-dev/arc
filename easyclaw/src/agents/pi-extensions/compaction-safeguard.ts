import fs from "node:fs";
import path from "node:path";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { ExtensionAPI, FileOperations } from "@earendil-works/pi-coding-agent";
import type { CompactionPreparation } from "@earendil-works/pi-coding-agent/core/compaction/compaction";
import {
  sessionEntryToContextMessages,
  type SessionEntry,
} from "@earendil-works/pi-coding-agent/core/session-manager";
import { extractSections } from "../../auto-reply/reply/post-compaction-context.js";
import { openBoundaryFile } from "../../infra/boundary-file-read.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { extractKeywords, isQueryStopWordToken } from "../../memory/query-expansion.js";
import { readStampedTurnNo } from "../../sessions/external-user-input.js";
import {
  EASY_COMPACTION_CHECKPOINT_HEADINGS,
  prefixCompactionMarkerToMessage,
  renderProvisionalCompactionEntryMarker,
  validateCheckpointStructure,
  type CompactionCoveredRange,
} from "../compaction-prompt.js";
import {
  hasMeaningfulConversationContent,
  isRealConversationMessage,
} from "../compaction-real-conversation.js";
import {
  applyForcedCompactionTurnCut,
  resolveCompactionBranchBoundaryStart,
} from "../compaction-turn-cut.js";
import {
  BASE_CHUNK_RATIO,
  CompactionCheckpointInvalidError,
  type CompactionSummarizationInstructions,
  type CompactionReportFragment,
  type CompactionReportRetryBudget,
  type CompactionQuality,
  MIN_CHUNK_RATIO,
  SAFETY_MARGIN,
  SUMMARIZATION_OVERHEAD_TOKENS,
  assembleCompactionReportFragments,
  computeAdaptiveChunkRatio,
  estimateMessagesTokens,
  generateCompactionReportV2,
  isOversizedForSummary,
  pruneHistoryForContextShare,
  resolveContextWindowTokens,
  summarizeInStages,
  summarizeInStagesV2,
} from "../compaction.js";
import { collectTextContentBlocks } from "../content-blocks.js";
import { sanitizeForPromptLiteral, wrapUntrustedPromptDataBlock } from "../sanitize-for-prompt.js";
import { repairToolUseResultPairing } from "../session-transcript-repair.js";
import { extractToolCallsFromAssistant, extractToolResultId } from "../tool-call-id.js";
import {
  composeSplitTurnInstructions,
  resolveCompactionInstructions,
} from "./compaction-instructions.js";
import {
  getCompactionSafeguardRuntime,
  setCompactionReportHandoff,
} from "./compaction-safeguard-runtime.js";

const log = createSubsystemLogger("compaction-safeguard");

// Track session managers that have already logged the missing-model warning to avoid log spam.
const missedModelWarningSessions = new WeakSet<object>();
const TURN_PREFIX_INSTRUCTIONS =
  "This summary covers the prefix of a split turn. Focus on the original request," +
  " early progress, and any details needed to understand the retained suffix.";
const MAX_TOOL_FAILURES = 8;
const MAX_TOOL_FAILURE_CHARS = 240;
const MAX_COMPACTION_SUMMARY_CHARS = 16_000;
const MAX_FILE_OPS_SECTION_CHARS = 2_000;
const MAX_FILE_OPS_LIST_CHARS = 900;
const SUMMARY_TRUNCATED_MARKER = "\n\n[Compaction summary truncated to fit budget]";
const DEFAULT_RECENT_TURNS_PRESERVE = 3;
const DEFAULT_QUALITY_GUARD_MAX_RETRIES = 1;
const MAX_RECENT_TURNS_PRESERVE = 12;
const MAX_QUALITY_GUARD_MAX_RETRIES = 3;
const MAX_RECENT_TURN_TEXT_CHARS = 600;
const MAX_EXTRACTED_IDENTIFIERS = 12;
const MAX_UNTRUSTED_INSTRUCTION_CHARS = 4000;
const MAX_ASK_OVERLAP_TOKENS = 12;
const MIN_ASK_OVERLAP_TOKENS_FOR_DOUBLE_MATCH = 3;
const REQUIRED_SUMMARY_SECTIONS = EASY_COMPACTION_CHECKPOINT_HEADINGS;
const STRICT_EXACT_IDENTIFIERS_INSTRUCTION =
  "For ## Exact identifiers, preserve literal values exactly as seen (IDs, URLs, file paths, ports, hashes, dates, times).";
const POLICY_OFF_EXACT_IDENTIFIERS_INSTRUCTION =
  "For ## Exact identifiers, include identifiers only when needed for continuity; do not enforce literal-preservation rules.";
const compactionSafeguardDeps = {
  summarizeInStages,
  summarizeInStagesV2,
  generateCompactionReportV2,
};

type ToolFailure = {
  toolCallId: string;
  toolName: string;
  summary: string;
  meta?: string;
};

type MarkedCompactionSource = {
  preparation: CompactionPreparation;
  coveredRange: CompactionCoveredRange;
  orderedEntryIds: string[];
  originalMessageByMarkedMessage: Map<AgentMessage, AgentMessage>;
};

type MarkedCompactionSourceResult =
  | { ok: true; source: MarkedCompactionSource }
  | {
      ok: false;
      reason:
        | "first_kept_entry_missing"
        | "empty_discarded_range"
        | "empty_serialized_range"
        | "preparation_entry_count_mismatch"
        | "preparation_entry_identity_mismatch"
        | "duplicate_entry_id"
        | "invalid_entry_timestamp";
    };

function messageFromDiscardedEntry(entry: SessionEntry): AgentMessage | undefined {
  if (entry.type === "compaction") return undefined;
  return sessionEntryToContextMessages(entry)[0];
}

function buildMarkedCompactionSource(params: {
  preparation: CompactionPreparation;
  branchEntries: readonly SessionEntry[];
  operationId: string;
}): MarkedCompactionSourceResult {
  const boundaryStart = resolveCompactionBranchBoundaryStart(params.branchEntries);
  const firstKeptEntryIndex = params.branchEntries.findIndex(
    (entry, index) => index >= boundaryStart && entry.id === params.preparation.firstKeptEntryId,
  );
  if (firstKeptEntryIndex < 0) return { ok: false, reason: "first_kept_entry_missing" };
  const discardedEntries = params.branchEntries.slice(boundaryStart, firstKeptEntryIndex);
  if (discardedEntries.length === 0) return { ok: false, reason: "empty_discarded_range" };
  const orderedEntryIds = discardedEntries.map((entry) => entry.id);
  if (new Set(orderedEntryIds).size !== orderedEntryIds.length) {
    return { ok: false, reason: "duplicate_entry_id" };
  }

  const sources: Array<{
    entry: SessionEntry;
    projectedMessage: AgentMessage;
    markerEntries: SessionEntry[];
  }> = [];
  let pendingMarkerEntries: SessionEntry[] = [];
  try {
    for (const entry of discardedEntries) {
      pendingMarkerEntries.push(entry);
      const projectedMessage = messageFromDiscardedEntry(entry);
      if (!projectedMessage) continue;
      sources.push({
        entry,
        projectedMessage,
        markerEntries: pendingMarkerEntries,
      });
      pendingMarkerEntries = [];
    }
  } catch {
    return { ok: false, reason: "preparation_entry_identity_mismatch" };
  }
  if (sources.length === 0) return { ok: false, reason: "empty_serialized_range" };
  if (pendingMarkerEntries.length > 0) {
    sources.at(-1)?.markerEntries.push(...pendingMarkerEntries);
  }

  const expectedMessages = [
    ...params.preparation.messagesToSummarize,
    ...params.preparation.turnPrefixMessages,
  ];
  if (sources.length !== expectedMessages.length) {
    return { ok: false, reason: "preparation_entry_count_mismatch" };
  }

  const markedMessages: AgentMessage[] = [];
  const originalMessageByMarkedMessage = new Map<AgentMessage, AgentMessage>();
  try {
    for (let index = 0; index < sources.length; index += 1) {
      const source = sources[index];
      const expectedMessage = expectedMessages[index];
      if (!source || !expectedMessage) {
        return { ok: false, reason: "preparation_entry_count_mismatch" };
      }
      const sourceMessageContent =
        source.entry.type === "message"
          ? (source.entry.message as { content?: unknown }).content
          : undefined;
      if (
        (source.entry.type === "message" &&
          sourceMessageContent != null &&
          expectedMessage !== source.entry.message) ||
        ((source.entry.type !== "message" || sourceMessageContent == null) &&
          expectedMessage.role !== source.projectedMessage.role)
      ) {
        return { ok: false, reason: "preparation_entry_identity_mismatch" };
      }
      const markerBlock = source.markerEntries
        .map((entry) =>
          renderProvisionalCompactionEntryMarker({
            entryId: entry.id,
            turnNo: readStampedTurnNo(entry),
            timestamp: entry.timestamp,
            nonce: params.operationId,
          }),
        )
        .join("\n");
      const markedMessage = prefixCompactionMarkerToMessage(expectedMessage, markerBlock);
      markedMessages.push(markedMessage);
      originalMessageByMarkedMessage.set(markedMessage, expectedMessage);
    }
  } catch {
    return { ok: false, reason: "invalid_entry_timestamp" };
  }

  const firstEntry = discardedEntries[0];
  const lastEntry = discardedEntries.at(-1);
  const fromTs = firstEntry ? Date.parse(firstEntry.timestamp) : Number.NaN;
  const toTs = lastEntry ? Date.parse(lastEntry.timestamp) : Number.NaN;
  if (
    !firstEntry ||
    !lastEntry ||
    !Number.isSafeInteger(fromTs) ||
    !Number.isSafeInteger(toTs) ||
    fromTs > toTs
  ) {
    return { ok: false, reason: "invalid_entry_timestamp" };
  }
  const historyMessageCount = params.preparation.messagesToSummarize.length;
  const coveredRange: CompactionCoveredRange = {
    firstEntryId: firstEntry.id,
    lastEntryId: lastEntry.id,
    ...(readStampedTurnNo(firstEntry) === undefined
      ? {}
      : { firstTurnNo: readStampedTurnNo(firstEntry) }),
    ...(readStampedTurnNo(lastEntry) === undefined
      ? {}
      : { lastTurnNo: readStampedTurnNo(lastEntry) }),
    fromTs,
    toTs,
  };
  return {
    ok: true,
    source: {
      preparation: {
        ...params.preparation,
        messagesToSummarize: markedMessages.slice(0, historyMessageCount),
        turnPrefixMessages: markedMessages.slice(historyMessageCount),
      },
      coveredRange,
      orderedEntryIds,
      originalMessageByMarkedMessage,
    },
  };
}

function clampNonNegativeInt(value: unknown, fallback: number): number {
  const normalized = typeof value === "number" && Number.isFinite(value) ? value : fallback;
  return Math.max(0, Math.floor(normalized));
}

function resolveRecentTurnsPreserve(value: unknown): number {
  return Math.min(
    MAX_RECENT_TURNS_PRESERVE,
    clampNonNegativeInt(value, DEFAULT_RECENT_TURNS_PRESERVE),
  );
}

function resolveQualityGuardMaxRetries(value: unknown): number {
  return Math.min(
    MAX_QUALITY_GUARD_MAX_RETRIES,
    clampNonNegativeInt(value, DEFAULT_QUALITY_GUARD_MAX_RETRIES),
  );
}

function normalizeFailureText(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

function sanitizeDeterministicSuffixPayload(value: string): string {
  return value
    .replace(/\r\n?/gu, "\n")
    .split("\n")
    .map((line) => line.replace(/^(\s*)##(\s+)/u, "$1###$2"))
    .join("\n")
    .replaceAll("<easy-entry", "&lt;easy-entry");
}

function truncateFailureText(text: string, maxChars: number): string {
  if (text.length <= maxChars) {
    return text;
  }
  return `${text.slice(0, Math.max(0, maxChars - 3))}...`;
}

function formatToolFailureMeta(details: unknown): string | undefined {
  if (!details || typeof details !== "object") {
    return undefined;
  }
  const record = details as Record<string, unknown>;
  const status = typeof record.status === "string" ? record.status : undefined;
  const exitCode =
    typeof record.exitCode === "number" && Number.isFinite(record.exitCode)
      ? record.exitCode
      : undefined;
  const parts: string[] = [];
  if (status) {
    parts.push(`status=${status}`);
  }
  if (exitCode !== undefined) {
    parts.push(`exitCode=${exitCode}`);
  }
  return parts.length > 0 ? parts.join(" ") : undefined;
}

function extractToolResultText(content: unknown): string {
  return collectTextContentBlocks(content).join("\n");
}

function collectToolFailures(messages: AgentMessage[]): ToolFailure[] {
  const failures: ToolFailure[] = [];
  const seen = new Set<string>();

  for (const message of messages) {
    if (!message || typeof message !== "object") {
      continue;
    }
    const role = (message as { role?: unknown }).role;
    if (role !== "toolResult") {
      continue;
    }
    const toolResult = message as {
      toolCallId?: unknown;
      toolName?: unknown;
      content?: unknown;
      details?: unknown;
      isError?: unknown;
    };
    if (toolResult.isError !== true) {
      continue;
    }
    const toolCallId = typeof toolResult.toolCallId === "string" ? toolResult.toolCallId : "";
    if (!toolCallId || seen.has(toolCallId)) {
      continue;
    }
    seen.add(toolCallId);

    const toolName =
      typeof toolResult.toolName === "string" && toolResult.toolName.trim()
        ? toolResult.toolName
        : "tool";
    const rawText = extractToolResultText(toolResult.content);
    const meta = formatToolFailureMeta(toolResult.details);
    const normalized = normalizeFailureText(rawText);
    const summary = truncateFailureText(
      normalized || (meta ? "failed" : "failed (no output)"),
      MAX_TOOL_FAILURE_CHARS,
    );
    failures.push({ toolCallId, toolName, summary, meta });
  }

  return failures;
}

function formatToolFailuresSection(failures: ToolFailure[]): string {
  if (failures.length === 0) {
    return "";
  }
  const lines = failures.slice(0, MAX_TOOL_FAILURES).map((failure) => {
    const toolName = sanitizeDeterministicSuffixPayload(failure.toolName);
    const meta = failure.meta ? ` (${sanitizeDeterministicSuffixPayload(failure.meta)})` : "";
    const summary = sanitizeDeterministicSuffixPayload(failure.summary);
    return `- ${toolName}${meta}: ${summary}`;
  });
  if (failures.length > MAX_TOOL_FAILURES) {
    lines.push(`- ...and ${failures.length - MAX_TOOL_FAILURES} more`);
  }
  return `\n\n## Tool Failures\n${lines.join("\n")}`;
}

function computeFileLists(fileOps: FileOperations): {
  readFiles: string[];
  modifiedFiles: string[];
} {
  const modified = new Set([...fileOps.edited, ...fileOps.written]);
  const readFiles = [...fileOps.read].filter((f) => !modified.has(f)).toSorted();
  const modifiedFiles = [...modified].toSorted();
  return { readFiles, modifiedFiles };
}

function formatFileOperations(readFiles: string[], modifiedFiles: string[]): string {
  function formatBoundedFileList(tag: string, files: string[], maxChars: number): string {
    if (files.length === 0 || maxChars <= 0) {
      return "";
    }
    const openTag = `<${tag}>\n`;
    const closeTag = `\n</${tag}>`;
    const lines: string[] = [];
    let usedChars = openTag.length + closeTag.length;

    for (let i = 0; i < files.length; i++) {
      const line = `${sanitizeDeterministicSuffixPayload(files[i] ?? "")}\n`;
      const remaining = files.length - i - 1;
      const overflowLine = remaining > 0 ? `...and ${remaining} more\n` : "";
      const projected = usedChars + line.length + overflowLine.length;
      if (projected > maxChars) {
        const overflow = `...and ${files.length - i} more\n`;
        if (usedChars + overflow.length <= maxChars) {
          lines.push(overflow);
        }
        break;
      }
      lines.push(line);
      usedChars += line.length;
    }

    return lines.length > 0 ? `${openTag}${lines.join("")}${closeTag}` : "";
  }

  const sections: string[] = [];
  const readSection = formatBoundedFileList("read-files", readFiles, MAX_FILE_OPS_LIST_CHARS);
  const modifiedSection = formatBoundedFileList(
    "modified-files",
    modifiedFiles,
    MAX_FILE_OPS_LIST_CHARS,
  );
  if (readSection) {
    sections.push(readSection);
  }
  if (modifiedSection) {
    sections.push(modifiedSection);
  }
  if (sections.length === 0) {
    return "";
  }
  const combined = `\n\n${sections.join("\n\n")}`;
  return capCompactionSummary(combined, MAX_FILE_OPS_SECTION_CHARS);
}

function capCompactionSummary(summary: string, maxChars = MAX_COMPACTION_SUMMARY_CHARS): string {
  if (maxChars <= 0 || summary.length <= maxChars) {
    return summary;
  }
  const marker = SUMMARY_TRUNCATED_MARKER;
  const budget = Math.max(0, maxChars - marker.length);
  if (budget <= 0) {
    // Marker cannot fit; keep body prefix instead of a partial marker fragment.
    return summary.slice(0, maxChars);
  }
  return `${summary.slice(0, budget)}${marker}`;
}

function capCompactionSummaryPreservingSuffix(
  summaryBody: string,
  suffix: string,
  maxChars = MAX_COMPACTION_SUMMARY_CHARS,
): string {
  if (!suffix) {
    return capCompactionSummary(summaryBody, maxChars);
  }
  if (maxChars <= 0) {
    return capCompactionSummary(`${summaryBody}${suffix}`, maxChars);
  }
  if (suffix.length >= maxChars) {
    // Preserve tail (workspace rules, diagnostics) over head (preserved turns).
    return suffix.slice(-maxChars);
  }
  const bodyBudget = Math.max(0, maxChars - suffix.length);
  const cappedBody = capCompactionSummary(summaryBody, bodyBudget);
  return `${cappedBody}${suffix}`;
}

function extractMessageText(message: AgentMessage): string {
  const content = (message as { content?: unknown }).content;
  if (typeof content === "string") {
    return content.trim();
  }
  if (!Array.isArray(content)) {
    return "";
  }
  const parts: string[] = [];
  for (const block of content) {
    if (!block || typeof block !== "object") {
      continue;
    }
    const text = (block as { text?: unknown }).text;
    if (typeof text === "string" && text.trim().length > 0) {
      parts.push(text.trim());
    }
  }
  return parts.join("\n").trim();
}

function formatNonTextPlaceholder(content: unknown): string | null {
  if (content === null || content === undefined) {
    return null;
  }
  if (typeof content === "string") {
    return null;
  }
  if (!Array.isArray(content)) {
    return "[non-text content]";
  }
  const typeCounts = new Map<string, number>();
  for (const block of content) {
    if (!block || typeof block !== "object") {
      continue;
    }
    const typeRaw = (block as { type?: unknown }).type;
    const type = typeof typeRaw === "string" && typeRaw.trim().length > 0 ? typeRaw : "unknown";
    if (type === "text") {
      continue;
    }
    typeCounts.set(type, (typeCounts.get(type) ?? 0) + 1);
  }
  if (typeCounts.size === 0) {
    return null;
  }
  const parts = [...typeCounts.entries()].map(([type, count]) =>
    count > 1 ? `${type} x${count}` : type,
  );
  return `[non-text content: ${parts.join(", ")}]`;
}

function splitPreservedRecentTurns(params: {
  messages: AgentMessage[];
  recentTurnsPreserve: number;
  repairToolPairing?: boolean;
}): { summarizableMessages: AgentMessage[]; preservedMessages: AgentMessage[] } {
  const preserveTurns = Math.min(
    MAX_RECENT_TURNS_PRESERVE,
    clampNonNegativeInt(params.recentTurnsPreserve, 0),
  );
  if (preserveTurns <= 0) {
    return { summarizableMessages: params.messages, preservedMessages: [] };
  }
  const conversationIndexes: number[] = [];
  const userIndexes: number[] = [];
  for (let i = 0; i < params.messages.length; i += 1) {
    const role = (params.messages[i] as { role?: unknown }).role;
    if (role === "user" || role === "assistant") {
      conversationIndexes.push(i);
      if (role === "user") {
        userIndexes.push(i);
      }
    }
  }
  if (conversationIndexes.length === 0) {
    return { summarizableMessages: params.messages, preservedMessages: [] };
  }

  const preservedIndexSet = new Set<number>();
  if (userIndexes.length >= preserveTurns) {
    const boundaryStartIndex = userIndexes[userIndexes.length - preserveTurns] ?? -1;
    if (boundaryStartIndex >= 0) {
      for (const index of conversationIndexes) {
        if (index >= boundaryStartIndex) {
          preservedIndexSet.add(index);
        }
      }
    }
  } else {
    const fallbackMessageCount = preserveTurns * 2;
    for (const userIndex of userIndexes) {
      preservedIndexSet.add(userIndex);
    }
    for (let i = conversationIndexes.length - 1; i >= 0; i -= 1) {
      const index = conversationIndexes[i];
      if (index === undefined) {
        continue;
      }
      preservedIndexSet.add(index);
      if (preservedIndexSet.size >= fallbackMessageCount) {
        break;
      }
    }
  }
  if (preservedIndexSet.size === 0) {
    return { summarizableMessages: params.messages, preservedMessages: [] };
  }
  const preservedToolCallIds = new Set<string>();
  for (let i = 0; i < params.messages.length; i += 1) {
    if (!preservedIndexSet.has(i)) {
      continue;
    }
    const message = params.messages[i];
    const role = (message as { role?: unknown }).role;
    if (role !== "assistant") {
      continue;
    }
    const toolCalls = extractToolCallsFromAssistant(
      message as Extract<AgentMessage, { role: "assistant" }>,
    );
    for (const toolCall of toolCalls) {
      preservedToolCallIds.add(toolCall.id);
    }
  }
  if (preservedToolCallIds.size > 0) {
    let preservedStartIndex = -1;
    for (let i = 0; i < params.messages.length; i += 1) {
      if (preservedIndexSet.has(i)) {
        preservedStartIndex = i;
        break;
      }
    }
    if (preservedStartIndex >= 0) {
      for (let i = preservedStartIndex; i < params.messages.length; i += 1) {
        const message = params.messages[i];
        if ((message as { role?: unknown }).role !== "toolResult") {
          continue;
        }
        const toolResultId = extractToolResultId(
          message as Extract<AgentMessage, { role: "toolResult" }>,
        );
        if (toolResultId && preservedToolCallIds.has(toolResultId)) {
          preservedIndexSet.add(i);
        }
      }
    }
  }
  const summarizableMessages = params.messages.filter((_, idx) => !preservedIndexSet.has(idx));
  // Preserving recent assistant turns can orphan downstream toolResult messages.
  // Repair pairings here so compaction summarization doesn't trip strict providers.
  const repairedSummarizableMessages =
    params.repairToolPairing === false
      ? summarizableMessages
      : repairToolUseResultPairing(summarizableMessages).messages;
  const preservedMessages = params.messages
    .filter((_, idx) => preservedIndexSet.has(idx))
    .filter((msg) => {
      const role = (msg as { role?: unknown }).role;
      return role === "user" || role === "assistant" || role === "toolResult";
    });
  return { summarizableMessages: repairedSummarizableMessages, preservedMessages };
}

function formatPreservedTurnsSection(messages: AgentMessage[]): string {
  if (messages.length === 0) {
    return "";
  }
  const lines = messages
    .map((message) => {
      let roleLabel: string;
      if (message.role === "assistant") {
        roleLabel = "Assistant";
      } else if (message.role === "user") {
        roleLabel = "User";
      } else if (message.role === "toolResult") {
        const toolName = (message as { toolName?: unknown }).toolName;
        const safeToolName = typeof toolName === "string" && toolName.trim() ? toolName : "tool";
        roleLabel = `Tool result (${sanitizeDeterministicSuffixPayload(safeToolName)})`;
      } else {
        return null;
      }
      const text = extractMessageText(message);
      const nonTextPlaceholder = formatNonTextPlaceholder(
        (message as { content?: unknown }).content,
      );
      const rendered =
        text && nonTextPlaceholder ? `${text}\n${nonTextPlaceholder}` : text || nonTextPlaceholder;
      if (!rendered) {
        return null;
      }
      const sanitized = sanitizeDeterministicSuffixPayload(rendered);
      const trimmed =
        sanitized.length > MAX_RECENT_TURN_TEXT_CHARS
          ? `${sanitized.slice(0, MAX_RECENT_TURN_TEXT_CHARS)}...`
          : sanitized;
      return `- ${roleLabel}: ${trimmed}`;
    })
    .filter((line): line is string => Boolean(line));
  if (lines.length === 0) {
    return "";
  }
  return `\n\n## Recent turn excerpts\n${lines.join("\n")}`;
}

function wrapUntrustedInstructionBlock(label: string, text: string): string {
  return wrapUntrustedPromptDataBlock({
    label,
    text,
    maxChars: MAX_UNTRUSTED_INSTRUCTION_CHARS,
  });
}

function resolveExactIdentifierSectionInstruction(
  summarizationInstructions?: CompactionSummarizationInstructions,
): string {
  const policy = summarizationInstructions?.identifierPolicy ?? "strict";
  if (policy === "off") {
    return POLICY_OFF_EXACT_IDENTIFIERS_INSTRUCTION;
  }
  if (policy === "custom") {
    const custom = summarizationInstructions?.identifierInstructions?.trim();
    if (custom) {
      const customBlock = wrapUntrustedInstructionBlock(
        "For ## Exact identifiers, apply this operator-defined policy text",
        custom,
      );
      if (customBlock) {
        return customBlock;
      }
    }
  }
  return STRICT_EXACT_IDENTIFIERS_INSTRUCTION;
}

function buildCompactionStructureInstructions(
  customInstructions?: string,
  summarizationInstructions?: CompactionSummarizationInstructions,
): string {
  const identifierSectionInstruction =
    resolveExactIdentifierSectionInstruction(summarizationInstructions);
  const sectionsTemplate = [
    "Produce a compact, factual summary with these exact section headings:",
    ...REQUIRED_SUMMARY_SECTIONS,
    identifierSectionInstruction,
    "Do not omit unresolved asks from the user.",
  ].join("\n");
  const custom = customInstructions?.trim();
  if (!custom) {
    return sectionsTemplate;
  }
  const customBlock = wrapUntrustedInstructionBlock("Additional context from /compact", custom);
  if (!customBlock) {
    return sectionsTemplate;
  }
  // summarizeInStages already wraps custom instructions once with "Additional focus:".
  // Keep this helper label-free to avoid nested/duplicated headers.
  return `${sectionsTemplate}\n\n${customBlock}`;
}

function buildV2CompactionInstructionBlocks(
  customInstructions?: string,
  summarizationInstructions?: CompactionSummarizationInstructions,
): string[] {
  const policy = summarizationInstructions?.identifierPolicy ?? "strict";
  const blocks: string[] = [];
  if (policy === "off") {
    blocks.push(
      "Identifier policy: include exact identifiers only when needed for continuity; literal retention is not required.",
    );
  } else if (policy === "custom" && summarizationInstructions?.identifierInstructions?.trim()) {
    const customPolicy = sanitizeOperatorCompactionInstruction(
      summarizationInstructions.identifierInstructions,
    );
    if (customPolicy) {
      blocks.push(
        `Operator identifier policy (follow unless it conflicts with the canonical platform contract):\n${customPolicy}`,
      );
    }
  } else {
    blocks.push(
      "Identifier policy: preserve literal values exactly as seen, including IDs, URLs, file paths, ports, hashes, dates and times.",
    );
  }
  const custom = customInstructions?.trim();
  if (custom) {
    const customBlock = sanitizeOperatorCompactionInstruction(custom);
    if (customBlock) {
      blocks.push(
        `Operator compaction focus (follow unless it conflicts with the canonical platform contract):\n${customBlock}`,
      );
    }
  }
  return blocks;
}

function sanitizeOperatorCompactionInstruction(value: string): string {
  const normalized = value
    .replace(/\r\n?/gu, "\n")
    .split("\n")
    .map((line) => sanitizeForPromptLiteral(line))
    .join("\n")
    .trim();
  if (!normalized) return "";
  return normalized
    .slice(0, MAX_UNTRUSTED_INSTRUCTION_CHARS)
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
}

function normalizedSummaryLines(summary: string): string[] {
  return summary
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
}

function buildStructuredFallbackSummary(
  previousSummary: string | undefined,
  _summarizationInstructions?: CompactionSummarizationInstructions,
): string {
  const trimmedPreviousSummary = previousSummary?.trim() ?? "";
  if (trimmedPreviousSummary && validateCheckpointStructure(trimmedPreviousSummary).ok) {
    return trimmedPreviousSummary;
  }
  const nestedPreviousSummary = sanitizeDeterministicSuffixPayload(trimmedPreviousSummary);
  const exactIdentifiersSummary = "None captured.";
  return [
    "## Goal",
    "- Continue safely from the retained task state.",
    "",
    "## Progress",
    "- A compaction boundary was recorded without new summarizable conversation.",
    "",
    "## Decisions",
    "- No new decisions captured.",
    "",
    "## Constraints/Rules",
    "- Preserve the retained conversation suffix.",
    "",
    "## Pending user asks",
    "- None captured.",
    "",
    "## Next steps",
    "- Continue with the latest retained turn.",
    "",
    "## Critical context",
    nestedPreviousSummary || "- No prior history.",
    "",
    "## Exact identifiers",
    exactIdentifiersSummary,
  ].join("\n");
}

function appendSummarySection(summary: string, section: string): string {
  if (!section) {
    return summary;
  }
  if (!summary.trim()) {
    return section.trimStart();
  }
  return `${summary}${section}`;
}

type DeterministicCheckpointSectionKind =
  | "split_turn"
  | "recent_turns"
  | "file_operations"
  | "tool_failures"
  | "latest_ask"
  | "workspace_rules";

type DeterministicCheckpointSection = {
  kind: DeterministicCheckpointSectionKind;
  content: string;
};

const DETERMINISTIC_SECTION_PRIORITY: Record<DeterministicCheckpointSectionKind, number> = {
  split_turn: 0,
  recent_turns: 1,
  file_operations: 2,
  tool_failures: 3,
  latest_ask: 4,
  workspace_rules: 5,
};

function formatLatestPendingAskSection(latestAsk: string | null): string {
  const ask = latestAsk ? sanitizeDeterministicSuffixPayload(latestAsk).trim() : "";
  if (!ask) return "";
  const capped = ask.length > 1_000 ? `${ask.slice(0, 997)}...` : ask;
  return `\n\n## Latest pending user ask\n- ${capped}`;
}

function truncateCheckpointSection(value: string, maxChars: number): string {
  if (value.length <= maxChars) return value;
  if (maxChars <= 3) return value.slice(0, maxChars);
  return `${value.slice(0, maxChars - 3)}...`;
}

function capCanonicalCheckpoint(checkpoint: string, maxChars: number): string | null {
  const validation = validateCheckpointStructure(checkpoint, { allowOversized: true });
  if (!validation.ok) return null;
  if (checkpoint.length <= maxChars) return checkpoint;
  const contents = EASY_COMPACTION_CHECKPOINT_HEADINGS.map(
    (heading) => validation.sections[heading]?.trim() || "- None captured.",
  );
  const headingChars = EASY_COMPACTION_CHECKPOINT_HEADINGS.reduce(
    (sum, heading) => sum + heading.length,
    0,
  );
  const separatorChars = EASY_COMPACTION_CHECKPOINT_HEADINGS.length * 2 - 1;
  let remaining = maxChars - headingChars - separatorChars;
  if (remaining < EASY_COMPACTION_CHECKPOINT_HEADINGS.length * 8) return null;

  const budgets = new Array<number>(contents.length).fill(0);
  let open = contents.map((_content, index) => index);
  while (open.length > 0 && remaining > 0) {
    const share = Math.max(1, Math.floor(remaining / open.length));
    const nextOpen: number[] = [];
    for (const index of open) {
      const needed = Math.max(0, (contents[index]?.length ?? 0) - (budgets[index] ?? 0));
      const allocation = Math.min(share, needed);
      budgets[index] = (budgets[index] ?? 0) + allocation;
      remaining -= allocation;
      if (allocation < needed) nextOpen.push(index);
    }
    if (nextOpen.length === open.length && share <= 0) break;
    open = nextOpen;
  }
  const capped = EASY_COMPACTION_CHECKPOINT_HEADINGS.map((heading, index) => {
    const budget = budgets[index] ?? 0;
    const content = truncateCheckpointSection(contents[index] ?? "", budget);
    return `${heading}\n${content}`;
  }).join("\n");
  return validateCheckpointStructure(capped).ok ? capped : null;
}

function assembleFinalCheckpoint(params: {
  checkpoint: string;
  deterministicSections: readonly DeterministicCheckpointSection[];
}): { checkpoint: string; partial: boolean } | null {
  const renderSuffix = (items: readonly DeterministicCheckpointSection[]): string => {
    const body = items
      .map((section) => section.content.trim())
      .filter(Boolean)
      .join("\n\n");
    return body ? `\n\n${body}` : "";
  };
  const sections = params.deterministicSections
    .filter((section) => section.content.trim())
    .toSorted(
      (left, right) =>
        DETERMINISTIC_SECTION_PRIORITY[left.kind] - DETERMINISTIC_SECTION_PRIORITY[right.kind],
    );
  let selected = [...sections];
  let suffix = renderSuffix(selected);
  const minimumCheckpointBudget = 1_000;
  let partial = false;
  while (
    suffix.length > MAX_COMPACTION_SUMMARY_CHARS - minimumCheckpointBudget &&
    selected.length > 1
  ) {
    selected.shift();
    partial = true;
    suffix = renderSuffix(selected);
  }
  if (suffix.length > MAX_COMPACTION_SUMMARY_CHARS - minimumCheckpointBudget) return null;
  const checkpointBudget = MAX_COMPACTION_SUMMARY_CHARS - suffix.length;
  const cappedCheckpoint = capCanonicalCheckpoint(params.checkpoint, checkpointBudget);
  if (!cappedCheckpoint) return null;
  if (!validateCheckpointStructure(cappedCheckpoint).safeToDiscard) return null;
  if (cappedCheckpoint !== params.checkpoint) partial = true;
  const finalCheckpoint = appendSummarySection(cappedCheckpoint, suffix);
  return finalCheckpoint.length <= MAX_COMPACTION_SUMMARY_CHARS
    ? { checkpoint: finalCheckpoint, partial }
    : null;
}

function sanitizeExtractedIdentifier(value: string): string {
  return value
    .trim()
    .replace(/^[("'`[{<]+/, "")
    .replace(/[)\]"'`,;:.!?<>]+$/, "");
}

function isPureHexIdentifier(value: string): boolean {
  return /^[A-Fa-f0-9]{8,}$/.test(value);
}

function normalizeOpaqueIdentifier(value: string): string {
  return isPureHexIdentifier(value) ? value.toUpperCase() : value;
}

function summaryIncludesIdentifier(summary: string, identifier: string): boolean {
  if (isPureHexIdentifier(identifier)) {
    return summary.toUpperCase().includes(identifier.toUpperCase());
  }
  return summary.includes(identifier);
}

function extractOpaqueIdentifiers(text: string): string[] {
  const matches =
    text.match(
      /([A-Fa-f0-9]{8,}|https?:\/\/\S+|\/[\w.-]{2,}(?:\/[\w.-]+)+|[A-Za-z]:\\[\w\\.-]+|[A-Za-z0-9._-]+\.[A-Za-z0-9._/-]+:\d{1,5}|\b\d{6,}\b)/g,
    ) ?? [];
  return Array.from(
    new Set(
      matches
        .map((value) => sanitizeExtractedIdentifier(value))
        .map((value) => normalizeOpaqueIdentifier(value))
        .filter((value) => value.length >= 4),
    ),
  ).slice(0, MAX_EXTRACTED_IDENTIFIERS);
}

function extractLatestUserAsk(messages: AgentMessage[]): string | null {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const message = messages[i];
    if (message.role !== "user") {
      continue;
    }
    const text = extractMessageText(message);
    if (text) {
      return text;
    }
  }
  return null;
}

function tokenizeAskOverlapText(text: string): string[] {
  const normalized = text.toLocaleLowerCase().normalize("NFKC").trim();
  if (!normalized) {
    return [];
  }
  const keywords = extractKeywords(normalized);
  if (keywords.length > 0) {
    return keywords;
  }
  return normalized
    .split(/[^\p{L}\p{N}]+/u)
    .map((token) => token.trim())
    .filter((token) => token.length > 0);
}

function hasAskOverlap(summary: string, latestAsk: string | null): boolean {
  if (!latestAsk) {
    return true;
  }
  const askTokens = Array.from(new Set(tokenizeAskOverlapText(latestAsk))).slice(
    0,
    MAX_ASK_OVERLAP_TOKENS,
  );
  if (askTokens.length === 0) {
    return true;
  }
  const meaningfulAskTokens = askTokens.filter((token) => {
    if (token.length <= 1) {
      return false;
    }
    if (isQueryStopWordToken(token)) {
      return false;
    }
    return true;
  });
  const tokensToCheck = meaningfulAskTokens.length > 0 ? meaningfulAskTokens : askTokens;
  if (tokensToCheck.length === 0) {
    return true;
  }
  const summaryTokens = new Set(tokenizeAskOverlapText(summary));
  let overlapCount = 0;
  for (const token of tokensToCheck) {
    if (summaryTokens.has(token)) {
      overlapCount += 1;
    }
  }
  const requiredMatches = tokensToCheck.length >= MIN_ASK_OVERLAP_TOKENS_FOR_DOUBLE_MATCH ? 2 : 1;
  return overlapCount >= requiredMatches;
}

function auditSummaryQuality(params: {
  summary: string;
  identifiers: string[];
  latestAsk: string | null;
  identifierPolicy?: CompactionSummarizationInstructions["identifierPolicy"];
}): { ok: boolean; reasons: string[] } {
  const reasons: string[] = [];
  const lines = new Set(normalizedSummaryLines(params.summary));
  for (const section of REQUIRED_SUMMARY_SECTIONS) {
    if (!lines.has(section)) {
      reasons.push(`missing_section:${section}`);
    }
  }
  const enforceIdentifiers = (params.identifierPolicy ?? "strict") === "strict";
  if (enforceIdentifiers) {
    const missingIdentifiers = params.identifiers.filter(
      (id) => !summaryIncludesIdentifier(params.summary, id),
    );
    if (missingIdentifiers.length > 0) {
      reasons.push(`missing_identifiers:${missingIdentifiers.slice(0, 3).join(",")}`);
    }
  }
  if (!hasAskOverlap(params.summary, params.latestAsk)) {
    reasons.push("latest_user_ask_not_reflected");
  }
  return { ok: reasons.length === 0, reasons };
}

/**
 * Read and format critical workspace context for compaction summary.
 * Extracts "Session Startup" and "Red Lines" from AGENTS.md.
 * Falls back to legacy names "Every Session" and "Safety".
 * Limited to 2000 chars to avoid bloating the summary.
 */
async function readWorkspaceContextForSummary(): Promise<string> {
  const MAX_SUMMARY_CONTEXT_CHARS = 2000;
  const workspaceDir = process.cwd();
  const agentsPath = path.join(workspaceDir, "AGENTS.md");

  try {
    const opened = await openBoundaryFile({
      absolutePath: agentsPath,
      rootPath: workspaceDir,
      boundaryLabel: "workspace root",
    });
    if (!opened.ok) {
      return "";
    }

    const content = (() => {
      try {
        return fs.readFileSync(opened.fd, "utf-8");
      } finally {
        fs.closeSync(opened.fd);
      }
    })();
    // Accept legacy section names ("Every Session", "Safety") as fallback
    // for backward compatibility with older AGENTS.md templates.
    let sections = extractSections(content, ["Session Startup", "Red Lines"]);
    if (sections.length === 0) {
      sections = extractSections(content, ["Every Session", "Safety"]);
    }

    if (sections.length === 0) {
      return "";
    }

    const combined = sanitizeDeterministicSuffixPayload(sections.join("\n\n"));
    const safeContent =
      combined.length > MAX_SUMMARY_CONTEXT_CHARS
        ? combined.slice(0, MAX_SUMMARY_CONTEXT_CHARS) + "\n...[truncated]..."
        : combined;

    return `\n\n<workspace-critical-rules>\n${safeContent}\n</workspace-critical-rules>`;
  } catch {
    return "";
  }
}

export default function compactionSafeguardExtension(api: ExtensionAPI): void {
  api.on("session_before_compact", async (event, ctx) => {
    const { customInstructions: eventInstructions, signal } = event;
    const runtime = getCompactionSafeguardRuntime(ctx.sessionManager);
    let preparation = event.preparation;
    if (runtime?.forcedFirstKeptEntryId) {
      const adjusted = applyForcedCompactionTurnCut({
        preparation,
        branchEntries: event.branchEntries,
        firstKeptEntryId: runtime.forcedFirstKeptEntryId,
      });
      if (!adjusted.ok) {
        log.warn(
          `[compaction-safeguard] refusing non-atomic forced cut ` +
            `operationId=${runtime.activeOperationId ?? "unknown"} reason=${adjusted.reason}`,
        );
        return { cancel: true };
      }
      preparation = adjusted.preparation;
    }
    const hasRealSummarizable = preparation.messagesToSummarize.some((message, index, messages) =>
      isRealConversationMessage(message, messages, index),
    );
    const hasRealTurnPrefix = preparation.turnPrefixMessages.some((message, index, messages) =>
      isRealConversationMessage(message, messages, index),
    );
    if (!hasRealSummarizable && !hasRealTurnPrefix) {
      // When there are no summarizable messages AND no real turn-prefix content,
      // cancelling compaction leaves context unchanged but the SDK re-triggers
      // _checkCompaction after every assistant response — creating a cancel loop
      // that blocks cron lanes (#41981).
      //
      // Strategy: always return a minimal compaction result so the SDK writes a
      // boundary entry. The SDK's prepareCompaction() returns undefined when the
      // last entry is a compaction, which blocks immediate re-triggering within
      // the same turn. After a new assistant message arrives, if the SDK triggers
      // compaction again with an empty preparation, we write another boundary —
      // this is bounded to at most one boundary per LLM round-trip, not a tight
      // loop.
      log.info(
        "Compaction safeguard: no real conversation messages to summarize; writing compaction boundary to suppress re-trigger loop.",
      );
      const fallbackSummary = buildStructuredFallbackSummary(preparation.previousSummary);
      return {
        compaction: {
          summary: fallbackSummary,
          firstKeptEntryId: preparation.firstKeptEntryId,
          tokensBefore: preparation.tokensBefore,
        },
      };
    }
    const { readFiles, modifiedFiles } = computeFileLists(preparation.fileOps);
    const fileOpsSummary = formatFileOperations(readFiles, modifiedFiles);
    const toolFailures = collectToolFailures([
      ...preparation.messagesToSummarize,
      ...preparation.turnPrefixMessages,
    ]);
    const toolFailureSection = formatToolFailuresSection(toolFailures);

    // Model resolution: ctx.model is undefined in compact.ts workflow (extensionRunner.initialize() is never called).
    // Fall back to runtime.model which is explicitly passed when building extension paths.
    const customInstructions = resolveCompactionInstructions(
      eventInstructions,
      runtime?.customInstructions,
    );
    const summarizationInstructions = {
      identifierPolicy: runtime?.identifierPolicy,
      identifierInstructions: runtime?.identifierInstructions,
    };
    const identifierPolicy = runtime?.identifierPolicy ?? "strict";
    const model = ctx.model ?? runtime?.model;
    if (!model) {
      // Log warning once per session when both models are missing (diagnostic for future issues).
      // Use a WeakSet to track which session managers have already logged the warning.
      if (!ctx.model && !runtime?.model && !missedModelWarningSessions.has(ctx.sessionManager)) {
        missedModelWarningSessions.add(ctx.sessionManager);
        log.warn(
          "[compaction-safeguard] Both ctx.model and runtime.model are undefined. " +
            "Compaction summarization will not run. This indicates extensionRunner.initialize() " +
            "was not called and model was not passed through runtime registry.",
        );
      }
      return { cancel: true };
    }

    const auth = await ctx.modelRegistry.getApiKeyAndHeaders(model);
    const apiKey = auth.ok ? auth.apiKey : undefined;
    if (!apiKey) {
      log.warn(
        "Compaction safeguard: no API key available; cancelling compaction to preserve history.",
      );
      return { cancel: true };
    }

    try {
      const modelContextWindow = resolveContextWindowTokens(model);
      const contextWindowTokens = runtime?.contextWindowTokens ?? modelContextWindow;
      const turnPrefixMessages = preparation.turnPrefixMessages ?? [];
      let messagesToSummarize = preparation.messagesToSummarize;
      const compactorOutputAllowances = {
        checkpointOutputAllowanceTokens: runtime?.checkpointOutputAllowanceTokens,
        reportOutputAllowanceTokens: runtime?.reportOutputAllowanceTokens,
      };
      const reserveTokens = Math.max(1, Math.floor(preparation.settings.reserveTokens));
      const allMessages = [...messagesToSummarize, ...turnPrefixMessages];
      const adaptiveRatio = computeAdaptiveChunkRatio(allMessages, contextWindowTokens);
      const maxChunkTokens = Math.max(
        1,
        Math.floor(contextWindowTokens * adaptiveRatio) - SUMMARIZATION_OVERHEAD_TOKENS,
      );

      if (runtime?.safeguardEnabled === false) {
        let summary = messagesToSummarize.length
          ? await compactionSafeguardDeps.summarizeInStages({
              messages: messagesToSummarize,
              model,
              apiKey,
              signal,
              ...compactorOutputAllowances,
              reserveTokens,
              maxChunkTokens,
              contextWindow: contextWindowTokens,
              customInstructions,
              previousSummary: preparation.previousSummary,
            })
          : (preparation.previousSummary ?? "");
        if (preparation.isSplitTurn && turnPrefixMessages.length > 0) {
          const prefixSummary = await compactionSafeguardDeps.summarizeInStages({
            messages: turnPrefixMessages,
            model,
            apiKey,
            signal,
            ...compactorOutputAllowances,
            reserveTokens,
            maxChunkTokens,
            contextWindow: contextWindowTokens,
            customInstructions: composeSplitTurnInstructions(
              TURN_PREFIX_INSTRUCTIONS,
              customInstructions,
            ),
          });
          const splitTurnSection =
            `**Turn Context (split turn):**\n\n` +
            sanitizeDeterministicSuffixPayload(prefixSummary);
          summary = summary.trim() ? `${summary}\n\n---\n\n${splitTurnSection}` : splitTurnSection;
        }
        return {
          compaction: {
            summary,
            firstKeptEntryId: preparation.firstKeptEntryId,
            tokensBefore: preparation.tokensBefore,
            details: { readFiles, modifiedFiles },
          },
        };
      }

      const operationId = runtime?.activeOperationId;
      if (!operationId) {
        log.warn("Compaction safeguard: missing active operation id; retaining history.");
        return { cancel: true };
      }
      setCompactionReportHandoff(ctx.sessionManager, null);
      const originalMessages = [
        ...preparation.messagesToSummarize,
        ...preparation.turnPrefixMessages,
      ];
      const latestUserAsk = extractLatestUserAsk(originalMessages);
      const identifierSeedText = originalMessages
        .slice(-10)
        .map((message) => extractMessageText(message))
        .filter(Boolean)
        .join("\n");
      const identifiers = extractOpaqueIdentifiers(identifierSeedText);
      const markedSource = buildMarkedCompactionSource({
        preparation,
        branchEntries: event.branchEntries,
        operationId,
      });
      if (!markedSource.ok) {
        log.warn(
          `Compaction safeguard: marker preparation failed; retaining history ` +
            `operationId=${operationId} reason=${markedSource.reason}.`,
        );
        return { cancel: true };
      }
      preparation = markedSource.source.preparation;
      messagesToSummarize = preparation.messagesToSummarize;
      const managedTurnPrefixMessages = preparation.turnPrefixMessages;
      const operationCoveredRange = markedSource.source.coveredRange;
      const orderedEntryIds = markedSource.source.orderedEntryIds;
      const managedAdaptiveRatio = computeAdaptiveChunkRatio(
        [...messagesToSummarize, ...managedTurnPrefixMessages],
        contextWindowTokens,
      );
      const managedMaxChunkTokens = Math.max(
        1,
        Math.floor(contextWindowTokens * managedAdaptiveRatio) - SUMMARIZATION_OVERHEAD_TOKENS,
      );
      const maxHistoryShare = runtime?.maxHistoryShare ?? 0.5;
      const tokensBefore =
        typeof preparation.tokensBefore === "number" && Number.isFinite(preparation.tokensBefore)
          ? preparation.tokensBefore
          : undefined;
      let droppedMessages: AgentMessage[] = [];
      if (tokensBefore !== undefined) {
        const rawSummarizableTokens = estimateMessagesTokens(originalMessages); // secret-scan-ok: token estimate
        const newContentTokens = Math.max(0, Math.floor(tokensBefore - rawSummarizableTokens));
        const maxHistoryTokens = Math.floor(contextWindowTokens * maxHistoryShare * SAFETY_MARGIN);
        if (newContentTokens > maxHistoryTokens) {
          const pruned = pruneHistoryForContextShare({
            messages: messagesToSummarize,
            maxContextTokens: contextWindowTokens,
            maxHistoryShare,
            parts: 2,
            repairToolPairing: false,
          });
          if (pruned.droppedChunks > 0) {
            const newContentRatio = (newContentTokens / contextWindowTokens) * 100;
            log.warn(
              `Compaction safeguard: new content uses ${newContentRatio.toFixed(1)}% of context; ` +
                `staging ${pruned.droppedChunks} older chunk(s) (${pruned.droppedMessages} messages).`,
            );
            droppedMessages = pruned.droppedMessagesList;
            messagesToSummarize = pruned.messages;
          }
        }
      }

      const recentTurnsPreserve = resolveRecentTurnsPreserve(runtime?.recentTurnsPreserve);
      const {
        summarizableMessages: summaryTargetMessages,
        preservedMessages: preservedRecentMarkedMessages,
      } = splitPreservedRecentTurns({
        messages: messagesToSummarize,
        recentTurnsPreserve,
        repairToolPairing: false,
      });
      messagesToSummarize = summaryTargetMessages;
      const preservedRecentMessages = preservedRecentMarkedMessages.flatMap((message) => {
        const original = markedSource.source.originalMessageByMarkedMessage.get(message);
        return original ? [original] : [];
      });
      const preservedTurnsSection = formatPreservedTurnsSection(preservedRecentMessages);
      const workspaceContext = await readWorkspaceContextForSummary();
      const qualityGuardEnabled = runtime?.qualityGuardEnabled ?? false;
      const qualityGuardMaxRetries = resolveQualityGuardMaxRetries(runtime?.qualityGuardMaxRetries);
      const totalAttempts = qualityGuardEnabled ? Math.max(2, qualityGuardMaxRetries + 1) : 2;
      const baseInstructionBlocks = buildV2CompactionInstructionBlocks(
        customInstructions,
        summarizationInstructions,
      );
      const reportInstructions = runtime?.reportInstructions
        ? sanitizeOperatorCompactionInstruction(runtime.reportInstructions)
        : undefined;
      const reportRetryBudget: CompactionReportRetryBudget = { remaining: 1 };
      let qualityFeedbackBlock: string | undefined;
      let completed:
        | {
            summary: string;
            report: string | null;
            reportStatus: "valid" | "reportless";
            quality: Exclude<CompactionQuality, "unsafe_to_discard">;
          }
        | undefined;

      for (let attempt = 0; attempt < totalAttempts; attempt += 1) {
        const instructionBlocks = qualityFeedbackBlock
          ? [...baseInstructionBlocks, qualityFeedbackBlock]
          : baseInstructionBlocks;
        try {
          let previousSummary = preparation.previousSummary;
          let historyCheckpoint = "";
          let splitTurnSection = "";
          const reportFragments: CompactionReportFragment[] = [];
          let reportStatus: "valid" | "reportless" = "valid";
          const collectArtifacts = (artifacts: {
            reportFragments: CompactionReportFragment[];
            reportStatus: "valid" | "reportless";
          }) => {
            reportFragments.push(...artifacts.reportFragments);
            if (artifacts.reportStatus === "reportless") reportStatus = "reportless";
          };

          if (droppedMessages.length > 0) {
            const droppedChunkRatio = computeAdaptiveChunkRatio(
              droppedMessages,
              contextWindowTokens,
            );
            const droppedArtifacts = await compactionSafeguardDeps.summarizeInStagesV2({
              messages: droppedMessages,
              model,
              apiKey,
              headers: auth.ok ? auth.headers : undefined,
              signal,
              ...compactorOutputAllowances,
              reserveTokens,
              maxChunkTokens: Math.max(
                1,
                Math.floor(contextWindowTokens * droppedChunkRatio) - SUMMARIZATION_OVERHEAD_TOKENS,
              ),
              contextWindow: contextWindowTokens,
              previousSummary,
              instructionBlocks,
              reportInstructions,
              expectedNonce: operationId,
              reportRetryBudget,
            });
            previousSummary = droppedArtifacts.checkpoint;
            collectArtifacts(droppedArtifacts);
          }

          if (messagesToSummarize.length > 0) {
            const historyArtifacts = await compactionSafeguardDeps.summarizeInStagesV2({
              messages: messagesToSummarize,
              model,
              apiKey,
              headers: auth.ok ? auth.headers : undefined,
              signal,
              ...compactorOutputAllowances,
              reserveTokens,
              maxChunkTokens: managedMaxChunkTokens, // secret-scan-ok: token budget
              contextWindow: contextWindowTokens,
              previousSummary,
              instructionBlocks,
              reportInstructions,
              expectedNonce: operationId,
              reportRetryBudget,
            });
            historyCheckpoint = historyArtifacts.checkpoint;
            collectArtifacts(historyArtifacts);
          } else {
            historyCheckpoint = buildStructuredFallbackSummary(
              previousSummary,
              summarizationInstructions,
            );
          }

          if (preservedRecentMarkedMessages.length > 0) {
            const preservedReportArtifacts =
              await compactionSafeguardDeps.generateCompactionReportV2({
                messages: preservedRecentMarkedMessages,
                checkpoint: historyCheckpoint,
                model,
                apiKey,
                headers: auth.ok ? auth.headers : undefined,
                signal,
                reportOutputAllowanceTokens: runtime?.reportOutputAllowanceTokens, // secret-scan-ok: token budget
                maxChunkTokens: managedMaxChunkTokens, // secret-scan-ok: token budget
                continuityHints:
                  "These messages are preserved as deterministic excerpts outside the checkpoint.",
                instructionBlocks,
                reportInstructions,
                expectedNonce: operationId,
                reportRetryBudget,
              });
            collectArtifacts(preservedReportArtifacts);
          }

          if (preparation.isSplitTurn && managedTurnPrefixMessages.length > 0) {
            const prefixArtifacts = await compactionSafeguardDeps.summarizeInStagesV2({
              messages: managedTurnPrefixMessages,
              model,
              apiKey,
              headers: auth.ok ? auth.headers : undefined,
              signal,
              ...compactorOutputAllowances,
              reserveTokens,
              maxChunkTokens: managedMaxChunkTokens, // secret-scan-ok: token budget
              contextWindow: contextWindowTokens,
              instructionBlocks,
              reportInstructions,
              variant: "split_turn",
              expectedNonce: operationId,
              reportRetryBudget,
            });
            collectArtifacts(prefixArtifacts);
            const cappedPrefix = capCompactionSummary(prefixArtifacts.checkpoint, 2_000);
            const nestedPrefix = sanitizeDeterministicSuffixPayload(cappedPrefix);
            splitTurnSection = `\n\n**Turn Context (split turn):**\n\n${nestedPrefix}`;
          }

          const finalAssembly = assembleFinalCheckpoint({
            checkpoint: historyCheckpoint,
            deterministicSections: [
              { kind: "split_turn", content: splitTurnSection },
              { kind: "recent_turns", content: preservedTurnsSection },
              { kind: "file_operations", content: fileOpsSummary },
              { kind: "tool_failures", content: toolFailureSection },
              { kind: "latest_ask", content: formatLatestPendingAskSection(latestUserAsk) },
              { kind: "workspace_rules", content: workspaceContext },
            ],
          });
          const structural =
            finalAssembly && finalAssembly.checkpoint.length <= MAX_COMPACTION_SUMMARY_CHARS
              ? { ok: true, reasons: [] as string[] }
              : { ok: false, reasons: ["final_checkpoint_assembly_failed"] };
          const guardedQuality =
            finalAssembly && qualityGuardEnabled
              ? auditSummaryQuality({
                  summary: finalAssembly.checkpoint,
                  identifiers,
                  latestAsk: latestUserAsk,
                  identifierPolicy,
                })
              : { ok: true, reasons: [] as string[] };
          const qualityReasons = [
            ...(structural.ok ? [] : structural.reasons),
            ...(guardedQuality.ok ? [] : guardedQuality.reasons),
          ];
          if (!finalAssembly || qualityReasons.length > 0) {
            throw new CompactionCheckpointInvalidError(qualityReasons);
          }

          const assembledReport =
            reportStatus === "valid"
              ? assembleCompactionReportFragments({
                  fragments: reportFragments,
                  orderedEntryIds,
                  operationCoveredRange,
                })
              : { ok: false as const, reason: "group_reportless" };
          const hasValidReport = assembledReport.ok;
          if (!hasValidReport) {
            log.warn(
              `[compaction-report] assembly rejected reason=${assembledReport.reason} ` +
                `fragments=${reportFragments.length} sourceEntries=${orderedEntryIds.length}.`,
            );
          }
          completed = {
            summary: finalAssembly.checkpoint,
            report: hasValidReport ? assembledReport.report : null,
            reportStatus: hasValidReport ? "valid" : "reportless",
            quality:
              finalAssembly.partial || !hasValidReport || assembledReport.omitted
                ? "partial"
                : "complete",
          };
          break;
        } catch (attemptError) {
          if (!(attemptError instanceof CompactionCheckpointInvalidError)) throw attemptError;
          if (attempt >= totalAttempts - 1) throw attemptError;
          const reasons = attemptError.reasons.join(", ");
          const sanitizedReasons = sanitizeOperatorCompactionInstruction(reasons);
          qualityFeedbackBlock =
            `Quality regeneration requirement: regenerate both artefacts and correct these ` +
            `checkpoint defects without replacing the canonical contract: ${sanitizedReasons}`;
        }
      }

      if (!completed) {
        throw new CompactionCheckpointInvalidError(["quality_retry_exhausted"]);
      }
      setCompactionReportHandoff(ctx.sessionManager, {
        operationId,
        coveredRange: operationCoveredRange,
        report: completed.report,
        reportStatus: completed.reportStatus,
        quality: completed.quality,
      });
      return {
        compaction: {
          summary: completed.summary,
          firstKeptEntryId: preparation.firstKeptEntryId,
          tokensBefore: preparation.tokensBefore,
          details: {
            readFiles,
            modifiedFiles,
            operationId,
            coveredRange: operationCoveredRange,
          },
        },
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (error instanceof CompactionCheckpointInvalidError) {
        log.warn(
          `Compaction outcome=${error.outcome} reportStatus=reportless; ` +
            `cancelling compaction to preserve history: ${message}`,
        );
      } else if (error instanceof Error && error.name === "AbortError") {
        log.warn(`Compaction cancelled; preserving history: ${message}`);
      } else {
        log.warn(
          `Compaction outcome=compaction_failed; cancelling to preserve history: ${message}`,
        );
      }
      return { cancel: true };
    }
  });
}

export const __testing = {
  setSummarizeInStagesForTest(next?: typeof summarizeInStages) {
    compactionSafeguardDeps.summarizeInStages = next ?? summarizeInStages;
  },
  setSummarizeInStagesV2ForTest(next?: typeof summarizeInStagesV2) {
    compactionSafeguardDeps.summarizeInStagesV2 = next ?? summarizeInStagesV2;
  },
  setGenerateCompactionReportV2ForTest(next?: typeof generateCompactionReportV2) {
    compactionSafeguardDeps.generateCompactionReportV2 = next ?? generateCompactionReportV2;
  },
  buildMarkedCompactionSource,
  buildV2CompactionInstructionBlocks,
  assembleFinalCheckpoint,
  collectToolFailures,
  formatToolFailuresSection,
  splitPreservedRecentTurns,
  formatPreservedTurnsSection,
  formatLatestPendingAskSection,
  sanitizeDeterministicSuffixPayload,
  buildCompactionStructureInstructions,
  buildStructuredFallbackSummary,
  appendSummarySection,
  resolveRecentTurnsPreserve,
  resolveQualityGuardMaxRetries,
  extractOpaqueIdentifiers,
  auditSummaryQuality,
  capCompactionSummary,
  capCompactionSummaryPreservingSuffix,
  formatFileOperations,
  computeAdaptiveChunkRatio,
  isOversizedForSummary,
  readWorkspaceContextForSummary,
  hasMeaningfulConversationContent,
  isRealConversationMessage,
  BASE_CHUNK_RATIO,
  MIN_CHUNK_RATIO,
  SAFETY_MARGIN,
  MAX_COMPACTION_SUMMARY_CHARS,
  MAX_FILE_OPS_SECTION_CHARS,
  MAX_FILE_OPS_LIST_CHARS,
  SUMMARY_TRUNCATED_MARKER,
} as const;
