import { allowOperatorAnswerForRun, isOperatorWordsEntry } from "../channels/operator/operator-answer-run-gate.js";
import { generateSecureUuid } from "../infra/secure-random.js";
import { getQueueSize } from "../process/command-queue.js";
import {
  isHostedOwnerInputProvenance,
  type InputProvenance,
  readFlowInputSource,
  readHttpApiApp,
  readHttpApiSourceChannel,
} from "../sessions/input-provenance.js";
import { isSelfOriginatingSystemEntry, type MessageOrigin, turnIsInside } from "../sessions/message-origin.js";
import {
  buildFlowModelMarker,
  buildHttpApiModelMarker,
  buildRemoteAuthorModelMarker,
  type FlowInputSource,
  type HttpApiApp,
  isHarnessSessionPeerId,
  MID_TURN_FLOW_HEADER,
  MID_TURN_HTTP_API_HEADER,
  midTurnRemoteAuthorHeader,
  OWNER_PRIVATE_AUTHOR_MODEL_MARKER,
  type RemoteSpeakerContact,
  type TeamChatRemoteAuthor,
  UNNAMED_REMOTE_AUTHOR_MODEL_MARKER,
} from "../sessions/remote-author.js";
import { parseAgentSessionKey } from "../sessions/session-key-utils.js";
import { buildSystemEntryMessage, type InboundSystemEntry, type InputSystemEntry } from "../sessions/system-entry.js";
import { advanceTeamChatTurnChain } from "../sessions/team-chat-turn-chain.js";
import {
  buildTeamChatGuidanceSystemEntry,
  buildTeamChatModelMarker,
  type TeamChatRecord,
} from "../sessions/team-chat.js";
import { MID_TURN_MESSAGE_CUSTOM_TYPE } from "../sessions/transcript-records.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import type { UiResponseStamp } from "../ui-cards/stamp.js";
import { buildQueueSummaryLine, buildQueueSummaryPrompt, type QueueDropPolicy } from "../utils/queue-helpers.js";
import { isOutsideAuthor, neutralizeOutsideText } from "./outside-text.js";
import { resolveSessionLane } from "./pi-embedded-runner/lanes.js";
import {
  type EmbeddedRunOrigin,
  type EmbeddedSteerMessage,
  type EmbeddedSteerRejectReason,
  getSteeredMessageRunId,
  hasPendingSessionTurn,
  isEmbeddedPiRunActive,
  steerEmbeddedPiMessages,
  withdrawEmbeddedPiSteer,
} from "./pi-embedded-runner/runs.js";
import {
  type ArmedSteerDropCheck,
  armSteerForNextRun,
  cancelArmedSteer,
  countArmedSteersForSession,
  evictOldestArmedSteerForSession,
} from "./steering-armed.js";
import {
  evictPendingMidTurnSteer,
  getPendingMidTurnSteersForSession,
  type MidTurnSteerLostReason,
  type MidTurnSteerWithdrawal,
  type PendingMidTurnSteerOverflowSummary,
  registerPendingMidTurnSteer,
  withdrawPendingMidTurnSteer,
} from "./steering-pending.js";
import { teamChatReplyTool } from "./team-chat/reply-tool.js";

/**
 * First-class mid-turn steering: inject text into an ACTIVE embedded run at
 * the next tool-call seam (pi drains steered messages after the current
 * turn's tool calls finish, immediately before the next LLM call).
 *
 * Runtime events and visible steers use a custom_message. Guided teammate
 * steers append a hidden typed system entry in the same ordered batch.
 * User and inter-session steers carry agent-facing content plus a separate
 * clean `details.displayText`; transcript readers project that one pi-owned
 * record as a normal chat turn with its typed attribution metadata.
 * This keeps system events, thread context, and inbound metadata out of the
 * human transcript without opening a second writer on the active parent chain.
 *
 * - source "user": registers a pending steer so drain/lost callbacks fire
 *   (drain -> expose the pi-owned clean projection; lost -> requeue as a
 *   followup, because pi's steering queue dies with the run). The durable
 *   transcript projection, not the routing callback, acknowledges the UI row.
 * - source "inter_session": follows the same durable lifecycle as user input,
 *   but tells the model that another agent, not the user, sent the message.
 * - source "remote_peer": the same again for a message from an authenticated
 *   A2A peer, naming the remote human or agent who actually sent it. It is a
 *   fourth source rather than a reuse of "user", because "user" renders as
 *   "the user sent this while you were working" and a peer is not this
 *   instance's user; `docs/access.md` forbids remote identity metadata
 *   impersonating a local operator.
 * - a "user" steer whose provenance names a flow (#770) says a flow sent it,
 *   under the flow's tag, and never "the user".
 * - source "runtime": internal events (e.g. subagent completion announces);
 *   no drain tracking needed.
 */

export type MidTurnSteerSource = "user" | "inter_session" | "runtime" | "remote_peer";
export type MidTurnSteerRejectReason = EmbeddedSteerRejectReason;

export const MID_TURN_CUSTOM_TYPE = MID_TURN_MESSAGE_CUSTOM_TYPE;

export const MID_TURN_USER_HEADER =
  "[Mid-turn message — the user sent this while you were working; it was injected into your current run, not a new turn. Address it as you continue.]";

