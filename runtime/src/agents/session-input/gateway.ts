import fs from "node:fs";
import path from "node:path";
import { createRemoteSpeakerResolver } from "../../a2a/conversation/speaker-label.js";
import { harnessTurnIsComing, steerIntoHarnessTurnWhenItStarts } from "../../acp/harness-steer.js";
import type { PlayerOneConfig } from "../../config/config.js";
import { resolveSessionFilePath } from "../../config/sessions.js";
import {
  preflightEngramRunAdmission,
  releaseReservedEngramSessionInputAdmission,
  reserveEngramSessionInputAdmission,
} from "../../engram/admission.js";
import { getEngramCoordinator } from "../../engram/coordinator.js";
import { isEngramAgentId } from "../../engram/runtime-policy.js";
import { persistChatRequestFailureInSessionLane } from "../../gateway/chat-request-failure.js";
import {
  appendInlineUserTurnRejectionSystemEntry,
  getInlineUserTurnRejection,
  INLINE_USER_TURN_LIMIT_BYTES,
  InlineUserTurnRejectedError,
} from "../../gateway/inline-user-turn-limit.js";
import { ownRunFailureReason } from "../../gateway/run-failure-reason.js";
import { ensureSessionInputTarget } from "../../gateway/session-input-target.js";
import {
  isSessionHalted,
  liftSessionHalt,
  resolveTurnSenderSession,
  sessionKeyWaitsForReset,
} from "../../gateway/session-lifecycle-state.js";
import { loadSessionEntry } from "../../gateway/session-utils.js";
import { appendSystemEntryInSessionLane } from "../../gateway/system-entry.js";
import { onAgentEvent } from "../../infra/agent-events.js";
import { readAgentRunRefusedBeforeWork } from "../../infra/agent-run-work.js";
import { holdLoopForMethods, recordLoopHolderAround } from "../../infra/loop-holders.js";
import { getJournalDb, runJournalDbWrite } from "../../journal/database.js";
import {
  clearOpenWaitEscalatedMarks,
  clearOpenWaitToldMarks,
  clearStaleWaitFlags,
  filterStillLatestOpenWaitEntryIds,
} from "../../journal/open-waits.js";
import { inWriteTransaction } from "../../journal/write-entry.js";
import { lockGrantClaimId } from "../../locks/notice.js";
import { isLockClaimHeld } from "../../locks/store.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import {
  buildLargeTranscriptReferenceMessage,
  completeWorkspaceAttachmentPreparation,
  failWorkspaceAttachmentPreparation,
  prepareWorkspaceAttachmentInput,
} from "../../media-understanding/workspace-attachment-preprocessor.js";
import { getPlayerOneDb } from "../../player-one-db/database.js";
import type { PluginRuntime, SubagentRunParams } from "../../plugins/runtime/types.js";
import { getQueueSize, isGatewayDraining, isLaneHeld } from "../../process/command-queue.js";
import { oneLimitWidth } from "../../process/turn-budget.js";
import { RUN_RESULT_SYSTEM_ENTRY_TYPE } from "../../run-notice/notice.js";
import {
  appendAttachmentManifestToText,
  extractAttachmentManifestFromText,
  liftAttachmentManifest,
} from "../../sessions/chat-attachment-manifest-codec.js";
import { readClientMessageId } from "../../sessions/client-message-id.js";
import {
  prepareQueuedAttachmentsForTurn,
  resolveInboundFileReadGrantsWithStatus,
} from "../../sessions/inbound-read-grants-resolve.js";
import type { VerifiedInboundFileReadGrant } from "../../sessions/inbound-read-grants.js";
import { isToolsLoadContinuationInputProvenance, type InputProvenance } from "../../sessions/input-provenance.js";
import {
  isA2aSessionKeyShape,
  isAcpSessionKey,
  isCronSessionKey,
  isSoftwareSessionKey,
  isSubagentSessionKey,
} from "../../sessions/session-key-utils.js";
import { agentCreatedSessionRow, originOfSessionRow } from "../../sessions/session-origin.js";
import { buildTeamChatGuidanceSystemEntry } from "../../sessions/team-chat.js";
import { openTranscriptSync } from "../../sessions/transcript-file.js";
import { readMidTurnClientMessageId } from "../../sessions/transcript-records.js";
import { recordOperatorParticipation } from "../../sidebar/operator-participation.js";
import { describeAbortReason, readAbortReason } from "../abort-reason.js";
import { resolveSessionAgentId } from "../agent-scope.js";
import { inspectCliTurnForSession, onCliRunStateChange, stopCliRunForSession } from "../cli-active-runs.js";
import { resolveCliBackendConfig } from "../cli-backends.js";
import { isSessionFencedForRestart, onHaltFenceLifted } from "../halt-fence.js";
import { isCliProvider, resolveDefaultModelForAgent } from "../model-selection.js";
import { openWaitNoticeMeta, type OpenWaitNoticeMeta } from "../open-wait-check.js";
import { stopTurnForOperatorMessage } from "../operator-stops-turn.js";
import { handOverSessionTurn } from "../pi-embedded-runner/handed-over-turns.js";
import { resolveSessionLane } from "../pi-embedded-runner/lanes.js";
import {
  beginPendingSessionTurn,
  findActiveEmbeddedRunForChat,
  getActiveEmbeddedRunPassiveWriter,
} from "../pi-embedded-runner/runs.js";
import { isAuthorizedSessionAgent } from "../session-agent-authority.js";
import { sessionEndIdempotencyKey, type SessionEndRow } from "../session-end-notice.js";
import { cancelArmedSteer } from "../steering-armed.js";
import type { MidTurnSteerLostReason } from "../steering-pending.js";
import { steerIntoActiveRun, steerSystemEntryIntoActiveRun, withdrawMidTurnSteer } from "../steering.js";
import { giveTeamChatReplyTool, teamChatReplyTool } from "../team-chat/reply-tool.js";
import { chatIsHosted, isContactsChat, isSharedChatKey } from "../tools/policy/inside-session.js";
import { checkQueuedSteerUserPromptAnswer } from "../tools/user-prompt-answer-check.js";
import { runInTurnUseScope } from "../turn-use-scope.js";
import { computerWaitNoticeFor, noteComputerWaitTold } from "./computer-wait.js";
import { createHarnessPromptMark } from "./drain-hold.js";
import { inboxFailureNoticeOf, inboxKindOf } from "./inbox-failure-notice.js";
import { inboxHoldTargetOf, isHeldInboxRow, isInboxHoldableRow } from "./inbox-held.js";
import { leadToTell } from "./lead-to-tell.js";
import {
  lockClaimOf,
  passedOnLockChatText,
  passedOnLockLeadNotice,
  passedOnLockOf,
  stoppedPartwayLockChatText,
  stoppedPartwayLockLeadNotice,
} from "./lock-grant-notice.js";
import {
  SessionInputFailureNoticePermanentError,
  SessionInputTurnFailedError,
  SessionInputTurnStoppedPartwayError,
} from "./outage-retry.js";
import { createGatewayPreHaltGuard } from "./pre-halt.js";
import {
  applyEarlierMessagesWaiting,
  applyQueuedMessageLateness,
  type EarlierMessagesWaiting,
  logQueuedMessageLate,
  queuedMessageSenderKey,
} from "./queued-message-lateness.js";
import { readRecordingTurnUseContext } from "./recording-turn.js";
import {
  type OverloadedTurnEnd,
  runNoticeFailureLeadNotice,
  senderNoticeFor,
  unansweredNoticeFor,
} from "./sender-notice.js";
import {
  createSessionInputDeliveryService,
  SessionInputHeldByHaltError,
  SessionInputInboxHoldError,
  SessionInputPersistenceRepairError,
  SessionInputWithdrawnBeforeDispatchError,
  type SessionInputPreHaltGuard,
  type SessionInputSteerCallbacks,
} from "./service.js";
import { stoppedPartwayChatText, watchTurnWorkStarted } from "./stopped-partway-notice.js";
import { createSessionInputQueueStore, isHarnessPromptPending, type SessionInputQueueStore } from "./store.js";
import { systemInputProvenance } from "./system-input-provenance.js";
import { applyTimerCallbackLateness, logTimerCallbackLate } from "./timer-callback-lateness.js";
import { resolveSessionInputTurnLane } from "./turn-lane.js";
import {
  type ComposerQueuePauseReason,
  type ComposerRowAuthor,
  type ComposerRowEditor,
  type QueueSnapshot,
  type SessionInputRouting,
  type SessionInputSteerMode,
  type SessionInputStreamGate,
  hasTrustedOwnerTurnAuthorization,
  hasTrustedSteerProvenance,
  acceptedCardPressUiId,
  isOperatorQueuedMessage,
  isPrimaryOperatorQueuedMessage,
  resolveSessionInputRunDispatchId,
  SessionInputCardPressRefusedError,
  SessionInputTargetNotFoundError,
  toInputSystemEntry,
  type DeliverSessionInputParams,
  type EnsureSessionInputTargetParams,
  type QueuedSessionInput,
  type SessionInput,
  type SessionInputDeliveryStatusParams,
  type SessionInputRunAuthority,
} from "./types.js";
import { onUserMessagePersisted } from "./user-message-persisted.js";

const TRANSCRIPT_IDENTITY_INITIAL_CHUNK_BYTES = 64 * 1024;
const TRANSCRIPT_IDENTITY_CHUNK_STEPS = [TRANSCRIPT_IDENTITY_INITIAL_CHUNK_BYTES, 256 * 1024, 1024 * 1024] as const;
const TRANSCRIPT_IDENTITY_TAIL_BYTES = 1024 * 1024;
/**
 * How far back the proof that a row is already in its transcript reads, for a row with a queue time. A replay's turn
 * can write more than the tail before a restart cuts it: on 25 Nov 2026 the Ops lead's turn wrote 1.78 MB after its
 * prompt, the 1 MiB tail missed the row, and the boot ran the lead's "go" a second time (A-1125-36). So the read goes
 * back until the transcript is older than the row, which a row cannot precede, up to this cap.
 */
const TRANSCRIPT_IDENTITY_MAX_BYTES = 64 * 1024 * 1024;
/** Clock slack for that floor: a transcript line is stamped when written, a row when queued, by the same host. */
const TRANSCRIPT_IDENTITY_FLOOR_SLACK_MS = 60_000;
const TRANSCRIPT_IDENTITY_SCAN_CACHE_MAX = 256;
/** When this process started: a row queued before it crossed a restart, so its turn may have started already. */
const PROCESS_STARTED_AT = Date.now() - Math.round(process.uptime() * 1000);
const gatewaySessionInputLog = createSubsystemLogger("session-input");
const WAIT_SLICE_MS = 30_000;

type SessionInputSubagentRuntime = Pick<PluginRuntime["subagent"], "waitForRun">;
type RunSessionInputTurn = PluginRuntime["subagent"]["run"];
type RunSessionInputTurnFromStoredAuthority = (
  params: Parameters<RunSessionInputTurn>[0],
  runAuthority?: SessionInputRunAuthority,
  modelOverrideAuthorized?: true,
  ownerTurnAuthorized?: true,
  /** When the row was queued (`AcpRunTurnInput.queuedAt`): its harness turn never cuts a newer one. */
  queuedAt?: number,
  /** Queued UI card press payload (`uiResponse`), gateway-internal (not a plugin SDK field). */
  uiResponse?: unknown,
  /** The row's owner-connection pool stamp (`poolOverrideAuthorized`): its `sessionOverrides` pool may apply. */
  poolOverrideAuthorized?: true,
  /** The operator's own connection queued this message (`isOperatorQueuedMessage`): its turn's origin is the operator's. */
  operatorQueuedMessage?: true,
  /** Re-verified workspace files this queued turn may read on an outside turn, gateway-internal and turn-scoped. */
  inboundReadGrants?: readonly VerifiedInboundFileReadGrant[],
  /** Runtime-authored Inbox entry context and missing/unavailable attachment lines for an ACP coding-app turn. */
  harnessReplyNote?: string,
  /** The card's door accepted this row's `uiResponse` when it was queued (`cardPressAccepted`), under this key. */
  queuedCardPress?: { uiId: string; pressKey: string },
  /** Withdraws a queued non-composer turn before it starts so the operator's waiting messages run first. */
  withdrawSignal?: AbortSignal,
  primaryOperatorQueued?: true,
) => ReturnType<RunSessionInputTurn>;

function sanitizeAttachmentNoticeName(name: string): string {
  return name.replace(/[\r\n<>]+/g, " ").trim();
}

function formatAttachmentStatusNotice(params: {
  missingFileNames: readonly string[];
  unavailableFileNames: readonly string[];
}): string {
  const missing = Array.from(new Set(params.missingFileNames.map(sanitizeAttachmentNoticeName).filter(Boolean)));
  const missingSet = new Set(missing);
  const unavailable = Array.from(
    new Set(
      params.unavailableFileNames
        .map(sanitizeAttachmentNoticeName)
        .filter((name) => Boolean(name) && !missingSet.has(name)),
    ),
  );
  const lines: string[] = [];
  if (missing.length === 1) {
    lines.push(`The attached file "${missing[0]}" is no longer there.`);
  } else if (missing.length > 1) {
    lines.push(`These attached files are no longer there: ${missing.map((name) => `"${name}"`).join(", ")}.`);
  }
  if (unavailable.length === 1) {
    lines.push(`The attached file "${unavailable[0]}" could not be passed on.`);
  } else if (unavailable.length > 1) {
    lines.push(`These attached files could not be passed on: ${unavailable.map((name) => `"${name}"`).join(", ")}.`);
  }
  return lines.join("\n");
}

/** The card's own refusal of the press this row carried (`acceptUiResponseAtDoor`); undefined for any other failure. */
function cardPressRefusalOf(error: unknown): SessionInputCardPressRefusedError | undefined {
  if (!(error instanceof Error)) {
    return undefined;
  }
  const details = (error as Error & { gatewayDetails?: unknown }).gatewayDetails;
  const undelivered = (details as { undelivered?: { text?: unknown; answer?: unknown } } | null | undefined)
    ?.undelivered;
  return typeof undelivered?.text === "string" && typeof undelivered.answer === "string"
    ? new SessionInputCardPressRefusedError(error.message, { text: undelivered.text, answer: undelivered.answer })
    : undefined;
}

type Logger = {
  debug?: (message: string) => void;
  info?: (message: string) => void;
  warn: (message: string) => void;
};

function assertSessionInputAgentAvailable(params: {
  cfg: ReturnType<typeof loadSessionEntry>["cfg"];
  sessionKey: string;
  entry: ReturnType<typeof loadSessionEntry>["entry"];
}): string {
  const agentId = resolveSessionAgentId({ sessionKey: params.sessionKey, config: params.cfg });
  if (
    !isEngramAgentId(agentId) &&
    !isAuthorizedSessionAgent({
      cfg: params.cfg,
      sessionKey: params.sessionKey,
      entry: params.entry,
    })
  ) {
    throw new SessionInputTargetNotFoundError(`target agent "${agentId}" is no longer registered`, "agent_unavailable");
  }
  return agentId;
}

/** A transcript line's own time, from its `timestamp` (ISO or epoch ms), without parsing the whole line. */
function transcriptLineTime(line: string): number | undefined {
  const iso = /"timestamp":"(\d{4}-\d\d-\d\dT[^"]+)"/u.exec(line);
  if (iso?.[1]) {
    const at = Date.parse(iso[1]);
    return Number.isFinite(at) ? at : undefined;
  }
  const ms = /"timestamp":(\d{13})\b/u.exec(line);
  return ms?.[1] ? Number(ms[1]) : undefined;
}

