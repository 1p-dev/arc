import fs from "node:fs";
import path from "node:path";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { FileOperations } from "@earendil-works/pi-coding-agent/core/compaction";
import { serializeConversation } from "@earendil-works/pi-coding-agent/core/compaction";
import type { CompactionPreparation } from "@earendil-works/pi-coding-agent/core/compaction/compaction";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent/core/extensions/types";
import { convertToLlm } from "@earendil-works/pi-coding-agent/core/messages";
import { sessionEntryToContextMessages, type SessionEntry } from "@earendil-works/pi-coding-agent/core/session-manager";
import { createRemoteSpeakerResolver } from "../../a2a/conversation/speaker-label.js";
import { extractSections } from "../../auto-reply/reply/post-compaction-context.js";
import { openBoundaryFile } from "../../infra/boundary-file-read.js";
import { recordLoopHolderAround } from "../../infra/loop-holders.js";
import { isOperatorDeviceEntry } from "../../infra/sidekick-session-lines.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { redactRunNoticeUrlInText } from "../../run-notice/redact.js";
import { extractKeywords, isQueryStopWordToken } from "../../search/query-expansion.js";
import { externalDirectChatOf } from "../../sessions/external-direct-chat.js";
import { readStampedTurnNo } from "../../sessions/external-user-input.js";
import {
  isFailedRestartResumeMessage,
  isNonSandboxedAccountFailoverEntry,
  isOutsideTurnHiddenSystemEntry,
} from "../../sessions/owner-failure-redaction.js";
import { isCardOnlySystemEntry } from "../../sessions/system-entry-reader.js";
import { applyAccountPlanCost } from "../account-plan-cost.js";
import { runWithAuthProfileRotation } from "../auth-profile-rotation.js";
import { placeMovingSession } from "../auth-profiles/place-moving-session.js";
import { accountMoveFacts } from "../auth-profiles/plan-reset.js";
import { loadAuthProfileStoreForRuntime } from "../auth-profiles/store.js";
import type { AuthProfileStore } from "../auth-profiles/types.js";
import {
  PLAYER_ONE_COMPACTION_CHECKPOINT_HEADINGS,
  PLAYER_ONE_COMPACTION_CHECKPOINT_TARGET_CHARS,
  PLAYER_ONE_COMPACTION_CHECKPOINT_TARGET_TOKENS,
  prefixCompactionMarkerToMessage,
  renderProvisionalCompactionEntryMarker,
  shortCompactionMarkerNonce,
  validateCheckpointStructure,
  type CompactionCoveredRange,
} from "../compaction-prompt.js";
import { hasMeaningfulConversationContent, isRealConversationMessage } from "../compaction-real-conversation.js";
import {
  applyForcedCompactionTurnCut,
  moveCompactionCut,
  resolveCompactionBranchBoundaryStart,
  resolveKeptPartStart,
} from "../compaction-turn-cut.js";
import {
  COMPACTION_PREPARE_SOURCE_LOOP_HOLDER,
  CompactionCheckpointInvalidError,
  type CompactionSummarizationInstructions,
  SAFETY_MARGIN,
  isOversizedForSummary,
  projectMessagesForCompaction,
  resolveContextWindowTokens,
  summarizeInStagesV2,
  warnIfCompactionArtifactExceedsSoftTarget,
} from "../compaction.js";
import { collectTextContentBlocks } from "../content-blocks.js";
import { isProviderKeyFromEnvironment } from "../model-auth-env.js";
import { resolveApiKeyForProvider } from "../model-auth.js";
import { describePiCredentialsLeftOut } from "../pi-auth-credentials.js";
import { persistSessionAccountMove } from "../pi-embedded-runner/run/session-last-turn-store.js";
import {
  annotateIncomingTeamChatMessagesForModel,
  type RemoteSpeakerLookup,
} from "../pi-embedded-runner/team-chat-model-context.js";
import { isOutsideOwnerViewTurn } from "../prompt/operator-section.js";
import { signInDestinationRefusal } from "../providers/sign-in-destination.js";
import { isVirtualAccountProfileId } from "../providers/virtual-account-adapter.js";
import { sessionSandboxedOrUnknown } from "../sandbox/runtime-status.js";
import { sanitizeForPromptLiteral, wrapUntrustedPromptDataBlock } from "../sanitize-for-prompt.js";
import {
  canonicalizeAssistantContent,
  repairToolUseResultPairing,
  stripToolResultDetails,
} from "../session-transcript-repair.js";
import { isPlanUsageNoticeMessage, isRedeliveredContextMessage } from "../system-message-context.js";
import { testHarnessContextHeaders } from "../test-harness/stream-wrapper.js";
import { readHeldRunTurnUseContext } from "../turn-origin.js";
import { resolveCompactionInstructions } from "./compaction-instructions.js";
import { recordCompactionRefusal } from "./compaction-refusal.js";
import { getCompactionSafeguardRuntime, type CompactionSafeguardRuntimeValue } from "./compaction-safeguard-runtime.js";

const log = createSubsystemLogger("compaction-safeguard");

/** Each of `provider`'s accounts and why pi holds no key for it, or undefined (no account, or the store unreadable). */
function describeCompactionAccountsLeftOut(provider: string, agentDir: string | undefined): string | undefined {
  try {
    const store = loadAuthProfileStoreForRuntime(agentDir, {
      readOnly: true,
      allowKeychainPrompt: false,
      mode: "canonical-no-external-sync",
    });
    return describePiCredentialsLeftOut(store, provider);
  } catch {
    return undefined;
  }
}

/** What the move means for a later way back to a plan; nothing when the accounts can't be read. */
function compactionMoveFacts(agentDir: string | undefined, from: string, to: string, modelId: string) {
  try {
    const store = loadAuthProfileStoreForRuntime(agentDir, {
      readOnly: true,
      allowKeychainPrompt: false,
      mode: "canonical-no-external-sync",
    });
    return accountMoveFacts({ store, from, to, modelId });
  } catch {
    return {};
  }
}

/**
 * The compactor's request headers, plus the test harness correlation headers
 * when the model is the harness. For every real provider the harness headers
 * are empty and the binding's headers go through untouched -- including
 * staying `undefined` -- so no live request changes shape.
 */
