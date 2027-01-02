import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { ProviderHeaders } from "@earendil-works/pi-ai";
import { estimateTokens, serializeConversation } from "@earendil-works/pi-coding-agent/core/compaction";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent/core/extensions/types";
import { convertToLlm } from "@earendil-works/pi-coding-agent/core/messages";
import { curatedTokenizerFamily } from "../catalog/curated-models.js";
import type { AgentCompactionIdentifierPolicy } from "../config/types.agent-defaults.js";
import { recordLoopHolderAround } from "../infra/loop-holders.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { prepareScheduledTaskPostsForModel } from "../sessions/scheduled-task-post.js";
import { charsPerTokenForFamily, describeCalibration } from "../sessions/tokenizer-calibration.js";
import { prepareRemoteLiveVoiceMessagesForModel } from "../voice/remote-live-voice.js";
import { isAuthProfileRotationWorthy } from "./auth-profile-rotation.js";
import { resolveCompactorInputBudget } from "./compaction-policy.js";
import {
  PLAYER_ONE_COMPACTION_CHECKPOINT_TARGET_TOKENS,
  PLAYER_ONE_COMPACTION_HISTORY_TARGET_TOKENS,
  decodePlayerOneCompactionResponse,
  parseProvisionalCompactionEntryMarkers,
  renderCanonicalCompactionSystemInstruction,
  renderPlayerOneCompactionRequestEnvelope,
  sanitizeCheckpointLocatorMetadata,
  type CompactionCoveredRange,
  type PlayerOneCompactionPromptVariant,
} from "./compaction-prompt.js";
import { summariseSource } from "./compaction-summariser.js";
import {
  CompactorEmptyResponseError,
  SummaryRequestOverflowError,
  buildPlayerOneCompactorRequest,
  runPlayerOneCompactorCall,
} from "./compactor-call.js";
import { DEFAULT_CONTEXT_TOKENS } from "./defaults.js";
import {
  annotateIncomingTeamChatMessagesForModel,
  type RemoteSpeakerLookup,
} from "./pi-embedded-runner/team-chat-model-context.js";
import {
  canonicalizeAssistantContent,
  repairToolUseResultPairing,
  stripToolResultDetails,
} from "./session-transcript-repair.js";

const log = createSubsystemLogger("compaction");

/**
 * Name an account-level failure so it stops reading as a compactor bug.
 *
 * Reuses the rotation classifier rather than pattern-matching status codes
 * again here: whatever counts as "this account cannot serve the request" for
 * failover is exactly what should be named as such in the log.
 */
function classifyCompactionAuthOutcome(error: unknown): string {
  const verdict = isAuthProfileRotationWorthy(error);
  return verdict.rotate ? `auth_${verdict.reason}` : "unknown";
}
const compactionDeps = {
  runPlayerOneCompactorCall,
};

export function warnIfCompactionArtifactExceedsSoftTarget(params: {
  artifact: "checkpoint" | "history";
  text: string;
  targetTokens: number;
}): boolean {
  const defaultTargetTokens =
    params.artifact === "checkpoint"
      ? PLAYER_ONE_COMPACTION_CHECKPOINT_TARGET_TOKENS
      : PLAYER_ONE_COMPACTION_HISTORY_TARGET_TOKENS;
  const targetTokens =
    Number.isFinite(params.targetTokens) && params.targetTokens > 0
      ? Math.floor(params.targetTokens)
      : defaultTargetTokens;
  const estimatedTokens = Math.ceil(params.text.length / 4); // secret-scan-ok -- token estimate
  if (estimatedTokens <= targetTokens) {
    return false;
  }
  log.warn(
    `[compaction-soft-target] artifact=${params.artifact} actualChars=${params.text.length} ` +
      `estimatedTokens=${estimatedTokens} targetTokens=${targetTokens} ` +
      `action=preserved.`,
  );
  return true;
}