function matchTranscriptLine(line: string, wanted: ReadonlySet<string>, found: Set<string>): void {
  if (!line.trim() || ![...wanted].some((key) => !found.has(key) && line.includes(key))) {
    return;
  }
  try {
    const parsed = JSON.parse(line) as { message?: unknown };
    const message = parsed.message;
    const storedKey =
      message && typeof message === "object" && !Array.isArray(message)
        ? (message as { idempotencyKey?: unknown }).idempotencyKey
        : undefined;
    for (const candidate of [storedKey, readClientMessageId(message), readMidTurnClientMessageId(parsed)]) {
      if (typeof candidate === "string" && wanted.has(candidate)) {
        found.add(candidate);
      }
    }
  } catch {
    // Ignore malformed or partial transcript lines.
  }
}

type TranscriptDeliveryScan = {
  found: Set<string>;
  /** The read reached the start of the file, or a line older than `since`: a key not found is not in the transcript. */
  covered: boolean;
};

type CachedTranscriptDeliveryScan = {
  found: ReadonlySet<string>;
  covered: boolean;
};

const transcriptDeliveryScanCache = new Map<string, CachedTranscriptDeliveryScan>();

function transcriptScanStatIdentity(stat: fs.BigIntStats): string {
  return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}:${stat.birthtimeNs}`;
}

function buildTranscriptScanCacheKey(params: {
  resolvedPath: string;
  statIdentity: string;
  wanted: ReadonlySet<string>;
  limit: number;
  floor: number | undefined;
}): string {
  return JSON.stringify([
    params.resolvedPath,
    params.statIdentity,
    params.limit,
    params.floor ?? null,
    [...params.wanted].toSorted(),
  ]);
}

function getCachedTranscriptDeliveryScan(key: string): TranscriptDeliveryScan | undefined {
  const cached = transcriptDeliveryScanCache.get(key);
  if (!cached) {
    return undefined;
  }
  transcriptDeliveryScanCache.delete(key);
  transcriptDeliveryScanCache.set(key, cached);
  return { found: new Set(cached.found), covered: cached.covered };
}

function setCachedTranscriptDeliveryScan(key: string, scan: TranscriptDeliveryScan): void {
  transcriptDeliveryScanCache.delete(key);
  transcriptDeliveryScanCache.set(key, {
    found: new Set(scan.found),
    covered: scan.covered,
  });
  while (transcriptDeliveryScanCache.size > TRANSCRIPT_IDENTITY_SCAN_CACHE_MAX) {
    const oldest = transcriptDeliveryScanCache.keys().next().value;
    if (oldest === undefined) {
      break;
    }
    transcriptDeliveryScanCache.delete(oldest);
  }
}

/**
 * Find the requested delivery identities, newest line first, stepping backwards in progressive chunks
 * (64 KiB -> 256 KiB -> 1 MiB). With `since` (the row's queue time), reads back until a line older than
 * `since - 60s`, up to TRANSCRIPT_IDENTITY_MAX_BYTES; without, at most the last TRANSCRIPT_IDENTITY_TAIL_BYTES.
 */
function scanTranscriptSessionInputDeliveries(
  transcriptPath: string,
  idempotencyKeys: readonly string[],
  since?: number,
  maxBytes = TRANSCRIPT_IDENTITY_MAX_BYTES,
): TranscriptDeliveryScan {
  const wanted = new Set(idempotencyKeys);
  const found = new Set<string>();
  try {
    return recordLoopHolderAround(
      () => "fs:session-input:transcript-tail",
      () => {
        const resolvedPath = path.resolve(transcriptPath);
        const statBefore = fs.lstatSync(transcriptPath, { bigint: true });
        if (!statBefore.isFile()) {
          return { found, covered: false };
        }
        const limit = since === undefined ? TRANSCRIPT_IDENTITY_TAIL_BYTES : maxBytes;
        const floor = since === undefined ? undefined : since - TRANSCRIPT_IDENTITY_FLOOR_SLACK_MS;
        const statIdentityBefore = transcriptScanStatIdentity(statBefore);
        const cacheKey = buildTranscriptScanCacheKey({
          resolvedPath,
          statIdentity: statIdentityBefore,
          wanted,
          limit,
          floor,
        });
        const cached = getCachedTranscriptDeliveryScan(cacheKey);
        if (cached) {
          return cached;
        }

        const fd = openTranscriptSync(transcriptPath);
        try {
          const statOpen = fs.fstatSync(fd, { bigint: true });
          const scanSize = Number(statOpen.size);
          let end = scanSize;
          let carry: Buffer = Buffer.alloc(0);
          let stepIndex = 0;
          let result: TranscriptDeliveryScan | undefined;

          while (end > 0 && scanSize - end < limit) {
            const chunkBytes =
              TRANSCRIPT_IDENTITY_CHUNK_STEPS[Math.min(stepIndex, TRANSCRIPT_IDENTITY_CHUNK_STEPS.length - 1)];
            stepIndex += 1;
            const start = Math.max(0, end - chunkBytes, scanSize - limit);
            const toRead = end - start;
            const buffer = Buffer.allocUnsafe(toRead);
            let bytesRead = 0;
            while (bytesRead < toRead) {
              const n = fs.readSync(fd, buffer, bytesRead, toRead - bytesRead, start + bytesRead);
              if (n <= 0) {
                break;
              }
              bytesRead += n;
            }
            const slice = buffer.subarray(0, bytesRead);
            const combined = carry.length > 0 ? Buffer.concat([slice, carry]) : slice;
            let completeBytes: Buffer;
            if (start > 0) {
              const firstNl = combined.indexOf(0x0a);
              if (firstNl === -1) {
                // Single line spans more than the current chunk; hold raw bytes for the next read.
                carry = Buffer.from(combined);
                end = start;
                continue;
              }
              carry = Buffer.from(combined.subarray(0, firstNl));
              completeBytes = combined.subarray(firstNl + 1);
            } else {
              carry = Buffer.alloc(0);
              completeBytes = combined;
            }

            const lines = completeBytes.toString("utf8").split(/\r?\n/u);
            for (let index = lines.length - 1; index >= 0; index -= 1) {
              const line = lines[index] ?? "";
              matchTranscriptLine(line, wanted, found);
              if (found.size === wanted.size) {
                result = { found, covered: true };
                break;
              }
              const at = floor === undefined ? undefined : transcriptLineTime(line);
              if (at !== undefined && floor !== undefined && at < floor) {
                result = { found, covered: true };
                break;
              }
            }
            if (result) {
              break;
            }
            end = start;
          }

          const finalResult = result ?? { found, covered: end === 0 };
          const statAfter = fs.fstatSync(fd, { bigint: true });
          if (
            transcriptScanStatIdentity(statOpen) === statIdentityBefore &&
            transcriptScanStatIdentity(statAfter) === statIdentityBefore
          ) {
            setCachedTranscriptDeliveryScan(cacheKey, finalResult);
          }
          return finalResult;
        } finally {
          fs.closeSync(fd);
        }
      },
    );
  } catch {
    // An unreadable transcript cannot prove consumption, nor its absence.
    return { found, covered: false };
  }
}

/** Find the requested delivery identities in one bounded transcript-tail scan. */
function findTranscriptSessionInputDeliveries(transcriptPath: string, idempotencyKeys: readonly string[]): Set<string> {
  return scanTranscriptSessionInputDeliveries(transcriptPath, idempotencyKeys).found;
}

/** Durable proof used before replaying an item after a crash or ambiguous run failure. */
export function transcriptHasSessionInputDelivery(transcriptPath: string, idempotencyKey: string): boolean {
  return findTranscriptSessionInputDeliveries(transcriptPath, [idempotencyKey]).has(idempotencyKey);
}

function requiredTeamChatGuidanceKey(item: QueuedSessionInput): string | undefined {
  const input = item.payload.input;
  if (
    input.kind !== "user" ||
    input.teamChat?.record.direction !== "incoming" ||
    isToolsLoadContinuationInputProvenance(input.inputProvenance)
  ) {
    return undefined;
  }
  return `${item.idempotencyKey}:team-chat-guidance`;
}

/** A row whose turn may have started already: queued before this process (it crossed a restart), or tried and failed. */
function mayHaveRun(item: QueuedSessionInput, processStartedAt: number): boolean {
  // A consumeOnClaim row is deleted and settled in the same transaction that claims it, so one reaching
  // processOne was claimed for the first time by this process and could not have run before a restart.
  if (item.consumedOnClaim) {
    return false;
  }
  return item.createdAt < processStartedAt || item.attempts > 0;
}

async function hasOrRepairPersistedSessionInput(params: {
  item: QueuedSessionInput;
  transcriptPath: string;
  processStartedAt?: number;
  log?: { warn: (message: string) => void };
  /** The read-back's cap, for a test; TRANSCRIPT_IDENTITY_MAX_BYTES otherwise. */
  maxBytes?: number;
  appendGuidance?: typeof appendSystemEntryInSessionLane;
}): Promise<boolean> {
  const guidanceKey = requiredTeamChatGuidanceKey(params.item);
  const keys = guidanceKey ? [params.item.idempotencyKey, guidanceKey] : [params.item.idempotencyKey];
  const { found, covered } = scanTranscriptSessionInputDeliveries(
    params.transcriptPath,
    keys,
    params.item.createdAt,
    params.maxBytes,
  );
  if (!found.has(params.item.idempotencyKey)) {
    if (covered || !mayHaveRun(params.item, params.processStartedAt ?? PROCESS_STARTED_AT)) {
      return false;
    }
    // A doubled send is worse than a lost one when it says "go" (the Arc lead, 25 Nov 2026): a row that may have run
    // and cannot be proved absent is not run again, and says so.
    (params.log ?? gatewaySessionInputLog).warn(
      `evt=session-input-replay-skipped deliveryId=${params.item.deliveryId} sessionKey=${params.item.sessionKey} ` +
        `reason=transcript-not-read-back-to-row queuedAt=${new Date(params.item.createdAt).toISOString()} ` +
        `readBytes=${params.maxBytes ?? TRANSCRIPT_IDENTITY_MAX_BYTES}`,
    );
    if (isInboxHoldableRow(params.item)) {
      throw new SessionInputInboxHoldError(
        "Arc couldn't check whether this reached the chat, so it wasn't sent again. If it isn't there, send it in the chat.",
      );
    }
    return true;
  }
  if (!guidanceKey || found.has(guidanceKey)) {
    return true;
  }

  const input = params.item.payload.input;
  if (input.kind !== "user") {
    return false;
  }
  const guidance = buildTeamChatGuidanceSystemEntry({
    teamChat: input.teamChat?.record,
    replyTool: teamChatReplyTool(input.teamChat?.record),
    idempotencyKey: guidanceKey,
  });
  if (!guidance) {
    return false;
  }
  const repaired = await (params.appendGuidance ?? appendSystemEntryInSessionLane)({
    sessionKey: params.item.sessionKey,
    type: guidance.playerOneSystem.type,
    text: guidance.content,
    severity: guidance.playerOneSystem.severity,
    ...(guidance.playerOneSystem.rollupKey ? { rollupKey: guidance.playerOneSystem.rollupKey } : {}),
    ...(guidance.playerOneSystem.modelContextLimit !== undefined
      ? { modelContextLimit: guidance.playerOneSystem.modelContextLimit }
      : {}),
    ...(guidance.playerOneSystem.data ? { data: guidance.playerOneSystem.data } : {}),
    idempotencyKey: guidanceKey,
    now: guidance.timestamp,
  });
  if (!repaired.ok) {
    throw new SessionInputPersistenceRepairError(repaired.error || "team-chat guidance recovery failed");
  }
  return true;
}

/** A chat's transcript file, by its key; undefined when it has none. Also read at boot (`gateway/harness-work-lost.ts`). */
export function resolveTranscriptPath(sessionKey: string): string | undefined {
  const loaded = loadSessionEntry(sessionKey);
  const sessionId = loaded.entry?.sessionId;
  if (!sessionId) {
    return undefined;
  }
  try {
    return resolveSessionFilePath(
      sessionId,
      loaded.entry?.sessionFile ? { sessionFile: loaded.entry.sessionFile } : undefined,
      loaded.storePath ? { sessionsDir: path.dirname(loaded.storePath) } : undefined,
    );
  } catch {
    return undefined;
  }
}

/** The run's routing, as the subagent run takes it: surface and voice mode on `routing`, the scope beside it. Exported for tests. */
export function sessionInputRoutingRunParams(
  routing: SessionInputRouting | undefined,
): Pick<SubagentRunParams, "routing" | "routingScope"> {
  if (!routing) {
    return {};
  }
  const surface = routing.surface?.trim();
  const scope = routing.scope?.trim();
  const voiceMode = typeof routing.voiceMode === "boolean" ? routing.voiceMode : undefined;
  return {
    ...(surface || voiceMode !== undefined
      ? {
          routing: {
            ...(surface ? { surface } : {}),
            ...(voiceMode !== undefined ? { voiceMode } : {}),
          },
        }
      : {}),
    ...(scope ? { routingScope: scope } : {}),
  };
}

function isEngramHealthCheck(item: QueuedSessionInput): boolean {
  const input = item.payload.input;
  return input.kind === "system" && input.data?.kind === "engram-health-check";
}

/** The queue row this check belongs to, from `engram-health:<queueId>:<issuedAt>`. */
function engramHealthCheckQueueId(item: QueuedSessionInput): string | undefined {
  const parts = item.idempotencyKey.split(":");
  return parts[0] === "engram-health" ? parts[1] : undefined;
}

/**
 * A manager's message steered into a turn already running resumes a halted
 * session, as one that starts its turn does (arc lane F review, re-check 2):
 * the session had been woken by something else, a callback say, and its
 * manager's message joined that turn. Best effort: a lift that fails leaves the
 * session marked halted, which its stop notice already says it is.
 */
function liftHaltForSteeredInput(
  sessionKey: string,
  input: Parameters<typeof resolveTurnSenderSession>[0],
  queuedAt: number,
): void {
  const from = resolveTurnSenderSession(input);
  if (from) {
    void liftSessionHalt({ sessionKey, from: { sessionKey: from }, queuedAt }).catch(() => undefined);
  }
}

/**
 * Lift the halt a queued message may lift before its turn is dispatched. The turn's own lifecycle start lifts it too,
 * but only once that start is saved, and by then a coding harness's turn may already have asked for its endpoint key,
 * which a halted session is refused: its lead's first message was lost, and the second one worked. Who lifts it stays
 * `liftsHalt`'s to decide: the session the message is from, or the operator for a row their own connection queued. A
 * halt newer than the message is not its to lift, which the lift judges as it writes the row. Throws when the row
 * cannot be written, so the message is tried again.
 *
 * Called last before the dispatch, so a message whose turn cannot be prepared, or that is cancelled, resumes nothing.
 */
async function liftHaltBeforeTurn(sessionKey: string, item: QueuedSessionInput): Promise<void> {
  const input = item.payload.input;
  if (input.kind !== "user" || !isSessionHalted(sessionKey)) {
    return;
  }
  const sender = resolveTurnSenderSession(input);
  if (sender) {
    await liftSessionHalt({ sessionKey, from: { sessionKey: sender }, queuedAt: item.createdAt });
  } else if (item.composerItem === true && hasTrustedSteerProvenance(item.payload)) {
    await liftSessionHalt({ sessionKey, from: { operator: true }, queuedAt: item.createdAt });
  }
}

/**
 * The last look before a turn is dispatched: a halt newer than its message, or a stop at work on the session, may have
 * landed since the row was claimed. Not async, and called with no await between it and the dispatch, so nothing lands
 * in between. A row consumed as it was claimed has nothing to go back to and runs, as at the claim.
 */
function assertNotHaltedSince(preHalt: SessionInputPreHaltGuard, item: QueuedSessionInput): void {
  if (item.consumedOnClaim) {
    return;
  }
  if (preHalt.heldSessions().includes(item.sessionKey.toLowerCase())) {
    throw new SessionInputHeldByHaltError(isSessionFencedForRestart(item.sessionKey));
  }
  if (preHalt.shouldDrop(item)) {
    throw new SessionInputHeldByHaltError();
  }
}

/**
 * A turn of the harness session is coming: one the ACP manager holds or queues, one the input queue dispatched and has
 * not yet started, or another row of the session still in the queue (the one steered is a row too). With none, an idle
 * harness's message falls back at once, as before.
 */
function harnessTurnComing(store: SessionInputQueueStore, sessionKey: string): boolean {
  return harnessTurnIsComing(sessionKey) || store.countQueued(sessionKey) > 1;
}

function lockGrantShouldDrop(params: {
  claimId: string;
  deliveryId: string;
  check: (claimId: string, nowMs: number) => boolean;
  now: () => number;
  logger?: Logger;
}): () => "keep" | "drop" | "defer" {
  return () => {
    try {
      return params.check(params.claimId, params.now()) ? "keep" : "drop";
    } catch (error) {
      params.logger?.warn?.(
        `session input armed lock-grant check failed, deferring: deliveryId=${params.deliveryId} ${error instanceof Error ? error.message : String(error)}`,
      );
      return "defer";
    }
  };
}

/**
 * A person's or a teammate's words, a `run-result` callback, or a `granted` lock notice for a coding harness's running
 * turn over ACP (`steerIntoHarnessTurn`). Other typed system inputs, inputs with attachments and inputs bound to a
 * channel origin are not steered: they wait for the turn or take a turn of their own (`commands/agent.ts`).
 */
function steerQueuedSessionInputIntoHarnessTurn(params: {
  cfg: PlayerOneConfig;
  store: SessionInputQueueStore;
  sessionKey: string;
  item: QueuedSessionInput;
  callbacks: SessionInputSteerCallbacks;
  onHarnessRefused?: (outcome: string) => void;
  now?: () => number;
  nowMs?: number;
  processStartedAtMs?: number;
  supersededByAtMs?: number;
  isLockClaimHeld?: (claimId: string, nowMs: number) => boolean;
  /** The armed steer was let go: its message was taken back, or delivered another way. */
  withdrawn: () => boolean;
  logger?: Logger;
}): boolean {
  const { item, callbacks } = params;
  const input = item.payload.input;
  const isRunResult = input.kind === "system" && input.type === RUN_RESULT_SYSTEM_ENTRY_TYPE;
  const grantClaimId = lockGrantClaimId(input);
  if (
    (!isRunResult && !grantClaimId && input.kind !== "user") ||
    (input.kind === "user" && (input.attachments?.length || input.inboundReadGrants?.length)) ||
    item.payload.origin ||
    !callbacks.onArmed
  ) {
    return false;
  }
  const shouldDrop = grantClaimId
    ? lockGrantShouldDrop({
        claimId: grantClaimId,
        deliveryId: item.deliveryId,
        check: params.isLockClaimHeld ?? isLockClaimHeld,
        now: params.now ?? Date.now,
        logger: params.logger,
      })
    : undefined;
  const queued =
    input.kind === "user"
      ? applyQueuedMessageLateness({
          input,
          queuedAtMs: item.createdAt,
          nowMs: params.nowMs ?? Date.now(),
          processStartedAtMs: params.processStartedAtMs ?? PROCESS_STARTED_AT,
          ...(params.supersededByAtMs !== undefined ? { supersededByAtMs: params.supersededByAtMs } : {}),
        })
      : undefined;
  const systemEntry = input.kind === "system" ? toInputSystemEntry(input, item.idempotencyKey) : undefined;
  const deliveredText = queued && queued.input.kind === "user" ? queued.input.text : input.text;
  const fallBack = callbacks.onExpired ?? (() => callbacks.onLost("ended"));
  callbacks.onArmed();
  // Armed: a turn about to start (the next queued one, or one the manager holds) takes it when it starts.
  void steerIntoHarnessTurnWhenItStarts(
    {
      cfg: params.cfg,
      sessionKey: params.sessionKey,
      text: deliveredText,
      clientMessageId: item.idempotencyKey,
      withdrawn: params.withdrawn,
      ...(shouldDrop ? { shouldDrop } : {}),
      ...(systemEntry ? { systemEntry } : {}),
      ...(input.kind === "user" && input.inputProvenance ? { inputProvenance: input.inputProvenance } : {}),
      ...(input.kind === "system" ? systemInputProvenance(input) : {}),
      ...(input.kind === "user" && input.teamChat ? { teamChat: input.teamChat } : {}),
      senderIsOwner: hasTrustedOwnerTurnAuthorization(item.payload),
      // Judged by the channel its own queued turn would name (`commands/agent.ts`, `replyChannel ?? channel`).
      ...(item.payload.delivery?.channel ? { messageChannel: item.payload.delivery.channel } : {}),
    },
    { turnComing: (sessionKey) => harnessTurnComing(params.store, sessionKey) },
  )
    .then((outcome) => {
      if (outcome === "dropped") {
        if (callbacks.onDropped) {
          callbacks.onDropped("stale-lock-grant");
        } else {
          fallBack();
        }
        return;
      }
      if (outcome !== "injected") {
        if (outcome !== "no-turn") {
          params.onHarnessRefused?.(outcome);
        }
        // Real refusals fall back to the queue; re-delivering a still-held lock grant on the next turn is harmless, while stale ones are dropped above.
        fallBack();
        return;
      }
      if (queued?.late) {
        logQueuedMessageLate({
          deliveryId: item.deliveryId,
          sessionKey: params.sessionKey,
          late: queued.late,
          logger: params.logger,
        });
      }
      if (input.kind === "user") {
        liftHaltForSteeredInput(params.sessionKey, input, item.createdAt);
      }
      // Joined to a running turn, the message has reached the harness: a not-yet-sent mark left by an earlier turn
      // that was cut in its seat wait no longer holds (`markHarnessPromptPending`), or a later restart would run it twice.
      createHarnessPromptMark({ sessionKey: params.sessionKey, clientMessageId: item.idempotencyKey }).sent();
      callbacks.onDrained();
    })
    .catch(() => fallBack());
  return true;
}

/**
 * What the sender's bubble shows for a row steered into a running turn. A row's idle turn writes its text, whose
 * `<chat-attachments>` manifest is what the chat draws the files from; the composer sends the caption alone as its
 * display text, so a steer showing only that would drop the files. The manifest its text carries goes with it.
 */
function steeredDisplayText(text: string, displayText: string | undefined, deliveredText: string): string {
  if (displayText === undefined) {
    return deliveredText;
  }
  if (extractAttachmentManifestFromText(displayText).attachments.length > 0) {
    return displayText;
  }
  return appendAttachmentManifestToText(displayText, extractAttachmentManifestFromText(text).attachments);
}

/** The operator's own connection queued this message, and it acts for the owner: only such a message stops a turn. */
function isOwnersQueuedMessage(item: QueuedSessionInput): boolean {
  return isOperatorQueuedMessage(item) && item.payload.composerAuthor?.ownerAuthority === true;
}

function steerQueuedSessionInputIntoActiveRun(params: {
  sessionId: string;
  sessionKey: string;
  item: QueuedSessionInput;
  callbacks: SessionInputSteerCallbacks;
  onSteerRejected?: (reason: string) => void;
  now?: () => number;
  nowMs?: number;
  processStartedAtMs?: number;
  supersededByAtMs?: number;
  readEarlierWaiting?: () => EarlierMessagesWaiting | undefined;
  isLockClaimHeld?: (claimId: string, nowMs: number) => boolean;
  logger?: Logger;
}): boolean {
  const { sessionId, item, callbacks } = params;
  const input = item.payload.input;
  const onRejected =
    callbacks.onRefused || params.onSteerRejected
      ? (reason: string) => {
          callbacks.onRefused?.(reason);
          params.onSteerRejected?.(reason);
        }
      : undefined;
  // Only a caller that can handle an armed steer gets one. The FIFO drain
  // supplies onArmed/onExpired; the interrupt worker keeps its retry budget
  // and its own fallback, so it passes neither and behaves exactly as before.
  const nextRun = callbacks.onArmed
    ? {
        sessionKey: params.sessionKey,
        onArmed: callbacks.onArmed,
        ...(callbacks.onExpired ? { onExpired: callbacks.onExpired } : {}),
      }
    : undefined;
  if (input.kind === "user") {
    const queued = applyQueuedMessageLateness({
      input,
      queuedAtMs: item.createdAt,
      nowMs: params.nowMs ?? Date.now(),
      processStartedAtMs: params.processStartedAtMs ?? PROCESS_STARTED_AT,
      ...(params.supersededByAtMs !== undefined ? { supersededByAtMs: params.supersededByAtMs } : {}),
    });
    const waited = applyEarlierMessagesWaiting(queued.input, params.readEarlierWaiting?.());
    const deliveredText = waited.kind === "user" ? waited.text : input.text;
    // The provenance this steer carries: the input's own, else the one `chat.queue.enqueue` stamped from the
    // operator's connection for a composer row, which is what `chat.send` gives the same message steered live
    // (`steerProvenance`). A queued command's turn and the turn a recording is transcribed in read the stamp too; any
    // other row's turn runs on `input`.
    const steerProvenance =
      input.inputProvenance ??
      (item.composerItem === true && hasTrustedSteerProvenance(item.payload)
        ? item.payload.steerProvenance
        : undefined);
    // A user_prompt answer it cannot verify is noted after it, warn-only (private-repo/1p/plans/ui-cards/, DECISIONS 37).
    const userPromptNote = checkQueuedSteerUserPromptAnswer({
      input,
      senderIsOperator: hasTrustedOwnerTurnAuthorization(item.payload),
      transcriptPath: () => resolveTranscriptPath(params.sessionKey),
      sessionKey: params.sessionKey,
    });
    const steered = steerIntoActiveRun(sessionId, deliveredText, {
      // Three sources, from the one vocabulary that already says where an input
      // came from. Mapping anything-but-inter_session to "user" is what made a
      // peer's words reach the model as the local operator's.
      source:
        input.inputProvenance?.kind === "inter_session"
          ? "inter_session"
          : input.inputProvenance?.kind === "remote_peer"
            ? "remote_peer"
            : "user",
      // The chat this drain belongs to, for the refusal diagnostics: on
      // `no_active_run` the run that held the key has already ended, so the
      // caller's own canonical key is the only thing left that names it.
      sessionKey: params.sessionKey,
      steerId: item.deliveryId,
      clientMessageId: item.idempotencyKey,
      displayText: steeredDisplayText(input.text, input.displayText, deliveredText),
      ...(steerProvenance ? { inputProvenance: steerProvenance } : {}),
      ...(input.teamChat ? { teamChat: input.teamChat.record } : {}),
      // A peer's message joining a running turn carries its speaker's tag in
      // its own text, so who they are in the directory is read here, once.
      ...(input.inputProvenance?.kind === "remote_peer" && input.inputProvenance.remoteAuthor
        ? {
            remoteSpeaker: createRemoteSpeakerResolver(params.sessionKey)(input.inputProvenance.remoteAuthor),
          }
        : {}),
      ...(callbacks.onQueued ? { onQueued: callbacks.onQueued } : {}),
      ...(onRejected ? { onRejected } : {}),
      onDrained: callbacks.onDrained,
      onLost: callbacks.onLost,
      ...(item.payload.origin ? { origin: item.payload.origin } : {}),
      ...(nextRun ? { nextRun } : {}),
      ...(userPromptNote ? { notes: [userPromptNote] } : {}),
    });
    if (steered) {
      if (queued.late) {
        logQueuedMessageLate({
          deliveryId: item.deliveryId,
          sessionKey: params.sessionKey,
          late: queued.late,
          logger: params.logger,
        });
      }
      liftHaltForSteeredInput(params.sessionKey, input, item.createdAt);
    }
    return steered;
  }
  // A timer callback that reaches its chat late says so (T-aadc9215833d).
  const timed = applyTimerCallbackLateness(input, params.nowMs ?? Date.now());
  const grantClaimId = lockGrantClaimId(input);
  const steered = steerSystemEntryIntoActiveRun(sessionId, toInputSystemEntry(timed.input, item.idempotencyKey), {
    steerId: item.deliveryId,
    sessionKey: params.sessionKey,
    ...(callbacks.onQueued ? { onQueued: callbacks.onQueued } : {}),
    onDrained: callbacks.onDrained,
    onLost: callbacks.onLost,
    ...(grantClaimId && callbacks.onDropped ? { onDropped: () => callbacks.onDropped?.("stale-lock-grant") } : {}),
    ...(grantClaimId ? { exemptFromCap: true } : {}),
    ...(grantClaimId
      ? {
          shouldDropBeforePush: lockGrantShouldDrop({
            claimId: grantClaimId,
            deliveryId: item.deliveryId,
            check: params.isLockClaimHeld ?? isLockClaimHeld,
            now: params.now ?? Date.now,
            logger: params.logger,
          }),
        }
      : {}),
    ...(item.payload.origin ? { origin: item.payload.origin } : {}),
    ...(onRejected ? { onRejected } : {}),
    ...(nextRun ? { nextRun } : {}),
    // Its own origin, which the steer check reads (`steerSystemEntryIntoActiveRun`).
    ...(input.origin ? { messageOrigin: input.origin } : {}),
  });
  if (steered && timed.late) {
    logTimerCallbackLate(params.sessionKey, timed.late);
  }
  return steered;
}

async function abortable<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) {
    throw new Error("session input service stopped");
  }
  let onAbort: (() => void) | undefined;
  const stopped = new Promise<never>((_, reject) => {
    onAbort = () => reject(new Error("session input service stopped"));
    signal.addEventListener("abort", onAbort, { once: true });
  });
  try {
    return await Promise.race([promise, stopped]);
  } finally {
    if (onAbort) {
      signal.removeEventListener("abort", onAbort);
    }
  }
}

/**
 * Follows a run until released, for how an overloaded provider ended it, if one did: after it waited the overload out,
 * or with no wait, as the run marks it (`overloadedEnd`). Read from its events, since a run that ends with an error
 * reply answers its waiter as finished. None for a turn that ended on accounts cooling down until a known time, when its
 * session waits for that time: it goes on by itself then (`gateway/session-cooldown-wake.ts`).
 */
function watchOverloadedTurn(
  runId: string,
  sessionKey: string,
): { end: () => OverloadedTurnEnd | undefined; release: () => void } {
  let waited = false;
  let failed = false;
  let endedWithNoWait: OverloadedTurnEnd | undefined;
  let resetAhead = false;
  const release = onAgentEvent((event) => {
    if (event.runId !== runId || event.stream !== "lifecycle") {
      return;
    }
    const { phase, fallbackPending, stopReason, overloadedEnd, cooldownResetAt } = event.data;
    if (phase === "provider_wait") {
      waited = true;
    } else if ((phase === "error" && fallbackPending !== true) || (phase === "end" && stopReason === "timeout")) {
      failed = true;
      // Ahead as the run ends, which is when its session is marked as waiting.
      resetAhead = typeof cooldownResetAt === "number" && cooldownResetAt > Date.now();
      endedWithNoWait = overloadedEnd === "partway" || overloadedEnd === "at-once" ? overloadedEnd : undefined;
    }
  });
  const end = (): OverloadedTurnEnd | undefined => {
    if (!failed || (resetAhead && sessionKeyWaitsForReset(sessionKey))) {
      return undefined;
    }
    return waited ? "after-wait" : endedWithNoWait;
  };
  return { end, release };
}

/** Whether `sessionKey` is the operator's own direct chat (not shared, hosted, contact, helper, or scheduled). */
function isOperatorsOwnChat(sessionKey: string): boolean {
  try {
    const loaded = loadSessionEntry(sessionKey);
    const key = loaded.canonicalKey;
    const entry = loaded.entry;
    if (
      chatIsHosted({ sessionKey: key, spawnedBy: entry?.spawnedBy }) ||
      isSharedChatKey(key) ||
      isContactsChat(key) ||
      isSubagentSessionKey(key) ||
      isAcpSessionKey(key) ||
      isCronSessionKey(key) ||
      isSoftwareSessionKey(key) ||
      agentCreatedSessionRow(key, entry as Record<string, unknown> | undefined)
    ) {
      return false;
    }
    if (
      entry?.chatType === "group" ||
      entry?.chatType === "channel" ||
      entry?.origin?.chatType === "group" ||
      entry?.origin?.chatType === "channel"
    ) {
      return false;
    }
    const origin = originOfSessionRow(key, entry);
    if (origin !== undefined && origin !== "operator") {
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

/** The serialized CLI backend queue key for `sessionKey` when the chat uses a serialized CLI backend. */
function resolveSessionCliQueueKey(sessionKey: string): string | undefined {
  try {
    const loaded = loadSessionEntry(sessionKey);
    const entry = loaded.entry;
    const agentId = resolveSessionAgentId({ sessionKey: loaded.canonicalKey, config: loaded.cfg });
    const provider =
      entry?.providerOverride?.trim() ||
      entry?.modelProvider?.trim() ||
      resolveDefaultModelForAgent({ cfg: loaded.cfg, agentId })?.provider;
    if (!provider || !isCliProvider(provider, loaded.cfg)) {
      return undefined;
    }
    const resolved = resolveCliBackendConfig(provider, loaded.cfg);
    if (!resolved || (resolved.config.serialize ?? true) === false) {
      return undefined;
    }
    return resolved.id;
  } catch {
    return undefined;
  }
}

export function createGatewaySessionInputDeliveryService(params: {
  subagent: SessionInputSubagentRuntime;
  /** Gateway-internal row-authority dispatch. Never exposed through PluginRuntime. */
  runFromStoredAuthority: RunSessionInputTurnFromStoredAuthority;
  logger: Logger;
  store?: SessionInputQueueStore;
  now?: () => number;
  processStartedAt?: number;
  maxAttempts?: number;
  retryDelayMs?: (attempts: number) => number;
  pollIntervalMs?: number;
  beforeRunTurn?: (item: QueuedSessionInput) => (() => void) | undefined;
  prepareAttachments?: typeof prepareWorkspaceAttachmentInput;
  completeAttachmentPreparation?: typeof completeWorkspaceAttachmentPreparation;
  failAttachmentPreparation?: typeof failWorkspaceAttachmentPreparation;
  /** Synchronous busy check before marking a composer `session-settings` barrier `"applying"`. */
  isComposerSessionBusy?: (sessionKey: string) => boolean;
  /** Gateway-owned atomic turn-boundary applier for composer `session-settings` barriers. */
  applyComposerSessionSettings?: (
    item: QueuedSessionInput,
    signal: AbortSignal,
  ) => Promise<"applied" | "busy" | { failed: string }>;
  /** Gateway-owned command dispatcher for queued composer `/commands` (`CommandAuthorized: true`). */
  runComposerCommand?: (item: QueuedSessionInput, signal: AbortSignal, onDispatchStart: () => void) => Promise<void>;
  /** Reads an inbox reply's recent thread again just before its turn (`gateway/inbox-reply-thread-refresh.ts`). */
  refreshInboxThread?: (item: QueuedSessionInput) => Promise<SessionInput>;
  /** Optional listener override for live `"chat.queue"` snapshot pushes. */
  onComposerQueueSnapshot?: (snapshot: QueueSnapshot) => void;
  /** Test seam for checking whether a queued `lock` `granted` notice's claim is still held. */
  isLockClaimHeld?: (claimId: string, nowMs: number) => boolean;
  /** Test seam for checking which queued `open-wait` notice entry IDs are still their task's latest open wait. */
  filterStillOpenWaits?: (entryIds: readonly number[]) => readonly number[];
  /** Test seam for clearing journal marks after a queued `open-wait` notice is dropped before delivery. */
  clearDroppedOpenWaitMarks?: (meta: OpenWaitNoticeMeta, stillOpenIds: readonly number[]) => Promise<void> | void;
  /** Pre-claim gate for paired-computer harnesses (`AcpSessionManager.createSessionInputStreamGate`). */
  streamGate?: SessionInputStreamGate;
  /** Test seam for re-running open-wait checks after a superseded `open-wait` notice is dropped from the queue. */
  recheckOpenWaits?: (params: { sessionKey: string; row: SessionEndRow; runStartedAt?: number }) => Promise<void>;
  /** Called when a terminally failed Inbox reply/answer is held in place. */
  onInboxRowHeld?: (
    item: QueuedSessionInput,
    info: {
      requestId: string;
      sessionKey: string;
      kind: "reply" | "answer";
      deliveryIssue: string;
      attachmentAtFault: boolean;
    },
  ) => void | Promise<void>;
  /** Called when an Inbox reply/answer parks on an outage or account cooldown retry. */
  onInboxRowWaiting?: (
    item: QueuedSessionInput,
    info: { requestId: string; sessionKey: string; kind: "reply" | "answer"; nextAttemptAt: number },
  ) => void | Promise<void>;
  /** Called when an Inbox reply/answer settles (`processed` or `dropped`). */
  onInboxRowSettled?: (
    item: QueuedSessionInput,
    info: {
      requestId: string;
      sessionKey: string;
      kind: "reply" | "answer";
      outcome: "processed" | "dropped";
      hasMoreHeld: boolean;
    },
  ) => void | Promise<void>;
  /** Called right before dispatching an Inbox reply turn to sync `runId`/`replyTurnAt` across restarts/probes. */
  onInboxReplyDispatching?: (
    item: QueuedSessionInput,
    info: { requestId: string; sessionKey: string; idempotencyKey: string; runId: string },
  ) => void | Promise<void>;
  /** Test seam for the transcript read-back cap during held Inbox settlement. */
  transcriptReadBackMaxBytes?: number;
}) {
  const now = params.now ?? Date.now;
  const processStartedAt = params.processStartedAt ?? PROCESS_STARTED_AT;
  const harnessPromptStillPending = (item: QueuedSessionInput): boolean => {
    try {
      return isHarnessPromptPending(getPlayerOneDb(), item.sessionKey, item.idempotencyKey);
    } catch {
      // An unreadable mark proves nothing either way: the transcript decides, as before.
      return false;
    }
  };
  // Every statement of this store is synchronous on the loop, outside the
  // write slot (queues.md section 4e): each is a named loop holder, so a block
  // one of them causes says which.
  const store =
    params.store ??
    holdLoopForMethods(createSessionInputQueueStore(getPlayerOneDb()), "sqlite:session-input", [
      "enqueue",
      "claimReadyHeads",
      "peekReadyHeads",
      "countReadyHeads",
      "isFirstWaiting",
      "claimExpiredLeases",
      "claimForInterrupt",
      "releaseClaim",
      "extendLease",
      "recordFailure",
      "finish",
      "cancel",
      "latestDeliveredFromSender",
      "earlierWaitingFromSender",
      "countQueued",
      "enqueueComposerMessage",
      "upsertComposerSessionSettings",
      "editComposerItem",
      "removeComposerItem",
      "clearComposerQueue",
      "setComposerQueuePaused",
      "retryComposerItem",
      "revertComposerRowsToPaused",
      "reorderComposerQueue",
      "updateComposerItemFields",
      "releaseCooldownWait",
      "clearCooldownWaitOnStop",
      "holdInboxItem",
      "listHeldInboxItems",
      "retryHeldInboxItem",
    ]);
  const readSupersededByAt = (item: QueuedSessionInput): number | undefined => {
    const senderKey = queuedMessageSenderKey(item.payload.input);
    return senderKey ? store.latestDeliveredFromSender?.(item.sessionKey, senderKey) : undefined;
  };
  const readEarlierWaiting = (item: QueuedSessionInput): EarlierMessagesWaiting | undefined => {
    const senderKey = queuedMessageSenderKey(item.payload.input);
    if (!senderKey) {
      return undefined;
    }
    try {
      return store.earlierWaitingFromSender?.({ deliveryId: item.deliveryId, senderKey, now: now() });
    } catch {
      params.logger.warn(`earlier waiting messages not counted: deliveryId=${item.deliveryId}`);
      return undefined;
    }
  };
  const engramAdmissions = new Map<string, object>();
  const pendingInboxSettlements = new Set<string>();
  const preHalt = createGatewayPreHaltGuard();
  // Last refusal reason logged per delivery, so the retry's every-two-seconds
  // refusals during one long model turn do not each cost an info line.
  const steerRefusalsLogged = new Map<string, string>();
  // The harness steers armed now, by delivery: one let go stops waiting for its turn.
  const armedHarnessSteers = new Map<string, { withdrawn: boolean }>();
  const releaseEngramAdmission = (deliveryId: string) => {
    const admission = engramAdmissions.get(deliveryId);
    engramAdmissions.delete(deliveryId);
    releaseReservedEngramSessionInputAdmission(admission);
  };
  // A teammate whose message was read but got no answer hears it once. Best effort: the turn is over either way.
  const tellSenderUnanswered = async (
    item: QueuedSessionInput,
    runId: string,
    end: OverloadedTurnEnd,
  ): Promise<void> => {
    try {
      const key = sessionEndIdempotencyKey({ sessionKey: item.sessionKey, runId, outcome: "died", at: now() });
      const notice = unansweredNoticeFor(item, key, end);
      if (!notice) {
        return;
      }
      // A halted sender is not woken for it: the line waits in its chat for the turn that resumes it.
      if (isSessionHalted(notice.sessionKey) && notice.input.kind === "system") {
        const { type, text, severity, data } = notice.input;
        const written = await appendSystemEntryInSessionLane({
          sessionKey: notice.sessionKey,
          type,
          text,
          ...(severity ? { severity } : {}),
          ...(data ? { data } : {}),
          idempotencyKey: notice.idempotencyKey,
        });
        if (!written.ok) {
          throw new Error(written.error ?? "the line was not written");
        }
        return;
      }
      const queued = await deliver(notice);
      params.logger.info?.(
        `evt=session-input-unanswered-notice deliveryId=${item.deliveryId} sessionKey=${item.sessionKey} ` +
          `sender=${notice.sessionKey} end=${end} status=${queued.status}`,
      );
    } catch (error) {
      params.logger.warn(
        `session input unanswered notice could not be queued: deliveryId=${item.deliveryId} ` +
          (error instanceof Error ? error.message : String(error)),
      );
    }
  };
  /** The last turn stopped in each chat for the operator's message, by run id: it is still there while it ends. */
  const stoppedForOperator = new Map<string, string>();
  /** The operator's queued message never waits behind a turn it may not join, as when it is sent live (`agent-runner.ts`). */
  const stopTurnThatRefused = (item: QueuedSessionInput, sessionId: string, sessionKey: string): void => {
    const runId = findActiveEmbeddedRunForChat([sessionKey])?.runId;
    if (!runId || stoppedForOperator.get(sessionKey) === runId || !stopTurnForOperatorMessage(sessionId, sessionKey)) {
      return;
    }
    if (stoppedForOperator.size > 1_000) {
      stoppedForOperator.clear();
    }
    stoppedForOperator.set(sessionKey, runId);
    params.logger.info?.(
      `evt=session-input-stopped-turn deliveryId=${item.deliveryId} sessionKey=${sessionKey} runId=${runId}`,
    );
  };
  const service = createSessionInputDeliveryService({
    store,
    logger: params.logger,
    now,
    ...(params.maxAttempts !== undefined ? { maxAttempts: params.maxAttempts } : {}),
    ...(params.retryDelayMs ? { retryDelayMs: params.retryDelayMs } : {}),
    ...(params.pollIntervalMs !== undefined ? { pollIntervalMs: params.pollIntervalMs } : {}),
    // As wide as the one turn limit, read at every drain; 2 under "lanes".
    maxConcurrent: oneLimitWidth,
    isGatewayDraining,
    preHalt,
    ...(params.streamGate ? { streamGate: params.streamGate } : {}),
    ...(params.isComposerSessionBusy ? { isComposerSessionBusy: params.isComposerSessionBusy } : {}),
    ...(params.applyComposerSessionSettings
      ? { applyComposerSessionSettings: params.applyComposerSessionSettings }
      : {}),
    ...(params.onComposerQueueSnapshot ? { onComposerQueueSnapshot: params.onComposerQueueSnapshot } : {}),
    ...(params.onInboxRowHeld ? { onInboxRowHeld: params.onInboxRowHeld } : {}),
    ...(params.onInboxRowWaiting ? { onInboxRowWaiting: params.onInboxRowWaiting } : {}),
    ...(params.onInboxRowSettled
      ? {
          onInboxRowSettled: (item, info) =>
            params.onInboxRowSettled?.(item, {
              ...info,
              hasMoreHeld: store.listHeldInboxItems({ requestIds: [info.requestId], heldOnly: true }).length > 0,
            }),
        }
      : {}),
    ...(params.onInboxReplyDispatching ? { onInboxReplyDispatching: params.onInboxReplyDispatching } : {}),
    subscribeUserMessagePersisted: onUserMessagePersisted,
    isOperatorsOwnChat,
    inspectCliTurn: (sessionKey) => inspectCliTurnForSession(sessionKey, resolveSessionCliQueueKey(sessionKey)),
    stopCliTurn: stopCliRunForSession,
    subscribeCliTurnState: onCliRunStateChange,
    preprocessComposerAudio: async (item, signal) => {
      if (item.payload.input.kind !== "user") {
        return undefined;
      }
      const audioRefs = (item.payload.input.attachments ?? []).filter((att) => att.mimeType.startsWith("audio/"));
      if (audioRefs.length === 0) {
        return undefined;
      }
      const loaded = loadSessionEntry(item.sessionKey);
      const normalizedAudio = await prepareQueuedAttachmentsForTurn({
        cfg: loaded.cfg,
        sessionKey: loaded.canonicalKey,
        text: item.payload.input.text,
        attachments: audioRefs,
        hasCustomPreprocessor: Boolean(params.prepareAttachments),
      });
      if (normalizedAudio.attachments.length === 0) {
        return undefined;
      }
      const prepared = await runInTurnUseScope(readRecordingTurnUseContext(item), () =>
        (params.prepareAttachments ?? prepareWorkspaceAttachmentInput)({
          deliveryId: item.deliveryId,
          sessionKey: item.sessionKey,
          message: normalizedAudio.text,
          attachments: normalizedAudio.attachments,
          cfg: loaded.cfg,
          signal,
        }),
      );
      await (params.completeAttachmentPreparation ?? completeWorkspaceAttachmentPreparation)({
        deliveryId: item.deliveryId,
      }).catch((error) => {
        params.logger.warn(
          `composer audio preprocessing cleanup failed: deliveryId=${item.deliveryId} ${error instanceof Error ? error.message : String(error)}`,
        );
      });
      const existingNonAudio = (item.attachmentsJson ?? []).filter((att) => {
        if (!att || typeof att !== "object") {
          return true;
        }
        const mimeType = (att as { mimeType?: unknown }).mimeType;
        return typeof mimeType !== "string" || !mimeType.startsWith("audio/");
      });
      const preparedInline = prepared.attachments.map(({ mimeType, fileName, content }) => ({
        mimeType,
        fileName,
        content,
      }));
      const attachments = [...existingNonAudio, ...preparedInline];
      // A transcript too long for the message is in a file. The message names it, not a system entry: the row stays the
      // sender's own message, with their rights, and its listing keeps what they typed.
      if (prepared.savedTranscript) {
        const { text, displayText } = item.payload.input;
        return {
          text: buildLargeTranscriptReferenceMessage({
            userMessage: text,
            relativePath: prepared.savedTranscript.relativePath,
            transcriptBytes: prepared.savedTranscript.bytes,
          }),
          displayText: displayText ?? extractAttachmentManifestFromText(text).text,
          attachments,
        };
      }
      return {
        text: prepared.message,
        displayText: prepared.message,
        attachments,
      };
    },
    shouldDropBeforeDelivery: (item) => {
      const claimId = lockGrantClaimId(item.payload.input);
      if (claimId) {
        return (params.isLockClaimHeld ?? isLockClaimHeld)(claimId, now()) ? null : "stale-lock-grant";
      }
      const openWait = openWaitNoticeMeta(item.payload.input);
      if (!openWait) {
        return null;
      }
      const stillOpen = (
        params.filterStillOpenWaits ?? ((entryIds) => filterStillLatestOpenWaitEntryIds(getJournalDb(), entryIds))
      )(openWait.entryIds);
      const stillSet = new Set(stillOpen);
      return openWait.entryIds.every((id) => stillSet.has(id)) ? null : "superseded-open-wait";
    },
    onDroppedBeforeDelivery: async (item, reason) => {
      if (reason !== "superseded-open-wait") {
        return;
      }
      const openWait = openWaitNoticeMeta(item.payload.input);
      if (!openWait) {
        return;
      }
      const stillOpen = (
        params.filterStillOpenWaits ?? ((entryIds) => filterStillLatestOpenWaitEntryIds(getJournalDb(), entryIds))
      )(openWait.entryIds);
      const clearMarks =
        params.clearDroppedOpenWaitMarks ??
        (async (meta: OpenWaitNoticeMeta, remaining: readonly number[]) => {
          await runJournalDbWrite(() =>
            inWriteTransaction(getJournalDb(), (db) => {
              if (meta.staleWait) {
                if (remaining.length > 0) {
                  clearStaleWaitFlags(db, remaining);
                }
                return;
              }
              if (meta.to === "self") {
                clearOpenWaitToldMarks(db, meta.entryIds);
              } else if (meta.to === "manager") {
                clearOpenWaitEscalatedMarks(db, meta.entryIds);
              }
            }),
          );
        });
      await clearMarks(openWait, stillOpen);
      if (openWait.staleWait) {
        return;
      }
      const recheck =
        params.recheckOpenWaits ??
        (async (recheckParams: { sessionKey: string; row: SessionEndRow; runStartedAt?: number }) => {
          const { checkOpenWaitsAtRunEnd } = await import("../../gateway/open-wait-check.runtime.js");
          await checkOpenWaitsAtRunEnd(recheckParams);
        });
      // A newer stale wait or still-open sibling may have had its run-end check
      // silenced while this dropped notice was still queued. Re-check now that
      // the dropped row is gone from the queue and its undelivered marks are cleared.
      if (openWait.to === "self") {
        const loaded = loadSessionEntry(item.sessionKey);
        if (loaded.entry && typeof loaded.entry.haltedAt !== "number") {
          // Omit `runStartedAt` so a post-drop re-check tells only and never escalates.
          await recheck({ sessionKey: loaded.canonicalKey, row: loaded.entry });
        }
      } else if (openWait.to === "manager" && stillOpen.length > 0 && openWait.sourceSessionKey) {
        const loaded = loadSessionEntry(openWait.sourceSessionKey);
        if (loaded.entry && typeof loaded.entry.haltedAt !== "number") {
          await recheck({
            sessionKey: loaded.canonicalKey,
            row: loaded.entry,
            ...(typeof loaded.entry.startedAt === "number" ? { runStartedAt: loaded.entry.startedAt } : {}),
          });
        }
      }
    },
    hasPersisted: async (item) => {
      // A coding harness's turn writes its user row before it has a seat and before the harness reads the prompt: the
      // row is no proof while the queue row still carries the turn's not-yet-sent mark (`markHarnessPromptPending`).
      // Read for this one row by its key, as it is now, never from the claimed copy.
      if (harnessPromptStillPending(item)) {
        params.logger.info?.(
          `evt=session-input-harness-prompt-unsent deliveryId=${item.deliveryId} sessionKey=${item.sessionKey}`,
        );
        return false;
      }
      const transcriptPath = resolveTranscriptPath(item.sessionKey);
      const { logger: log, transcriptReadBackMaxBytes: maxBytes } = params;
      const persisted = transcriptPath
        ? await hasOrRepairPersistedSessionInput({ item, transcriptPath, processStartedAt, log, maxBytes })
        : false;
      if (persisted) {
        releaseEngramAdmission(item.deliveryId);
      }
      return persisted;
    },
    trySteer: (item, rawCallbacks) => {
      if (item.payload.input.kind === "user" && item.payload.input.attachments?.length) {
        return false;
      }
      if (
        item.payload.input.kind === "user" &&
        item.payload.input.composerAttachments?.some((att) =>
          Boolean(att && typeof att === "object" && typeof (att as { content?: unknown }).content === "string"),
        )
      ) {
        return false;
      }
      // An owner nudge carrying explicit channel delivery (`sandbox_nudge`) must run
      // as its own single turn with `deliver: true`, never merged into an active run.
      if (
        item.payload.delivery?.deliver === true &&
        item.payload.input.kind === "user" &&
        item.payload.input.inputProvenance?.localAuthor?.kind === "owner"
      ) {
        return false;
      }
      const loaded = loadSessionEntry(item.sessionKey);
      const targetAgentId = assertSessionInputAgentAvailable({
        cfg: loaded.cfg,
        sessionKey: loaded.canonicalKey,
        entry: loaded.entry,
      });
      const admission = engramAdmissions.get(item.deliveryId);
      if (isEngramAgentId(targetAgentId)) {
        if (!admission) {
          throw new SessionInputTargetNotFoundError(
            "engram session input admission was not restored",
            "admission_unavailable",
          );
        }
        preflightEngramRunAdmission({
          agentId: targetAgentId,
          sessionKey: loaded.canonicalKey,
          capability: admission,
        });
      }
      const sessionId = loaded.entry?.sessionId;
      if (!sessionId) {
        return false;
      }
      // A command-line backend turn has no embedded steering queue; let `service.ts` manage wait/stop state.
      if (inspectCliTurnForSession(loaded.canonicalKey).kind !== "none") {
        return false;
      }
      const supersededByAtMs = readSupersededByAt(item);
      const nowMs = now();
      const callbacks: SessionInputSteerCallbacks =
        isPrimaryOperatorQueuedMessage(item) && !isA2aSessionKeyShape(loaded.canonicalKey)
          ? {
              ...rawCallbacks,
              onDrained: () => {
                void recordOperatorParticipation({ sessionKey: loaded.canonicalKey, agentId: targetAgentId }).catch(
                  () => {},
                );
                rawCallbacks.onDrained();
              },
            }
          : rawCallbacks;
      // A coding harness has no embedded run to steer: its running turn takes the message over ACP instead
      // (`acp/harness-steer.ts`), never cut. Held as an armed steer while the harness answers, so it stays cancellable
      // and dispatches nothing; anything but `injected` falls back exactly as a refused steer does.
      if (loaded.entry?.acp) {
        const steer = { withdrawn: false };
        const armed = steerQueuedSessionInputIntoHarnessTurn({
          cfg: loaded.cfg,
          store,
          sessionKey: loaded.canonicalKey,
          item,
          callbacks,
          now,
          nowMs,
          processStartedAtMs: processStartedAt,
          ...(supersededByAtMs !== undefined ? { supersededByAtMs } : {}),
          ...(params.isLockClaimHeld ? { isLockClaimHeld: params.isLockClaimHeld } : {}),
          withdrawn: () => steer.withdrawn,
          logger: params.logger,
          onHarnessRefused: (outcome) => {
            const line =
              `evt=harness-steer-refused deliveryId=${item.deliveryId} ` +
              `sessionKey=${loaded.canonicalKey} reason=${outcome}`;
            if (steerRefusalsLogged.get(item.deliveryId) === outcome) {
              params.logger.debug?.(line);
              return;
            }
            if (steerRefusalsLogged.size > 1_000) {
              steerRefusalsLogged.clear();
            }
            steerRefusalsLogged.set(item.deliveryId, outcome);
            params.logger.info?.(line);
          },
        });
        if (armed) {
          armedHarnessSteers.set(item.deliveryId, steer);
        }
        return armed;
      }
      const guardedCallbacks = admission
        ? {
            ...callbacks,
            onDrained: () => {
              releaseEngramAdmission(item.deliveryId);
              callbacks.onDrained();
            },
            onLost: (reason: MidTurnSteerLostReason) => {
              releaseEngramAdmission(item.deliveryId);
              callbacks.onLost(reason);
            },
          }
        : callbacks;
      let refusal: string | undefined;
      const steered = steerQueuedSessionInputIntoActiveRun({
        sessionId,
        sessionKey: loaded.canonicalKey,
        item,
        callbacks: {
          ...guardedCallbacks,
          onRefused: (reason) => {
            refusal = reason;
            guardedCallbacks.onRefused?.(reason);
          },
        },
        now,
        nowMs,
        processStartedAtMs: processStartedAt,
        ...(supersededByAtMs !== undefined ? { supersededByAtMs } : {}),
        readEarlierWaiting: () => readEarlierWaiting(item),
        ...(params.isLockClaimHeld ? { isLockClaimHeld: params.isLockClaimHeld } : {}),
        logger: params.logger,
        // An Engram health check that cannot reach its run is the whole of
        // old tracker #627, and it used to leave no trace above debug level.
        // One info line, with the reason and the queue id, makes the next
        // occurrence a pod-log diagnosis instead of transcript archaeology.
        ...(isEngramHealthCheck(item)
          ? {
              onSteerRejected: (reason: string) => {
                const line =
                  `engram health check declined to steer: reason=${reason} ` +
                  `queueId=${engramHealthCheckQueueId(item) ?? "unknown"} ` +
                  `sessionKey=${item.sessionKey} deliveryId=${item.deliveryId}`;
                if (steerRefusalsLogged.get(item.deliveryId) === reason) {
                  params.logger.debug?.(line);
                  return;
                }
                if (steerRefusalsLogged.size > 1_000) {
                  steerRefusalsLogged.clear();
                }
                steerRefusalsLogged.set(item.deliveryId, reason);
                params.logger.info?.(line);
              },
            }
          : {}),
      });
      if (!steered && refusal === "origin_mismatch" && isOwnersQueuedMessage(item)) {
        stopTurnThatRefused(item, sessionId, loaded.canonicalKey);
      }
      return steered;
    },
    // Rows queued behind a turn join it as steers only where that turn is an embedded run with a steering queue. A
    // coding harness's turn is reached over ACP, and whether it takes a message mid-turn depends on the harness, so
    // its rows keep a turn each, as before.
    acceptsTurnFollowers: (item) => {
      const loaded = loadSessionEntry(item.sessionKey);
      return Boolean(loaded.entry?.sessionId) && !loaded.entry?.acp;
    },
    releaseArmedSteer: (item) => {
      cancelArmedSteer(item.deliveryId);
      const harnessSteer = armedHarnessSteers.get(item.deliveryId);
      if (harnessSteer) {
        harnessSteer.withdrawn = true;
        armedHarnessSteers.delete(item.deliveryId);
      }
    },
    // A person's own words (#20), or a `lock` `granted` notice cancelled when
    // its claim ends (T-1210): every other typed system input steered into a
    // turn stays where its producer put it.
    withdrawSteer: (deliveryId) => {
      const input = store.get(deliveryId)?.payload.input;
      return input && (input.kind === "user" || lockGrantClaimId(input) !== undefined)
        ? withdrawMidTurnSteer(deliveryId)
        : "unknown";
    },
    runTurn: async (item, signal, onDispatchStart, withdrawSignal, onOwnTurnStarted) => {
      const loaded = loadSessionEntry(item.sessionKey);
      const targetAgentId = assertSessionInputAgentAvailable({
        cfg: loaded.cfg,
        sessionKey: loaded.canonicalKey,
        entry: loaded.entry,
      });
      const engramAdmission = engramAdmissions.get(item.deliveryId);
      if (isEngramAgentId(targetAgentId)) {
        if (!engramAdmission) {
          throw new SessionInputTargetNotFoundError(
            "engram session input admission was not restored",
            "admission_unavailable",
          );
        }
        preflightEngramRunAdmission({
          agentId: targetAgentId,
          sessionKey: loaded.canonicalKey,
          capability: engramAdmission,
        });
      }
      if (!loaded.entry?.sessionId) {
        throw new SessionInputTargetNotFoundError("target chat no longer exists", "session_missing");
      }
      // First, while the row's text is as it was queued: the thread's place in it is an offset. A read that fails
      // leaves the thread as it was queued and never holds back the operator's reply.
      let rowInput = item.payload.input;
      if (rowInput.inboxThread && params.refreshInboxThread) {
        try {
          rowInput = await params.refreshInboxThread(item);
        } catch (error) {
          params.logger.warn(
            `inbox reply thread not refreshed: deliveryId=${item.deliveryId} ${error instanceof Error ? error.name : typeof error}`,
          );
        }
      }
      // A timer callback that reaches its chat late says so (T-aadc9215833d).
      const nowMs = now();
      const timed = applyTimerCallbackLateness(rowInput, nowMs);
      if (timed.late) {
        logTimerCallbackLate(item.sessionKey, timed.late);
      }
      // A delayed or overtaken queued inter-session message says so (T-7e2c9a14b5f3).
      const supersededByAtMs = readSupersededByAt(item);
      const queued = applyQueuedMessageLateness({
        input: timed.input,
        queuedAtMs: item.createdAt,
        nowMs,
        processStartedAtMs: processStartedAt,
        ...(supersededByAtMs !== undefined ? { supersededByAtMs } : {}),
      });
      if (queued.late) {
        logQueuedMessageLate({
          deliveryId: item.deliveryId,
          sessionKey: loaded.canonicalKey,
          late: queued.late,
          logger: params.logger,
        });
      }
      const input = queued.input;
      const delivery = item.payload.delivery;
      engramAdmissions.delete(item.deliveryId);
      const watchOwnTurnStart = (watchRunId: string): (() => void) | undefined => {
        if (!item.composerItem || !onOwnTurnStarted) {
          return undefined;
        }
        let release: (() => void) | undefined;
        release = onAgentEvent((event) => {
          if (event.runId === watchRunId && event.stream === "lifecycle" && event.data.phase === "start") {
            release?.();
            release = undefined;
            onOwnTurnStarted();
          }
        });
        return () => {
          release?.();
          release = undefined;
        };
      };
      if (item.composerItem && input.kind === "user" && input.isSlashCommand === true && params.runComposerCommand) {
        await liftHaltBeforeTurn(loaded.canonicalKey, item);
        signal.throwIfAborted();
        assertNotHaltedSince(preHalt, item);
        let releaseCommandTurnStartWatch = watchOwnTurnStart(item.idempotencyKey);
        try {
          await params.runComposerCommand(item, signal, () => {
            const chatIdle = params.isComposerSessionBusy?.(item.sessionKey) === false;
            onDispatchStart();
            if (chatIdle) {
              releaseCommandTurnStartWatch?.();
              releaseCommandTurnStartWatch = undefined;
              onOwnTurnStarted?.();
            }
          });
        } finally {
          releaseCommandTurnStartWatch?.();
          releaseCommandTurnStartWatch = undefined;
        }
        return;
      }
      const finishRunRegistration = params.beforeRunTurn?.(item);
      let releasePendingTurn: (() => void) | undefined;
      let handedOver: ReturnType<typeof handOverSessionTurn> | undefined;
      const runDispatchId = resolveSessionInputRunDispatchId(item);
      const overloadedTurn = watchOverloadedTurn(runDispatchId, item.sessionKey);
      let releaseOwnTurnStartWatch = watchOwnTurnStart(runDispatchId);
      const turnWork = watchTurnWorkStarted(runDispatchId, {
        markWatched: true,
        onStarted: (kind) => {
          try {
            store.markWorkStarted(item.deliveryId, kind);
          } catch (markError) {
            const markMsg = markError instanceof Error ? markError.message : String(markError);
            params.logger.warn(
              `evt=session-input-work-started-mark-failed deliveryId=${item.deliveryId} kind=${kind} ${markMsg}`,
            );
          }
        },
      });
      let overloadedSenderTold = false;
      try {
        // A teammate's message wakes this session: it holds the tool the reply
        // route will name before its run reads the row (reply-tool.ts). A
        // delivery steered into a running session, or armed for the next run,
        // never gets here, and its route stays what the pick predicts.
        if (requiredTeamChatGuidanceKey(item) && input.kind === "user") {
          await giveTeamChatReplyTool(input.teamChat?.record);
        }
        // Normalize any pre-update queued attachments (such as jailed web uploads still naming `attachments/` or
        // pre-update Inbox pictures) before transcription/preparation, so rows queued before an update still go through.
        const normalizedQueuedAttachments =
          input.kind === "user" && input.attachments?.length
            ? await prepareQueuedAttachmentsForTurn({
                cfg: loaded.cfg,
                sessionKey: loaded.canonicalKey,
                text: input.text,
                attachments: input.attachments,
                hasCustomPreprocessor: Boolean(params.prepareAttachments),
              })
            : undefined;
        // Its recordings are transcribed before its run, in the turn `readRecordingTurnUseContext` reads from the row:
        // whose message it is, and the account pool picked with it.
        const prepared =
          input.kind === "user" && normalizedQueuedAttachments?.attachments.length
            ? await runInTurnUseScope(readRecordingTurnUseContext(item), () =>
                (params.prepareAttachments ?? prepareWorkspaceAttachmentInput)({
                  deliveryId: item.deliveryId,
                  sessionKey: item.sessionKey,
                  message: normalizedQueuedAttachments.text,
                  attachments: normalizedQueuedAttachments.attachments,
                  cfg: loaded.cfg,
                  signal,
                }),
              )
            : undefined;
        const resolvedReadGrants =
          input.kind === "user" && input.inboundReadGrants?.length
            ? await resolveInboundFileReadGrantsWithStatus({
                sessionKey: loaded.canonicalKey,
                grants: input.inboundReadGrants,
              })
            : { grants: [], missing: [], unavailable: [] };
        const verifiedReadGrants: VerifiedInboundFileReadGrant[] = [];
        const seenVerifiedGrants = new Set<string>();
        for (const grant of [
          ...resolvedReadGrants.grants,
          ...(normalizedQueuedAttachments?.verifiedNonRecordings ?? []),
        ]) {
          const key = `${grant.workspaceId}:${grant.realPath}`;
          if (!seenVerifiedGrants.has(key)) {
            seenVerifiedGrants.add(key);
            verifiedReadGrants.push(grant);
          }
        }
        const turnMessage = prepared?.message ?? normalizedQueuedAttachments?.text ?? input.text;
        const manifestNamesByKey = new Map<string, string>();
        if (
          input.kind === "user" &&
          (resolvedReadGrants.missing.length > 0 || resolvedReadGrants.unavailable.length > 0)
        ) {
          for (const ref of extractAttachmentManifestFromText(turnMessage).attachments) {
            manifestNamesByKey.set(`${ref.workspaceId}:${ref.path}`, ref.fileName);
          }
        }
        const attachmentNotice = formatAttachmentStatusNotice({
          missingFileNames: [
            ...(normalizedQueuedAttachments?.missingFileNames ?? []),
            ...resolvedReadGrants.missing.map(
              (entry) =>
                manifestNamesByKey.get(`${entry.workspaceId}:${entry.path}`) ?? path.posix.basename(entry.path),
            ),
          ],
          unavailableFileNames: [
            ...(normalizedQueuedAttachments?.unavailableFileNames ?? []),
            ...resolvedReadGrants.unavailable.map(
              (entry) =>
                manifestNamesByKey.get(`${entry.workspaceId}:${entry.path}`) ?? path.posix.basename(entry.path),
            ),
          ],
        });
        const baseExtraSystemPrompt = input.kind === "user" ? input.extraSystemPrompt?.trim() : undefined;
        const turnExtraSystemPrompt =
          [baseExtraSystemPrompt, attachmentNotice].filter((part): part is string => Boolean(part)).join("\n\n") ||
          undefined;
        const isInboxUserReply =
          input.kind === "user" &&
          input.inputProvenance?.kind === "external_user" &&
          input.inputProvenance.sourceChannel === "in-app";
        const harnessReplyNote =
          [isInboxUserReply ? baseExtraSystemPrompt : undefined, attachmentNotice]
            .filter((part): part is string => Boolean(part))
            .join("\n\n") || undefined;
        const turnLane = resolveSessionInputTurnLane({
          sessionKey: loaded.canonicalKey,
          entry: loaded.entry,
          engramAdmitted: Boolean(engramAdmission),
          operatorTyped: input.kind === "user" && input.inputProvenance === undefined,
        });
        const preparedSystemEntry = prepared?.systemEntry
          ? {
              ...prepared.systemEntry,
              idempotencyKey: item.idempotencyKey,
            }
          : undefined;
        const inlineComposerAttachments =
          input.kind === "user" && Array.isArray(input.composerAttachments)
            ? input.composerAttachments.flatMap((entry) => {
                if (!entry || typeof entry !== "object") {
                  return [];
                }
                const rec = entry as { mimeType?: unknown; fileName?: unknown; content?: unknown };
                if (typeof rec.mimeType !== "string" || typeof rec.content !== "string") {
                  return [];
                }
                return [
                  {
                    mimeType: rec.mimeType,
                    ...(typeof rec.fileName === "string" ? { fileName: rec.fileName } : {}),
                    content: rec.content,
                  },
                ];
              })
            : [];
        const mergedAttachments = [
          ...(prepared?.attachments.map(({ mimeType, fileName, content }) => ({
            mimeType,
            fileName,
            content,
          })) ?? []),
          ...inlineComposerAttachments,
        ];
        const runParams: Parameters<RunSessionInputTurn>[0] = {
          sessionKey: item.sessionKey,
          message: turnMessage,
          ...(mergedAttachments.length > 0 ? { attachments: mergedAttachments } : {}),
          deliver: delivery?.deliver ?? false,
          ...(delivery?.channel ? { channel: delivery.channel } : {}),
          ...(delivery?.accountId ? { accountId: delivery.accountId } : {}),
          ...(delivery?.to ? { to: delivery.to } : {}),
          ...(delivery?.threadId !== undefined ? { threadId: delivery.threadId } : {}),
          ...(delivery?.groupId ? { groupId: delivery.groupId } : {}),
          ...(delivery?.groupChannel ? { groupChannel: delivery.groupChannel } : {}),
          ...(delivery?.groupSpace ? { groupSpace: delivery.groupSpace } : {}),
          // Engram's, a visitor's and a team worker's turns stay off `main`,
          // which is FIFO and is the operator's own chat (turn-lane.ts).
          ...(turnLane ? { lane: turnLane } : {}),
          // Separate the agent run ID from both public queue identities.
          idempotencyKey: runDispatchId,
          clientMessageId: item.idempotencyKey,
          ...(input.kind === "user" && input.inputProvenance ? { inputProvenance: input.inputProvenance } : {}),
          // A system entry that carries an origin (a timer's callback, the operator's own answer) or the scheduled jobs
          // it reports on starts its turn with that stamp, on the provenance the runtime's own entries have.
          ...systemInputProvenance(input),
          ...(input.kind === "user" && input.sessionOverrides ? { sessionOverrides: input.sessionOverrides } : {}),
          ...(turnExtraSystemPrompt ? { extraSystemPrompt: turnExtraSystemPrompt } : {}),
          ...(input.kind === "user" && input.teamChat ? { teamChat: input.teamChat } : {}),
          ...(preparedSystemEntry
            ? { inputSystemEntry: preparedSystemEntry }
            : input.kind === "system"
              ? {
                  inputSystemEntry: toInputSystemEntry(input, item.idempotencyKey),
                  ...(input.suppressAssistantDisplay !== undefined
                    ? { suppressAssistantDisplay: input.suppressAssistantDisplay }
                    : {}),
                  ...sessionInputRoutingRunParams(input.routing),
                }
              : {}),
          ...(engramAdmission ? { engramAdmission } : {}),
        };
        signal.throwIfAborted();
        // An Engram run's admission is spent by its first try, so only non-Engram non-composer turns can be withdrawn.
        // Check before lifting any session halt so a withdrawn turn never mutates halt state.
        const laneWithdrawSignal = !engramAdmission && !item.composerItem ? withdrawSignal : undefined;
        if (laneWithdrawSignal?.aborted) {
          throw new SessionInputWithdrawnBeforeDispatchError();
        }
        await liftHaltBeforeTurn(loaded.canonicalKey, item);
        if (signal.aborted) {
          throw signal.reason instanceof Error ? signal.reason : new Error("session input service stopped");
        }
        assertNotHaltedSince(preHalt, item);
        if (laneWithdrawSignal?.aborted) {
          throw new SessionInputWithdrawnBeforeDispatchError();
        }
        // From here the turn exists but is invisible: `runFromStoredAuthority`
        // spends its prepare (100-500 ms on tenant-1a2b3c4e) before anything reaches
        // the session lane or the run registry. The service hands this session's
        // ordering slot back at `onDispatchStart`, so without this mark the next
        // row would read a quiet lane, refuse to arm and race a competing turn
        // onto the lane.
        const cliTurn = inspectCliTurnForSession(loaded.canonicalKey, resolveSessionCliQueueKey(loaded.canonicalKey));
        const chatIdle =
          params.isComposerSessionBusy?.(item.sessionKey) === false && cliTurn.kind !== "waiting_behind_other_chat";
        releasePendingTurn = beginPendingSessionTurn(item.sessionKey);
        handedOver = handOverSessionTurn({ sessionKey: item.sessionKey, runId: runDispatchId });
        onDispatchStart();
        if (item.composerItem && chatIdle) {
          releaseOwnTurnStartWatch?.();
          releaseOwnTurnStartWatch = undefined;
          onOwnTurnStarted?.();
        }
        const uiResponse = input.kind === "user" ? input.uiResponse : undefined;
        // The composer stamps, turn-scoped read grants, Inbox note and card answer are passed only when the row carries
        // one, so every other row's dispatch is called as before.
        const operatorQueuedMessage = isOperatorQueuedMessage(item);
        const cardUiId = acceptedCardPressUiId(item.payload);
        const trailingAuthArgs: [
          poolOverrideAuthorized?: true,
          operatorQueuedMessage?: true,
          inboundReadGrants?: readonly VerifiedInboundFileReadGrant[],
          harnessReplyNote?: string,
          queuedCardPress?: { uiId: string; pressKey: string },
          withdrawSignal?: AbortSignal,
          primaryOperatorQueued?: true,
        ] = [
          item.payload.poolOverrideAuthorized,
          operatorQueuedMessage ? true : undefined,
          verifiedReadGrants.length > 0 ? verifiedReadGrants : undefined,
          harnessReplyNote,
          cardUiId ? { uiId: cardUiId, pressKey: item.idempotencyKey } : undefined,
          laneWithdrawSignal,
          isPrimaryOperatorQueuedMessage(item) && !isA2aSessionKeyShape(loaded.canonicalKey) ? true : undefined,
        ];
        while (trailingAuthArgs.length > 0 && trailingAuthArgs.at(-1) === undefined) {
          trailingAuthArgs.pop();
        }
        const startedPromise = params.runFromStoredAuthority(
          runParams,
          item.payload.runAuthority,
          item.payload.modelOverrideAuthorized,
          item.payload.ownerTurnAuthorized,
          item.createdAt,
          uiResponse,
          ...trailingAuthArgs,
        );
        const started = await abortable(startedPromise, signal);
        // Accepted: from here a stop finds the run and cuts it.
        handedOver.accepted();
        if (prepared) {
          await (params.completeAttachmentPreparation ?? completeWorkspaceAttachmentPreparation)({
            deliveryId: item.deliveryId,
          }).catch((error) => {
            params.logger.warn(
              `workspace attachment cleanup failed after dispatch: deliveryId=${item.deliveryId} ${error instanceof Error ? error.message : String(error)}`,
            );
          });
        }
        if (
          engramAdmission &&
          ((input.kind === "user" && input.inputProvenance?.sourceTool === "summarise_file") ||
            (input.kind === "system" &&
              input.type === "prepared-agent-result" &&
              input.data?.sourceTool === "summarise_file"))
        ) {
          const adopted = getEngramCoordinator().adoptSessionInputRun(item.sessionKey, started.runId);
          if (!adopted) {
            throw new Error("engram_continuation_adoption_lost");
          }
        }
        while (!signal.aborted) {
          const result = await abortable(
            params.subagent.waitForRun({ runId: started.runId, timeoutMs: WAIT_SLICE_MS }),
            signal,
          );
          const ended = result.status !== "timeout" || result.waitExpired !== true;
          const overloadedEnd = ended ? overloadedTurn.end() : undefined;
          if (overloadedEnd) {
            // Not awaited: a halted sender's line may wait behind its chat's turn, and this chat's next message must not.
            overloadedSenderTold = true;
            void tellSenderUnanswered(item, runDispatchId, overloadedEnd);
          }
          if (result.status === "timeout") {
            if (result.waitExpired !== true) {
              if (
                result.abortReason === "manager_stop" ||
                result.abortReason === "superseded" ||
                preHalt.heldSessions().includes(item.sessionKey.toLowerCase()) ||
                preHalt.shouldDrop(item)
              ) {
                return;
              }
              const abortReason = result.abortReason ? readAbortReason(result.abortReason) : undefined;
              const message =
                result.error ||
                (abortReason &&
                abortReason !== "unknown" &&
                abortReason !== "request_timeout" &&
                abortReason !== "candidate_timeout" &&
                abortReason !== "compaction_timeout"
                  ? describeAbortReason(abortReason)
                  : "queued session input turn timed out");
              const startedWork = turnWork.started();
              if (startedWork) {
                throw new SessionInputTurnStoppedPartwayError(message, startedWork, {
                  senderAlreadyTold: overloadedSenderTold,
                });
              }
              throw new Error(message);
            }
            await abortable(new Promise<void>((resolve) => setImmediate(resolve)), signal);
            continue;
          }
          if (result.status === "error") {
            const message = ownRunFailureReason(started.runId, result.error) || "queued session input turn failed";
            const startedWork = turnWork.started();
            if (startedWork) {
              throw new SessionInputTurnStoppedPartwayError(message, startedWork, {
                senderAlreadyTold: overloadedSenderTold,
              });
            }
            // The reason every model failed, when that ended the turn, decides how long the row waits (T-1206),
            // and a known cooldown reset puts the session into `waiting` until reset (T-1210).
            const refusal = readAgentRunRefusedBeforeWork(started.runId);
            throw new SessionInputTurnFailedError(
              message,
              result.failoverReason ?? (refusal?.held ? refusal.reason : undefined),
              // Held to the reset only for a session that waits for it (one with a lead, #1211 review P2-2).
              sessionKeyWaitsForReset(item.sessionKey) ? result.cooldownResetAt : undefined,
              // Read by the queue's one more try for a computer that had no free process stream.
              result.errorCode,
              refusal?.held === true,
            );
          }
          return;
        }
        throw new Error("session input service stopped");
      } catch (error) {
        // The halt drops the row, so nothing would come back for the files prepared for its turn. A row a steer's
        // restart holds does come back, and needs them: a recording is not transcribed twice.
        if (
          error instanceof SessionInputHeldByHaltError &&
          !error.comesBack &&
          input.kind === "user" &&
          input.attachments?.length
        ) {
          await (params.failAttachmentPreparation ?? failWorkspaceAttachmentPreparation)({
            deliveryId: item.deliveryId,
          }).catch(() => undefined);
        }
        const resolvedError = cardPressRefusalOf(error) ?? error;
        const startedWork = turnWork.started();
        if (
          startedWork &&
          !(resolvedError instanceof SessionInputHeldByHaltError) &&
          !(resolvedError instanceof SessionInputCardPressRefusedError) &&
          !(resolvedError instanceof SessionInputTurnStoppedPartwayError)
        ) {
          throw new SessionInputTurnStoppedPartwayError(
            resolvedError instanceof Error ? resolvedError.message : String(resolvedError),
            startedWork,
            { senderAlreadyTold: overloadedSenderTold },
          );
        }
        throw resolvedError;
      } finally {
        releaseOwnTurnStartWatch?.();
        releaseOwnTurnStartWatch = undefined;
        turnWork.release();
        overloadedTurn.release();
        handedOver?.end();
        releasePendingTurn?.();
        finishRunRegistration?.();
      }
    },
    onGivenUp: async (item) => {
      const claimId = lockGrantClaimId(item.payload.input);
      if (claimId) {
        const { giveUpUndeliveredGrant } = await import("../../locks/undelivered-grant.runtime.js");
        await giveUpUndeliveredGrant(claimId);
      }
    },
    notifySender: async (item, attempts, opts) => {
      const stoppedPartway = opts?.stoppedPartway;
      const stoppedPartwayLock = stoppedPartway ? lockClaimOf(item) : undefined;
      if (stoppedPartway && stoppedPartwayLock) {
        const { lead, label } = leadToTell(item.sessionKey);
        if (lead) {
          const queued = await deliver(
            stoppedPartwayLockLeadNotice({
              item,
              claim: stoppedPartwayLock,
              attempts,
              leadSessionKey: lead,
              ...(label ? { sessionLabel: label } : {}),
              work: stoppedPartway,
            }),
          );
          params.logger.info?.(
            `evt=session-input-sender-notice deliveryId=${item.deliveryId} sessionKey=${item.sessionKey} ` +
              `sender=${lead} status=${queued.status}`,
          );
        }
        return;
      }
      const passedOnLock = stoppedPartway ? undefined : passedOnLockOf(item);
      if (passedOnLock) {
        const { lead, label } = leadToTell(item.sessionKey);
        if (lead) {
          const queued = await deliver(
            passedOnLockLeadNotice({
              item,
              claim: passedOnLock,
              attempts,
              leadSessionKey: lead,
              ...(label ? { sessionLabel: label } : {}),
            }),
          );
          params.logger.info?.(
            `evt=session-input-sender-notice deliveryId=${item.deliveryId} sessionKey=${item.sessionKey} ` +
              `sender=${lead} status=${queued.status}`,
          );
        }
        return;
      }
      if (item.payload.input.kind === "system" && item.payload.input.type === RUN_RESULT_SYSTEM_ENTRY_TYPE) {
        const { lead, label } = leadToTell(item.sessionKey);
        const rawEndpointId = item.payload.input.data?.endpointId;
        const endpointId = typeof rawEndpointId === "string" && rawEndpointId.trim() ? rawEndpointId.trim() : "unknown";
        const why = (item.lastError ?? "").replaceAll(/\s+/g, " ").trim().slice(0, 300) || "unknown error";
        params.logger.warn(
          `evt=run-notice-delivery-failed deliveryId=${item.deliveryId} sessionKey=${item.sessionKey} ` +
            `endpointId=${endpointId} attempts=${attempts} lead=${lead ?? "none"} error=${JSON.stringify(why)}`,
        );
        const leadNotice = lead
          ? runNoticeFailureLeadNotice({
              item,
              attempts,
              leadSessionKey: lead,
              ...(label ? { sessionLabel: label } : {}),
              ...(stoppedPartway ? { stoppedPartway } : {}),
            })
          : null;
        if (!leadNotice) {
          return;
        }
        const queued = await deliver(leadNotice);
        params.logger.info?.(
          `evt=session-input-sender-notice deliveryId=${item.deliveryId} sessionKey=${item.sessionKey} ` +
            `sender=${leadNotice.sessionKey} status=${queued.status}`,
        );
        return;
      }
      const notice = senderNoticeFor(item, attempts, stoppedPartway ? { stoppedPartway } : undefined);
      if (!notice) {
        return;
      }
      const queued = await deliver(notice);
      params.logger.info?.(
        `evt=session-input-sender-notice deliveryId=${item.deliveryId} sessionKey=${item.sessionKey} ` +
          `sender=${notice.sessionKey} status=${queued.status}`,
      );
    },
    tellComputerWait: async (item, computerName) => {
      const { lead, label } = leadToTell(item.sessionKey);
      const notice = computerWaitNoticeFor({
        item,
        computerName,
        leadSessionKey: lead,
        ...(label ? { sessionLabel: label } : {}),
      });
      if (!notice) {
        return;
      }
      const queued = await deliver(notice);
      noteComputerWaitTold(item.deliveryId);
      params.logger.info?.(
        `evt=session-input-computer-wait-notice deliveryId=${item.deliveryId} sessionKey=${item.sessionKey} ` +
          `to=${notice.sessionKey} status=${queued.status}`,
      );
    },
    tellCardPressRefused: async (item, undelivered) => {
      const result = await appendSystemEntryInSessionLane({
        sessionKey: item.sessionKey,
        type: "system-notice",
        severity: "warn",
        text: undelivered.text,
        // For the person alone: the agent's history has the entry's text and never its data.
        data: { source: "card-answer", event: "refused", answer: undelivered.answer },
        idempotencyKey: `${item.deliveryId}:card-answer-refused`,
      });
      if (!result.ok) {
        throw new Error(result.error || "card answer notice was not appended");
      }
    },
    appendFailureNotice: async (item, attempts, opts) => {
      let wrote = false;
      let permanent = false;
      try {
        const stoppedPartway = opts?.stoppedPartway;
        if (opts?.heldComposer) {
          return;
        }
        const stoppedPartwayLock = stoppedPartway ? lockClaimOf(item) : undefined;
        const passedOnLock = stoppedPartway ? undefined : passedOnLockOf(item);
        const inboxNotice = stoppedPartway || passedOnLock ? undefined : inboxFailureNoticeOf(item);
        if (!stoppedPartway && !passedOnLock && !inboxNotice && item.payload.input.kind === "user") {
          const { text, attachments, inputProvenance, teamChat } = item.payload.input;
          const lifted = liftAttachmentManifest(text, attachments);
          const persisted = await persistChatRequestFailureInSessionLane({
            sessionKey: item.sessionKey,
            message: appendAttachmentManifestToText(lifted.text, lifted.attachments) || text,
            idempotencyKey: item.idempotencyKey,
            clientMessageId: item.idempotencyKey,
            rawError: item.lastError?.trim() || "The request could not be completed.",
            redactForNonOwner: true,
            ...(inputProvenance ? { provenance: inputProvenance as Record<string, unknown> } : {}),
            ...(teamChat ? { teamChat: teamChat.record as Record<string, unknown> } : {}),
          });
          if (!persisted.ok) {
            permanent = persisted.permanent === true;
            const Err = permanent ? SessionInputFailureNoticePermanentError : Error;
            throw new Err(persisted.error || "failure notice was not appended");
          }
          wrote = true;
          return;
        }
        const inboxKind = inboxNotice?.kind ?? (stoppedPartway ? inboxKindOf(item) : undefined);
        const result = await appendSystemEntryInSessionLane({
          sessionKey: item.sessionKey,
          type: "session-input-failed",
          severity: "warn",
          text: stoppedPartway
            ? stoppedPartwayLock
              ? stoppedPartwayLockChatText(stoppedPartwayLock, stoppedPartway)
              : stoppedPartwayChatText(item, stoppedPartway)
            : passedOnLock
              ? passedOnLockChatText(passedOnLock)
              : inboxNotice
                ? inboxNotice.text
                : "An automatic update could not be processed and was skipped so later updates can continue.",
          data: {
            source: "session-input",
            deliveryId: item.deliveryId,
            inputKind: item.inputKind,
            attempts,
            ...(stoppedPartway ? { stoppedPartway } : {}),
            ...(stoppedPartwayLock ? { resource: stoppedPartwayLock.resource } : {}),
            ...(inboxKind ? { inboxKind, cardOnly: true } : {}),
          },
          idempotencyKey: `${item.deliveryId}:delivery-failed`,
        });
        if (!result.ok) {
          throw new Error(result.error || "failure notice was not appended");
        }
        wrote = true;
      } finally {
        const done = wrote || permanent || Boolean(opts?.stoppedPartway || opts?.finalDrop || item.consumedOnClaim);
        if (done && item.payload.input.kind === "user" && item.payload.input.attachments?.length) {
          await (params.failAttachmentPreparation ?? failWorkspaceAttachmentPreparation)({
            deliveryId: item.deliveryId,
          });
        }
      }
    },
  });
  // A stop's fence held rows for the halt that followed (`halt-fence.ts`): when it lifts, look for them.
  onHaltFenceLifted(() => {
    void service.drainNow();
  });
  const cancelQueued = async (cancelParams: SessionInputDeliveryStatusParams) => {
    const loaded = loadSessionEntry(cancelParams.sessionKey);
    const canonicalParams = {
      ...cancelParams,
      sessionKey: loaded.canonicalKey,
    };
    const status = service.deliveryStatus(canonicalParams);
    const pending =
      status.status === "queued" || status.status === "processing" ? store.get(status.deliveryId) : undefined;
    const result = service.cancel(canonicalParams);
    if (
      result.cancelled &&
      result.deliveryId &&
      pending?.payload.input.kind === "user" &&
      pending.payload.input.attachments?.length
    ) {
      await (params.failAttachmentPreparation ?? failWorkspaceAttachmentPreparation)({
        deliveryId: result.deliveryId,
      }).catch((error) => {
        params.logger.warn(
          `workspace attachment cleanup failed after cancellation: deliveryId=${result.deliveryId} ${error instanceof Error ? error.message : String(error)}`,
        );
      });
    }
    return result;
  };
  return {
    ...service,
    ensureTarget(input: EnsureSessionInputTargetParams) {
      return ensureSessionInputTarget(input);
    },
    stop() {
      pendingInboxSettlements.clear();
      service.stop();
      for (const deliveryId of engramAdmissions.keys()) {
        releaseEngramAdmission(deliveryId);
      }
    },
    deliveryStatus(statusParams: SessionInputDeliveryStatusParams) {
      const loaded = loadSessionEntry(statusParams.sessionKey);
      return service.deliveryStatus({
        ...statusParams,
        sessionKey: loaded.canonicalKey,
      });
    },
    cancel(cancelParams: SessionInputDeliveryStatusParams) {
      return cancelQueued(cancelParams);
    },
    deliver(delivery: DeliverSessionInputParams) {
      return deliver(delivery);
    },
    deliverWithRunAuthority(delivery: DeliverSessionInputParams, runAuthority: SessionInputRunAuthority) {
      return deliver(delivery, runAuthority);
    },
    deliverWithModelOverrideAuthorization(delivery: DeliverSessionInputParams) {
      return deliver(delivery, undefined, true);
    },
    deliverWithOwnerTurnAuthorization(delivery: DeliverSessionInputParams, modelOverrideAuthorized?: true) {
      return deliver(delivery, undefined, modelOverrideAuthorized, true);
    },
    /** Gateway-internal lookup of the store-generated agent run dispatch id for a queued delivery. */
    readRunDispatchIdForGateway(deliveryId: string): string | undefined {
      const row = store.get(deliveryId);
      return row ? resolveSessionInputRunDispatchId(row) : undefined;
    },
    getComposerQueueSnapshot(sessionKey: string) {
      const canonicalKey = loadSessionEntry(sessionKey).canonicalKey;
      return service.getComposerQueueSnapshot(canonicalKey);
    },
    enqueueComposerMessage(enqueueParams: {
      delivery: DeliverSessionInputParams;
      displayText?: string;
      attachments?: unknown[];
      steerMode: SessionInputSteerMode;
      modelOverrideAuthorized?: true;
      poolOverrideAuthorized?: true;
      ownerTurnAuthorized?: true;
      steerProvenance?: InputProvenance;
      operatorConnection?: true;
      primaryOperatorQueued?: true;
      gatewayClientScopes?: string[];
      gatewayClientDeviceId?: string;
      cardPressAccepted?: true;
      composerAuthor?: ComposerRowAuthor;
    }) {
      const canonicalKey = loadSessionEntry(enqueueParams.delivery.sessionKey).canonicalKey;
      return service.enqueueComposerMessage({
        ...enqueueParams,
        delivery: {
          ...enqueueParams.delivery,
          sessionKey: canonicalKey,
        },
      });
    },
    upsertComposerSessionSettings(upsertParams: {
      sessionKey: string;
      idempotencyKey: string;
      patch: Record<string, unknown>;
      unsetFields?: readonly string[];
      author: ComposerRowAuthor;
    }) {
      const canonicalKey = loadSessionEntry(upsertParams.sessionKey).canonicalKey;
      return service.upsertComposerSessionSettings({
        ...upsertParams,
        sessionKey: canonicalKey,
      });
    },
    editComposerItem(editParams: {
      sessionKey: string;
      idempotencyKey: string;
      text: string;
      displayText?: string;
      steerProvenance?: InputProvenance;
      /** The editor is the operator's own connection, so the new text is the operator's. */
      operatorConnection?: true;
      primaryOperatorQueued?: true;
      gatewayClientScopes?: string[];
      gatewayClientDeviceId?: string;
      /** The editor would mint the row's pool stamp itself (`pool-override-caller.ts`); only then does it stay. */
      keepsPoolStamp?: true;
      /** The editor would mint the row's model stamp itself (`canClientAuthorizeModelOverride`); only then does it stay. */
      keepsModelStamp?: true;
      editor: ComposerRowEditor;
    }) {
      const canonicalKey = loadSessionEntry(editParams.sessionKey).canonicalKey;
      return service.editComposerItem({
        ...editParams,
        sessionKey: canonicalKey,
      });
    },
    async removeComposerItem(removeParams: { sessionKey: string; idempotencyKey: string; editor: ComposerRowEditor }) {
      const canonicalKey = loadSessionEntry(removeParams.sessionKey).canonicalKey;
      const existing = store.findComposerItemByKey(canonicalKey, removeParams.idempotencyKey);
      const result = service.removeComposerItem({
        sessionKey: canonicalKey,
        idempotencyKey: removeParams.idempotencyKey,
        editor: removeParams.editor,
      });
      if (result.cancelled && existing?.payload.input.kind === "user" && existing.payload.input.attachments?.length) {
        await (params.failAttachmentPreparation ?? failWorkspaceAttachmentPreparation)({
          deliveryId: result.deliveryId,
        }).catch((error) => {
          params.logger.warn(
            `composer attachment cleanup failed after removal: deliveryId=${result.deliveryId} ${error instanceof Error ? error.message : String(error)}`,
          );
        });
      }
      return result;
    },
    clearComposerQueue(clearParams: { sessionKey: string; editor: ComposerRowEditor }) {
      const canonicalKey = loadSessionEntry(clearParams.sessionKey).canonicalKey;
      return service.clearComposerQueue({ sessionKey: canonicalKey, editor: clearParams.editor });
    },
    pauseComposerQueue(pauseParams: {
      sessionKey: string;
      pauseReason?: ComposerQueuePauseReason;
      revertUnread?: boolean;
      unannounced?: boolean;
    }) {
      const canonicalKey = loadSessionEntry(pauseParams.sessionKey).canonicalKey;
      return service.pauseComposerQueue({
        sessionKey: canonicalKey,
        ...(pauseParams.pauseReason ? { pauseReason: pauseParams.pauseReason } : {}),
        ...(pauseParams.revertUnread !== undefined ? { revertUnread: pauseParams.revertUnread } : {}),
        ...(pauseParams.unannounced ? { unannounced: true } : {}),
      });
    },
    resumeComposerQueue(resumeParams: {
      sessionKey: string;
      keepFailed?: boolean;
      withdrawWaitingTurn?: boolean;
      idempotencyKey?: string;
    }) {
      const canonicalKey = loadSessionEntry(resumeParams.sessionKey).canonicalKey;
      return service.resumeComposerQueue({
        sessionKey: canonicalKey,
        ...(resumeParams.keepFailed ? { keepFailed: true } : {}),
        ...(resumeParams.withdrawWaitingTurn ? { withdrawWaitingTurn: true } : {}),
        ...(resumeParams.idempotencyKey !== undefined ? { idempotencyKey: resumeParams.idempotencyKey } : {}),
      });
    },
    reorderComposerQueue(reorderParams: {
      sessionKey: string;
      orderedIds: readonly string[];
      editor: ComposerRowEditor;
    }) {
      const canonicalKey = loadSessionEntry(reorderParams.sessionKey).canonicalKey;
      return service.reorderComposerQueue({
        sessionKey: canonicalKey,
        orderedIds: reorderParams.orderedIds,
        editor: reorderParams.editor,
      });
    },
    notifySessionTurnEnded(sessionKey: string) {
      const canonicalKey = loadSessionEntry(sessionKey).canonicalKey;
      service.notifySessionTurnEnded(canonicalKey);
    },
    withdrawWaitingTurnForOperator(sessionKey: string) {
      const canonicalKey = loadSessionEntry(sessionKey).canonicalKey;
      return service.withdrawWaitingTurnForOperator(canonicalKey);
    },
    releaseCooldownWait(sessionKey: string) {
      const canonicalKey = loadSessionEntry(sessionKey).canonicalKey;
      return service.releaseCooldownWait(canonicalKey);
    },
    clearCooldownWaitOnStop(sessionKey: string) {
      const canonicalKey = loadSessionEntry(sessionKey).canonicalKey;
      return service.clearCooldownWaitOnStop(canonicalKey);
    },
    listHeldInboxItems(options?: { requestIds?: readonly string[]; heldOnly?: boolean }) {
      return service.listHeldInboxItems(options);
    },
    retryHeldInboxItem(retryParams: { requestId: string; idempotencyKey?: string; deliveryId?: string }) {
      return service.retryHeldInboxItem(retryParams);
    },
    async discardHeldInboxItem(discardParams: {
      requestId: string;
      idempotencyKey?: string;
      deliveryId?: string;
    }): Promise<
      | {
          discarded: true;
          deliveryId: string;
          sessionKey: string;
          idempotencyKey: string;
          kind: "reply" | "answer";
          hasMoreHeld: boolean;
        }
      | { discarded: false }
    > {
      const requestId = discardParams.requestId.trim();
      if (!requestId) {
        return { discarded: false };
      }
      const candidates = store.listHeldInboxItems({ requestIds: [requestId], now: now() });
      const matched = discardParams.deliveryId?.trim()
        ? candidates.find((row) => row.deliveryId === discardParams.deliveryId!.trim())
        : discardParams.idempotencyKey?.trim()
          ? candidates.find((row) => row.idempotencyKey === discardParams.idempotencyKey!.trim())
          : (candidates.find(isHeldInboxRow) ?? candidates[0]);
      if (!matched) {
        return { discarded: false };
      }
      const target = inboxHoldTargetOf(matched.payload.input);
      if (!target || target.requestId !== requestId) {
        return { discarded: false };
      }
      const cancelled = await cancelQueued({
        sessionKey: matched.sessionKey,
        idempotencyKey: matched.idempotencyKey,
      });
      if (!cancelled.cancelled) {
        return { discarded: false };
      }
      return {
        discarded: true,
        deliveryId: matched.deliveryId,
        sessionKey: matched.sessionKey,
        idempotencyKey: matched.idempotencyKey,
        kind: target.kind,
        hasMoreHeld: store.listHeldInboxItems({ requestIds: [requestId], heldOnly: true }).length > 0,
      };
    },
    /**
     * When an Inbox entry settles (finalised dismissal, answered another way,
     * closed, cancelled, or expired), preserve any held reply's words and file
     * names in an owner-only chat notice and cancel the held row so nothing is
     * lost and the settled entry no longer asks for action.
     */
    async settleHeldInboxItemsForEntry(settleParams: { requestId: string; includeAnswers?: boolean }): Promise<number> {
      const requestId = settleParams.requestId.trim();
      if (!requestId) {
        return 0;
      }
      const includeAnswers = settleParams.includeAnswers !== false;
      const isRowSettleable = (candidate: QueuedSessionInput, atMs: number): boolean =>
        (isHeldInboxRow(candidate) || typeof candidate.cooldownUntil === "number") &&
        !(candidate.leaseOwner && candidate.leaseExpiresAt !== undefined && candidate.leaseExpiresAt > atMs) &&
        !candidate.payload.workStarted;
      const readBackMaxBytes = params.transcriptReadBackMaxBytes ?? TRANSCRIPT_IDENTITY_MAX_BYTES;
      const checkPersistenceSync = (candidate: QueuedSessionInput): "persisted" | "absent" | "uncertain" => {
        try {
          const transcriptPath = resolveTranscriptPath(candidate.sessionKey);
          if (!transcriptPath || harnessPromptStillPending(candidate)) {
            return "absent";
          }
          const { found, covered } = scanTranscriptSessionInputDeliveries(
            transcriptPath,
            [candidate.idempotencyKey],
            candidate.createdAt,
            readBackMaxBytes,
          );
          if (found.has(candidate.idempotencyKey)) {
            return "persisted";
          }
          return !covered && mayHaveRun(candidate, processStartedAt) ? "uncertain" : "absent";
        } catch {
          return "absent";
        }
      };
      const nowMs = now();
      const rows = store.listHeldInboxItems({ requestIds: [requestId], now: nowMs, includeAllHoldable: true });
      let settled = 0;
      for (const row of rows) {
        const target = inboxHoldTargetOf(row.payload.input);
        if (
          !target ||
          target.requestId !== requestId ||
          (!includeAnswers && target.kind === "answer") ||
          !isRowSettleable(row, nowMs) ||
          pendingInboxSettlements.has(row.deliveryId)
        ) {
          continue;
        }
        const cancelTarget = { sessionKey: row.sessionKey, idempotencyKey: row.idempotencyKey };
        const persistence = checkPersistenceSync(row);
        if (persistence === "uncertain") {
          params.logger.warn(
            `evt=session-input-replay-skipped deliveryId=${row.deliveryId} sessionKey=${row.sessionKey} ` +
              `reason=transcript-not-read-back-to-row queuedAt=${new Date(row.createdAt).toISOString()} ` +
              `readBytes=${readBackMaxBytes}`,
          );
        }
        const notice =
          persistence === "persisted"
            ? undefined
            : inboxFailureNoticeOf(row, { uncertain: persistence === "uncertain" });
        if (!notice) {
          if ((await cancelQueued(cancelTarget)).cancelled) {
            settled += 1;
          }
          continue;
        }
        const hasPassiveWriter = Boolean(
          getActiveEmbeddedRunPassiveWriter(row.sessionKey) ??
          getActiveEmbeddedRunPassiveWriter(loadSessionEntry(row.sessionKey).canonicalKey),
        );
        const sessionLane = resolveSessionLane(row.sessionKey);
        const deferToLane = (getQueueSize(sessionLane) > 0 || isLaneHeld(sessionLane)) && !hasPassiveWriter;
        pendingInboxSettlements.add(row.deliveryId);
        let skipped = false;
        let cancelPromise: Promise<boolean> | undefined;
        const cancelRow = () => (cancelPromise ??= cancelQueued(cancelTarget).then((res) => res.cancelled));
        const settlePromise = (async () => {
          const appended = await appendSystemEntryInSessionLane(
            {
              sessionKey: row.sessionKey,
              type: "session-input-failed",
              severity: "warn",
              text: notice.text,
              data: {
                source: "session-input",
                deliveryId: row.deliveryId,
                inputKind: row.inputKind,
                attempts: row.attempts,
                inboxKind: notice.kind,
                cardOnly: true,
              },
              idempotencyKey: `${row.deliveryId}:delivery-failed`,
            },
            {
              allowActiveRun: true,
              shouldWrite: () => {
                const current = pendingInboxSettlements.has(row.deliveryId) ? store.get(row.deliveryId) : undefined;
                if (!current || !isRowSettleable(current, now())) {
                  skipped = true;
                  return false;
                }
                if (checkPersistenceSync(current) === "persisted") {
                  skipped = true;
                  void cancelRow().catch((err) => params.logger.warn(`held inbox cancel failed: ${String(err)}`));
                  return false;
                }
                return true;
              },
              afterTranscriptWrite: () => cancelRow().then(() => undefined),
            },
          );
          if (skipped) {
            return false;
          }
          if (!appended.ok) {
            params.logger.warn(
              `held inbox settlement notice could not be appended (keeping row): deliveryId=${row.deliveryId} ${appended.error ?? "unknown"}`,
            );
            return false;
          }
          return await cancelRow();
        })()
          .catch((error) => {
            params.logger.warn(
              `held inbox settlement notice threw (keeping row): deliveryId=${row.deliveryId} ${error instanceof Error ? error.message : String(error)}`,
            );
            return false;
          })
          .finally(() => {
            pendingInboxSettlements.delete(row.deliveryId);
          });
        if (!deferToLane && (await settlePromise)) {
          settled += 1;
        }
      }
      return settled;
    },
  };

  function deliver(
    delivery: DeliverSessionInputParams,
    runAuthority?: SessionInputRunAuthority,
    modelOverrideAuthorized?: true,
    ownerTurnAuthorized?: true,
  ) {
    const loaded = loadSessionEntry(delivery.sessionKey);
    if (!loaded.entry?.sessionId) {
      throw new SessionInputTargetNotFoundError();
    }
    const agentId = assertSessionInputAgentAvailable({
      cfg: loaded.cfg,
      sessionKey: loaded.canonicalKey,
      entry: loaded.entry,
    });
    const canonicalDelivery = {
      ...delivery,
      sessionKey: loaded.canonicalKey,
    };
    const trustedInlineTextBytes =
      delivery.input.kind === "user" &&
      typeof delivery.input.inlineTextBytes === "number" &&
      Number.isSafeInteger(delivery.input.inlineTextBytes) &&
      delivery.input.inlineTextBytes >= 0
        ? delivery.input.inlineTextBytes
        : undefined;
    const inlineUserTurnRejection =
      delivery.input.kind !== "user"
        ? null
        : trustedInlineTextBytes !== undefined
          ? trustedInlineTextBytes > INLINE_USER_TURN_LIMIT_BYTES
            ? {
                attemptedBytes: trustedInlineTextBytes,
                limitBytes: INLINE_USER_TURN_LIMIT_BYTES,
              }
            : null
          : getInlineUserTurnRejection(delivery.input.text, {
              stripAttachmentManifests: true,
            });
    if (inlineUserTurnRejection) {
      return (async () => {
        try {
          const result = await appendInlineUserTurnRejectionSystemEntry({
            sessionKey: loaded.canonicalKey,
            rejection: inlineUserTurnRejection,
            idempotencyKey: `${delivery.idempotencyKey}:inline-user-turn-rejected`,
            ...(loaded.entry ? { sessionEntry: loaded.entry } : {}),
            ...(loaded.storePath ? { storePath: loaded.storePath } : {}),
            agentId,
          });
          if (!result.ok) {
            params.logger.warn(`inline user-turn rejection persistence failed: ${result.error ?? "unknown error"}`);
          }
        } catch (error) {
          params.logger.warn(
            `inline user-turn rejection persistence failed: ${error instanceof Error ? error.message : String(error)}`,
          );
        }
        throw new InlineUserTurnRejectedError(inlineUserTurnRejection);
      })();
    }
    const admission = delivery.engramAdmission;
    preflightEngramRunAdmission({
      agentId,
      sessionKey: loaded.canonicalKey,
      capability: admission,
    });
    if (admission) {
      reserveEngramSessionInputAdmission({
        agentId,
        sessionKey: loaded.canonicalKey,
        idempotencyKey: delivery.idempotencyKey,
        capability: admission,
      });
    }
    try {
      // Aliases of one chat must share one FIFO rather than advancing as
      // apparently separate queues.
      const result = ownerTurnAuthorized
        ? service.deliverWithOwnerTurnAuthorization(
            canonicalDelivery,
            modelOverrideAuthorized ? { modelOverrideAuthorized } : {},
          )
        : modelOverrideAuthorized
          ? service.deliverWithModelOverrideAuthorization(canonicalDelivery)
          : runAuthority
            ? service.deliverWithRunAuthority(canonicalDelivery, runAuthority)
            : service.deliver(canonicalDelivery);
      if (admission && (result.status === "queued" || result.status === "duplicate")) {
        // A duplicate REPLACES the stored capability rather than discarding it.
        // An Engram health admission is bound to the exact reply deadline it
        // was minted against, and that deadline moves while the typed turn is
        // still undelivered (old tracker #627). Keeping the first capability
        // would leave the queued item holding one that no longer validates, so
        // every later steer would be refused and the retry could never land.
        const previous = engramAdmissions.get(result.deliveryId);
        if (previous && previous !== admission) {
          releaseReservedEngramSessionInputAdmission(previous);
        }
        engramAdmissions.set(result.deliveryId, admission);
      } else if (admission) {
        releaseReservedEngramSessionInputAdmission(admission);
      }
      return result;
    } catch (error) {
      releaseReservedEngramSessionInputAdmission(admission);
      throw error;
    }
  }
}

export const __testing = {
  hasOrRepairPersistedSessionInput,
  scanTranscriptSessionInputDeliveries,
  TRANSCRIPT_IDENTITY_MAX_BYTES,
  steerQueuedSessionInputIntoActiveRun,
  isOperatorsOwnChat,
  resolveSessionCliQueueKey,
};
