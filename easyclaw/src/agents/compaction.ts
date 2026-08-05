import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { ProviderHeaders } from "@earendil-works/pi-ai";
import { convertToLlm, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
  estimateTokens,
  serializeConversation,
} from "@earendil-works/pi-coding-agent/core/compaction";
import { curatedTokenizerFamily } from "../catalog/curated-models.js";
import type { AgentCompactionIdentifierPolicy } from "../config/types.agent-defaults.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { charsPerTokenForFamily } from "../sessions/tokenizer-calibration.js";
import { resolveCompactorInputBudget } from "./compaction-policy.js";
import {
  EASY_COMPACTION_CHECKPOINT_TARGET_TOKENS,
  EASY_COMPACTION_HISTORY_TARGET_TOKENS,
  decodeEasyCompactionResponse,
  extractCompactionReportCitations,
  parseProvisionalCompactionEntryMarkers,
  renderCanonicalCompactionSystemInstruction,
  renderEasyCompactionRequestEnvelope,
  sanitizeCheckpointLocatorMetadata,
  validateCheckpointStructure,
  validateCompactionReport,
  type CompactionCoveredRange,
  type EasyCompactionPromptVariant,
} from "./compaction-prompt.js";
import { SourceUnitTooLargeError, summariseSource } from "./compaction-summariser.js";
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
const IDENTIFIER_PRESERVATION_INSTRUCTIONS =
  "Preserve all opaque identifiers exactly as written (no shortening or reconstruction), " +
  "including UUIDs, hashes, IDs, tokens, API keys, hostnames, IPs, ports, URLs, and file names.";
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
    estimatedSourceInputTokens: /* secret-scan-ok: token estimate */ estimateTextTokens(
      params.serializedConversation,
      params.charsPerToken,
    ),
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
/**
 * Check if a single message is too large to summarize.
 * If single message > 50% of context, it can't be summarized safely.
 */
