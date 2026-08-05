import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { ProviderHeaders } from "@earendil-works/pi-ai";
import { convertToLlm, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
  estimateTokens,
  serializeConversation,
  SUMMARIZATION_SYSTEM_PROMPT,
} from "@earendil-works/pi-coding-agent/core/compaction";
import type { AgentCompactionIdentifierPolicy } from "../config/types.agent-defaults.js";
import { curatedTokenizerFamily } from "../catalog/curated-models.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { charsPerTokenForFamily } from "../sessions/tokenizer-calibration.js";
import {
  EASY_COMPACTION_CHECKPOINT_TARGET_TOKENS,
  EASY_COMPACTION_HISTORY_TARGET_TOKENS,
  PROVISIONAL_EASY_ENTRY_MARKER_PATTERN,
  decodeEasyCompactionResponse,
  extractCompactionReportCitations,
  parseProvisionalCompactionEntryMarkers,
  renderCanonicalCompactionSystemInstruction,
  renderEasyCompactionRequestEnvelope,
  renderProvisionalCompactionEntryMarker,
  salvageCompactionReport,
  sanitizeCheckpointLocatorMetadata,
  validateCheckpointStructure,
  validateCompactionReport,
  type CompactionCoveredRange,
  type EasyCompactionPromptVariant,
} from "./compaction-prompt.js";
import {
  SummaryRequestOverflowError,
  buildEasyCompactorRequest,
  runEasyCompactorCall,
} from "./compactor-call.js";
import { DEFAULT_CONTEXT_TOKENS } from "./defaults.js";
import { repairToolUseResultPairing, stripToolResultDetails } from "./session-transcript-repair.js";

const log = createSubsystemLogger("compaction");
const compactionDeps = {
  runEasyCompactorCall,
};

export function warnIfCompactionArtifactExceedsSoftTarget(params: {
  artifact: "checkpoint" | "history";
  text: string;
  targetTokens: number;
}): boolean {
  const defaultTargetTokens =
    params.artifact === "checkpoint"
      ? EASY_COMPACTION_CHECKPOINT_TARGET_TOKENS
      : EASY_COMPACTION_HISTORY_TARGET_TOKENS;
  const targetTokens =
    Number.isFinite(params.targetTokens) && params.targetTokens > 0
      ? Math.floor(params.targetTokens)
      : defaultTargetTokens;
  const estimatedTokens = Math.ceil(params.text.length / 4); // secret-scan-ok -- token estimate
  if (estimatedTokens <= targetTokens) return false;
  log.warn(
    `[compaction-soft-target] artifact=${params.artifact} actualChars=${params.text.length} ` +
      `estimatedTokens=${estimatedTokens} targetTokens=${targetTokens} ` +
      `action=preserved.`,
  );
  return true;
}

export const BASE_CHUNK_RATIO = 0.4;
export const MIN_CHUNK_RATIO = 0.15;
export const SAFETY_MARGIN = 1.2; // 20% buffer for estimateTokens() inaccuracy
const DEFAULT_SUMMARY_FALLBACK = "No prior history.";
const DEFAULT_PARTS = 2;
const MERGE_SUMMARIES_INSTRUCTIONS = [
  "Merge these partial summaries into a single cohesive summary.",
  "",
  "MUST PRESERVE:",
  "- Active tasks and their current status (in-progress, blocked, pending)",
  "- Batch operation progress (e.g., '5/17 items completed')",
  "- The last thing the user requested and what was being done about it",
  "- Decisions made and their rationale",
  "- TODOs, open questions, and constraints",
  "- Any commitments or follow-ups promised",
  "",
  "PRIORITIZE recent context over older history. The agent needs to know",
  "what it was doing, not just what was discussed.",
].join("\n");
const IDENTIFIER_PRESERVATION_INSTRUCTIONS =
  "Preserve all opaque identifiers exactly as written (no shortening or reconstruction), " +
  "including UUIDs, hashes, IDs, tokens, API keys, hostnames, IPs, ports, URLs, and file names.";
const V1_SUMMARY_TASK =
  "Summarize the conversation into a compact factual checkpoint for a continuing agent. " +
  "Do not answer the conversation or add facts that are not present.";
const SPLIT_TURN_STAGING_INSTRUCTIONS =
  "Platform split-prefix contract: every source fragment is from the discarded prefix of one split turn. Preserve the original request, early progress and context required to understand the retained suffix. Apply this contract to partial checkpoints and their final merge.";

export type CompactionSummarizationInstructions = {
  identifierPolicy?: AgentCompactionIdentifierPolicy;
  identifierInstructions?: string;
};

export type CompactionReportFragment = {
  report: string;
  coveredRange: CompactionCoveredRange;
  entryIds: string[];
  partial?: boolean;
};

export type EasyCompactionArtifacts = {
  checkpoint: string;
  reportFragments: CompactionReportFragment[];
  reportStatus: "valid" | "reportless";
};

export type CompactionQuality = "complete" | "partial" | "unsafe_to_discard";

export class CompactionCheckpointInvalidError extends Error {
  readonly reasons: string[];
  readonly outcome = "unsafe_to_discard" as const satisfies CompactionQuality;

  constructor(reasons: readonly string[]) {
    super(`Compactor checkpoint is invalid: ${reasons.join(", ")}`);
    this.name = "CompactionCheckpointInvalidError";
    this.reasons = [...reasons];
  }
}

export type CompactionReportRetryBudget = { remaining: number };

function resolveIdentifierPreservationInstructions(
  instructions?: CompactionSummarizationInstructions,
): string | undefined {
  const policy = instructions?.identifierPolicy ?? "strict";
  if (policy === "off") {
    return undefined;
  }
  if (policy === "custom") {
    const custom = instructions?.identifierInstructions?.trim();
    return custom && custom.length > 0 ? custom : IDENTIFIER_PRESERVATION_INSTRUCTIONS;
  }
  return IDENTIFIER_PRESERVATION_INSTRUCTIONS;
}

export function buildCompactionSummarizationInstructions(
  customInstructions?: string,
  instructions?: CompactionSummarizationInstructions,
): string | undefined {
  const custom = customInstructions?.trim();
  const identifierPreservation = resolveIdentifierPreservationInstructions(instructions);
  if (!identifierPreservation && !custom) {
    return undefined;
  }
  if (!custom) {
    return identifierPreservation;
  }
  if (!identifierPreservation) {
    return `Additional focus:\n${custom}`;
  }
  return `${identifierPreservation}\n\nAdditional focus:\n${custom}`;
}

/**
 * Characters per token for the model this compaction is running against.
 *
 * The compactor used to assume `chars / 4` with a 1.2 safety margin for every
 * model -- an effective 3.33 -- which measured 41% too conservative on
 * Anthropic's pre-4.7 tokenizer and 6% too optimistic on 4.7+. Over-estimating
 * buys an unnecessary chunk; under-estimating buys a rejected request that
 * falls through to the halving path. One constant cannot serve both.
 *
 * The ratio is resolved ONCE per operation and threaded, rather than read
 * ambiently at each estimate site: two sessions can compact concurrently
 * against different models, and a mid-operation change would size one chunk
 * against one tokenizer and the next against another.
 */