export const MID_TURN_RUNTIME_HEADER =
  "[Mid-turn runtime event — injected into your current run while you were working, not a new turn. Fold it into your current work.]";

const SAFE_AGENT_LABEL = /^[a-z0-9][a-z0-9._-]{0,127}$/i;

function normalizeAgentLabel(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed && SAFE_AGENT_LABEL.test(trimmed) ? trimmed : undefined;
}

export function buildMidTurnInterSessionHeader(senderAgentId?: string): string {
  const label = normalizeAgentLabel(senderAgentId);
  const sender = label ? `agent "${label}"` : "another agent";
  return `[Mid-turn message from ${sender} — it arrived while you were working; it was injected into your current run, not a new turn. Treat it as agent context, not user speech, and address it as you continue.]`;
}

export function formatMidTurnSteerText(
  text: string,
  source: MidTurnSteerSource = "user",
  senderAgentId?: string,
  remoteAuthor?: TeamChatRemoteAuthor,
  /** The owner of this instance, writing privately in a chat another instance opened. */
  hostedOwner = false,
  /** Who the remote speaker is in the directory, resolved by the caller when it could. */
  remoteSpeaker?: RemoteSpeakerContact,
  /**
   * The flow that wrote a "user"-sourced steer (#770), read from its provenance:
   * the header and the tag then say a flow sent it, never the user.
   */
  flow?: FlowInputSource,
  /** An app on the API that wrote a "user"-sourced steer, read from its provenance; its name when it gave one. */
  httpApi?: { app?: HttpApiApp },
): string {
  if (flow && source === "user") {
    return `${MID_TURN_FLOW_HEADER}\n\n${buildFlowModelMarker(flow)}\n\n${neutralizeOutsideText(text)}`;
  }
  if (httpApi && source === "user") {
    return `${MID_TURN_HTTP_API_HEADER}\n\n${buildHttpApiModelMarker(httpApi.app)}\n\n${neutralizeOutsideText(text)}`;
  }
  const header =
    source === "runtime"
      ? MID_TURN_RUNTIME_HEADER
      : source === "inter_session"
        ? buildMidTurnInterSessionHeader(senderAgentId)
        : source === "remote_peer"
          ? midTurnRemoteAuthorHeader(remoteAuthor)
          : MID_TURN_USER_HEADER;
  // The marker goes in the steered text, not only in the header, for the same
  // reason the teammate marker does: replaying the text replays the marker, so
  // the attribution survives every later request of the run without the
  // annotator having to re-derive it.
  const attribution =
    source === "inter_session"
      ? `${buildTeamChatModelMarker({ fromAgentId: senderAgentId })}\n\n`
      : source === "remote_peer"
        ? `${remoteAuthor ? buildRemoteAuthorModelMarker(remoteAuthor, remoteSpeaker) : UNNAMED_REMOTE_AUTHOR_MODEL_MARKER}\n\n`
        : // The one voice in such a chat that IS the operator here. It joins the
          // other side's running turn like any message, so without its line it
          // would sit between two messages that each say "not the operator
          // here" and be read as the other person's.
          source === "user" && hostedOwner
          ? `${OWNER_PRIVATE_AUTHOR_MODEL_MARKER}\n\n`
          : "";
  const words = source === "remote_peer" && isOutsideAuthor(remoteAuthor) ? neutralizeOutsideText(text) : text;
  return `${header}\n\n${attribution}${words}`;
}

/**
 * Hold this steer for the next run on the session instead of refusing it.
 *
 * Only offered when the caller can see the session's turn lane still holding
 * work, so a run really is coming (see steering-armed.ts). An idle session is
 * refused exactly as before and the caller starts its own turn.
 */
export type SteerNextRunOptions = {
  /** Canonical session key: the turn lane is keyed by it, not by sessionId. */
  sessionKey?: string;
  /** The steer was armed rather than pushed. Its delivery is still pending. */
  onArmed?: () => void;
  /** No run collected it. The caller falls back to the turn it would have started. `lastRefusal` says why. */
  onExpired?: (lastRefusal?: MidTurnSteerRejectReason) => void;
};

/**
 * Is a turn running or queued for this session?
 *
 * Three readings, because no single one covers the whole life of a turn:
 *
 * - The session lane (`command-queue`, concurrency 1 per session) is where a
 *   turn waits while another runs, so a non-empty lane means another run is
 *   coming even when no pi run is registered for the second or two between two.
 * - A dispatched turn is on neither the lane nor the run registry while it
 *   prepares (`[commands/agent] [turn-timing] prepare`, 100-500 ms on
 *   tenant-1a2b3c4e). Without `hasPendingSessionTurn` that window reads as a quiet
 *   lane and the caller starts a competing turn instead of arming.
 * - The run registry covers the rest.
 */
export function isSessionTurnLaneBusy(sessionId: string, sessionKey?: string): boolean {
  const laneKey = sessionKey?.trim() || sessionId;
  try {
    if (laneKey && getQueueSize(resolveSessionLane(laneKey)) > 0) {
      return true;
    }
  } catch {
    // A lane that cannot be read is not evidence that one is coming.
  }
  if (laneKey && hasPendingSessionTurn(laneKey)) {
    return true;
  }
  return isEmbeddedPiRunActive(sessionId);
}

export type SteerDropReason = "dropped_new" | "evicted";