function withTestHarnessContext(
  headers: Record<string, string> | undefined,
  model: { provider: string },
  runtime: Pick<CompactionSafeguardRuntimeValue, "sessionKey" | "runId"> | undefined,
): Record<string, string> | undefined {
  const harness = testHarnessContextHeaders(model, {
    sessionKey: runtime?.sessionKey,
    runId: runtime?.runId,
  });
  return Object.keys(harness).length === 0 ? headers : { ...headers, ...harness };
}

// Track session managers that have already logged the missing-model warning to avoid log spam.
const missedModelWarningSessions = new WeakSet<object>();

const MAX_TOOL_FAILURES = 8;
const MAX_TOOL_FAILURE_CHARS = 240;
const COMPACTION_SUMMARY_TARGET_CHARS = PLAYER_ONE_COMPACTION_CHECKPOINT_TARGET_CHARS;
const MAX_FILE_OPS_SECTION_CHARS = 2_000;
const MAX_FILE_OPS_LIST_CHARS = 900;
const SUMMARY_TRUNCATED_MARKER = "\n\n[Compaction summary truncated to fit budget]";
const DEFAULT_RECENT_TURNS_PRESERVE = 3;
const DEFAULT_QUALITY_GUARD_MAX_RETRIES = 1;
const MAX_RECENT_TURNS_PRESERVE = 12;
const MAX_QUALITY_GUARD_MAX_RETRIES = 3;
const MAX_RECENT_TURN_TEXT_CHARS = 600;
const MAX_EXTRACTED_IDENTIFIERS = 12;
/** Only the tail of the seed text is searched: identifiers worth keeping are recent. */
const MAX_IDENTIFIER_SEED_CHARS = 64_000;
/** A whitespace-free token longer than this is a payload, not an identifier. */
const MAX_IDENTIFIER_TOKEN_CHARS = 512;
/**
 * Hex ids, URLs, absolute paths, Windows paths, host:port (or file:line) and
 * long numbers.
 *
 * Every alternative is linear from any start. The host:port one is the one
 * that was not (#776): `[A-Za-z0-9._-]+\.[A-Za-z0-9._/-]+:\d{1,5}` let both
 * greedy classes take a dot, so a long run of dots with no port after it was
 * retried at every split point from every start position: cubic, 4 s for
 * 2,000 dots and 38 s for 4,000, all of it blocked event loop. Now it may start only
 * where a run of name characters starts (the lookbehind), and its segments are
 * separated by single dots that no segment can contain, so there is one way to
 * read any input and a failure costs one pass.
 */
const OPAQUE_IDENTIFIER_RE =
  /([A-Fa-f0-9]{8,}|https?:\/\/\S+|\/[\w.-]{2,}(?:\/[\w.-]+)+|[A-Za-z]:\\[\w\\.-]+|(?<![A-Za-z0-9._-])[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)+(?:\/[A-Za-z0-9._-]*)*:\d{1,5}|\b\d{6,}\b)/g;
const MAX_UNTRUSTED_INSTRUCTION_CHARS = 4000;
const MAX_RETAINED_TRAIL_HINT_CHARS = 20_000;
const RETAINED_TRAIL_OMISSION_MARKER = "[Earlier retained trail omitted from this bounded view.]\n";
const MAX_ASK_OVERLAP_TOKENS = 12;
const MIN_ASK_OVERLAP_TOKENS_FOR_DOUBLE_MATCH = 3;
const REQUIRED_SUMMARY_SECTIONS = PLAYER_ONE_COMPACTION_CHECKPOINT_HEADINGS;
const STRICT_EXACT_IDENTIFIERS_INSTRUCTION =
  "For ## Exact identifiers, preserve literal values exactly as seen (IDs, URLs, file paths, ports, hashes, dates, times).";
const POLICY_OFF_EXACT_IDENTIFIERS_INSTRUCTION =
  "For ## Exact identifiers, include identifiers only when needed for continuity; do not enforce literal-preservation rules.";