export function resolveCompactionCharsPerToken(model?: ExtensionContext["model"]): number {
  const provider = model?.provider;
  const id = model?.id;
  if (!provider || !id) {
    return charsPerTokenForFamily("");
  }
  return charsPerTokenForFamily(curatedTokenizerFamily(provider, id));
}

export function estimateMessagesTokens(messages: AgentMessage[], charsPerToken?: number): number {
  // SECURITY: toolResult.details can contain untrusted/verbose payloads; never include in LLM-facing compaction.
  const safe = stripToolResultDetails(messages);
  if (charsPerToken === undefined) {
    return safe.reduce((sum, message) => sum + estimateTokens(message), 0);
  }
  // Pi's estimateTokens bakes in its own ratio, so a calibrated run measures
  // the serialized text directly instead.
  return safe.reduce(
    (sum, message) => sum + estimateTextTokens(JSON.stringify(message), charsPerToken),
    0,
  );
}

function estimateTextTokens(text: string, charsPerToken?: number): number {
  if (charsPerToken !== undefined && charsPerToken > 0) {
    return Math.max(1, Math.ceil(text.length / charsPerToken));
  }
  return Math.max(1, Math.ceil((text.length / 4) * SAFETY_MARGIN));
}

export function buildV1CompactorRequest(params: {
  serializedConversation: string;
  previousSummary?: string;
  instructionBlocks?: readonly string[];
  charsPerToken?: number;
}) {
  const previousSummary = params.previousSummary?.trim();
  const beforeSource = "<conversation>\n";
  const afterSource = [
    "\n</conversation>",
    previousSummary ? `<previous-summary>\n${previousSummary}\n</previous-summary>` : "",
    `<task>\n${V1_SUMMARY_TASK}\n</task>`,
  ]
    .filter(Boolean)
    .join("\n\n");
  const userEnvelope = `${beforeSource}${params.serializedConversation}${afterSource}`;
  const fixedText = [
    SUMMARIZATION_SYSTEM_PROMPT,
    ...(params.instructionBlocks ?? []),
    beforeSource,
    afterSource,
  ].join("\n\n");
  return buildEasyCompactorRequest({
    systemInstruction: SUMMARIZATION_SYSTEM_PROMPT,
    instructionBlocks: params.instructionBlocks,
    userEnvelope,
    estimatedFixedInputTokens: estimateTextTokens(fixedText, params.charsPerToken), // secret-scan-ok -- token estimate
    estimatedSourceInputTokens: estimateTextTokens( // secret-scan-ok -- token estimate
      params.serializedConversation,
      params.charsPerToken,
    ),
  });
}

export function buildV2CompactorRequest(params: {
  serializedConversation: string;
  previousSummary?: string;
  continuityHints?: string;
  variant: EasyCompactionPromptVariant;
  instructionBlocks?: readonly string[];
  reportInstructions?: string;
  reportOnly?: boolean;
  charsPerToken?: number;
}) {
  const systemInstruction = renderCanonicalCompactionSystemInstruction({
    variant: params.variant,
    reportInstructions: params.reportInstructions,
    additionalInstructions: params.instructionBlocks,
  });
  const userEnvelope = renderEasyCompactionRequestEnvelope({
    previousSummary: params.previousSummary,
    serializedConversation: params.serializedConversation,
    continuityHints: params.continuityHints,
  });
  const fixedEnvelope = renderEasyCompactionRequestEnvelope({
    previousSummary: params.previousSummary,
    serializedConversation: "",
    continuityHints: params.continuityHints,
  });
  return buildEasyCompactorRequest({
    systemInstruction,
    userEnvelope,
    estimatedFixedInputTokens: /* secret-scan-ok: token estimate */ estimateTextTokens(
      [systemInstruction, fixedEnvelope].join("\n\n"),
      params.charsPerToken,
    ),
    estimatedSourceInputTokens: estimateTextTokens(params.serializedConversation, params.charsPerToken), // secret-scan-ok: token estimate
  });
}

function estimateCompactionMessageTokens(message: AgentMessage, charsPerToken?: number): number {
  return estimateMessagesTokens([message], charsPerToken);
}

function normalizeParts(parts: number, messageCount: number): number {
  if (!Number.isFinite(parts) || parts <= 1) {
    return 1;
  }
  return Math.min(Math.max(1, Math.floor(parts)), Math.max(1, messageCount));
}

export function splitMessagesByTokenShare(
  messages: AgentMessage[],
  parts = DEFAULT_PARTS,
): AgentMessage[][] {
  if (messages.length === 0) {
    return [];
  }
  const normalizedParts = normalizeParts(parts, messages.length);
  if (normalizedParts <= 1) {
    return [messages];
  }

  // A proportional split: every term is divided by the same ratio, so the
  // calibration cancels out and this stays on the uncalibrated estimate.
  const totalTokens = estimateMessagesTokens(messages);
  const targetTokens = totalTokens / normalizedParts;
  const chunks: AgentMessage[][] = [];
  let current: AgentMessage[] = [];
  let currentTokens = 0;

  for (const message of messages) {
    const messageTokens = estimateCompactionMessageTokens(message);
    if (
      chunks.length < normalizedParts - 1 &&
      current.length > 0 &&
      currentTokens + messageTokens > targetTokens
    ) {
      chunks.push(current);
      current = [];
      currentTokens = 0;
    }

    current.push(message);
    currentTokens += messageTokens;
  }

  if (current.length > 0) {
    chunks.push(current);
  }

  return chunks;
}

// Conservative chunk budget retained for the prompt, previous summary, and
// serialization wrappers. The carrier enforces its own exact output allowances
// and fixed estimation headroom before making the one-shot request.
export const SUMMARIZATION_OVERHEAD_TOKENS = 4096;

export function chunkMessagesByMaxTokens(
  messages: AgentMessage[],
  maxTokens: number,
  charsPerToken?: number,
): AgentMessage[][] {
  if (messages.length === 0) {
    return [];
  }

  // The blanket safety margin only applies to the uncalibrated estimate. A
  // calibrated ratio already carries its own conservatism (the seeds sit below
  // measurement on purpose), and compounding the two is what made the old
  // estimate 41% too conservative on the pre-4.7 tokenizer.
  const effectiveMax =
    charsPerToken !== undefined
      ? Math.max(1, Math.floor(maxTokens))
      : Math.max(1, Math.floor(maxTokens / SAFETY_MARGIN));

  const chunks: AgentMessage[][] = [];
  let currentChunk: AgentMessage[] = [];
  let currentTokens = 0;

  for (const message of messages) {
    const messageTokens = estimateCompactionMessageTokens(message, charsPerToken); // secret-scan-ok -- token estimate
    if (currentChunk.length > 0 && currentTokens + messageTokens > effectiveMax) {
      chunks.push(currentChunk);
      currentChunk = [];
      currentTokens = 0;
    }

    currentChunk.push(message);
    currentTokens += messageTokens;

    if (messageTokens > effectiveMax) {
      // Split oversized messages to avoid unbounded chunk growth.
      chunks.push(currentChunk);
      currentChunk = [];
      currentTokens = 0;
    }
  }

  if (currentChunk.length > 0) {
    chunks.push(currentChunk);
  }

  return chunks;
}