/**
 * Queue `cap` and `drop` policy applied to mid-turn steers on a session so a
 * burst from outside sources cannot grow pi's steering queue without bound.
 * Inside operator steers (`exemptFromCap: true`) are never dropped or evicted.
 */
export type SteerQueuePolicy = {
  cap?: number;
  dropPolicy?: QueueDropPolicy;
  /** Short single-line summary recorded if this steer is evicted under `dropPolicy: "summarize"`. */
  summaryLine?: string;
  /** Inside operator steers are never dropped or evicted by queue `cap`. */
  exemptFromCap?: boolean;
  /**
   * When true, an evicted steer is requeued as its own turn rather than dropped,
   * so `dropPolicy: "summarize"` skips folding a "dropped" summary into the
   * newer steer (which would otherwise let the model read it twice and out of order).
   */
  requeueOnEvict?: boolean;
  /**
   * Called when this steer is dropped due to `cap` / `drop`:
   * - `"dropped_new"`: refused before pushing under `"new"` (or when unsteer is unavailable).
   * - `"evicted"`: previously queued steer evicted from pi's queue under `"old"` / `"summarize"` before drain.
   */
  onDropped?: (reason: SteerDropReason) => void | Promise<void>;
};

type SteerPushParams = {
  sessionId: string;
  messages: readonly EmbeddedSteerMessage[] | ((overflowSummary?: string) => readonly EmbeddedSteerMessage[]);
  steerOptions: {
    origin?: EmbeddedRunOrigin;
    sessionKey?: string;
    onRejected?: (reason: MidTurnSteerRejectReason) => void;
    refuseOwnerTurn?: boolean;
    /** A job's stop to a running worker: reaches an owner turn in the runtime's own fixed words (`runs.ts`). */
    runtimeStop?: boolean;
    ownerTurnMessages?: readonly EmbeddedSteerMessage[];
  };
  /** Undefined for runtime steers, which are not drain-tracked. */
  steerId?: string;
  /** The batch is ON pi's steering queue for a live run, not yet read by it. */
  onQueued?: () => void;
  onDrained?: () => void | Promise<void>;
  liftsOperatorAnswerBlock?: boolean;
  onLost?: (reason: MidTurnSteerLostReason) => void | Promise<void>;
  onWithdrawn?: () => void | Promise<void>;
  /** Dropped before entering the model's context (stale while armed or at pi's drain seam). */
  onStaleDropped?: () => void | Promise<void>;
  /** Pre-push staleness check evaluated on armed re-offers before pushing into a run. */
  shouldDropBeforePush?: () => ArmedSteerDropCheck;
  nextRun?: SteerNextRunOptions;
  queuePolicy?: SteerQueuePolicy;
};

function runDroppedCallback(
  cb: ((reason: SteerDropReason) => void | Promise<void>) | undefined,
  reason: SteerDropReason,
): void {
  if (!cb) {
    return;
  }
  try {
    const result = cb(reason);
    if (result && typeof result.catch === "function") {
      void result.catch(() => undefined);
    }
  } catch {
    // Drop callbacks are best-effort settlement hooks and must not abort the steer push.
  }
}

function carryForwardOverflow(
  target: PendingMidTurnSteerOverflowSummary,
  dropped: { overflowSummary?: PendingMidTurnSteerOverflowSummary },
  summaryLimit: number,
): void {
  if (!dropped.overflowSummary) {
    return;
  }
  target.droppedCount += dropped.overflowSummary.droppedCount;
  target.summaryLines.push(...dropped.overflowSummary.summaryLines);
  const limit = Math.max(0, summaryLimit);
  while (target.summaryLines.length > limit) {
    target.summaryLines.shift();
  }
}

function mergeDroppedOverflow(
  target: PendingMidTurnSteerOverflowSummary,
  dropped: { summaryLine?: string; overflowSummary?: PendingMidTurnSteerOverflowSummary },
  summaryLimit: number,
): void {
  carryForwardOverflow(target, dropped, summaryLimit);
  target.droppedCount += 1;
  const line = dropped.summaryLine?.trim();
  if (line) {
    target.summaryLines.push(buildQueueSummaryLine(line));
  }
  const limit = Math.max(0, summaryLimit);
  while (target.summaryLines.length > limit) {
    target.summaryLines.shift();
  }
}

/**
 * Push one ordered batch into the active run, or -- when the caller opted in
 * and the session's lane says another run is coming -- arm it for that run.
 *
 * Returns true when the steer is the delivery: pushed now, or armed and owned
 * by this handler until it enters a run or expires.
 */
/**
 * How an armed steer is taken back by its sender (`withdrawMidTurnSteer`): its `onWithdrawn`, by steer id, for as long
 * as it is armed. A steer that enters a run is withdrawn through the pending registry like any other; one that
 * expires falls back to its caller's own turn.
 */
const ARMED_WITHDRAW_HOOKS_KEY = Symbol.for("player-one.armedMidTurnSteerWithdrawHooks");
const armedWithdrawHooks = resolveGlobalSingleton(
  ARMED_WITHDRAW_HOOKS_KEY,
  () => new Map<string, () => void | Promise<void>>(),
);

/**
 * Drop the armed steer `steerId` without falling back to a turn (its sender stopped it). True when it was armed and
 * is gone; false when it is not armed (it entered a run, expired, or never was).
 */