const compactionSafeguardDeps = {
  summarizeInStagesV2,
  persistSessionAccountMove,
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
  retainedTrailMessages: AgentMessage[];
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

/**
 * Is this message excluded from compaction summaries?
 *
 * - Redelivered runtime context (`agent-turn-context`, `pinned-files`,
 *   `context-notice`): rewritten afresh after compaction rather than
 *   summarised (#888).
 * - Operator-device entries (`sidekick-mode-changed`, Sidekick surface
 *   attach/detach): live device lines are rewritten on the next eligible owner
 *   turn, and summarising them would carry paired-computer details into a
 *   compaction summary readable by later non-owner turns.
 * - Cards for the person alone (`isCardOnlySystemEntry`): the agent never read
 *   them, so its summary must not tell it.
 */
function isExcludedFromCompactionSummary(message: AgentMessage, omitOutside = false): boolean {
  return (
    isRedeliveredContextMessage(message) ||
    isOperatorDeviceEntry(message) ||
    isCardOnlySystemEntry(message) ||
    isPlanUsageNoticeMessage(message) ||
    isNonSandboxedAccountFailoverEntry(message) ||
    (omitOutside && isOutsideTurnHiddenSystemEntry(message))
  );
}

/**
 * The message a discarded entry contributes to the summariser's source, or
 * undefined for an entry that is only cited. A trailing-context copy is cited
 * and never summarised: it is the runtime's own context rather than anything
 * said, it would reach the summariser as `[User]: ...`, and the first call
 * after the compaction writes the current context afresh (#888). A
 * pinned-files copy and an operator-device entry are the same: excluded from
 * the summary while their entry ids remain in the covered range.
 */
function messageFromDiscardedEntry(entry: SessionEntry, omitOutside = false): AgentMessage | undefined {
  if (entry.type === "compaction") {
    return undefined;
  }
  const message = sessionEntryToContextMessages(entry)[0];
  if (!message || isExcludedFromCompactionSummary(message, omitOutside) || isFailedRestartResumeMessage(message)) {
    return undefined;
  }
  return message;
}

/** The messages the summariser reads: everything except redelivered context, operator-device, and failed restart-resume entries. */
function withoutExcludedCompactionMessages(messages: readonly AgentMessage[], omitOutside = false): AgentMessage[] {
  return messages.filter(
    (message) => !isExcludedFromCompactionSummary(message, omitOutside) && !isFailedRestartResumeMessage(message),
  );
}

/** The range a compaction replaces: its first and last entries, with their turn numbers and times. */
function coveredRangeOfDiscardedEntries(discardedEntries: readonly SessionEntry[]): CompactionCoveredRange | undefined {
  const firstEntry = discardedEntries[0];
  const lastEntry = discardedEntries.at(-1);
  const fromTs = firstEntry ? Date.parse(firstEntry.timestamp) : Number.NaN;
  const toTs = lastEntry ? Date.parse(lastEntry.timestamp) : Number.NaN;
  if (!firstEntry || !lastEntry || !Number.isSafeInteger(fromTs) || !Number.isSafeInteger(toTs) || fromTs > toTs) {
    return undefined;
  }
  return {
    firstEntryId: firstEntry.id,
    lastEntryId: lastEntry.id,
    ...(readStampedTurnNo(firstEntry) === undefined ? {} : { firstTurnNo: readStampedTurnNo(firstEntry) }),
    ...(readStampedTurnNo(lastEntry) === undefined ? {} : { lastTurnNo: readStampedTurnNo(lastEntry) }),
    fromTs,
    toTs,
  };
}

// The closing note of a summary made in advance. Pi shows a summary as "the
// conversation history before this point", but this one covers everything up
// to its cut, so a kept part that starts earlier shows its end again just after
// it, and the request to compact follows. Without the note, the next reply told
// the operator of a second compaction and of steps done twice (dev host, rolls
// 13 and 14).
const SUMMARY_NOTE_KEPT_PART_REPEATS =
  "Note from the runtime: the messages just after this summary repeat, word for word, the latest part of what it " +
  "covers, so a step both show happened once. A request to compact straight after them is the one this compaction " +
  "answered, not a second compaction.";
const SUMMARY_NOTE_NOTHING_REPEATED =
  "Note from the runtime: a request to compact straight after this summary is the one this compaction answered, " +
  "not a second compaction.";

/** The summary with its note, and with no note a model copied from an earlier summary. */
function withPrecomputedSummaryNote(summary: string, keptPartRepeatsItsEnd: boolean): string {
  let text = summary;
  for (const note of [SUMMARY_NOTE_KEPT_PART_REPEATS, SUMMARY_NOTE_NOTHING_REPEATED]) {
    text = text.split(note).join("");
  }
  const note = keptPartRepeatsItsEnd ? SUMMARY_NOTE_KEPT_PART_REPEATS : SUMMARY_NOTE_NOTHING_REPEATED;
  return `${text.trimEnd()}\n\n${note}`;
}

/**
 * The result for a summary a live attempt already made from the turn's own
 * request (private-repo/1p/plans/compaction-cache-reuse): nothing is sent to
 * a model here, only the range the summary replaces and the file lists are
 * worked out. Undefined when that range cannot be read from the branch.
 * `summaryEndEntryId` is the entry the summary was cut at, if known: a kept part
 * that starts before it repeats the summary's end.
 */
function buildPrecomputedSummaryResult(params: {
  summary: string;
  operationId: string;
  preparation: CompactionPreparation;
  branchEntries: readonly SessionEntry[];
  summaryEndEntryId?: string;
}) {
  const boundaryStart = resolveCompactionBranchBoundaryStart(params.branchEntries);
  const firstKeptEntryIndex = params.branchEntries.findIndex(
    (entry, index) => index >= boundaryStart && entry.id === params.preparation.firstKeptEntryId,
  );
  const coveredRange =
    firstKeptEntryIndex > boundaryStart
      ? coveredRangeOfDiscardedEntries(params.branchEntries.slice(boundaryStart, firstKeptEntryIndex))
      : undefined;
  if (!coveredRange) {
    return undefined;
  }
  const { readFiles, modifiedFiles } = computeFileLists(params.preparation.fileOps);
  const keptPartRepeatsItsEnd =
    params.summaryEndEntryId !== undefined && params.summaryEndEntryId !== params.preparation.firstKeptEntryId;
  return {
    compaction: {
      summary: redactRunNoticeUrlInText(withPrecomputedSummaryNote(params.summary, keptPartRepeatsItsEnd)),
      firstKeptEntryId: params.preparation.firstKeptEntryId,
      tokensBefore: params.preparation.tokensBefore, // secret-scan-ok -- token count
      details: { readFiles, modifiedFiles, operationId: params.operationId, coveredRange },
    },
  };
}

function buildMarkedCompactionSource(params: {
  preparation: CompactionPreparation;
  branchEntries: readonly SessionEntry[];
  operationId: string;
  omitOutside?: boolean;
}): MarkedCompactionSourceResult {
  const omitOutside = params.omitOutside === true;
  const boundaryStart = resolveCompactionBranchBoundaryStart(params.branchEntries);
  const firstKeptEntryIndex = params.branchEntries.findIndex(
    (entry, index) => index >= boundaryStart && entry.id === params.preparation.firstKeptEntryId,
  );
  if (firstKeptEntryIndex < 0) {
    return { ok: false, reason: "first_kept_entry_missing" };
  }
  const discardedEntries = params.branchEntries.slice(boundaryStart, firstKeptEntryIndex);
  if (discardedEntries.length === 0) {
    return { ok: false, reason: "empty_discarded_range" };
  }
  let retainedTrailMessages: AgentMessage[];
  try {
    retainedTrailMessages = withoutExcludedCompactionMessages(
      params.branchEntries.slice(firstKeptEntryIndex).flatMap((entry) => sessionEntryToContextMessages(entry)),
      omitOutside,
    );
  } catch {
    return { ok: false, reason: "preparation_entry_identity_mismatch" };
  }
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
      const projectedMessage = messageFromDiscardedEntry(entry, omitOutside);
      if (!projectedMessage) {
        continue;
      }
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
  if (sources.length === 0) {
    return { ok: false, reason: "empty_serialized_range" };
  }
  if (pendingMarkerEntries.length > 0) {
    sources.at(-1)?.markerEntries.push(...pendingMarkerEntries);
  }

  const historyMessages = withoutExcludedCompactionMessages(params.preparation.messagesToSummarize, omitOutside);
  const expectedMessages = [
    ...historyMessages,
    ...withoutExcludedCompactionMessages(params.preparation.turnPrefixMessages, omitOutside),
  ];
  if (sources.length !== expectedMessages.length) {
    return { ok: false, reason: "preparation_entry_count_mismatch" };
  }

  const projectedMessages = projectMessagesForCompaction(expectedMessages);
  const markedMessages: AgentMessage[] = [];
  const originalMessageByMarkedMessage = new Map<AgentMessage, AgentMessage>();
  try {
    for (let index = 0; index < sources.length; index += 1) {
      const source = sources[index];
      const expectedMessage = expectedMessages[index];
      const projectedMessage = projectedMessages[index];
      if (!source || !expectedMessage || !projectedMessage) {
        return { ok: false, reason: "preparation_entry_count_mismatch" };
      }
      const sourceMessageContent =
        source.entry.type === "message" ? (source.entry.message as { content?: unknown }).content : undefined;
      if (
        (source.entry.type === "message" && sourceMessageContent != null && expectedMessage !== source.entry.message) ||
        ((source.entry.type !== "message" || sourceMessageContent == null) &&
          expectedMessage.role !== source.projectedMessage.role)
      ) {
        return { ok: false, reason: "preparation_entry_identity_mismatch" };
      }
      // Citation seams sit at the USER<->AGENT boundary, not on every message.
      //
      // Per-message markers made Player One's envelope scale with MESSAGE COUNT while
      // the base prompt it sheds stays constant, which inverted the design's
      // core invariant -- "shed more than we add" -- on any long session
      // (measured: ~1,358 markers ~= 35-45k tokens on the thread that first
      // failed; at boundaries the same thread carries ~70). Assistant and
      // toolResult messages are one agent lane: a marker between a tool call
      // and its result buys nothing a turn-level citation does not.
      const lane = projectedMessage.role === "user" ? "user" : "agent";
      const previousLane = index === 0 ? undefined : projectedMessages[index - 1]?.role === "user" ? "user" : "agent";
      const startsBoundary = lane !== previousLane;
      // The FINAL unit is always marked even mid-lane: checkpoint citations are
      // ranges, and without a citable last id no range can span to the end of
      // the covered prefix -- the acceptance's span check caught exactly that.
      const isFinalUnit = index === sources.length - 1;
      if (!startsBoundary && !isFinalUnit) {
        markedMessages.push(projectedMessage);
        originalMessageByMarkedMessage.set(projectedMessage, expectedMessage);
        continue;
      }
      const markerBlock = source.markerEntries
        .map((entry) =>
          renderProvisionalCompactionEntryMarker({
            entryId: entry.id,
            turnNo: readStampedTurnNo(entry),
            timestamp: entry.timestamp,
            nonce: shortCompactionMarkerNonce(params.operationId),
          }),
        )
        .join("\n");
      const markedMessage = prefixCompactionMarkerToMessage(projectedMessage, markerBlock);
      markedMessages.push(markedMessage);
      originalMessageByMarkedMessage.set(markedMessage, expectedMessage);
    }
  } catch {
    return { ok: false, reason: "invalid_entry_timestamp" };
  }

  const coveredRange = coveredRangeOfDiscardedEntries(discardedEntries);
  if (!coveredRange) {
    return { ok: false, reason: "invalid_entry_timestamp" };
  }
  const historyMessageCount = historyMessages.length;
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
      retainedTrailMessages,
    },
  };
}