/**
 * Compute adaptive chunk ratio based on average message size.
 * When messages are large, we use smaller chunks to avoid exceeding model limits.
 */
export function computeAdaptiveChunkRatio(
  messages: AgentMessage[],
  contextWindow: number,
  charsPerToken?: number,
): number {
  if (messages.length === 0) {
    return BASE_CHUNK_RATIO;
  }

  const totalTokens = estimateMessagesTokens(messages, charsPerToken); // secret-scan-ok -- token estimate
  const avgTokens = totalTokens / messages.length;

  // Apply safety margin to account for estimation inaccuracy
  const safeAvgTokens = avgTokens * SAFETY_MARGIN;
  const avgRatio = safeAvgTokens / contextWindow;

  // If average message is > 10% of context, reduce chunk ratio
  if (avgRatio > 0.1) {
    const reduction = Math.min(avgRatio * 2, BASE_CHUNK_RATIO - MIN_CHUNK_RATIO);
    return Math.max(MIN_CHUNK_RATIO, BASE_CHUNK_RATIO - reduction);
  }

  return BASE_CHUNK_RATIO;
}

/**
 * Check if a single message is too large to summarize.
 * If single message > 50% of context, it can't be summarized safely.
 */
export function isOversizedForSummary(msg: AgentMessage, contextWindow: number): boolean {
  const tokens = estimateCompactionMessageTokens(msg) * SAFETY_MARGIN;
  return tokens > contextWindow * 0.5;
}

async function summarizeChunks(params: {
  messages: AgentMessage[];
  model: NonNullable<ExtensionContext["model"]>;
  apiKey: string;
  signal: AbortSignal;
  reserveTokens: number;
  maxChunkTokens: number;
  customInstructions?: string;
  summarizationInstructions?: CompactionSummarizationInstructions;
  previousSummary?: string;
  checkpointOutputAllowanceTokens?: number;
  reportOutputAllowanceTokens?: number;
}): Promise<string> {
  if (params.messages.length === 0) {
    return params.previousSummary ?? DEFAULT_SUMMARY_FALLBACK;
  }

  // SECURITY: never feed toolResult.details into summarization prompts.
  const safeMessages = stripToolResultDetails(params.messages);
  const chunks = chunkMessagesByMaxTokens(
    safeMessages,
    params.maxChunkTokens,
    resolveCompactionCharsPerToken(params.model),
  );
  let summary = params.previousSummary;
  const effectiveInstructions = buildCompactionSummarizationInstructions(
    params.customInstructions,
    params.summarizationInstructions,
  );
  for (const chunk of chunks) {
    const serializedConversation = serializeConversation(convertToLlm(chunk));
    summary = await summarizeSerializedConversation({
      serializedConversation,
      model: params.model,
      apiKey: params.apiKey,
      signal: params.signal,
      previousSummary: summary,
      instructionBlocks: effectiveInstructions ? [effectiveInstructions] : [],
      checkpointOutputAllowanceTokens: params.checkpointOutputAllowanceTokens,
      reportOutputAllowanceTokens: params.reportOutputAllowanceTokens,
    });
  }

  return summary ?? DEFAULT_SUMMARY_FALLBACK;
}

function splitSerializedConversation(source: string): [string, string] | undefined {
  if (source.length < 2) {
    return undefined;
  }
  const midpoint = Math.floor(source.length / 2);
  const newlineAfter = source.indexOf("\n", midpoint);
  const newlineBefore = source.lastIndexOf("\n", midpoint);
  const candidates = [newlineAfter, newlineBefore].filter(
    (index) => index > 0 && index < source.length - 1,
  );
  const cut = candidates.sort(
    (left, right) => Math.abs(left - midpoint) - Math.abs(right - midpoint),
  )[0];
  const splitAt = cut ?? midpoint;
  const first = source.slice(0, splitAt);
  const second = source.slice(splitAt);
  return first.length > 0 && second.length > 0 ? [first, second] : undefined;
}

async function summarizeSerializedConversation(params: {
  serializedConversation: string;
  model: NonNullable<ExtensionContext["model"]>;
  apiKey: string;
  signal: AbortSignal;
  previousSummary?: string;
  instructionBlocks: readonly string[];
  checkpointOutputAllowanceTokens?: number;
  reportOutputAllowanceTokens?: number;
}): Promise<string> {
  const request = buildV1CompactorRequest({
    charsPerToken: resolveCompactionCharsPerToken(params.model), // secret-scan-ok -- token estimate
    serializedConversation: params.serializedConversation,
    previousSummary: params.previousSummary,
    instructionBlocks: params.instructionBlocks,
  });
  try {
    const result = await compactionDeps.runEasyCompactorCall({
      request,
      model: params.model,
      apiKey: params.apiKey,
      signal: params.signal,
      contextWindowTokens: resolveContextWindowTokens(params.model),
      checkpointOutputAllowanceTokens: params.checkpointOutputAllowanceTokens,
      reportOutputAllowanceTokens: params.reportOutputAllowanceTokens,
    });
    if (result.summaryNotSmaller) {
      log.warn(
        `Compaction outcome summary_not_smaller: source=${request.estimatedSourceInputTokens} ` +
          `output=${result.outputTokens}.`,
      );
    }
    return result.text;
  } catch (error) {
    if (!(error instanceof SummaryRequestOverflowError)) {
      throw error;
    }
    const split = splitSerializedConversation(params.serializedConversation);
    if (!split) {
      throw error;
    }
    log.warn(
      `Compaction outcome summary_request_overflow (${error.phase}); reducing source chunk ` +
        `from ${request.estimatedSourceInputTokens} estimated tokens.`,
    );
    const firstSummary = await summarizeSerializedConversation({
      ...params,
      serializedConversation: split[0],
    });
    return await summarizeSerializedConversation({
      ...params,
      serializedConversation: split[1],
      previousSummary: firstSummary,
    });
  }
}

export function resolveSerializedCompactionCoveredRange(params: {
  serializedConversation: string;
  expectedNonce: string;
}): CompactionCoveredRange | null {
  const markers = parseProvisionalCompactionEntryMarkers(params.serializedConversation, {
    expectedNonce: params.expectedNonce,
  });
  const uniqueMarkers = markers.filter(
    (marker, index) =>
      markers.findIndex((candidate) => candidate.entryId === marker.entryId) === index,
  );
  const first = uniqueMarkers[0];
  const last = uniqueMarkers.at(-1);
  if (!first || !last) return null;
  const fromTs = Date.parse(first.timestamp);
  const toTs = Date.parse(last.timestamp);
  if (!Number.isSafeInteger(fromTs) || !Number.isSafeInteger(toTs) || fromTs > toTs) return null;
  return {
    firstEntryId: first.entryId,
    lastEntryId: last.entryId,
    ...(first.turnNo === undefined ? {} : { firstTurnNo: first.turnNo }),
    ...(last.turnNo === undefined ? {} : { lastTurnNo: last.turnNo }),
    fromTs,
    toTs,
  };
}