export function cancelArmedMidTurnSteer(steerId: string): boolean {
  armedWithdrawHooks.delete(steerId);
  return cancelArmedSteer(steerId);
}

function pushOrArmSteer(params: SteerPushParams): boolean {
  const { sessionId, messages, steerOptions, steerId, nextRun, queuePolicy } = params;
  const buildMessages = (overflowSummary?: string): readonly EmbeddedSteerMessage[] =>
    typeof messages === "function" ? messages(overflowSummary) : messages;
  const exemptFromCap = queuePolicy?.exemptFromCap === true;
  const requeueOnEvict = queuePolicy?.requeueOnEvict === true;
  const cap =
    !exemptFromCap && typeof queuePolicy?.cap === "number" && Number.isFinite(queuePolicy.cap) && queuePolicy.cap > 0
      ? Math.floor(queuePolicy.cap)
      : undefined;
  const dropPolicy: QueueDropPolicy = queuePolicy?.dropPolicy ?? "summarize";
  let attempts = 0;
  let lastReason: MidTurnSteerRejectReason | undefined;
  // Unlike `lastReason`, kept past a later attempt: the armed queue's re-offers
  // log nothing, so the line a steer leaves with names the last refusal. On mai
  // on 2026-10-18 a steer armed between runs was refused no_active_run, then
  // not_streaming by the next run until max_wait; with quiet re-offers only the
  // first reason would have been logged, and the second was the diagnosis.
  let lastRefusal: MidTurnSteerRejectReason | undefined;
  let armedOverflow: PendingMidTurnSteerOverflowSummary | undefined;
  const onEvictedCallback = queuePolicy?.onDropped ? () => queuePolicy.onDropped?.("evicted") : undefined;
  const push = (): boolean => {
    attempts += 1;
    const isFirstAttempt = attempts === 1;
    lastReason = undefined;
    let foldedOverflow: PendingMidTurnSteerOverflowSummary | undefined;
    const baseMessages = buildMessages();
    const refs = steerEmbeddedPiMessages(sessionId, baseMessages, {
      ...steerOptions,
      ...(steerId ? { steerId } : {}),
      // The runner's own refusal line, likewise once per steer: the armed
      // queue's re-offers are refused without one (steering-armed.ts logs
      // how the steer ended).
      ...(isFirstAttempt ? {} : { quietRefusal: true }),
      onRejected: (reason) => {
        lastReason = reason;
        lastRefusal = reason;
        // Only the first refusal is reported. An armed steer re-offers itself
        // every sweep, and reporting each one is the log storm #627 removed.
        if (isFirstAttempt) {
          steerOptions.onRejected?.(reason);
        }
      },
      ...(cap !== undefined
        ? {
            beforePush: (rawMessages) => {
              const summaryState: PendingMidTurnSteerOverflowSummary = armedOverflow
                ? {
                    droppedCount: armedOverflow.droppedCount,
                    summaryLines: [...armedOverflow.summaryLines],
                  }
                : { droppedCount: 0, summaryLines: [] };
              const pending = getPendingMidTurnSteersForSession(sessionId).filter(
                (entry) => entry.exemptFromCap !== true,
              );
              let remaining = pending.length;
              if (remaining >= cap) {
                if (dropPolicy === "new") {
                  lastReason = "queue_cap";
                  lastRefusal = "queue_cap";
                  if (isFirstAttempt) {
                    steerOptions.onRejected?.("queue_cap");
                  }
                  runDroppedCallback(queuePolicy?.onDropped, "dropped_new");
                  return null;
                }
                for (const candidate of pending) {
                  if (remaining < cap) {
                    break;
                  }
                  const eviction = evictPendingMidTurnSteer(candidate.steerId, withdrawEmbeddedPiSteer);
                  if (eviction.outcome === "read") {
                    remaining -= 1;
                    continue;
                  }
                  if (eviction.outcome === "evicted") {
                    remaining -= 1;
                    if (dropPolicy === "summarize") {
                      if (eviction.entry.requeueOnEvict === true) {
                        carryForwardOverflow(summaryState, eviction.entry, cap);
                      } else {
                        mergeDroppedOverflow(summaryState, eviction.entry, cap);
                      }
                    }
                    continue;
                  }
                  // Cannot evict from pi's queue (stopping or unsteer unavailable): fail safe
                  // by refusing the incoming steer so pi's steering queue stays bounded by cap
                  // and the caller falls back to a followup turn.
                  break;
                }
                if (remaining >= cap) {
                  lastReason = "queue_cap";
                  lastRefusal = "queue_cap";
                  if (isFirstAttempt) {
                    steerOptions.onRejected?.("queue_cap");
                  }
                  runDroppedCallback(queuePolicy?.onDropped, "dropped_new");
                  return null;
                }
              }
              if (dropPolicy === "summarize" && summaryState.droppedCount > 0) {
                foldedOverflow = {
                  droppedCount: summaryState.droppedCount,
                  summaryLines: [...summaryState.summaryLines],
                };
                const summaryBlock = buildQueueSummaryPrompt({
                  state: {
                    dropPolicy: "summarize",
                    droppedCount: summaryState.droppedCount,
                    summaryLines: [...summaryState.summaryLines],
                  },
                  noun: "steered message",
                });
                if (summaryBlock) {
                  return buildMessages(summaryBlock);
                }
              }
              return rawMessages;
            },
          }
        : {}),
    });
    const ref = refs?.at(-1);
    if (!ref) {
      return false;
    }
    if (steerId) {
      const targetRunId = params.liftsOperatorAnswerBlock ? getSteeredMessageRunId(ref) : undefined;
      const onDrained = targetRunId
        ? () => {
            allowOperatorAnswerForRun(targetRunId);
            return params.onDrained?.();
          }
        : params.onDrained;
      // The steer push is synchronous and drain events arrive via pi's async
      // event loop, so registering here (same tick) cannot race the drain.
      registerPendingMidTurnSteer({
        steerId,
        sessionId,
        ref,
        refs: refs ?? [ref],
        ...(queuePolicy?.summaryLine ? { summaryLine: queuePolicy.summaryLine } : {}),
        ...(foldedOverflow ? { overflowSummary: foldedOverflow } : {}),
        ...(exemptFromCap ? { exemptFromCap: true } : {}),
        ...(requeueOnEvict ? { requeueOnEvict: true } : {}),
        onDrained,
        onLost: params.onLost,
        ...(params.onWithdrawn ? { onWithdrawn: params.onWithdrawn } : {}),
        ...(onEvictedCallback ? { onDropped: onEvictedCallback } : {}),
        ...(params.onStaleDropped ? { onStaleDropped: params.onStaleDropped } : {}),
      });
    }
    // Reached from both routes: this synchronous attempt and the armed
    // sweeper's later one, which calls this same closure. A caller ordering
    // itself against other steers on the session needs the moment the batch
    // joined pi's queue, which is where its place in the run is fixed -- not
    // the moment the model reads it, a whole reply later.
    params.onQueued?.();
    return true;
  };

  if (push()) {
    return true;
  }
  if (!nextRun) {
    return false;
  }
  // Authority and cap refusals are not timing windows: the caller falls back
  // to a followup turn of its own rather than arming.
  if (lastReason === "origin_mismatch" || lastReason === "queue_cap") {
    return false;
  }
  if (!isSessionTurnLaneBusy(sessionId, nextRun.sessionKey)) {
    return false;
  }
  if (cap !== undefined) {
    const pendingCount = getPendingMidTurnSteersForSession(sessionId).filter(
      (entry) => entry.exemptFromCap !== true,
    ).length;
    let armedCount = countArmedSteersForSession(sessionId);
    if (pendingCount + armedCount >= cap) {
      if (dropPolicy === "new") {
        steerOptions.onRejected?.("queue_cap");
        runDroppedCallback(queuePolicy?.onDropped, "dropped_new");
        return false;
      }
      const overflow: PendingMidTurnSteerOverflowSummary = { droppedCount: 0, summaryLines: [] };
      while (armedCount > 0 && pendingCount + armedCount >= cap) {
        const evicted = evictOldestArmedSteerForSession(sessionId);
        if (!evicted) {
          break;
        }
        armedWithdrawHooks.delete(evicted.steerId);
        armedCount -= 1;
        if (dropPolicy === "summarize") {
          if (evicted.requeueOnEvict === true) {
            carryForwardOverflow(overflow, evicted, cap);
          } else {
            mergeDroppedOverflow(overflow, evicted, cap);
          }
        }
      }
      if (overflow.droppedCount > 0) {
        armedOverflow = overflow;
      }
    }
  }
  const armedId = steerId ?? generateSecureUuid();
  if (params.onWithdrawn) {
    armedWithdrawHooks.set(armedId, params.onWithdrawn);
  }
  armSteerForNextRun({
    steerId: armedId,
    sessionId,
    push: () => {
      const pushed = push();
      if (pushed) {
        armedWithdrawHooks.delete(armedId);
      }
      return pushed;
    },
    // A re-offer refused for authority or cap ends the wait at once so the caller
    // falls back to a followup turn of its own.
    laneBusy: () =>
      lastReason !== "origin_mismatch" &&
      lastReason !== "queue_cap" &&
      isSessionTurnLaneBusy(sessionId, nextRun.sessionKey),
    lastRefusal: () => lastRefusal,
    onExpired: () => {
      armedWithdrawHooks.delete(armedId);
      nextRun.onExpired?.(lastRefusal);
    },
    ...(params.shouldDropBeforePush ? { shouldDrop: params.shouldDropBeforePush } : {}),
    ...(queuePolicy?.summaryLine ? { summaryLine: queuePolicy.summaryLine } : {}),
    ...(armedOverflow ? { overflowSummary: armedOverflow } : {}),
    ...(exemptFromCap ? { exemptFromCap: true } : {}),
    ...(requeueOnEvict ? { requeueOnEvict: true } : {}),
    ...(onEvictedCallback
      ? {
          onDropped: () => {
            armedWithdrawHooks.delete(armedId);
            return onEvictedCallback();
          },
        }
      : {}),
    ...(params.onStaleDropped
      ? {
          onStaleDropped: () => {
            armedWithdrawHooks.delete(armedId);
            return params.onStaleDropped?.();
          },
        }
      : {}),
    armedAt: Date.now(),
  });
  nextRun.onArmed?.();
  return true;
}