function buildRetainedTrailContinuityHint(
  retainedTrailMessages: readonly AgentMessage[],
  resolveSpeaker?: RemoteSpeakerLookup,
): string | undefined {
  if (retainedTrailMessages.length === 0) {
    return undefined;
  }
  const serialized = serializeConversation(
    convertToLlm(
      stripToolResultDetails(
        canonicalizeAssistantContent(
          annotateIncomingTeamChatMessagesForModel(
            projectMessagesForCompaction([...retainedTrailMessages]),
            resolveSpeaker,
          ),
        ),
      ),
    ),
  ).trim();
  if (!serialized) {
    return undefined;
  }
  const body =
    serialized.length <= MAX_RETAINED_TRAIL_HINT_CHARS
      ? serialized
      : `${RETAINED_TRAIL_OMISSION_MARKER}${serialized.slice(
          -(MAX_RETAINED_TRAIL_HINT_CHARS - RETAINED_TRAIL_OMISSION_MARKER.length),
        )}`;
  return wrapUntrustedPromptDataBlock({
    label: "Retained trail (remains verbatim after compaction)",
    text: body,
    maxChars: MAX_RETAINED_TRAIL_HINT_CHARS,
  });
}

function composeContinuityHints(...hints: Array<string | undefined>): string | undefined {
  const present = hints.map((hint) => hint?.trim()).filter((hint): hint is string => Boolean(hint));
  return present.length > 0 ? present.join("\n\n") : undefined;
}

function clampNonNegativeInt(value: unknown, fallback: number): number {
  const normalized = typeof value === "number" && Number.isFinite(value) ? value : fallback;
  return Math.max(0, Math.floor(normalized));
}

function resolveRecentTurnsPreserve(value: unknown): number {
  return Math.min(MAX_RECENT_TURNS_PRESERVE, clampNonNegativeInt(value, DEFAULT_RECENT_TURNS_PRESERVE));
}