function renderPartialCompactionHistoryDiagnostic(params: {
  firstEntryId: string;
  lastEntryId: string;
}): string {
  return (
    "- Semantic history is incomplete for this source range because no validated summary " +
    "was available; inspect the cited transcript range for full detail. " +
    JSON.stringify({ fromEntryId: params.firstEntryId, toEntryId: params.lastEntryId })
  );
}

function buildPartialCompactionReportFragment(params: {
  candidateReports: readonly string[];
  serializedConversation: string;
  sourceRange: CompactionCoveredRange;
  sourceEntryIds: string[];
  expectedNonce: string;
}): CompactionReportFragment {
  const candidates = params.candidateReports.map((report) =>
    salvageCompactionReport({
      report,
      serializedConversation: params.serializedConversation,
      expectedNonce: params.expectedNonce,
      coveredRange: params.sourceRange,
    }),
  );
  const best = candidates.toSorted(
    (left, right) =>
      right.validItemCount - left.validItemCount ||
      left.rejectedItemCount - right.rejectedItemCount,
  )[0];
  const diagnostic = renderPartialCompactionHistoryDiagnostic({
    firstEntryId: params.sourceRange.firstEntryId,
    lastEntryId: params.sourceRange.lastEntryId,
  });
  log.warn(
    `[compaction-report] partial history preserved validItems=${best?.validItemCount ?? 0} ` +
      `rejectedItems=${best?.rejectedItemCount ?? 0} sourceEntries=${params.sourceEntryIds.length} ` +
      `action=gap_marker_added.`,
  );
  return {
    report: [best?.report.trim(), diagnostic].filter(Boolean).join("\n"),
    coveredRange: params.sourceRange,
    entryIds: params.sourceEntryIds,
    partial: true,
  };
}

export function assembleCompactionReportFragments(params: {
  fragments: readonly CompactionReportFragment[];
  orderedEntryIds: readonly string[];
  operationCoveredRange: CompactionCoveredRange;
  historyTargetTokens?: number;
}):
  | {
      ok: true;
      report: string;
      omitted: boolean;
      coveredRange: CompactionCoveredRange;
    }
  | { ok: false; reason: string } {
  const orderedEntryIds = [...new Set(params.orderedEntryIds)];
  if (
    orderedEntryIds.length === 0 ||
    orderedEntryIds[0] !== params.operationCoveredRange.firstEntryId ||
    orderedEntryIds.at(-1) !== params.operationCoveredRange.lastEntryId
  ) {
    return { ok: false, reason: "operation_range_mismatch" };
  }
  const markerIndex = new Map(orderedEntryIds.map((entryId, index) => [entryId, index]));
  const covered = new Array<boolean>(orderedEntryIds.length).fill(false);
  const orderedFragments = params.fragments
    .map((fragment, sourceIndex) => ({
      fragment,
      sourceIndex,
      fromIndex: markerIndex.get(fragment.coveredRange.firstEntryId),
      toIndex: markerIndex.get(fragment.coveredRange.lastEntryId),
    }))
    .toSorted(
      (left, right) =>
        (left.fromIndex ?? Number.MAX_SAFE_INTEGER) -
          (right.fromIndex ?? Number.MAX_SAFE_INTEGER) || left.sourceIndex - right.sourceIndex,
    );
  for (const item of orderedFragments) {
    if (
      item.fromIndex === undefined ||
      item.toIndex === undefined ||
      item.fromIndex > item.toIndex
    ) {
      return { ok: false, reason: "fragment_range_invalid" };
    }
    const fragmentIndexes = item.fragment.entryIds.map((entryId) => markerIndex.get(entryId));
    if (
      fragmentIndexes.length === 0 ||
      fragmentIndexes[0] !== item.fromIndex ||
      fragmentIndexes.at(-1) !== item.toIndex ||
      fragmentIndexes.some(
        (index, position) =>
          index === undefined ||
          (position > 0 &&
            index !== (fragmentIndexes[position - 1] ?? Number.MAX_SAFE_INTEGER) + 1),
      )
    ) {
      return { ok: false, reason: "fragment_entry_ids_invalid" };
    }
    if (!item.fragment.report.trim()) return { ok: false, reason: "fragment_report_empty" };
    for (const index of fragmentIndexes) {
      if (index !== undefined) covered[index] = true;
    }
  }
  const missingRanges: Array<{ fromIndex: number; toIndex: number }> = [];
  for (let index = 0; index < covered.length; index += 1) {
    if (covered[index]) continue;
    const fromIndex = index;
    while (index + 1 < covered.length && !covered[index + 1]) index += 1;
    missingRanges.push({ fromIndex, toIndex: index });
  }
  const reportChunks = [
    ...orderedFragments.map((item) => ({
      fromIndex: item.fromIndex!,
      sourceIndex: item.sourceIndex,
      report: item.fragment.report.trim(),
    })),
    ...missingRanges.map((range, index) => ({
      fromIndex: range.fromIndex,
      sourceIndex: params.fragments.length + index,
      report: renderPartialCompactionHistoryDiagnostic({
        firstEntryId: orderedEntryIds[range.fromIndex]!,
        lastEntryId: orderedEntryIds[range.toIndex]!,
      }),
    })),
  ].toSorted(
    (left, right) => left.fromIndex - right.fromIndex || left.sourceIndex - right.sourceIndex,
  );
  const joined = reportChunks.map((item) => item.report).join("\n\n");
  warnIfCompactionArtifactExceedsSoftTarget({
    artifact: "history",
    text: joined,
    targetTokens: params.historyTargetTokens ?? EASY_COMPACTION_HISTORY_TARGET_TOKENS, // secret-scan-ok -- token target
  });
  return {
    ok: true,
    report: joined,
    omitted: missingRanges.length > 0 || params.fragments.some((fragment) => fragment.partial),
    coveredRange: params.operationCoveredRange,
  };
}

function mergeEasyCompactionArtifacts(
  older: EasyCompactionArtifacts,
  newer: EasyCompactionArtifacts,
): EasyCompactionArtifacts {
  const reportFragments = [...older.reportFragments, ...newer.reportFragments];
  return {
    checkpoint: newer.checkpoint,
    reportFragments,
    reportStatus:
      reportFragments.length > 0 ||
      (older.reportStatus === "valid" && newer.reportStatus === "valid")
        ? "valid"
        : "reportless",
  };
}