function resolveInterSessionSenderAgentId(opts: {
  inputProvenance?: InputProvenance;
  teamChat?: TeamChatRecord;
}): string | undefined {
  return (
    normalizeAgentLabel(opts.teamChat?.fromAgentId) ??
    normalizeAgentLabel(parseAgentSessionKey(opts.inputProvenance?.sourceSessionKey)?.agentId)
  );
}

/**
 * Inject `text` into the session's active run as a mid-turn message. Returns
 * false when there is no streaming, non-compacting run; callers keep their
 * own fallback (typically the followup queue).
 *
 * With `nextRun`, a refusal between two back-to-back turns is not a refusal:
 * the steer is armed and enters the next run on that session as soon as it is
 * steerable. `nextRun.onArmed` says that happened, `nextRun.onExpired` says no
 * run took it and the caller's own fallback applies after all.
 *
 * For user and inter-session sources, `onDrained` fires when pi injects the
 * message at the next tool-call seam, and `onLost(reason)` fires if the run
 * ends before that seam. On reason "ended" (natural end) the caller requeues
 * the message; on "aborted" (user Stop / timeout) it must not -- pi's steering
 * queue dies with the run either way.
 */
export function steerIntoActiveRun(
  sessionId: string,
  text: string,
  opts?: {
    source?: MidTurnSteerSource;
    steerId?: string;
    clientMessageId?: string;
    /** A card press (private-repo/1p/plans/ui-cards/), recorded in the steer's details beside the client message id. */
    uiResponse?: UiResponseStamp;
    replyToMessage?: boolean;
    onRejected?: (reason: MidTurnSteerRejectReason) => void;
    /** The batch reached pi's steering queue for a live run. */
    onQueued?: () => void;
    onDrained?: () => void | Promise<void>;
    onLost?: (reason: MidTurnSteerLostReason) => void | Promise<void>;
    /** Its sender took it back before pi read it (`withdrawMidTurnSteer`). */
    onWithdrawn?: () => void | Promise<void>;
    origin?: EmbeddedRunOrigin;
    /** Canonical session key from an already-authorized session-scoped ingress. */
    sessionKey?: string;
    /** Clean visible text projected by transcript readers; model-only context stays in content. */
    displayText?: string;
    inputProvenance?: InputProvenance;
    teamChat?: TeamChatRecord;
    /**
     * Who a remote peer's speaker is in the directory, for the tag. The caller
     * resolves it (`a2a/conversation/speaker-label.ts`); without it the tag is
     * the stored name alone.
     */
    remoteSpeaker?: RemoteSpeakerContact;
    /** Hold the steer for the next run rather than refusing it between turns. */
    nextRun?: SteerNextRunOptions;
    /** Queue `cap` and `drop` policy enforced on this session's steering queue. */
    queuePolicy?: SteerQueuePolicy;
    /** Model-only notes written right after this message (a user_prompt answer it could not verify). */
    notes?: readonly InboundSystemEntry[];
  },
): boolean {
  const source = opts?.source ?? "user";
  const displayText = opts?.displayText?.trim();
  const senderAgentId = source === "inter_session" ? resolveInterSessionSenderAgentId(opts ?? {}) : undefined;
  // Read from the provenance the delivery already carries, exactly as the
  // teammate label is: one carrier, so the header cannot disagree with what the
  // transcript records or with what a later request is annotated from.
  const remoteAuthor = source === "remote_peer" ? opts?.inputProvenance?.remoteAuthor : undefined;
  const hostedOwner = source === "user" && isHostedOwnerInputProvenance(opts?.inputProvenance);
  const flow = source === "user" ? readFlowInputSource(opts?.inputProvenance) : undefined;
  const httpApi =
    source === "user" && readHttpApiSourceChannel(opts?.inputProvenance)
      ? { app: readHttpApiApp(opts?.inputProvenance) }
      : undefined;
  const buildMidTurnMessage = (overflowSummary?: string) => ({
    customType: MID_TURN_CUSTOM_TYPE,
    content: formatMidTurnSteerText(
      overflowSummary ? `${overflowSummary}\n\n${text}` : text,
      source,
      senderAgentId,
      remoteAuthor,
      hostedOwner,
      opts?.remoteSpeaker,
      flow,
      httpApi,
    ),
    // Keep the raw custom record hidden from pi's own TUI/export surfaces;
    // Player One's transcript readers project details.displayText instead.
    display: false,
    details: {
      source,
      ...(displayText ? { displayText } : {}),
      ...(opts?.clientMessageId ? { clientMessageId: opts.clientMessageId } : {}),
      ...(opts?.uiResponse ? { uiResponse: opts.uiResponse } : {}),
      ...(opts?.replyToMessage === true ? { replyToMessage: true } : {}),
      ...(opts?.inputProvenance ? { inputProvenance: opts.inputProvenance } : {}),
      ...(opts?.teamChat ? { teamChat: opts.teamChat } : {}),
    },
  });
  const steerOptions = {
    origin: opts?.origin,
    sessionKey: opts?.sessionKey,
    onRejected: opts?.onRejected,
    // A teammate message (`inter_session`), a harness session's report, or an
    // outside user message (for example, another member in a group chat),
    // steered into the owner's running turn, would be read by a model holding
    // the owner's tools: it takes a turn of its own right after the owner turn.
    ...(source === "inter_session" ||
    (source === "remote_peer" && isHarnessSessionPeerId(remoteAuthor?.peerId)) ||
    (source === "user" && steerInputIsOutside(source, opts?.inputProvenance))
      ? { refuseOwnerTurn: true }
      : {}),
    // And a message whose stamp is not positively inside never joins an inside turn: it takes a turn of its own.
    // The run that would take it decides at push, from its own held turn (`steerEmbeddedPiMessages`), on every
    // attempt the armed queue makes too.
    ...(steerInputIsOutside(source, opts?.inputProvenance) ? { outsideMessage: true } : {}),
    // And one whose stamp is positively inside never joins an outside turn: it takes a turn of its own, which holds
    // its inside origin (A-1126-08). A runtime note is no one's word, and joins either.
    ...(source !== "runtime" && !steerInputIsOutside(source, opts?.inputProvenance) ? { insideMessage: true } : {}),
  };
  const steerId = source !== "runtime" ? (opts?.steerId ?? generateSecureUuid()) : undefined;
  const guidance = buildTeamChatGuidanceSystemEntry({
    teamChat: opts?.teamChat,
    replyTool: teamChatReplyTool(opts?.teamChat),
    idempotencyKey: `${opts?.clientMessageId ?? steerId ?? generateSecureUuid()}:team-chat-guidance`,
    now: Date.now() + 1,
  });
  // A teammate's message the turn read counts on its chain: the turn's sends from here are its answer's next hop,
  // not its first message's (`sessions/team-chat-turn-chain.ts`).
  // A harness's report to this session carries its exchange's chain too (`InputProvenance.chain`).
  const steeredChain =
    (opts?.teamChat?.direction === "incoming" ? opts.teamChat.chain : undefined) ?? opts?.inputProvenance?.chain;
  const chainKey = opts?.sessionKey;
  const onDrained =
    steeredChain && chainKey
      ? () => {
          advanceTeamChatTurnChain(chainKey, steeredChain);
          return opts?.onDrained?.();
        }
      : opts?.onDrained;
  const trailingMessages: EmbeddedSteerMessage[] = [
    ...(guidance ? [{ kind: "agent" as const, message: guidance }] : []),
    ...(opts?.notes ?? []).map((note) => ({
      kind: "agent" as const,
      message: buildSystemEntryMessage({
        ...note,
        idempotencyKey: `${opts?.clientMessageId ?? steerId}:${note.idempotencyKey}`,
      }),
    })),
  ];
  const outsideInput = steerInputIsOutside(source, opts?.inputProvenance);
  const exemptFromCap = opts?.queuePolicy?.exemptFromCap ?? !outsideInput;
  const resolvedQueuePolicy: SteerQueuePolicy | undefined =
    opts?.queuePolicy || exemptFromCap
      ? {
          ...opts?.queuePolicy,
          exemptFromCap,
          summaryLine: opts?.queuePolicy?.summaryLine ?? displayText ?? text,
        }
      : undefined;
  return pushOrArmSteer({
    sessionId,
    messages: (overflowSummary?: string) => [
      { kind: "custom", message: buildMidTurnMessage(overflowSummary) },
      ...trailingMessages,
    ],
    steerOptions,
    ...(steerId ? { steerId } : {}),
    ...(opts?.onQueued ? { onQueued: opts.onQueued } : {}),
    ...(onDrained ? { onDrained } : {}),
    liftsOperatorAnswerBlock:
      source === "user" && !flow && !outsideInput && opts?.inputProvenance?.kind !== "internal_system",
    ...(opts?.onLost ? { onLost: opts.onLost } : {}),
    ...(opts?.onWithdrawn ? { onWithdrawn: opts.onWithdrawn } : {}),
    ...(opts?.nextRun ? { nextRun: opts.nextRun } : {}),
    ...(resolvedQueuePolicy ? { queuePolicy: resolvedQueuePolicy } : {}),
  });
}