function resolveQualityGuardMaxRetries(value: unknown): number {
  return Math.min(MAX_QUALITY_GUARD_MAX_RETRIES, clampNonNegativeInt(value, DEFAULT_QUALITY_GUARD_MAX_RETRIES));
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
    .replaceAll("<player-one-entry", "&lt;player-one-entry");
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
    typeof record.exitCode === "number" && Number.isFinite(record.exitCode) ? record.exitCode : undefined;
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
      typeof toolResult.toolName === "string" && toolResult.toolName.trim() ? toolResult.toolName : "tool";
    const rawText = extractToolResultText(toolResult.content);
    const meta = formatToolFailureMeta(toolResult.details);
    const normalized = normalizeFailureText(rawText);
    const summary = truncateFailureText(normalized || (meta ? "failed" : "failed (no output)"), MAX_TOOL_FAILURE_CHARS);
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
  const modifiedSection = formatBoundedFileList("modified-files", modifiedFiles, MAX_FILE_OPS_LIST_CHARS);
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

function capCompactionSummary(summary: string, maxChars: number): string {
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

function capCompactionSummaryPreservingSuffix(summaryBody: string, suffix: string, maxChars: number): string {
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
  const parts = [...typeCounts.entries()].map(([type, count]) => (count > 1 ? `${type} x${count}` : type));
  return `[non-text content: ${parts.join(", ")}]`;
}

function splitPreservedRecentTurns(params: {
  messages: AgentMessage[];
  recentTurnsPreserve: number;
  repairToolPairing?: boolean;
}): { summarizableMessages: AgentMessage[]; preservedMessages: AgentMessage[] } {
  const preserveTurns = Math.min(MAX_RECENT_TURNS_PRESERVE, clampNonNegativeInt(params.recentTurnsPreserve, 0));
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

  let preservedStartIndex = -1;
  if (userIndexes.length >= preserveTurns) {
    preservedStartIndex = userIndexes[userIndexes.length - preserveTurns] ?? -1;
  } else {
    const fallbackMessageCount = preserveTurns * 2;
    const fallbackStart = Math.max(0, conversationIndexes.length - fallbackMessageCount);
    preservedStartIndex = conversationIndexes[fallbackStart] ?? -1;
  }
  if (preservedStartIndex < 0) {
    return { summarizableMessages: params.messages, preservedMessages: [] };
  }
  const preservedIndexSet = new Set<number>();
  for (let index = preservedStartIndex; index < params.messages.length; index += 1) {
    preservedIndexSet.add(index);
  }
  const summarizableMessages = params.messages.filter((_, idx) => !preservedIndexSet.has(idx));
  // Preserving recent assistant turns can orphan downstream toolResult messages.
  // Repair pairings here so compaction summarization doesn't trip strict providers.
  const repairedSummarizableMessages =
    params.repairToolPairing === false
      ? summarizableMessages
      : repairToolUseResultPairing(summarizableMessages).messages;
  const preservedMessages = params.messages.filter((_, idx) => preservedIndexSet.has(idx));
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
      const nonTextPlaceholder = formatNonTextPlaceholder((message as { content?: unknown }).content);
      const rendered = text && nonTextPlaceholder ? `${text}\n${nonTextPlaceholder}` : text || nonTextPlaceholder;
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
  const identifierSectionInstruction = resolveExactIdentifierSectionInstruction(summarizationInstructions);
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
    const customPolicy = sanitizeOperatorCompactionInstruction(summarizationInstructions.identifierInstructions);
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
  if (!normalized) {
    return "";
  }
  return normalized.slice(0, MAX_UNTRUSTED_INSTRUCTION_CHARS).replaceAll("<", "&lt;").replaceAll(">", "&gt;");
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
  if (!ask) {
    return "";
  }
  const capped = ask.length > 1_000 ? `${ask.slice(0, 997)}...` : ask;
  return `\n\n## Latest pending user ask\n- ${capped}`;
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
    .toSorted((left, right) => DETERMINISTIC_SECTION_PRIORITY[left.kind] - DETERMINISTIC_SECTION_PRIORITY[right.kind]);
  if (!validateCheckpointStructure(params.checkpoint).safeToDiscard) {
    return null;
  }
  const finalCheckpoint = appendSummarySection(params.checkpoint, renderSuffix(sections));
  return { checkpoint: finalCheckpoint, partial: false };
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
  // No alternative can match whitespace, so matching token by token finds what
  // matching the whole text would; the two caps turn "linear" into a bound that
  // holds for any input, however hostile.
  const matches: string[] = [];
  for (const token of text.slice(-MAX_IDENTIFIER_SEED_CHARS).split(/\s+/)) {
    if (token.length === 0 || token.length > MAX_IDENTIFIER_TOKEN_CHARS) {
      continue;
    }
    for (const match of token.matchAll(OPAQUE_IDENTIFIER_RE)) {
      matches.push(match[0]);
    }
  }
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
  const askTokens = Array.from(new Set(tokenizeAskOverlapText(latestAsk))).slice(0, MAX_ASK_OVERLAP_TOKENS);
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
    const missingIdentifiers = params.identifiers.filter((id) => !summaryIncludesIdentifier(params.summary, id));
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

/**
 * Whatever cut was chosen, by Player One's policy, by a live attempt's own
 * compaction call or by Pi, the continued conversation opens with some of the
 * old one, word for word (operator, 2026-11-11). A cut that keeps less than
 * the minimum, or no reply, is moved back; one that keeps enough is left alone.
 */
function withMinimumKeptPart(params: {
  preparation: CompactionPreparation;
  branchEntries: readonly SessionEntry[];
  keepTokens: number;
  operationId?: string;
}): CompactionPreparation {
  const { preparation } = params;
  const keptPart = resolveKeptPartStart({
    entries: params.branchEntries,
    firstKeptEntryId: preparation.firstKeptEntryId,
    keepTokens: params.keepTokens, // secret-scan-ok -- token count
  });
  const shortNote = keptPart.short ? ` short=${keptPart.short}` : "";
  if (keptPart.firstKeptEntryId === preparation.firstKeptEntryId) {
    if (keptPart.short) {
      log.info(
        `[compaction-safeguard] keptPart unchanged operationId=${params.operationId ?? "unknown"} ` +
          `kept=${keptPart.keptTokens} minimum=${params.keepTokens}${shortNote}`,
      );
    }
    return preparation;
  }
  const moved = moveCompactionCut({
    preparation,
    branchEntries: params.branchEntries,
    firstKeptEntryId: keptPart.firstKeptEntryId,
  });
  if (!moved.ok) {
    log.warn(
      `[compaction-safeguard] keptPart could not move operationId=${params.operationId ?? "unknown"} ` +
        `to=${keptPart.firstKeptEntryId} reason=${moved.reason}`,
    );
    return preparation;
  }
  log.info(
    `[compaction-safeguard] keptPartMovedBack operationId=${params.operationId ?? "unknown"} ` +
      `from=${preparation.firstKeptEntryId} to=${keptPart.firstKeptEntryId} ` +
      `kept=${keptPart.keptTokens} minimum=${params.keepTokens}${shortNote}`,
  );
  return moved.preparation;
}

/**
 * Where pi's registry found the provider's auth ("environment" when pi read a
 * variable itself), or undefined when the registry cannot say.
 */
function registryAuthSource(registry: unknown, provider: string): string | undefined {
  const status = (registry as { getProviderAuthStatus?: (id: string) => { source?: unknown } } | undefined)
    ?.getProviderAuthStatus;
  if (typeof status !== "function") {
    return undefined;
  }
  try {
    const source = status.call(registry, provider)?.source;
    return typeof source === "string" ? source : undefined;
  } catch {
    return undefined;
  }
}

/** The provider's connection as chat's dispatch resolves it, or undefined when it has none. */
async function resolveConnectionAuth(
  provider: string,
  modelId: string | undefined,
  cfg: Parameters<typeof resolveApiKeyForProvider>[0]["cfg"],
  agentDir: string | undefined,
  runId: string | undefined,
  poolId: string | undefined,
  allowedProfileIds: readonly string[] | undefined,
  operatorPickedModel: boolean,
): Promise<Awaited<ReturnType<typeof resolveApiKeyForProvider>> | undefined> {
  try {
    // The account is chosen for the turn this compaction is part of, unattended or from outside (T-1206).
    const turnContext = readHeldRunTurnUseContext(runId);
    return await resolveApiKeyForProvider({
      provider,
      ...(modelId ? { modelId } : {}),
      cfg,
      agentDir,
      routableFor: "chat",
      ...(poolId ? { poolId } : {}),
      ...(allowedProfileIds !== undefined ? { allowedProfiles: allowedProfileIds } : {}),
      ...(operatorPickedModel ? { use: "on-purpose" as const } : {}),
      ...(turnContext ? { turnContext } : {}),
    });
  } catch {
    return undefined;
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
        recordCompactionRefusal({
          operationId: runtime.activeOperationId,
          outcome: "skipped",
          reason: `forced cut not atomic (${adjusted.reason})`,
        });
        return { cancel: true };
      }
      preparation = adjusted.preparation;
    }
    if (runtime?.keptPartMinimumTokens) {
      preparation = withMinimumKeptPart({
        preparation,
        branchEntries: event.branchEntries,
        keepTokens: runtime.keptPartMinimumTokens, // secret-scan-ok -- token count
        operationId: runtime.activeOperationId,
      });
    }
    if (runtime?.precomputedSummary && runtime.activeOperationId) {
      const precomputed = buildPrecomputedSummaryResult({
        summary: runtime.precomputedSummary,
        operationId: runtime.activeOperationId,
        preparation,
        branchEntries: event.branchEntries,
        summaryEndEntryId: runtime.forcedFirstKeptEntryId,
      });
      if (precomputed) {
        return precomputed;
      }
      // The range it replaces could not be read: the compactor below makes its own summary.
      log.warn(
        `[compaction-safeguard] precomputed summary could not be placed; compacting here instead ` +
          `operationId=${runtime.activeOperationId}`,
      );
    }
    const omitOutside = Boolean(
      runtime?.sessionKey &&
      isOutsideOwnerViewTurn({
        cfg: runtime.cfg,
        sessionKey: runtime.sessionKey,
        runId: runtime.runId,
        sandboxed:
          Boolean(runtime.cfg && externalDirectChatOf(runtime.sessionKey)) &&
          sessionSandboxedOrUnknown({ cfg: runtime.cfg, sessionKey: runtime.sessionKey }),
      }),
    );
    const hasRealSummarizable = withoutExcludedCompactionMessages(preparation.messagesToSummarize, omitOutside).some(
      (message, index, messages) => isRealConversationMessage(message, messages, index),
    );
    const hasRealTurnPrefix = withoutExcludedCompactionMessages(preparation.turnPrefixMessages, omitOutside).some(
      (message, index, messages) => isRealConversationMessage(message, messages, index),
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
      const fallbackSummary = redactRunNoticeUrlInText(buildStructuredFallbackSummary(preparation.previousSummary));
      return {
        compaction: {
          summary: fallbackSummary,
          firstKeptEntryId: preparation.firstKeptEntryId,
          tokensBefore: preparation.tokensBefore,
        },
      };
    }
    const { readFiles, modifiedFiles } = computeFileLists(preparation.fileOps);

    // Model resolution: ctx.model is undefined in compact.ts workflow (extensionRunner.initialize() is never called).
    // Fall back to runtime.model which is explicitly passed when building extension paths.
    const customInstructions = resolveCompactionInstructions(eventInstructions, runtime?.customInstructions);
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
      recordCompactionRefusal({
        operationId: runtime?.activeOperationId,
        outcome: "skipped",
        reason: "no compaction model resolved",
      });
      return { cancel: true };
    }

    const auth = await ctx.modelRegistry.getApiKeyAndHeaders(model);
    const registryKey = auth.ok ? auth.apiKey : undefined;
    if (!registryKey) {
      // pi holds no key for a provider whose every account is off in Arc, turned off, suspended or cooling down
      // (pi-auth-credentials.ts, T-1207): say which accounts and why, and keep the history.
      const leftOut = describeCompactionAccountsLeftOut(model.provider, runtime?.agentDir);
      log.warn(
        `Compaction safeguard: no API key available; cancelling compaction to preserve history.` +
          (leftOut ? ` provider=${model.provider} accounts=${leftOut}` : ""),
      );
      recordCompactionRefusal({
        operationId: runtime?.activeOperationId,
        outcome: "skipped",
        reason: leftOut ? `no usable account for ${model.provider}: ${leftOut}` : "no API key for the compaction model",
      });
      return { cancel: true };
    }
    // pi's registry falls back to a key in the environment for a provider with
    // no credential it holds, under names of its own as well as ours, and a
    // provider key in the environment never calls a provider (plan
    // one-provider-connection, phase 7). When pi says its key came from the
    // environment, or the key is one the environment holds, the call takes
    // the connection's key from chat's dispatch instead, and with no
    // connection it is refused. Bedrock on the host's AWS chain keeps pi's
    // ambient marker: the AWS SDK signs the call.
    const authSource = registryAuthSource(ctx.modelRegistry, model.provider);
    let connectionKey: string | undefined;
    if (
      authSource === "environment" ||
      authSource === "models_json_key" ||
      authSource === "models_json_command" ||
      isProviderKeyFromEnvironment(registryKey)
    ) {
      const connection = await resolveConnectionAuth(
        model.provider,
        model.id,
        runtime?.cfg,
        runtime?.agentDir,
        runtime?.runId,
        runtime?.poolId,
        runtime?.allowedProfileIds,
        runtime?.operatorPickedModel === true,
      );
      if (!connection) {
        log.warn("Compaction safeguard: the compaction model's provider is not connected; cancelling compaction.");
        recordCompactionRefusal({
          operationId: runtime?.activeOperationId,
          outcome: "skipped",
          reason: "the compaction model's provider is not connected",
        });
        return { cancel: true };
      }
      // The connection's account may be a sign-in, sent here with the session's model: held to its provider's own
      // service and API, as at every other dispatch (sign-in-destination.ts).
      if (signInDestinationRefusal(model, connection.mode)) {
        log.warn(
          "Compaction safeguard: the connection's sign-in may not go to the compaction model's address; cancelling compaction.",
        );
        recordCompactionRefusal({
          operationId: runtime?.activeOperationId,
          outcome: "skipped",
          reason: "the connection's sign-in may not go to the compaction model's address",
        });
        return { cancel: true };
      }
      if (connection.mode !== "aws-sdk") {
        if (!connection.apiKey) {
          log.warn("Compaction safeguard: the compaction model's provider has no usable key; cancelling compaction.");
          recordCompactionRefusal({
            operationId: runtime?.activeOperationId,
            outcome: "skipped",
            reason: "the compaction model's provider is not connected",
          });
          return { cancel: true };
        }
        connectionKey = connection.apiKey;
      }
    }
    const apiKey: string = connectionKey ?? registryKey;

    try {
      const modelContextWindow = resolveContextWindowTokens(model);
      const contextWindowTokens = runtime?.contextWindowTokens ?? modelContextWindow;

      let messagesToSummarize = preparation.messagesToSummarize;
      const compactorOutputAllowances = {
        checkpointOutputAllowanceTokens: runtime?.checkpointOutputAllowanceTokens,
      };
      const operationId = runtime?.activeOperationId;
      if (!operationId) {
        log.warn("Compaction safeguard: missing active operation id; retaining history.");
        recordCompactionRefusal({ outcome: "skipped", reason: "missing active operation id" });
        return { cancel: true };
      }
      // Trailing-context, pinned-files, and operator-device entries are not
      // conversation content: the latest ask and identifiers come from what was said.
      const originalMessages = withoutExcludedCompactionMessages(
        [...preparation.messagesToSummarize, ...preparation.turnPrefixMessages],
        omitOutside,
      );
      const qualityGuardEnabled = runtime?.qualityGuardEnabled ?? false;
      // Nothing from here to the provider call yields, so each synchronous step
      // is charged to one name the event-loop monitor can report (#776).
      const prepareSource = <T>(run: () => T): T =>
        recordLoopHolderAround(() => COMPACTION_PREPARE_SOURCE_LOOP_HOLDER, run);
      // Only the quality guard reads the ask and the identifiers, and it is off
      // by default: computing them anyway is how a regex over the last ten
      // messages came to cost every compaction its time (#776).
      const latestUserAsk = qualityGuardEnabled ? extractLatestUserAsk(originalMessages) : null;
      const identifiers = qualityGuardEnabled
        ? prepareSource(() =>
            extractOpaqueIdentifiers(
              originalMessages
                .slice(-10)
                .map((message) => extractMessageText(message))
                .filter(Boolean)
                .join("\n"),
            ),
          )
        : [];
      const markedSource = prepareSource(() =>
        buildMarkedCompactionSource({ preparation, branchEntries: event.branchEntries, operationId, omitOutside }),
      );
      if (!markedSource.ok) {
        log.warn(
          `Compaction safeguard: marker preparation failed; retaining history ` +
            `operationId=${operationId} reason=${markedSource.reason}.`,
        );
        recordCompactionRefusal({
          operationId,
          outcome: "skipped",
          reason: `marker preparation failed (${markedSource.reason})`,
        });
        return { cancel: true };
      }
      preparation = markedSource.source.preparation;
      messagesToSummarize = preparation.messagesToSummarize;
      const managedTurnPrefixMessages = preparation.turnPrefixMessages;
      const operationCoveredRange = markedSource.source.coveredRange;
      const resolveSpeaker = createRemoteSpeakerResolver(runtime?.sessionKey);
      const retainedTrailContinuityHint = prepareSource(() =>
        buildRetainedTrailContinuityHint(markedSource.source.retainedTrailMessages, resolveSpeaker),
      );
      const instructionBlocks = buildV2CompactionInstructionBlocks(customInstructions, summarizationInstructions);
      const summaryInstructions = runtime?.reportInstructions
        ? sanitizeOperatorCompactionInstruction(runtime.reportInstructions)
        : undefined;
      const summaryMessages = [...messagesToSummarize, ...managedTurnPrefixMessages];
      // Compaction dispatches directly, so it never inherited the runner's
      // account failover: one dead credential meant every compaction on the
      // session failed while ordinary turns rotated past it. Each candidate
      // account gets one full attempt; a non-auth failure (an overflow, say)
      // still propagates from the first.
      //
      // Account placement, part 6: a compaction runs on the turn's own
      // account, where the conversation is cached. When that account fails or
      // is limited it moves rather than stops (Frank, 25 Nov 2026), through the
      // placer, and the account it moved to is written on the row as the
      // session's, so the next turn runs where the compaction just cached.
      let servedOn: string | undefined;
      const summaryArtifacts = await runWithAuthProfileRotation({
        model,
        cfg: runtime?.cfg,
        agentDir: runtime?.agentDir,
        workspaceDir: runtime?.workspaceDir,
        preferredProfileId: runtime?.authProfileId,
        ...(runtime?.authProfilePlaced ? { preferredPlaced: true } : {}),
        ...(runtime?.poolId ? { poolId: runtime.poolId } : {}),
        ...(runtime?.allowedProfileIds !== undefined ? { allowedProfiles: runtime.allowedProfileIds } : {}),
        ...(runtime?.operatorPickedModel ? { use: "on-purpose" as const } : {}),
        chooseMove: (available: readonly string[], store: AuthProfileStore) =>
          placeMovingSession({
            cfg: runtime?.cfg,
            store,
            provider: model.provider,
            among: available,
            ...(runtime?.poolId ? { poolId: runtime.poolId } : {}),
          }),
        // The turn's key carries its account when that account is a router's, so a store with no account for the
        // provider sends it through the router or refuses it, never untagged to the provider's own host (T-1206).
        fallback: {
          apiKey,
          ...(runtime?.authProfileId && isVirtualAccountProfileId(runtime.authProfileId)
            ? { profileId: runtime.authProfileId }
            : {}),
        },
        inheritedHeaders: auth.ok ? auth.headers : undefined,
        onEvent: (event) => {
          if (event.kind === "rotate") {
            log.warn(
              `[compaction] auth profile "${event.from}" failed (${event.reason}); ` +
                `rotating to "${event.to}": ${event.message}`,
            );
            return;
          }
          if (event.kind === "probe") {
            log.warn(
              `[compaction] every auth profile for ${model.provider} is in cooldown; ` +
                `probing "${event.profileId}" rather than abandoning the compaction`,
            );
            return;
          }
          if (event.kind === "resolve_failed") {
            log.warn(
              `[compaction] could not resolve a credential for auth profile ` +
                `"${event.profileId}": ${event.message}`,
            );
            return;
          }
          if (event.kind === "refresh_rescue") {
            log.warn(
              `[compaction] auth profile "${event.profileId}" hit a stale-token auth failure; ` +
                (event.outcome === "refreshed"
                  ? `refreshed in place, retrying the same account`
                  : `its refresh failed too, proceeding to bench and rotate`),
            );
            return;
          }
          log.warn(
            `[compaction] no usable ${model.provider} account left after ${event.tried} ` +
              `attempt(s); last failure: ${event.message}`,
          );
        },
        attempt: (binding) => {
          servedOn = binding.profileId;
          return compactionSafeguardDeps.summarizeInStagesV2({
            ...(binding.profileId ? { authProfileId: binding.profileId } : {}),
            messages: summaryMessages,
            // Priced as THIS binding's account, from the listed price: a
            // rotation off a plan account onto a per-token one records the
            // listed price, and the other way round records zero.
            model: applyAccountPlanCost(
              {
                ...(binding.baseUrl ? { ...model, baseUrl: binding.baseUrl } : model),
                cost: runtime?.listedCost ?? model.cost,
              },
              binding,
              { agentDir: runtime?.agentDir },
            ),
            apiKey: binding.apiKey ?? apiKey, // secret-scan-ok -- rotated credential for this attempt
            headers: withTestHarnessContext(binding.headers, model, runtime),
            signal,
            ...compactorOutputAllowances,
            contextWindow: contextWindowTokens,
            previousSummary: preparation.previousSummary,
            instructionBlocks,
            reportInstructions: summaryInstructions,
            variant: preparation.isSplitTurn ? "split_turn" : undefined,
            continuityHints: retainedTrailContinuityHint,
            expectedNonce: shortCompactionMarkerNonce(operationId),
            ...(runtime?.sessionKey ? { sessionKey: runtime.sessionKey } : {}),
            resolveSpeaker,
            sourceUntrusted: runtime?.compactorSourceUntrusted === true,
          });
        },
      });
      const turnAccount = runtime?.authProfileId;
      if (turnAccount && servedOn && servedOn !== turnAccount && !runtime?.keepSessionAccount) {
        await compactionSafeguardDeps.persistSessionAccountMove({
          config: runtime?.cfg,
          sessionKey: runtime?.sessionKey,
          from: turnAccount,
          to: servedOn,
          cause: "compaction",
          facts: compactionMoveFacts(runtime?.agentDir, turnAccount, servedOn, model.id),
        });
      }
      const summary = summaryArtifacts.checkpoint;
      warnIfCompactionArtifactExceedsSoftTarget({
        artifact: "checkpoint",
        text: summary,
        targetTokens: runtime?.checkpointOutputAllowanceTokens ?? PLAYER_ONE_COMPACTION_CHECKPOINT_TARGET_TOKENS,
      });
      if (qualityGuardEnabled) {
        const guardedQuality = auditSummaryQuality({
          summary,
          identifiers,
          latestAsk: latestUserAsk,
          identifierPolicy,
        });
        if (!guardedQuality.ok) {
          throw new CompactionCheckpointInvalidError(guardedQuality.reasons);
        }
      }
      return {
        compaction: {
          summary: redactRunNoticeUrlInText(summary),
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
      const operationId = runtime?.activeOperationId;
      if (error instanceof CompactionCheckpointInvalidError) {
        log.warn(`Compaction outcome=${error.outcome}; cancelling compaction to preserve history: ${message}`);
        // The reasons, not `outcome`: that is the same constant for every
        // refusal, and the chat showed "unsafe_to_discard" for all of them.
        recordCompactionRefusal({
          operationId,
          outcome: "failed",
          reason: `checkpoint invalid: ${error.reasons.join(", ")}`,
        });
      } else if (error instanceof Error && error.name === "AbortError") {
        log.warn(`Compaction cancelled; preserving history: ${message}`);
        recordCompactionRefusal({ operationId, outcome: "cancelled", reason: "aborted" });
      } else {
        log.warn(`Compaction outcome=compaction_failed; cancelling to preserve history: ${message}`);
        recordCompactionRefusal({ operationId, outcome: "failed", reason: message });
      }
      return { cancel: true };
    }
  });
}

export const __testing = {
  setSummarizeInStagesV2ForTest(next?: typeof summarizeInStagesV2) {
    compactionSafeguardDeps.summarizeInStagesV2 = next ?? summarizeInStagesV2;
  },
  setPersistSessionAccountMoveForTest(next?: typeof persistSessionAccountMove) {
    compactionSafeguardDeps.persistSessionAccountMove = next ?? persistSessionAccountMove;
  },
  buildMarkedCompactionSource,
  buildRetainedTrailContinuityHint,
  composeContinuityHints,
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
  isOversizedForSummary,
  readWorkspaceContextForSummary,
  hasMeaningfulConversationContent,
  isRealConversationMessage,
  SAFETY_MARGIN,
  COMPACTION_SUMMARY_TARGET_CHARS,
  MAX_FILE_OPS_SECTION_CHARS,
  MAX_RETAINED_TRAIL_HINT_CHARS,
  MAX_FILE_OPS_LIST_CHARS,
  SUMMARY_TRUNCATED_MARKER,
} as const;