async function runV2CompactorRequest(params: {
  serializedConversation: string;
  model: NonNullable<ExtensionContext["model"]>;
  apiKey: string;
  headers?: ProviderHeaders;
  signal: AbortSignal;
  previousSummary?: string;
  continuityHints?: string;
  instructionBlocks: readonly string[];
  reportInstructions?: string;
  variant: EasyCompactionPromptVariant;
  checkpointOutputAllowanceTokens?: number;
  reportOutputAllowanceTokens?: number;
  reportOnly?: boolean;
}) {
  const request = buildV2CompactorRequest({
    charsPerToken: resolveCompactionCharsPerToken(params.model), // secret-scan-ok -- token estimate
    serializedConversation: params.serializedConversation,
    previousSummary: params.previousSummary,
    continuityHints: params.continuityHints,
    instructionBlocks: params.instructionBlocks,
    reportInstructions: params.reportInstructions,
    variant: params.variant,
    reportOnly: params.reportOnly,
  });
  const result = await compactionDeps.runEasyCompactorCall({
    request,
    model: params.model,
    apiKey: params.apiKey, // secret-scan-ok: runtime credential reference
    headers: params.headers,
    signal: params.signal,
    contextWindowTokens: resolveContextWindowTokens(params.model), // secret-scan-ok: token budget
    checkpointOutputAllowanceTokens: params.reportOnly ? 1 : params.checkpointOutputAllowanceTokens, // secret-scan-ok: token budget
    reportOutputAllowanceTokens: params.reportOutputAllowanceTokens, // secret-scan-ok: token budget
  });
  if (result.summaryNotSmaller) {
    log.warn(
      `Compaction outcome summary_not_smaller: source=${request.estimatedSourceInputTokens} ` +
        `output=${result.outputTokens}.`,
    );
  }
  return decodeEasyCompactionResponse(result.text);
}

function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === "AbortError";
}

type CompactionReportRetryResult =
  | { ok: true; fragment: CompactionReportFragment }
  | { ok: false; candidateReport?: string };

async function retryV2Report(params: {
  serializedConversation: string;
  sourceRange: CompactionCoveredRange;
  sourceEntryIds: string[];
  expectedNonce: string;
  checkpoint: string;
  model: NonNullable<ExtensionContext["model"]>;
  apiKey: string;
  headers?: ProviderHeaders;
  signal: AbortSignal;
  continuityHints?: string;
  instructionBlocks: readonly string[];
  reportInstructions?: string;
  variant: EasyCompactionPromptVariant;
  reportOutputAllowanceTokens?: number;
}): Promise<CompactionReportRetryResult> {
  try {
    const decoded = await runV2CompactorRequest({
      ...params,
      previousSummary: params.checkpoint,
      checkpointOutputAllowanceTokens: 1,
      reportOnly: true,
    });
    if (!decoded.report.ok) {
      log.warn(
        `[compaction-report] repair decode rejected reason=${decoded.report.reason} ` +
          `sourceEntries=${params.sourceEntryIds.length}.`,
      );
      return { ok: false };
    }
    const validated = validateCompactionReport({
      report: decoded.report.text,
      serializedConversation: params.serializedConversation,
      expectedNonce: params.expectedNonce,
      coveredRange: params.sourceRange,
    });
    if (!validated.ok) {
      log.warn(
        `[compaction-report] repair validation rejected reasons=${validated.reasons.join(",")} ` +
          `sourceEntries=${params.sourceEntryIds.length} citations=${validated.citations.length}.`,
      );
      return { ok: false, candidateReport: decoded.report.text };
    }
    return {
      ok: true,
      fragment: {
        report: validated.report,
        coveredRange: params.sourceRange,
        entryIds: params.sourceEntryIds,
      },
    };
  } catch (error) {
    if (isAbortError(error)) throw error;
    return { ok: false };
  }
}

function resolveRetriedOrPartialReportFragment(params: {
  retryResult: CompactionReportRetryResult | undefined;
  initialReport?: string;
  serializedConversation: string;
  sourceRange: CompactionCoveredRange;
  sourceEntryIds: string[];
  expectedNonce: string;
}): CompactionReportFragment {
  if (params.retryResult?.ok) return params.retryResult.fragment;
  const candidateReports = [
    params.initialReport,
    params.retryResult?.ok === false ? params.retryResult.candidateReport : undefined,
  ].filter((value): value is string => typeof value === "string");
  return buildPartialCompactionReportFragment({ ...params, candidateReports });
}

async function generateV2ReportOnlySerialized(params: {
  serializedConversation: string;
  checkpoint: string;
  model: NonNullable<ExtensionContext["model"]>;
  apiKey: string;
  headers?: ProviderHeaders;
  signal: AbortSignal;
  continuityHints?: string;
  instructionBlocks: readonly string[];
  reportInstructions?: string;
  expectedNonce: string;
  reportRetryBudget: CompactionReportRetryBudget;
  reportOutputAllowanceTokens?: number;
}): Promise<EasyCompactionArtifacts> {
  const sourceRange = resolveSerializedCompactionCoveredRange({
    serializedConversation: params.serializedConversation,
    expectedNonce: params.expectedNonce,
  });
  if (!sourceRange) {
    return { checkpoint: params.checkpoint, reportFragments: [], reportStatus: "reportless" };
  }
  const sourceEntryIds = [
    ...new Set(
      parseProvisionalCompactionEntryMarkers(params.serializedConversation, {
        expectedNonce: params.expectedNonce,
      }).map((marker) => marker.entryId),
    ),
  ];
  let decoded: Awaited<ReturnType<typeof runV2CompactorRequest>>;
  try {
    decoded = await runV2CompactorRequest({
      ...params,
      previousSummary: params.checkpoint,
      variant: "update",
      reportOnly: true,
    });
  } catch (error) {
    if (isAbortError(error) || error instanceof SummaryRequestOverflowError) throw error;
    let retryResult: CompactionReportRetryResult | undefined;
    if (params.reportRetryBudget.remaining > 0) {
      params.reportRetryBudget.remaining -= 1;
      retryResult = await retryV2Report({
        ...params,
        sourceRange,
        sourceEntryIds,
        variant: "update",
      });
    }
    const reportFragment = resolveRetriedOrPartialReportFragment({
      retryResult,
      serializedConversation: params.serializedConversation,
      sourceRange,
      sourceEntryIds,
      expectedNonce: params.expectedNonce,
    });
    return {
      checkpoint: params.checkpoint,
      reportFragments: [reportFragment],
      reportStatus: "valid",
    };
  }
  const validated = decoded.report.ok
    ? validateCompactionReport({
        report: decoded.report.text,
        serializedConversation: params.serializedConversation,
        expectedNonce: params.expectedNonce,
        coveredRange: sourceRange,
      })
    : null;
  if (validated?.ok) {
    return {
      checkpoint: params.checkpoint,
      reportFragments: [
        { report: validated.report, coveredRange: sourceRange, entryIds: sourceEntryIds },
      ],
      reportStatus: "valid",
    };
  }
  let retryResult: CompactionReportRetryResult | undefined;
  if (params.reportRetryBudget.remaining > 0) {
    params.reportRetryBudget.remaining -= 1;
    retryResult = await retryV2Report({
      ...params,
      sourceRange,
      sourceEntryIds,
      variant: "update",
    });
  }
  const reportFragment = resolveRetriedOrPartialReportFragment({
    retryResult,
    ...(decoded.report.ok ? { initialReport: decoded.report.text } : {}),
    serializedConversation: params.serializedConversation,
    sourceRange,
    sourceEntryIds,
    expectedNonce: params.expectedNonce,
  });
  return {
    checkpoint: params.checkpoint,
    reportFragments: [reportFragment],
    reportStatus: "valid",
  };
}