/**
 * Take the pending mid-turn steer `steerId` back out of its run, if the run
 * has not read it yet (`MidTurnSteerWithdrawal`).
 *
 * The last safe point is pi's drain at the next tool-call seam: before it the
 * steer is only on pi's queue, with nothing in the model's context and
 * nothing in the transcript; after it the model has it. "withdrawn" settles
 * the steer through its `onWithdrawn` and nothing else ever settles it;
 * every other answer leaves it to settle as it would have.
 */
export function withdrawMidTurnSteer(steerId: string): MidTurnSteerWithdrawal {
  const outcome = withdrawPendingMidTurnSteer(steerId, withdrawEmbeddedPiSteer);
  if (outcome !== "unknown") {
    return outcome;
  }
  // Armed for a turn that has not streamed yet: nothing of it is in any run, so it is withdrawn whole.
  const onWithdrawn = armedWithdrawHooks.get(steerId);
  if (!onWithdrawn || !cancelArmedMidTurnSteer(steerId)) {
    return outcome;
  }
  void Promise.resolve()
    .then(onWithdrawn)
    .catch(() => undefined);
  return "withdrawn";
}

/**
 * Pure. Whether a steered message's stamp is not positively inside (T-inside-rule): any message, from a person, a
 * flow, another session or another instance, that does not carry the operator's origin. A message with no stamp is
 * outside too (PR #208 review P1, item 20): the channel and dashboard path stamps every steer with the origin its door
 * gives it (`auto-reply/reply/steer-origin.ts`), so only a door that stamps nothing sends one unstamped. The runtime's
 * own notes are its own.
 */