/**
 * The event-loop monitor's name for the synchronous stretch of a compaction
 * between Player One's turn cut and the compactor's provider call. That stretch never
 * yields, so when it is slow the `[event-loop] blocked` line has to name it;
 * #776 was a 56 s block there that the monitor charged to nobody.
 */
export const COMPACTION_PREPARE_SOURCE_LOOP_HOLDER = "compaction:prepare-source";

export const BASE_CHUNK_RATIO = 0.4;
export const MIN_CHUNK_RATIO = 0.15;
export const SAFETY_MARGIN = 1.2; // 20% buffer for estimateTokens() inaccuracy
const DEFAULT_SUMMARY_FALLBACK = "No prior history.";
const DEFAULT_PARTS = 2;
const SPLIT_TURN_STAGING_INSTRUCTIONS =
  "Platform split-prefix contract: every source fragment is from the discarded prefix of one split turn. Preserve the original request, early progress and context required to understand the retained suffix. Apply this contract to partial checkpoints and their final merge.";

/**
 * Compaction keeps at most this much of each thinking block.
 *
 * Tool RESULTS have been capped at 2,000 chars in the serialised source for a
 * long time; thinking never was. On Codex-family models the live wire drops
 * historical thinking entirely, so every serialised trace is pure inflation
 * over what the model still carries; on Anthropic-family models traces are
 * enormous. Reasoning is also the least durable content a checkpoint could
 * cite -- decisions worth keeping surface in visible text and tool calls.
 * 4,000 chars keeps the shape of a long deliberation without paying for its
 * bulk. Head-only, because a trace fronts its plan and trails into detail.
 */
export const COMPACTION_THINKING_MAX_CHARS = 4_000;

/**
 * Compaction keeps at most this much of each string argument on a tool call.
 *
 * Tool-call arguments were the largest single component of the source that
 * first exceeded a model window -- 600k chars / 41% on the measured session --
 * because file bodies and long commands ride inside `arguments` and were never
 * capped, while tool RESULTS have been capped at 2,000 chars all along. The
 * checkpoint needs the narrative skeleton (which tool, against what target),
 * not the payload: outcomes live in the capped results, and file operations
 * are extracted separately into the request envelope. Head keeps paths and
 * intent; a short tail keeps how the payload ended.
 */
// 2,000 to MATCH the tool-result cap that has bounded the other half of every
// tool exchange all along: arguments and results now obey the same rule. The
// operator sized this up from an initial 400 -- the invariant leaves ~45%
// window headroom on the measured worst case, so arguments can afford real
// context (paths, commands, the head of a file body), not just a stub.
export const COMPACTION_TOOL_ARGUMENT_MAX_CHARS = 2_000;

function capToolCallArguments(messages: AgentMessage[], maxChars: number): AgentMessage[] {
  const head = Math.max(1, Math.floor(maxChars * 0.75));
  const tail = Math.max(0, maxChars - head);
  return messages.map((message) => {
    const content = (message as { content?: unknown }).content;
    if ((message as { role?: unknown }).role !== "assistant" || !Array.isArray(content)) {
      return message;
    }
    let messageChanged = false;
    const capped = content.map((block) => {
      if (!block || typeof block !== "object") {
        return block;
      }
      const typed = block as { type?: unknown; arguments?: unknown };
      if (typed.type !== "toolCall" || !typed.arguments || typeof typed.arguments !== "object") {
        return block;
      }
      let blockChanged = false;
      const nextArguments: Record<string, unknown> = {};
      for (const [key, value] of Object.entries(typed.arguments as Record<string, unknown>)) {
        if (typeof value === "string" && value.length > maxChars) {
          blockChanged = true;
          const omitted = value.length - head - tail;
          nextArguments[key] =
            `${value.slice(0, head)} [... ${omitted} chars omitted for compaction ...]${tail > 0 ? ` ${value.slice(value.length - tail)}` : ""}`;
        } else {
          nextArguments[key] = value;
        }
      }
      if (!blockChanged) {
        return block;
      }
      messageChanged = true;
      return { ...block, arguments: nextArguments };
    });
    // Never mutate the caller's messages: these are the live session objects.
    return messageChanged ? ({ ...message, content: capped } as AgentMessage) : message;
  });
}