async function generateV2ReportOnlyMessageGroup(params: {
  messages: AgentMessage[];
  checkpoint: string;
  model: NonNullable<ExtensionContext["model"]>;
  apiKey: string;
  headers?: ProviderHeaders;
  signal: AbortSignal;
  continuityHints?: string;
  instructionBlocks: readonly string[];
  reportInstructions?: string;
  expectedNonce: string;
  reportRetryBudget: CompactionReportRetryBudget;
  reportOutputAllowanceTokens?: number;
}): Promise<EasyCompactionArtifacts> {
  const safeMessages = stripToolResultDetails(params.messages);
  const serializedConversation = serializeConversation(convertToLlm(safeMessages));
  try {
    return await generateV2ReportOnlySerialized({ ...params, serializedConversation });
  } catch (error) {
    if (!(error instanceof SummaryRequestOverflowError)) throw error;
    const midpoint = Math.floor(safeMessages.length / 2);
    const split: [AgentMessage[], AgentMessage[]] | undefined =
      safeMessages.length > 1
        ? [safeMessages.slice(0, midpoint), safeMessages.slice(midpoint)]
        : safeMessages[0]
          ? (() => {
              const single = splitOversizedMarkedMessage(safeMessages[0], params.expectedNonce);
              return single ? [[single[0]], [single[1]]] : undefined;
            })()
          : undefined;
    if (!split || split[0].length === 0 || split[1].length === 0) {
      return {
        checkpoint: params.checkpoint,
        reportFragments: [],
        reportStatus: "reportless",
      };
    }
    const first = await generateV2ReportOnlyMessageGroup({ ...params, messages: split[0] });
    const second = await generateV2ReportOnlyMessageGroup({ ...params, messages: split[1] });
    return mergeEasyCompactionArtifacts(first, second);
  }
}

export async function generateCompactionReportV2(params: {
  messages: AgentMessage[];
  checkpoint: string;
  model: NonNullable<ExtensionContext["model"]>;
  apiKey: string;
  headers?: ProviderHeaders;
  signal: AbortSignal;
  maxChunkTokens: number;
  continuityHints?: string;
  instructionBlocks?: readonly string[];
  reportInstructions?: string;
  expectedNonce: string;
  reportRetryBudget: CompactionReportRetryBudget;
  reportOutputAllowanceTokens?: number;
}): Promise<EasyCompactionArtifacts> {
  const chunks = chunkMessagesByMaxTokens(
    params.messages,
    params.maxChunkTokens,
    resolveCompactionCharsPerToken(params.model),
  );
  let artifacts: EasyCompactionArtifacts | undefined;
  for (const chunk of chunks) {
    const next = await generateV2ReportOnlyMessageGroup({
      ...params,
      messages: chunk,
      instructionBlocks: params.instructionBlocks ?? [],
    });
    artifacts = artifacts ? mergeEasyCompactionArtifacts(artifacts, next) : next;
  }
  return (
    artifacts ?? {
      checkpoint: params.checkpoint,
      reportFragments: [],
      reportStatus: "valid",
    }
  );
}

async function summarizeV2SerializedConversation(params: {
  serializedConversation: string;
  model: NonNullable<ExtensionContext["model"]>;
  apiKey: string;
  headers?: ProviderHeaders;
  signal: AbortSignal;
  previousSummary?: string;
  continuityHints?: string;
  instructionBlocks: readonly string[];
  reportInstructions?: string;
  variant: EasyCompactionPromptVariant;
  expectedNonce: string;
  collectReport: boolean;
  reportRetryBudget: CompactionReportRetryBudget;
  checkpointOutputAllowanceTokens?: number;
  reportOutputAllowanceTokens?: number;
}): Promise<EasyCompactionArtifacts> {
  const decoded = await runV2CompactorRequest(params);
  if (!decoded.checkpoint.ok) {
    throw new CompactionCheckpointInvalidError([`checkpoint_decode_${decoded.checkpoint.reason}`]);
  }
  const checkpoint = sanitizeCheckpointLocatorMetadata(
    decoded.checkpoint.text,
    params.expectedNonce,
  );
  if (checkpoint !== decoded.checkpoint.text) {
    log.warn("[compaction] removed model-echoed internal locator metadata from checkpoint.");
  }
  const structure = validateCheckpointStructure(checkpoint, {
    expectedNonce: params.expectedNonce,
  });
  if (!structure.ok) throw new CompactionCheckpointInvalidError(structure.reasons);
  const sourceRange = resolveSerializedCompactionCoveredRange({
    serializedConversation: params.serializedConversation,
    expectedNonce: params.expectedNonce,
  });
  if (!sourceRange) {
    throw new CompactionCheckpointInvalidError(["covered_range_not_serialized"]);
  }
  const citationValidation = validateCompactionReport({
    report: checkpoint,
    serializedConversation: params.serializedConversation,
    expectedNonce: params.expectedNonce,
    coveredRange: sourceRange,
    allowedInheritedCitations: params.previousSummary
      ? extractCompactionReportCitations(params.previousSummary)
      : [],
    requireCurrentCitation: true,
  });
  if (!citationValidation.ok) {
    throw new CompactionCheckpointInvalidError(citationValidation.reasons);
  }
  return {
    checkpoint,
    reportFragments: [],
    reportStatus: "valid",
  };
}

function splitOversizedMarkedMessage(
  message: AgentMessage,
  expectedNonce: string,
): [AgentMessage, AgentMessage] | undefined {
  const content = (message as { content?: unknown }).content;
  const combinedText =
    typeof content === "string"
      ? content
      : Array.isArray(content)
        ? content
            .flatMap((part) => {
              if (!part || typeof part !== "object") return [];
              const value = (part as { text?: unknown }).text;
              return typeof value === "string" ? [value] : [];
            })
            .join("\n")
        : "";
  const markerPattern = new RegExp(`^${PROVISIONAL_EASY_ENTRY_MARKER_PATTERN}`, "u");
  const markers: string[] = [];
  let text = combinedText.trimStart();
  while (text) {
    const match = markerPattern.exec(text);
    if (!match) break;
    const parsed = parseProvisionalCompactionEntryMarkers(match[0], { expectedNonce });
    const marker = parsed[0];
    if (!marker) break;
    markers.push(renderProvisionalCompactionEntryMarker(marker));
    text = text.slice(match[0].length).trimStart();
  }
  if (markers.length === 0) return undefined;
  const renderedMarkerBlock = markers.join("\n");
  const split = splitSerializedConversation(text.trim());
  if (!split) return undefined;
  const nonTextParts = Array.isArray(content)
    ? content.filter(
        (part) =>
          !part ||
          typeof part !== "object" ||
          typeof (part as { text?: unknown }).text !== "string",
      )
    : [];
  const cloneWithText = (fragment: string, includeNonText: boolean): AgentMessage => {
    const cloned = { ...message } as Record<string, unknown>;
    cloned.content =
      typeof content === "string"
        ? `${renderedMarkerBlock}\n${fragment}`
        : [
            { type: "text", text: renderedMarkerBlock },
            { type: "text", text: fragment },
            ...(includeNonText ? nonTextParts : []),
          ];
    return cloned as unknown as AgentMessage;
  };
  return [cloneWithText(split[0], true), cloneWithText(split[1], false)];
}