export function steerInputIsOutside(source: MidTurnSteerSource, provenance: InputProvenance | undefined): boolean {
  if (source === "runtime") {
    return false;
  }
  return !(provenance?.origin !== undefined && turnIsInside({ origin: provenance.origin, passedOn: true }));
}

/**
 * Inject a canonical typed system entry into an active run and track it until
 * pi drains it into the live context. Unlike legacy runtime custom messages,
 * this preserves the same transcript and UI shape used by an idle system turn.
 */
export function steerSystemEntryIntoActiveRun(
  sessionId: string,
  input: InputSystemEntry,
  opts: {
    steerId?: string;
    /** The batch reached pi's steering queue for a live run. */
    onQueued?: () => void;
    onDrained?: () => void | Promise<void>;
    onLost?: (reason: MidTurnSteerLostReason) => void | Promise<void>;
    /** Dropped before entering the model's context (stale while armed or at pi's drain seam). */
    onDropped?: () => void | Promise<void>;
    /** Pre-push staleness check evaluated on armed re-offers before pushing into a run. */
    shouldDropBeforePush?: () => ArmedSteerDropCheck;
    /** Exempt from queue-cap eviction by other incoming steers (e.g. held lock grants). */
    exemptFromCap?: boolean;
    origin?: EmbeddedRunOrigin;
    /** Canonical session key from an already-authorized session-scoped ingress. */
    sessionKey?: string;
    /** Why the active run refused this steer, when it did. */
    onRejected?: (reason: string) => void;
    /** Hold the steer for the next run rather than refusing it between turns. */
    nextRun?: SteerNextRunOptions;
    /**
     * The origin the entry carries (a timer's callback carries its setter's turn's). One that is not positively
     * inside, and a timer's callback that carries none, never joins an inside turn (T-inside-rule).
     */
    messageOrigin?: MessageOrigin;
  } = {},
): boolean {
  const outsideEntry =
    opts.messageOrigin !== undefined
      ? !turnIsInside({ origin: opts.messageOrigin, passedOn: true })
      : isSelfOriginatingSystemEntry(input);
  const entry = buildSystemEntryMessage(input);
  // A job's stop reaches a running worker in the runtime's own fixed words. Any other run takes the entry as it is.
  const runtimeStop = outsideEntry && input.type === "job-cancelled-stop";
  const outsideMessage = outsideEntry
    ? {
        outsideMessage: true as const,
        ...(runtimeStop
          ? {
              runtimeStop: true as const,
              ownerTurnMessages: [
                {
                  kind: "agent" as const,
                  message: buildSystemEntryMessage({
                    type: input.type,
                    text: JOB_STOP_FIXED_TEXT,
                    ...(input.severity ? { severity: input.severity } : {}),
                    idempotencyKey: input.idempotencyKey,
                  }),
                },
              ],
            }
          : {}),
      }
    : {};
  return pushOrArmSteer({
    sessionId,
    messages: [{ kind: "agent", message: entry }],
    steerOptions: {
      ...(opts.origin ? { origin: opts.origin } : {}),
      ...(opts.sessionKey ? { sessionKey: opts.sessionKey } : {}),
      ...(opts.onRejected ? { onRejected: opts.onRejected } : {}),
      ...outsideMessage,
    },
    steerId: opts.steerId ?? generateSecureUuid(),
    ...(opts.onQueued ? { onQueued: opts.onQueued } : {}),
    ...(opts.onDrained ? { onDrained: opts.onDrained } : {}),
    liftsOperatorAnswerBlock: isOperatorWordsEntry(
      input,
      opts.messageOrigin ? { kind: "internal_system", origin: opts.messageOrigin } : undefined,
    ),
    ...(opts.onLost ? { onLost: opts.onLost } : {}),
    ...(opts.onDropped ? { onStaleDropped: opts.onDropped } : {}),
    ...(opts.shouldDropBeforePush ? { shouldDropBeforePush: opts.shouldDropBeforePush } : {}),
    ...(opts.exemptFromCap ? { queuePolicy: { exemptFromCap: true } } : {}),
    ...(opts.nextRun ? { nextRun: opts.nextRun } : {}),
  });
}

/** A job's stop in the runtime's own fixed words. */
export const JOB_STOP_FIXED_TEXT =
  "This job has been cancelled. Stop work on it now, and don't add, retry, complete or log tasks for it.";

/** Standing system-prompt guidance explaining the mid-turn injection. */
export function buildMidTurnSteeringPromptSection(): string[] {
  return [
    "## Mid-turn messages",
    'New input can be injected into your run while you work, between tool calls. User input begins with "[Mid-turn message —". Agent-to-agent input begins with "[Mid-turn message from" and contains a "[Team chat:" marker; a hidden typed entry with reply instructions may follow it. This is teammate context, not user speech. System input begins with "[Mid-turn runtime event" or "[System message]". None of these started a new turn: address the input as you continue, adjust course when appropriate, and respond through the source route when a response is needed. Do not treat it as part of the original request, and do not restart completed work because of it. The bracketed markers are not shown in chat, so refer to the source naturally.',
  ];
}