function capThinkingBlocks(messages: AgentMessage[], maxChars: number): AgentMessage[] {
  return messages.map((message) => {
    const content = (message as { content?: unknown }).content;
    if ((message as { role?: unknown }).role !== "assistant" || !Array.isArray(content)) {
      return message;
    }
    let changed = false;
    const capped = content.map((block) => {
      if (!block || typeof block !== "object") {
        return block;
      }
      const typed = block as { type?: unknown; thinking?: unknown };
      if (typed.type !== "thinking" || typeof typed.thinking !== "string") {
        return block;
      }
      if (typed.thinking.length <= maxChars) {
        return block;
      }
      changed = true;
      const omitted = typed.thinking.length - maxChars;
      return {
        ...block,
        thinking: `${typed.thinking.slice(0, maxChars)}\n[... ${omitted} chars of reasoning omitted for compaction ...]`,
      };
    });
    // Never mutate the caller's messages: these are the live session objects.
    return changed ? ({ ...message, content: capped } as AgentMessage) : message;
  });
}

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

export type PlayerOneCompactionArtifacts = {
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
export function resolveCompactionCharsPerToken(
  model?: Pick<NonNullable<ExtensionContext["model"]>, "provider" | "id"> | null,
): number {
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
  return safe.reduce((sum, message) => sum + estimateTextTokens(JSON.stringify(message), charsPerToken), 0);
}

function estimateTextTokens(text: string, charsPerToken?: number): number {
  if (charsPerToken !== undefined && charsPerToken > 0) {
    return Math.max(1, Math.ceil(text.length / charsPerToken));
  }
  return Math.max(1, Math.ceil((text.length / 4) * SAFETY_MARGIN));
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

export function splitMessagesByTokenShare(messages: AgentMessage[], parts = DEFAULT_PARTS): AgentMessage[][] {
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
    if (chunks.length < normalizedParts - 1 && current.length > 0 && currentTokens + messageTokens > targetTokens) {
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
    (marker, index) => markers.findIndex((candidate) => candidate.entryId === marker.entryId) === index,
  );
  const first = uniqueMarkers[0];
  const last = uniqueMarkers.at(-1);
  if (!first || !last) {
    return null;
  }
  const fromTs = Date.parse(first.timestamp);
  const toTs = Date.parse(last.timestamp);
  if (!Number.isSafeInteger(fromTs) || !Number.isSafeInteger(toTs) || fromTs > toTs) {
    return null;
  }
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
  enforceSourcePreflight?: boolean;
  sessionKey?: string;
  authProfileId?: string;
}) {
  const userEnvelope = renderPlayerOneCompactionRequestEnvelope({
    previousSummary: params.previousSummary,
    serializedConversation: params.serializedConversation,
    continuityHints: params.continuityHints,
  });
  const fixedEnvelope = renderPlayerOneCompactionRequestEnvelope({
    previousSummary: params.previousSummary,
    serializedConversation: "",
    continuityHints: params.continuityHints,
  });
  const request = buildPlayerOneCompactorRequest({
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
  const result = await compactionDeps.runPlayerOneCompactorCall({
    request,
    model: params.model,
    ...(params.authProfileId ? { authProfileId: params.authProfileId } : {}),
    apiKey: params.apiKey, // secret-scan-ok: runtime credential reference
    headers: params.headers,
    signal: params.signal,
    contextWindowTokens: params.contextWindowTokens, // secret-scan-ok: token budget
    checkpointOutputAllowanceTokens: params.checkpointOutputAllowanceTokens, // secret-scan-ok: token budget
    reportOutputAllowanceTokens: params.reportOutputAllowanceTokens, // secret-scan-ok: token budget
    enforceSourcePreflight: params.enforceSourcePreflight,
    ...(params.sessionKey ? { sessionKey: params.sessionKey } : {}),
  });
  if (result.summaryNotSmaller) {
    log.warn(
      `Compaction outcome summary_not_smaller: source=${request.estimatedSourceInputTokens} ` +
        `output=${result.outputTokens}.`,
    );
  }
  const decoded = decodePlayerOneCompactionResponse(result.text, { truncated: result.stopReason === "length" });
  if (!decoded.ok) {
    // The reply's shape, never its text: enough to tell a cut reply from one
    // that was not a checkpoint, which the 2026-10-30 failure could not.
    log.warn(
      `[compaction] evt=compaction-checkpoint-refused reason=${decoded.reason} ` +
        `stopReason=${result.stopReason} outputTokens=${result.outputTokens} chars=${result.text.length}`,
    );
  }
  return decoded;
}

/**
 * Finish a checkpoint. There is no validation pass.
 *
 * Operator decision 2026-08-05, and it is the endpoint of a direction taken all
 * that day: citation shape went first, then structure, then the rest. Every one
 * of those guards was correct on the input it was given, and every one of them
 * still cancelled real compactions over summaries a session could have used --
 * a 7,423-character checkpoint discarded for missing headings, then three more
 * discarded for citations the combine pass had mangled.
 *
 * The bar is now: did we get text. A summary the model did its best on beats a
 * thread that cannot continue, and nothing here is load-bearing enough to be
 * worth that trade.
 *
 * Sanitising STAYS, because it is cleaning rather than checking: operation
 * nonces and locator markers are internal metadata, and stripping them is how
 * we keep them out of durable content without needing to test for them.
 */
function finaliseV2Checkpoint(params: { rawCheckpoint: string; expectedNonce: string }): PlayerOneCompactionArtifacts {
  const checkpoint = sanitizeCheckpointLocatorMetadata(params.rawCheckpoint, params.expectedNonce).trim();
  if (checkpoint !== params.rawCheckpoint.trim()) {
    log.warn("[compaction] removed model-echoed internal locator metadata from checkpoint.");
  }
  // The one remaining refusal. An empty checkpoint would delete history in
  // exchange for nothing, which is the only outcome worse than not compacting.
  if (!checkpoint) {
    throw new CompactionCheckpointInvalidError(["empty_checkpoint"]);
  }
  return { checkpoint, reportFragments: [], reportStatus: "valid" };
}

/**
 * Project scheduled-task posts and remote live-voice rows into their fenced,
 * labelled user-role view before compaction serializes them. Idempotent:
 * already-projected rows carry neither on-disk field.
 */
export function projectMessagesForCompaction(messages: AgentMessage[]): AgentMessage[] {
  return prepareScheduledTaskPostsForModel(prepareRemoteLiveVoiceMessagesForModel(messages));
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
  variant?: PlayerOneCompactionPromptVariant;
  expectedNonce: string;
  /**
   * A hardcoded catalogue fact changed since the thread was measured, so the
   * earlier fit no longer proves the source will fit one request. Turns on the
   * carrier's own size check and a deliberately over-safe up-front division.
   */
  sourceUntrusted?: boolean;
  checkpointOutputAllowanceTokens?: number;
  reportOutputAllowanceTokens?: number;
  parts?: number;
  minMessagesForSplit?: number;
  /** The session being compacted: each compactor call's usage is recorded under it. */
  sessionKey?: string;
  /** Who a remote sender is in the directory, for their label; without it, the name their message was stored with. */
  resolveSpeaker?: RemoteSpeakerLookup;
  /** Resolved auth profile id for the compacted session's binding, forwarded to the transport seam. */
  authProfileId?: string;
}): Promise<PlayerOneCompactionArtifacts> {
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
  // pi's serializer iterates assistant blocks, so an appended assistant row
  // (a bare string on disk) takes the block shape first; see
  // canonicalizeAssistantContent.
  // One unit per message, so the summariser can divide at a boundary it never
  // has to understand. The joined units ARE the source of record: validation
  // and the covered range read exactly the string the model was shown, so a
  // chunked run and a single-pass run are checked against the same text.
  const { units, serializedConversation } = recordLoopHolderAround(
    () => COMPACTION_PREPARE_SOURCE_LOOP_HOLDER,
    () => {
      const safeMessages = capToolCallArguments(
        capThinkingBlocks(
          stripToolResultDetails(
            canonicalizeAssistantContent(
              // Each sender's label first: the summary outlives the messages it reads.
              annotateIncomingTeamChatMessagesForModel(
                projectMessagesForCompaction(params.messages),
                params.resolveSpeaker,
              ),
            ),
          ),
          COMPACTION_THINKING_MAX_CHARS,
        ),
        COMPACTION_TOOL_ARGUMENT_MAX_CHARS,
      );
      const serialized = safeMessages.map((message) => serializeConversation(convertToLlm([message])));
      return { units: serialized, serializedConversation: serialized.join("\n\n") };
    },
  );

  const charsPerToken = resolveCompactionCharsPerToken(params.model); // secret-scan-ok -- token estimate
  // The caller's resolved window when it has one, because that honours the
  // configured cap; the model's advertised window otherwise. Both the division
  // below and the carrier's preflight read this same number.
  const contextWindowTokens = // secret-scan-ok -- token budget
    params.contextWindow && params.contextWindow > 0
      ? Math.floor(params.contextWindow)
      : resolveContextWindowTokens(params.model);
  const requestedTargetTokens =
    params.checkpointOutputAllowanceTokens ?? PLAYER_ONE_COMPACTION_CHECKPOINT_TARGET_TOKENS; // secret-scan-ok -- token target
  const initialInstructions = renderCanonicalCompactionSystemInstruction({
    variant,
    reportInstructions: params.reportInstructions,
    additionalInstructions: instructionBlocks,
    targetTokens: requestedTargetTokens, // secret-scan-ok -- token target
  });
  // What every request carries besides the instructions and the source. The
  // retained trail lives here and can be tens of thousands of tokens, so the
  // summariser has to know about it or it will size chunks against a budget
  // the carrier does not have.
  const fixedEnvelope = renderPlayerOneCompactionRequestEnvelope({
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
      [initialInstructions, fixedEnvelope].join("\n\n"),
      charsPerToken,
    ),
    checkpointOutputAllowanceTokens: params.checkpointOutputAllowanceTokens, // secret-scan-ok -- token budget
  });
  const targetTokens = carrierBudget.ok // secret-scan-ok -- token budget
    ? carrierBudget.checkpointOutputAllowanceTokens
    : requestedTargetTokens;
  const chunkInstructions =
    targetTokens === requestedTargetTokens
      ? initialInstructions
      : renderCanonicalCompactionSystemInstruction({
          variant,
          reportInstructions: params.reportInstructions,
          additionalInstructions: instructionBlocks,
          targetTokens, // secret-scan-ok -- token target
        });

  // Everything needed to explain an overflow after the fact. A compaction that
  // dies on a size refusal is the failure that strands a session, and the
  // numbers that would diagnose it are all local to this call.
  const sourceChars = serializedConversation.length;
  const sizingContext =
    `model=${params.model.provider}/${params.model.id} window=${contextWindowTokens} ` +
    `charsPerToken=${charsPerToken} units=${units.length} sourceChars=${sourceChars} ` +
    `estimatedSourceTokens=${Math.ceil(sourceChars / charsPerToken)} ` + // secret-scan-ok -- token estimate
    // Provenance beside every estimate that sits next to a provider verdict:
    // a seed and thirty observed turns deserve very different trust.
    `calibration="${describeCalibration(curatedTokenizerFamily(params.model?.provider ?? "", params.model?.id ?? "") ?? "")}" ` +
    `target=${targetTokens} fixedEnvelopeChars=${fixedEnvelope.length} ` +
    `instructionChars=${chunkInstructions.length}`;

  // Estimates live HERE and nowhere else on this path: only a changed
  // catalogue fact admits one, and then it is deliberately over-safe.
  const untrusted = params.sourceUntrusted === true;
  const conservativeChunkChars = untrusted
    ? Math.max(1, Math.floor(Math.max(1, contextWindowTokens - targetTokens - 1_000) * charsPerToken * 0.5))
    : undefined;
  log.info(
    untrusted
      ? `[compaction] start: source untrusted, dividing ${units.length} unit(s) ` +
          `at ${conservativeChunkChars} chars per pass. ${sizingContext}`
      : `[compaction] start: one attempt over ${units.length} unit(s). ${sizingContext}`,
  );

  const summarise = async () =>
    summariseSource({
      source: units,
      instructions: chunkInstructions,
      targetTokens, // secret-scan-ok -- token target
      // The refusal is authoritative and is the ONLY thing that divides the
      // work. A compactor request carries no base prompt, no tools and no
      // skills, so history that just overflowed an agent turn normally fits
      // here whole -- and the carrier preflights locally, so an attempt that
      // does not fit is refused without ever reaching the provider.
      // Both mean "this chunk was too much to handle": an explicit refusal, or
      // an answer that came back empty. Dividing can clear either.
      isOverflow: (error) =>
        error instanceof SummaryRequestOverflowError || error instanceof CompactorEmptyResponseError,
      conservativeChunkChars,
      // We can see the source is over the line before we send it, so an
      // unrecognised failure on the whole-source attempt is treated as the
      // overflow it almost certainly is. Bounded to that first attempt.
      sourceExceedsOneRequest: Math.ceil(sourceChars / charsPerToken) > contextWindowTokens,
      onOverflow: ({ units: overflowUnits, unitChars, reason }) => {
        // Warn, not info: dividing means the source genuinely did not fit one
        // request. It recovers, but it is the signal that this thread is past
        // what a single compactor pass can carry, and it is invisible otherwise.
        log.warn(
          `[compaction] refused, halving ${overflowUnits} unit(s) ` +
            `(${unitChars} chars): ${reason}. ${sizingContext}`,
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
          enforceSourcePreflight: untrusted,
          ...(params.authProfileId ? { authProfileId: params.authProfileId } : {}),
          ...(params.sessionKey ? { sessionKey: params.sessionKey } : {}),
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
      error instanceof SummaryRequestOverflowError
        ? `summary_request_overflow:${error.phase}`
        : error instanceof CompactorEmptyResponseError
          ? "empty_summary"
          : error instanceof CompactionCheckpointInvalidError
            ? "checkpoint_invalid"
            : // A dead credential logged as `outcome=unknown` alongside the
              // sizing numbers reads as a compactor bug, and did: a 403 sent
              // the 2026-08-07 investigation after the source size for a day.
              // Name it, so the log says which account to fix.
              classifyCompactionAuthOutcome(error);
    log.error(
      `[compaction] FAILED after ${Date.now() - startedAt}ms outcome=${kind}: ` +
        `${error instanceof Error ? error.message : String(error)}. ${sizingContext}`,
    );
    throw error;
  }

  const summaryTokens = Math.ceil(result.summaryChars / charsPerToken); // secret-scan-ok -- token estimate
  log.info(
    `[compaction] done in ${Date.now() - startedAt}ms: ${result.passes} pass(es), ` +
      `${result.chunks} piece(s); summaryChars=${result.summaryChars} ` +
      `summaryTokens=${summaryTokens} target=${targetTokens}.`,
  );
  if (summaryTokens > targetTokens) {
    // Never a failure -- recorded because an answer that keeps coming back long
    // means the target is wrong for this workload, not that the run went badly.
    log.warn(`[compaction] summary exceeded its soft target: ${summaryTokens} > ${targetTokens}. Preserved.`);
  }

  return finaliseV2Checkpoint({
    rawCheckpoint: result.summary,
    expectedNonce: params.expectedNonce,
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
  capThinkingBlocks,
  capToolCallArguments,
  setRunPlayerOneCompactorCallForTest(next?: typeof runPlayerOneCompactorCall): void {
    compactionDeps.runPlayerOneCompactorCall = next ?? runPlayerOneCompactorCall;
  },
};