async function summarizeV2MessageGroup(params: {
  messages: AgentMessage[];
  model: NonNullable<ExtensionContext["model"]>;
  apiKey: string;
  headers?: ProviderHeaders;
  signal: AbortSignal;
  previousSummary?: string;
  continuityHints?: string;
  instructionBlocks: readonly string[];
  reportInstructions?: string;
  variant: EasyCompactionPromptVariant;
  expectedNonce: string;
  collectReport: boolean;
  reportRetryBudget: CompactionReportRetryBudget;
  checkpointOutputAllowanceTokens?: number;
  reportOutputAllowanceTokens?: number;
}): Promise<EasyCompactionArtifacts> {
  const safeMessages = stripToolResultDetails(params.messages);
  const serializedConversation = serializeConversation(convertToLlm(safeMessages));
  try {
    return await summarizeV2SerializedConversation({ ...params, serializedConversation });
  } catch (error) {
    if (!(error instanceof SummaryRequestOverflowError)) throw error;
    const midpoint = Math.floor(safeMessages.length / 2);
    const split: [AgentMessage[], AgentMessage[]] | undefined =
      safeMessages.length > 1
        ? [safeMessages.slice(0, midpoint), safeMessages.slice(midpoint)]
        : safeMessages[0]
          ? (() => {
              const single = splitOversizedMarkedMessage(safeMessages[0], params.expectedNonce);
              return single ? [[single[0]], [single[1]]] : undefined;
            })()
          : undefined;
    if (!split || split[0].length === 0 || split[1].length === 0) throw error;
    log.warn(
      `Compaction outcome summary_request_overflow (${error.phase}); reducing a marker-safe ` +
        `source group of ${safeMessages.length} message(s).`,
    );
    const first = await summarizeV2MessageGroup({ ...params, messages: split[0] });
    const second = await summarizeV2MessageGroup({
      ...params,
      messages: split[1],
      previousSummary: first.checkpoint,
      variant: "update",
    });
    return mergeEasyCompactionArtifacts(first, second);
  }
}

async function summarizeV2Chunks(params: {
  messages: AgentMessage[];
  model: NonNullable<ExtensionContext["model"]>;
  apiKey: string;
  headers?: ProviderHeaders;
  signal: AbortSignal;
  previousSummary?: string;
  continuityHints?: string;
  instructionBlocks: readonly string[];
  reportInstructions?: string;
  variant: EasyCompactionPromptVariant;
  expectedNonce: string;
  collectReport: boolean;
  reportRetryBudget: CompactionReportRetryBudget;
  maxChunkTokens: number;
  checkpointOutputAllowanceTokens?: number;
  reportOutputAllowanceTokens?: number;
}): Promise<EasyCompactionArtifacts> {
  if (params.messages.length === 0) {
    return {
      checkpoint: params.previousSummary ?? DEFAULT_SUMMARY_FALLBACK,
      reportFragments: [],
      reportStatus: params.collectReport ? "reportless" : "valid",
    };
  }
  const chunks = chunkMessagesByMaxTokens(
    params.messages,
    params.maxChunkTokens,
    resolveCompactionCharsPerToken(params.model),
  );
  let artifacts: EasyCompactionArtifacts | undefined;
  let previousSummary = params.previousSummary;
  let hasProcessedChunk = false;
  for (const chunk of chunks) {
    const next = await summarizeV2MessageGroup({
      ...params,
      messages: chunk,
      previousSummary,
      variant: hasProcessedChunk ? "update" : params.variant,
    });
    artifacts = artifacts ? mergeEasyCompactionArtifacts(artifacts, next) : next;
    previousSummary = next.checkpoint;
    hasProcessedChunk = true;
  }
  return (
    artifacts ?? {
      checkpoint: params.previousSummary ?? DEFAULT_SUMMARY_FALLBACK,
      reportFragments: [],
      reportStatus: params.collectReport ? "reportless" : "valid",
    }
  );
}

export async function summarizeInStagesV2(params: {
  messages: AgentMessage[];
  model: NonNullable<ExtensionContext["model"]>;
  apiKey: string;
  headers?: ProviderHeaders;
  signal: AbortSignal;
  reserveTokens: number;
  maxChunkTokens: number;
  contextWindow: number;
  previousSummary?: string;
  continuityHints?: string;
  instructionBlocks?: readonly string[];
  reportInstructions?: string;
  variant?: EasyCompactionPromptVariant;
  expectedNonce: string;
  reportRetryBudget?: CompactionReportRetryBudget;
  checkpointOutputAllowanceTokens?: number;
  reportOutputAllowanceTokens?: number;
  parts?: number;
  minMessagesForSplit?: number;
}): Promise<EasyCompactionArtifacts> {
  const variant = params.variant ?? (params.previousSummary ? "update" : "initial");
  const instructionBlocks =
    variant === "split_turn"
      ? [...(params.instructionBlocks ?? []), SPLIT_TURN_STAGING_INSTRUCTIONS]
      : (params.instructionBlocks ?? []);
  if (params.messages.length === 0) {
    return {
      checkpoint: params.previousSummary ?? DEFAULT_SUMMARY_FALLBACK,
      reportFragments: [],
      reportStatus: "valid",
    };
  }
  const safeMessages = stripToolResultDetails(params.messages);
  const serializedConversation = serializeConversation(convertToLlm(safeMessages));
  return summarizeV2SerializedConversation({
    ...params,
    serializedConversation,
    instructionBlocks,
    variant,
    collectReport: false,
    reportRetryBudget: { remaining: 0 },
  });
}

/**
 * Summarize with progressive fallback for handling oversized messages.
 * If full summarization fails, tries partial summarization excluding oversized messages.
 */