export function isOversizedForSummary(msg: AgentMessage, contextWindow: number): boolean {
  const tokens = estimateCompactionMessageTokens(msg) * SAFETY_MARGIN;
  return tokens > contextWindow * 0.5;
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

/**
 * One compactor request, from instruction text the summariser hands down.
 *
 * Takes an already-rendered system instruction rather than a variant, because
 * the summariser decides which of the two instruction sets a given pass needs
 * (per-chunk or combine) and this only has to send it.
 */
async function runV2CompactorPass(params: {
  systemInstruction: string;
  serializedConversation: string;
  model: NonNullable<ExtensionContext["model"]>;
  apiKey: string;
  headers?: ProviderHeaders;
  signal: AbortSignal;
  previousSummary?: string;
  continuityHints?: string;
  charsPerToken: number;
  contextWindowTokens: number;
  checkpointOutputAllowanceTokens?: number;
  reportOutputAllowanceTokens?: number;
}) {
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
  const request = buildEasyCompactorRequest({
    systemInstruction: params.systemInstruction,
    userEnvelope,
    estimatedFixedInputTokens: /* secret-scan-ok: token estimate */ estimateTextTokens(
      [params.systemInstruction, fixedEnvelope].join("\n\n"),
      params.charsPerToken,
    ),
    estimatedSourceInputTokens: /* secret-scan-ok: token estimate */ estimateTextTokens(
      params.serializedConversation,
      params.charsPerToken,
    ),
  });
  const result = await compactionDeps.runEasyCompactorCall({
    request,
    model: params.model,
    apiKey: params.apiKey, // secret-scan-ok: runtime credential reference
    headers: params.headers,
    signal: params.signal,
    contextWindowTokens: params.contextWindowTokens, // secret-scan-ok: token budget
    checkpointOutputAllowanceTokens: params.checkpointOutputAllowanceTokens, // secret-scan-ok: token budget
    reportOutputAllowanceTokens: params.reportOutputAllowanceTokens, // secret-scan-ok: token budget
  });
  if (result.summaryNotSmaller) {
    log.warn(
      `Compaction outcome summary_not_smaller: source=${request.estimatedSourceInputTokens} ` +
        `output=${result.outputTokens}.`,
    );
  }
  return decodeEasyCompactionResponse(result.text).checkpoint;
}

/**
 * Validate one finished checkpoint against the source it claims to cover.
 *
 * Split out from the request path so it runs ONCE, on the single summary that
 * survives, against the WHOLE source -- regardless of how many passes produced
 * it. That is what lets the summariser divide the work without touching the
 * citation contract: a citation raised in any chunk still resolves, because the
 * marker index is built from the entire serialized conversation.
 */
function finaliseV2Checkpoint(params: {
  rawCheckpoint: string;
  serializedConversation: string;
  expectedNonce: string;
  previousSummary?: string;
}): EasyCompactionArtifacts {
  const checkpoint = sanitizeCheckpointLocatorMetadata(params.rawCheckpoint, params.expectedNonce);
  if (checkpoint !== params.rawCheckpoint) {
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
    // Log a bounded excerpt of what was REJECTED, not just why. Without this a
    // validation failure is undiagnosable: the checkpoint is discarded with the
    // compaction, so the only record is a list of reason codes and the text
    // that produced them is gone. Live 2026-08-05 this left a stuck session
    // with no way to tell a formatting quirk from a wrong covered range.
    log.warn(
      `Compactor checkpoint rejected (${citationValidation.reasons.join(", ")}); ` +
        `checkpointChars=${checkpoint.length} ` +
        `coveredRange=${sourceRange.firstEntryId}..${sourceRange.lastEntryId} ` +
        `head=${JSON.stringify(checkpoint.slice(0, 600))} ` +
        `tail=${JSON.stringify(checkpoint.slice(-600))}`,
    );
    throw new CompactionCheckpointInvalidError(citationValidation.reasons);
  }
  return {
    checkpoint,
    reportFragments: [],
    reportStatus: "valid",
  };
}
export async function summarizeInStagesV2(params: {
  messages: AgentMessage[];
  model: NonNullable<ExtensionContext["model"]>;
  apiKey: string;
  headers?: ProviderHeaders;
  signal: AbortSignal;
  /** Resolved context window; falls back to the model's advertised one. */
  contextWindow?: number;
  previousSummary?: string;
  continuityHints?: string;
  instructionBlocks?: readonly string[];
  reportInstructions?: string;
  variant?: EasyCompactionPromptVariant;
  expectedNonce: string;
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
  // One unit per message, so the summariser can divide at a boundary it never
  // has to understand. The joined units ARE the source of record: validation
  // and the covered range read exactly the string the model was shown, so a
  // chunked run and a single-pass run are checked against the same text.
  const units = safeMessages.map((message) => serializeConversation(convertToLlm([message])));
  const serializedConversation = units.join("\n\n");

  const charsPerToken = resolveCompactionCharsPerToken(params.model); // secret-scan-ok -- token estimate
  // The caller's resolved window when it has one, because that honours the
  // configured cap; the model's advertised window otherwise. Both the division
  // below and the carrier's preflight read this same number.
  const contextWindowTokens = // secret-scan-ok -- token budget
    params.contextWindow && params.contextWindow > 0
      ? Math.floor(params.contextWindow)
      : resolveContextWindowTokens(params.model);
  const renderInstructions = (forVariant: EasyCompactionPromptVariant): string =>
    renderCanonicalCompactionSystemInstruction({
      variant: forVariant,
      reportInstructions: params.reportInstructions,
      additionalInstructions: instructionBlocks,
    });
  const chunkInstructions = renderInstructions(variant);
  // What every request carries besides the instructions and the source. The
  // retained trail lives here and can be tens of thousands of tokens, so the
  // summariser has to know about it or it will size chunks against a budget
  // the carrier does not have.
  const fixedEnvelope = renderEasyCompactionRequestEnvelope({
    previousSummary: params.previousSummary,
    serializedConversation: "",
    continuityHints: params.continuityHints,
  });

  // Resolve the answer size through the CARRIER'S own budget resolver rather
  // than taking the nominal target at face value. On a small window the nominal
  // 10,000-token checkpoint is most of the context, which would leave the
  // summariser no room for source and fail every pass before it was sent. The
  // carrier clamps that and reserves a minimum source share; borrowing its
  // answer is what keeps the two sides from disagreeing.
  const carrierBudget = resolveCompactorInputBudget({
    contextWindowTokens, // secret-scan-ok -- token budget
    providerMaxOutputTokens: params.model.maxTokens, // secret-scan-ok -- token budget
    fixedInputTokens: /* secret-scan-ok -- token estimate */ estimateTextTokens(
      [chunkInstructions, fixedEnvelope].join("\n\n"),
      charsPerToken,
    ),
    checkpointOutputAllowanceTokens: params.checkpointOutputAllowanceTokens, // secret-scan-ok -- token budget
  });
  const targetTokens = carrierBudget.ok // secret-scan-ok -- token budget
    ? carrierBudget.checkpointOutputAllowanceTokens
    : (params.checkpointOutputAllowanceTokens ?? EASY_COMPACTION_CHECKPOINT_TARGET_TOKENS);

  // Everything needed to explain an overflow after the fact. A compaction that
  // dies on a size refusal is the failure that strands a session, and the
  // numbers that would diagnose it are all local to this call.
  const sourceChars = serializedConversation.length;
  const sizingContext =
    `model=${params.model.provider}/${params.model.id} window=${contextWindowTokens} ` +
    `charsPerToken=${charsPerToken} units=${units.length} sourceChars=${sourceChars} ` +
    `estimatedSourceTokens=${Math.ceil(sourceChars / charsPerToken)} ` + // secret-scan-ok -- token estimate
    `target=${targetTokens} fixedEnvelopeChars=${fixedEnvelope.length} ` +
    `instructionChars=${chunkInstructions.length}`;

  const summarise = async () =>
    summariseSource({
      source: units,
      model: params.model,
      instructions: chunkInstructions,
      combineInstructions: renderInstructions("merge"),
      targetTokens, // secret-scan-ok -- token target
      fixedOverheadChars: fixedEnvelope.length,
      contextWindowTokens, // secret-scan-ok -- token budget
      // The provider's own refusal is authoritative and outranks our arithmetic:
      // when it rejects a chunk, halve that chunk rather than failing the whole
      // compaction. A wrong estimate then costs a round trip, not a dead end.
      isOverflow: (error) => error instanceof SummaryRequestOverflowError,
      onOverflow: ({ units: overflowUnits, unitChars, reason }) => {
        // Warn, not info: this means the calibrated ratio over-filled a chunk.
        // It recovers, but it is the signal that the seed for this family is
        // running optimistic, and it is invisible otherwise.
        log.warn(
          `[compaction] chunk refused, halving ${overflowUnits} unit(s) ` +
            `(${unitChars} chars): ${reason}. ${sizingContext}`,
        );
      },
      onPlan: ({ units: planUnits, chunks, passBudgetTokens }) => {
        log.info(
          `[compaction] start: dividing ${planUnits} unit(s) into ${chunks} chunk(s) ` +
            `at ${passBudgetTokens} tokens per pass. ${sizingContext}`,
        );
      },
      signal: params.signal,
      call: async ({ instructions, text, maxOutputTokens, signal }) => {
        const decoded = await runV2CompactorPass({
          systemInstruction: instructions,
          serializedConversation: text,
          previousSummary: params.previousSummary,
          continuityHints: params.continuityHints,
          charsPerToken, // secret-scan-ok -- token estimate
          contextWindowTokens, // secret-scan-ok -- token budget
          model: params.model,
          apiKey: params.apiKey, // secret-scan-ok: runtime credential reference
          headers: params.headers,
          signal,
          checkpointOutputAllowanceTokens: maxOutputTokens, // secret-scan-ok -- token budget
          reportOutputAllowanceTokens: params.reportOutputAllowanceTokens, // secret-scan-ok -- token budget
        });
        if (!decoded.ok) {
          throw new CompactionCheckpointInvalidError([`checkpoint_decode_${decoded.reason}`]);
        }
        return decoded.text;
      },
    });

  const startedAt = Date.now();
  let result: Awaited<ReturnType<typeof summariseSource>>;
  try {
    result = await summarise();
  } catch (error) {
    // The one failure that strands a session. Everything needed to tell an
    // impossible source from a mis-sized budget is local to this call, and once
    // the exception leaves here the numbers are gone.
    const kind =
      error instanceof SourceUnitTooLargeError
        ? "source_unit_too_large"
        : error instanceof SummaryRequestOverflowError
          ? `summary_request_overflow:${error.phase}`
          : error instanceof CompactionCheckpointInvalidError
            ? "checkpoint_invalid"
            : "unknown";
    log.error(
      `[compaction] FAILED after ${Date.now() - startedAt}ms outcome=${kind}: ` +
        `${error instanceof Error ? error.message : String(error)}. ${sizingContext}`,
    );
    throw error;
  }

  log.info(
    `[compaction] done in ${Date.now() - startedAt}ms: ${result.passes} pass(es) over ` +
      `${result.chunks} chunk(s); summaryTokens=${result.summaryTokens} ` +
      `target=${targetTokens} overTarget=${result.overTarget}.`,
  );
  if (result.overTarget) {
    // Never a failure -- recorded because an answer that keeps coming back long
    // means the target is wrong for this workload, not that the run went badly.
    log.warn(
      `[compaction] summary exceeded its soft target: ` +
        `${result.summaryTokens} > ${targetTokens}. Preserved.`,
    );
  }

  return finaliseV2Checkpoint({
    rawCheckpoint: result.summary,
    serializedConversation,
    expectedNonce: params.expectedNonce,
    previousSummary: params.previousSummary,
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
};