export async function summarizeWithFallback(params: {
  messages: AgentMessage[];
  model: NonNullable<ExtensionContext["model"]>;
  apiKey: string;
  signal: AbortSignal;
  reserveTokens: number;
  maxChunkTokens: number;
  contextWindow: number;
  customInstructions?: string;
  summarizationInstructions?: CompactionSummarizationInstructions;
  previousSummary?: string;
  checkpointOutputAllowanceTokens?: number;
  reportOutputAllowanceTokens?: number;
}): Promise<string> {
  const { messages, contextWindow } = params;

  if (messages.length === 0) {
    return params.previousSummary ?? DEFAULT_SUMMARY_FALLBACK;
  }

  // Try full summarization first
  try {
    return await summarizeChunks(params);
  } catch (fullError) {
    if (fullError instanceof SummaryRequestOverflowError) {
      throw fullError;
    }
    log.warn(
      `Full summarization failed, trying partial: ${
        fullError instanceof Error ? fullError.message : String(fullError)
      }`,
    );
  }

  // Fallback 1: Summarize only small messages, note oversized ones
  const smallMessages: AgentMessage[] = [];
  const oversizedNotes: string[] = [];

  for (const msg of messages) {
    if (isOversizedForSummary(msg, contextWindow)) {
      const role = (msg as { role?: string }).role ?? "message";
      const tokens = estimateCompactionMessageTokens(msg);
      oversizedNotes.push(
        `[Large ${role} (~${Math.round(tokens / 1000)}K tokens) omitted from summary]`,
      );
    } else {
      smallMessages.push(msg);
    }
  }

  if (smallMessages.length > 0) {
    try {
      const partialSummary = await summarizeChunks({
        ...params,
        messages: smallMessages,
      });
      const notes = oversizedNotes.length > 0 ? `\n\n${oversizedNotes.join("\n")}` : "";
      return partialSummary + notes;
    } catch (partialError) {
      log.warn(
        `Partial summarization also failed: ${
          partialError instanceof Error ? partialError.message : String(partialError)
        }`,
      );
    }
  }

  // Final fallback: Just note what was there
  return (
    `Context contained ${messages.length} messages (${oversizedNotes.length} oversized). ` +
    `Summary unavailable due to size limits.`
  );
}

export async function summarizeInStages(params: {
  messages: AgentMessage[];
  model: NonNullable<ExtensionContext["model"]>;
  apiKey: string;
  signal: AbortSignal;
  reserveTokens: number;
  maxChunkTokens: number;
  contextWindow: number;
  customInstructions?: string;
  summarizationInstructions?: CompactionSummarizationInstructions;
  previousSummary?: string;
  checkpointOutputAllowanceTokens?: number;
  reportOutputAllowanceTokens?: number;
  parts?: number;
  minMessagesForSplit?: number;
}): Promise<string> {
  const { messages } = params;
  if (messages.length === 0) {
    return params.previousSummary ?? DEFAULT_SUMMARY_FALLBACK;
  }

  const minMessagesForSplit = Math.max(2, params.minMessagesForSplit ?? 4);
  const parts = normalizeParts(params.parts ?? DEFAULT_PARTS, messages.length);
  const totalTokens = estimateMessagesTokens(messages);

  if (parts <= 1 || messages.length < minMessagesForSplit || totalTokens <= params.maxChunkTokens) {
    return summarizeWithFallback(params);
  }

  const splits = splitMessagesByTokenShare(messages, parts).filter((chunk) => chunk.length > 0);
  if (splits.length <= 1) {
    return summarizeWithFallback(params);
  }

  const partialSummaries: string[] = [];
  for (const chunk of splits) {
    partialSummaries.push(
      await summarizeWithFallback({
        ...params,
        messages: chunk,
        previousSummary: undefined,
      }),
    );
  }

  if (partialSummaries.length === 1) {
    return partialSummaries[0];
  }

  const summaryMessages: AgentMessage[] = partialSummaries.map((summary) => ({
    role: "user",
    content: summary,
    timestamp: Date.now(),
  }));

  const custom = params.customInstructions?.trim();
  const mergeInstructions = custom
    ? `${MERGE_SUMMARIES_INSTRUCTIONS}\n\n${custom}`
    : MERGE_SUMMARIES_INSTRUCTIONS;

  return summarizeWithFallback({
    ...params,
    messages: summaryMessages,
    customInstructions: mergeInstructions,
  });
}

export function pruneHistoryForContextShare(params: {
  messages: AgentMessage[];
  maxContextTokens: number;
  maxHistoryShare?: number;
  parts?: number;
  repairToolPairing?: boolean;
}): {
  messages: AgentMessage[];
  droppedMessagesList: AgentMessage[];
  droppedChunks: number;
  droppedMessages: number;
  droppedTokens: number;
  keptTokens: number;
  budgetTokens: number;
} {
  const maxHistoryShare = params.maxHistoryShare ?? 0.5;
  const budgetTokens = Math.max(1, Math.floor(params.maxContextTokens * maxHistoryShare));
  let keptMessages = params.messages;
  const allDroppedMessages: AgentMessage[] = [];
  let droppedChunks = 0;
  let droppedMessages = 0;
  let droppedTokens = 0;

  const parts = normalizeParts(params.parts ?? DEFAULT_PARTS, keptMessages.length);

  while (keptMessages.length > 0 && estimateMessagesTokens(keptMessages) > budgetTokens) {
    const chunks = splitMessagesByTokenShare(keptMessages, parts);
    if (chunks.length <= 1) {
      break;
    }
    const [dropped, ...rest] = chunks;
    const flatRest = rest.flat();

    // After dropping a chunk, repair tool_use/tool_result pairing to handle
    // orphaned tool_results (whose tool_use was in the dropped chunk).
    // repairToolUseResultPairing drops orphaned tool_results, preventing
    // "unexpected tool_use_id" errors from Anthropic's API.
    const repairReport =
      params.repairToolPairing === false
        ? { messages: flatRest, droppedOrphanCount: 0 }
        : repairToolUseResultPairing(flatRest);
    const repairedKept = repairReport.messages;

    // Track orphaned tool_results as dropped (they were in kept but their tool_use was dropped)
    const orphanedCount = repairReport.droppedOrphanCount;

    droppedChunks += 1;
    droppedMessages += dropped.length + orphanedCount;
    droppedTokens += estimateMessagesTokens(dropped);
    // V2 callers disable repair because the source is a serialized text envelope,
    // so every discarded marker remains available for exact report coverage.
    allDroppedMessages.push(...dropped);
    keptMessages = repairedKept;
  }

  return {
    messages: keptMessages,
    droppedMessagesList: allDroppedMessages,
    droppedChunks,
    droppedMessages,
    droppedTokens,
    keptTokens: estimateMessagesTokens(keptMessages),
    budgetTokens,
  };
}

export function resolveContextWindowTokens(model?: ExtensionContext["model"]): number {
  return Math.max(1, Math.floor(model?.contextWindow ?? DEFAULT_CONTEXT_TOKENS));
}

export const __testing = {
  setRunEasyCompactorCallForTest(next?: typeof runEasyCompactorCall): void {
    compactionDeps.runEasyCompactorCall = next ?? runEasyCompactorCall;
  },
  splitOversizedMarkedMessage,
};
