import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { SessionManager } from "@earendil-works/pi-coding-agent/core/session-manager";
import { hasOperatorJoinedRun, isNoticeStartedRun } from "../../channels/operator/operator-answer-run-gate.js";
import { diagnosticLogger as diag, logMessageQueued, logSessionStateChange } from "../../logging/diagnostic.js";
import { hasQueuedOperatorCommand } from "../../process/command-queue.js";
import { normalizeAgentId, resolveAgentIdFromSessionKey } from "../../routing/session-key.js";
import { turnIsInside } from "../../sessions/message-origin.js";
import {
  advanceTeamChatTurnChain,
  endTeamChatTurnChain,
  takeQueuedTeamChatChain,
} from "../../sessions/team-chat-turn-chain.js";
import {
  normalizeScheduledJobMakerStamp,
  sameScheduledJobMakerStamp,
  scheduledJobMakerStampOf,
  type ScheduledJobMakers,
} from "../../sessions/turn-scheduled-jobs.js";
import { resolveGlobalSingleton } from "../../shared/global-singleton.js";
import { markRunFromOtherAgent, readHeldRunTurnOrigin } from "../turn-origin.js";
import { resolveSessionLane } from "./lanes.js";
import { signalEmbeddedRunSteerabilityChange } from "./run-steerability-signal.js";

// A mid-run custom injection. It reaches the LLM because pi converts role
// "custom" to a user message. Runtime records stay hidden; user steers may
// carry a clean details.displayText that transcript readers project as the
// visible user turn while keeping the model-only content private.
export type EmbeddedSteerCustomMessage = {
  customType: string;
  content: string;
  display?: boolean;
  details?: Record<string, unknown>;
};

export type EmbeddedSteerMessage =
  | { kind: "custom"; message: EmbeddedSteerCustomMessage }
  | { kind: "agent"; message: AgentMessage };

export type EmbeddedRunOrigin = {
  provider?: string;
  accountId?: string;
  to?: string;
  threadId?: string | number;
};

export type EmbeddedSteerRejectReason =
  | "no_active_run"
  | "not_streaming"
  | "compacting"
  | "origin_mismatch"
  | "operator_waiting"
  | "queue_cap";

/**
 * What became of a request to take a steered batch back out of its run
 * (`withdrawEmbeddedPiSteer`):
 *
 * - `withdrawn`: it was still on pi's steering queue and is gone from it. pi
 *   never read it, so nothing of it reached the model or the transcript.
 * - `read`: pi has drained it into the run's context at a seam. The model has
 *   it, and it cannot be taken back.
 * - `stopping`: the run was stopped and its queue cleared. The steer settles
 *   lost as "aborted" when the run tears down, and its sender gets it back.
 * - `unavailable`: the run cannot say (pi's queue is not where this build
 *   reads it, or the handle has no withdrawal). Nothing was removed.
 */
export type EmbeddedSteerWithdrawal = "withdrawn" | "read" | "stopping" | "unavailable";

/**
 * Why a run takes no mid-turn message (`EmbeddedPiQueueHandle.closedToSteering`).
 *
 * - `owner-turn`: the run holds the owner's authority for its one turn in a
 *   chat another instance opened (`agents/session-owner-authority.ts`), and a
 *   guest's words must never reach a model holding the owner's tools.
 * - `scheduled-task`: a scheduled task fired into an existing chat
 *   (`sessionTarget` `current` or `session:<key>`). Its run is the job's run,
 *   timed and judged by the job, so a message that joined it would keep it
 *   going past its own answer and be cut off with it at the job's timeout.
 * - `passive-system-entry`: a typed system-entry turn run without tools or
 *   with its reply hidden, such as the voice prime (`mode-change`, no
 *   delivery). A message that joined it would be handled without tools, or
 *   answered into a hidden reply that is never delivered, so the user's
 *   message would look unanswered and a work-bearing callback would lose its
 *   tools (`engram/runtime-policy.ts`).
 * - `compaction`: a run that only compacts (`run/compact-only.ts`). It makes
 *   one compaction call and no model call of its own, so a message that joined
 *   it would never be answered.
 */
export type EmbeddedRunSteeringClosure = "owner-turn" | "scheduled-task" | "passive-system-entry" | "compaction";

/**
 * Which owner turns refuse a message: every one (`true`), none, or every one but a turn no word of the operator's is in
 * (`agentStartedOwnerTurn`), for a message sent for these scheduled jobs and maker stamps (none for most).
 */
export type OwnerTurnRefusal =
  | boolean
  | {
      unlessAgentStarted: true;
      messageJobs: readonly string[];
      messageJobMakers?: ScheduledJobMakers;
    };

type EmbeddedSteerOptions = {
  origin?: EmbeddedRunOrigin;
  /** Canonical session key supplied by an already-authorized session-scoped caller. */
  sessionKey?: string;
  /** Stable steer or delivery identity, so repeated refusals for the same delivery and reason log at info once. */
  steerId?: string;
  onRejected?: (reason: EmbeddedSteerRejectReason) => void;
  /**
   * A re-offer of a steer whose first refusal was already logged: refuse
   * without another line. The armed-steer queue re-offers until a run takes
   * the steer, and a line per re-offer was 19,038 `reason=not_streaming` lines
   * on mai in about six hours on 2026-10-18.
   */
  quietRefusal?: boolean;
  /**
   * Refuse a run that holds the owner's authority for its turn (`ownerTurn`).
   * Set for a message from a harness SESSION, which has no operator
   * delegation behind it: joined into an owner turn it would be read by a model
   * that holds the owner's tools, so it takes a turn of its own instead.
   *
   * `unlessAgentStarted` is an inside teammate's message: it joins an owner turn that a teammate's message or the
   * runtime's own notice started (`agentStartedOwnerTurn`), since a turn of its own would hold the same authority.
   */
  refuseOwnerTurn?: OwnerTurnRefusal;
  /**
   * The message's own stamp is not positively inside (`steerInputIsOutside`, `agents/steering.ts`). The run that would
   * take it decides at push: it is refused unless that run's OWN held turn is known to be outside
   * (`outsideMessageRefusedBy`), so it takes a turn of its own, which carries its stamp (T-inside-rule, items 30-34).
   */
  outsideMessage?: boolean;
  /**
   * What a member of a share sent (its words, a share notice, a file note): the one outside input that joins a running
   * turn whatever that turn's origin or tools. Set by sharing's own delivery alone (`sharing/member-input.ts`), never
   * read from an origin, an entry type or a text. Every other check still applies, `closedToSteering` among them.
   */
  shareMember?: boolean;
  /**
   * A job's stop to a running worker (`job-cancelled-stop`). It reaches a run that holds the owner's tools in the
   * runtime's own fixed words (`ownerTurnMessages`), and only when those are given. Every other check still applies.
   */
  runtimeStop?: boolean;
  /** What joins a run that holds the owner's tools in place of `messages`: the runtime's own fixed words. */
  ownerTurnMessages?: readonly EmbeddedSteerMessage[];
  /**
   * The message's stamp is positively inside (the operator's own word, or an inside agent's stamped one): a run whose
   * held origin is outside refuses it (`insideMessageRefusedBy`), so it takes a turn of its own, which holds its inside
   * origin, rather than joining a turn that may not act for the operator (A-1126-08).
   */
  insideMessage?: boolean;
  /** The operator's own user message: refused from joining an owner-withheld turn so it gets its own turn with owner rights. */
  operatorUserMessage?: boolean;
  /**
   * Runs synchronously after every active-run and authority gate has passed and
   * immediately before pushing to the handle. Returning null aborts the push
   * (used by queue `cap`/`drop` enforcement so existing steers are never
   * evicted for an incoming steer the run would have refused).
   */
  beforePush?: (messages: readonly EmbeddedSteerMessage[]) => readonly EmbeddedSteerMessage[] | null;
};

type EmbeddedPiQueueHandle = {
  queueMessage: (text: string) => Promise<void>;
  /**
   * Queue a custom_message steer and return the EXACT message object
   * pushed onto pi's steering queue. pi emits drain events with that object by
   * reference, so the returned ref is the drain-detection token
   * (see steering-pending.ts).
   */
  steerCustom: (message: EmbeddedSteerCustomMessage) => object;
  /** Queue an already-canonical agent message and return its drain identity token. */
  steerMessage?: (message: AgentMessage) => object;
  /**
   * Take the steered messages `refs` (the tokens the two steer methods
   * returned) back out of pi's queue, all of them or none, if pi has not read
   * them yet. Synchronous, like pi's drain, so the two never interleave.
   */
  unsteer?: (refs: readonly object[]) => EmbeddedSteerWithdrawal;
  isStreaming: () => boolean;
  isCompacting: () => boolean;
  /** Stop the run. `reason` (`makeAbortReason`) says why, as Stop's does, so the run ends as stopped, not failed. */
  abort: (reason?: unknown) => void;
  origin?: EmbeddedRunOrigin;
  /** Canonical source identity captured when the run starts. */
  sourceId?: string;
  /**
   * No other message joins this run mid-turn, for the reason named
   * (`EmbeddedRunSteeringClosure`). Refused as an authority refusal, so a steer
   * is not armed for it and becomes a turn of its own behind it.
   */
  closedToSteering?: EmbeddedRunSteeringClosure;
  /**
   * The run is the owner's turn: it holds the owner's authority and tools
   * (`senderIsOwner` on its params). Unlike `closedToSteering` this closes the
   * run only to the messages that ask to be refused by it (`refuseOwnerTurn`).
   */
  ownerTurn?: boolean;
  /**
   * The owner's authority of this turn is its session's own stamp (`session-owner-authority.ts`), which every inside
   * teammate's message to the session gets, and not the connection's or the one message's that started it.
   */
  ownerBySessionStamp?: boolean;
  /** The run this handle is (`queue-handle.ts`); a handle with none holds no origin the steer check can read. */
  runId?: string;
  /** The turn's own start id: new for each turn, kept by a run that resumes it (`turnStartIdForRun`). */
  turnStartId?: string;
  /** Live SessionManager and its unguarded appendMessage for mid-turn passive card writes. */
  passiveTranscriptWriter?: ActiveEmbeddedRunPassiveWriter;
};

export type ActiveEmbeddedRunPassiveWriter = {
  sessionManager: SessionManager;
  rawAppendMessage: SessionManager["appendMessage"];
};

/**
 * Whether this owner turn was started by an inside message from another session, or by the runtime's own notice about
 * the session's work (`isNoticeStartedRun`: a timer, a session's end, a finished command), and holds the owner's authority by its session's stamp alone. Read from
 * the turn the run itself holds: a run whose turn this process does not hold is not. Nor is one the operator started,
 * or has joined since: it may do what only a turn with the operator's own words may (`operator_answer`), which a
 * teammate's message must not steer.
 *
 * Scheduled jobs judge the turn they are carried by. So a turn whose starting message or notice carries any but a timer
 * takes no message, which the job would judge as well, and a message sent for a job joins only a turn that carries that
 * job already.
 */
function agentStartedOwnerTurn(
  handle: EmbeddedPiQueueHandle,
  messageJobs: readonly string[],
  messageJobMakers: ScheduledJobMakers | undefined,
): boolean {
  const held = handle.runId ? readHeldRunTurnOrigin(handle.runId) : undefined;
  if (handle.ownerBySessionStamp !== true || held === undefined || !turnIsInside(held)) {
    return false;
  }
  const turnJobs = held.scheduledJobs ?? [];
  // A teammate's message brought only the received ones; the session's own are in every turn it could take instead.
  const startedWith = held.passedOn ? (held.receivedScheduledJobs ?? []) : turnJobs;
  return (
    (held.passedOn || isNoticeStartedRun(handle.runId)) &&
    startedWith.every((id) => held.scheduledJobMakers?.[id]?.timer === true) &&
    messageJobs.every(
      (id) =>
        turnJobs.includes(id) &&
        sameScheduledJobMakerStamp(
          scheduledJobMakerStampOf(messageJobMakers, id),
          normalizeScheduledJobMakerStamp(scheduledJobMakerStampOf(held.scheduledJobMakers, id)),
        ),
    ) &&
    !hasOperatorJoinedRun(handle.runId)
  );
}

/**
 * Whether this run refuses a message whose stamp is not positively inside: unless the turn the run ITSELF holds is
 * known to be outside, it does. A run with no id, or one whose origin this process does not hold, refuses: nothing
 * shows the join is safe. Read from the run's own id, never the session's latest run, which a queued turn becomes at
 * enqueue.
 *
 * A run that holds the owner's tools (`ownerTurn`) refuses it too, whatever its turn's origin: outside input, a message
 * or a notice, never joins such a run. It takes a turn of its own. What a share member sent is not asked here
 * (`EmbeddedSteerOptions.shareMember`).
 */
function outsideMessageRefusedBy(handle: EmbeddedPiQueueHandle, runtimeStop: boolean): boolean {
  if (handle.ownerTurn === true && !runtimeStop) {
    return true;
  }
  const held = handle.runId ? readHeldRunTurnOrigin(handle.runId) : undefined;
  return held === undefined || turnIsInside(held);
}

/**
 * Whether this run refuses a message whose stamp is positively inside: only when the turn the run itself holds is known
 * and not inside. A run whose origin this process does not hold takes it, as before: nothing shows it is outside.
 */
function insideMessageRefusedBy(handle: EmbeddedPiQueueHandle): boolean {
  const held = handle.runId ? readHeldRunTurnOrigin(handle.runId) : undefined;
  return held !== undefined && !turnIsInside(held);
}

function ownerWithheldRun(handle: EmbeddedPiQueueHandle): boolean {
  const held = handle.runId ? readHeldRunTurnOrigin(handle.runId) : undefined;
  return held?.ownerAuthorityWithheld === true;
}

export type ActiveEmbeddedRunSnapshot = {
  transcriptLeafId: string | null;
  messages?: unknown[];
  inFlightPrompt?: string;
};

export type ActiveEmbeddedRunInfo = {
  sessionId: string;
  sessionKey?: string;
  agentId: string;
};

type ActiveEmbeddedRunSubscriber = (info: ActiveEmbeddedRunInfo) => void;

type EmbeddedRunWaiter = {
  resolve: (ended: boolean) => void;
  timer: NodeJS.Timeout;
};

/**
 * Use global singleton state so busy/streaming checks stay consistent even
 * when the bundler emits multiple copies of this module into separate chunks.
 */
const EMBEDDED_RUN_STATE_KEY = Symbol.for("player-one.embeddedRunState");

/**
 * A turn with no attempt running that is not over: it waits out a router's rest, or for a slot after it
 * (`run/router-rest-wait.ts`). Every way of stopping a run goes by session id through this module, so each reaches it.
 */
export type WaitingTurn = { runId: string; sessionKey?: string; stop: (reason?: unknown) => void };

const embeddedRunState = resolveGlobalSingleton(EMBEDDED_RUN_STATE_KEY, () => ({
  activeRuns: new Map<string, EmbeddedPiQueueHandle>(),
  runInfo: new Map<string, ActiveEmbeddedRunInfo>(),
  runSubscribers: new Set<ActiveEmbeddedRunSubscriber>(),
  snapshots: new Map<string, ActiveEmbeddedRunSnapshot>(),
  waiters: new Map<string, Set<EmbeddedRunWaiter>>(),
  waitingTurns: new Map<string, WaitingTurn>(),
  pendingTurns: new Map<string, number>(),
  /** The handle each steered message was pushed through, so a withdrawal reaches that run's queue. */
  steerOwners: new WeakMap<object, EmbeddedPiQueueHandle>(),
  /** Last non-idle refusal reason logged at info per steerId, so retries downgrade identical repeats to debug. */
  lastSteerRefusalById: new Map<string, EmbeddedSteerRejectReason>(),
}));
const ACTIVE_EMBEDDED_RUNS = embeddedRunState.activeRuns;
const ACTIVE_EMBEDDED_RUN_INFO = embeddedRunState.runInfo;
const ACTIVE_EMBEDDED_RUN_SUBSCRIBERS = embeddedRunState.runSubscribers;
const ACTIVE_EMBEDDED_RUN_SNAPSHOTS = embeddedRunState.snapshots;
const EMBEDDED_RUN_WAITERS = embeddedRunState.waiters;
export const WAITING_TURNS = embeddedRunState.waitingTurns;
const PENDING_SESSION_TURNS = embeddedRunState.pendingTurns;
const STEER_OWNERS = embeddedRunState.steerOwners;
const LAST_STEER_REFUSAL_BY_ID = embeddedRunState.lastSteerRefusalById;

/**
 * The session key of the run a message is being queued onto.
 *
 * The queue diagnostic is the line an operator traces a queued turn with, and it
 * used to name only the pi session id: the 0.3.206 integration-2 probe read
 * `message queued: sessionId=364207e5-... sessionKey=unknown source=pi-embedded-runner`
 * while a chat waited behind a busy run (finding 8), and a session id alone does
 * not name a chat in any surface an operator has. The runner already holds the
 * key -- `setActiveEmbeddedRun` records it beside the handle from the run's own
 * params -- so the line reads it from there rather than asking the caller for
 * something it does not have.
 */
function activeRunSessionKey(sessionId: string): string | undefined {
  return ACTIVE_EMBEDDED_RUN_INFO.get(sessionId)?.sessionKey;
}

/**
 * The chat a refused queue or steer belongs to, for the refusal lines.
 *
 * `message queued` got its key first; its siblings did not, and the 0.3.206
 * integration-3 probe read `steer batch failed: sessionId=01743a48-...
 * reason=no_active_run` (abnormality 4) with nothing naming the conversation.
 * These lines have a second source the queued line does not: `no_active_run` is
 * precisely the case where the run is gone and the runner holds no key any
 * more, so an authorized session-scoped caller's own key is preferred and the
 * run's recorded key is the fallback.
 */
function refusalSessionKey(sessionId: string, suppliedKey?: string): string {
  return suppliedKey?.trim() || activeRunSessionKey(sessionId) || "unknown";
}

export function queueEmbeddedPiMessage(sessionId: string, text: string): boolean {
  const handle = ACTIVE_EMBEDDED_RUNS.get(sessionId);
  if (!handle) {
    diag.debug(
      `queue message failed: sessionId=${sessionId} sessionKey=${refusalSessionKey(sessionId)} reason=no_active_run`,
    );
    return false;
  }
  if (!handle.isStreaming()) {
    diag.debug(
      `queue message failed: sessionId=${sessionId} sessionKey=${refusalSessionKey(sessionId)} reason=not_streaming`,
    );
    return false;
  }
  if (handle.isCompacting()) {
    diag.debug(
      `queue message failed: sessionId=${sessionId} sessionKey=${refusalSessionKey(sessionId)} reason=compacting`,
    );
    return false;
  }
  if (handle.closedToSteering) {
    diag.debug(
      `queue message failed: sessionId=${sessionId} sessionKey=${refusalSessionKey(sessionId)} reason=${handle.closedToSteering.replaceAll("-", "_")}`,
    );
    return false;
  }
  logMessageQueued({ sessionId, sessionKey: activeRunSessionKey(sessionId), source: "pi-embedded-runner" });
  void handle.queueMessage(text);
  return true;
}

/**
 * Inject a mid-run message into the active run. Same streaming gate as
 * queueEmbeddedPiMessage, but delivered as a `custom_message` so model-facing
 * content and Player One's clean display projection can stay separate. Returns the
 * exact message object queued on pi's steering queue (the drain-identity
 * token), or null when there is no streaming, non-compacting run.
 */
export function steerCustomEmbeddedPiMessage(
  sessionId: string,
  message: EmbeddedSteerCustomMessage,
  opts?: EmbeddedSteerOptions,
): object | null {
  return steerCustomEmbeddedPiMessages(sessionId, [message], opts)?.[0] ?? null;
}

/**
 * Queue related custom messages after one active-run check, preserving their
 * order in pi's steering queue. This is the active-run counterpart to writing
 * hidden inbound context immediately before an idle prompt.
 */
export function steerCustomEmbeddedPiMessages(
  sessionId: string,
  messages: readonly EmbeddedSteerCustomMessage[],
  opts?: EmbeddedSteerOptions,
): object[] | null {
  return steerEmbeddedPiMessages(
    sessionId,
    messages.map((message) => ({ kind: "custom" as const, message })),
    opts,
  );
}

type EmbeddedSteerGateRefusal = {
  reason: EmbeddedSteerRejectReason;
  detail?: string;
};

type EmbeddedSteerGateOptions = Pick<
  EmbeddedSteerOptions,
  | "origin"
  | "sessionKey"
  | "refuseOwnerTurn"
  | "outsideMessage"
  | "shareMember"
  | "runtimeStop"
  | "ownerTurnMessages"
  | "insideMessage"
  | "operatorUserMessage"
>;

/**
 * Pure read of the active-run steer gates (`steerEmbeddedPiMessages`). Shared by the push path and the read-only
 * delivery outlook (`getEmbeddedSteerOutlook`) so the two can never disagree on why a steer is refused.
 */
function refusalForEmbeddedSteer(
  sessionId: string,
  opts: EmbeddedSteerGateOptions | undefined,
  requiresAgentSteer: boolean,
): EmbeddedSteerGateRefusal | null {
  const handle = ACTIVE_EMBEDDED_RUNS.get(sessionId);
  if (!handle || (requiresAgentSteer && typeof handle.steerMessage !== "function")) {
    return { reason: "no_active_run" };
  }
  // In the same synchronous step that hands the message to the run: read this run's own held origin, decide, push.
  // First of the refusals that a caller may arm for a re-offer (`not_streaming`, `compacting`, `operator_waiting`):
  // an outside message is never armed, so it queues as a turn of its own at once, and never holds the session's place
  // ahead of the operator's later steers (the #208 second look, item 16, against #224b).
  const runtimeStop = opts?.runtimeStop === true && opts.ownerTurnMessages !== undefined;
  if (opts?.outsideMessage && opts.shareMember !== true && outsideMessageRefusedBy(handle, runtimeStop)) {
    return {
      reason: "origin_mismatch",
      detail:
        handle.ownerTurn === true && !runtimeStop
          ? " (outside input, owner turn)"
          : " (outside input, inside or unknown turn)",
    };
  }
  // The converse: the operator's own word does not join a turn that may not act for the operator (A-1126-08: Frank's
  // message joined Mai's contact-held run at 00:36 and every send for him was refused). It takes a turn of its own.
  if (opts?.insideMessage && insideMessageRefusedBy(handle)) {
    return { reason: "origin_mismatch", detail: " (inside input, outside turn)" };
  }
  if (opts?.operatorUserMessage && ownerWithheldRun(handle)) {
    return { reason: "origin_mismatch", detail: " (operator input, owner-withheld turn)" };
  }
  if (opts?.refuseOwnerTurn && handle.ownerTurn) {
    if (
      opts.refuseOwnerTurn === true ||
      !agentStartedOwnerTurn(handle, opts.refuseOwnerTurn.messageJobs, opts.refuseOwnerTurn.messageJobMakers)
    ) {
      return { reason: "origin_mismatch", detail: " (owner turn)" };
    }
  }
  if (!handle.isStreaming()) {
    return { reason: "not_streaming" };
  }
  if (handle.isCompacting()) {
    return { reason: "compacting" };
  }
  // The operator's own message waits in this chat's lane as a run of its own
  // (it came before the running turn streamed, or while it compacted). Nothing
  // is steered into the running turn ahead of it, the operator's later
  // messages included: each takes its place behind it, as a run or an armed
  // steer for the next run (#224b; on mai at 12:08 on 24 Nov 2026 the first
  // message waited 105 s while five later ones were steered in first).
  if (hasQueuedOperatorCommand(resolveSessionLane(activeRunSessionKey(sessionId)?.trim() || sessionId))) {
    return { reason: "operator_waiting" };
  }
  if (handle.closedToSteering) {
    return { reason: "origin_mismatch", detail: ` (${handle.closedToSteering.replaceAll("-", " ")})` };
  }
  const activeSessionKey = ACTIVE_EMBEDDED_RUN_INFO.get(sessionId)?.sessionKey;
  // The origin gate is an authority check between two identified sources, and a
  // caller that supplies neither has always been let through. A key on its own
  // is not a second identity to check: the session-input drain names the chat it
  // is draining so the refusal lines above can print it, and a run registered
  // without a key (`sessionKey` is optional on the run params) would otherwise
  // turn that naming into an origin_mismatch refusal of a steer that is plainly
  // for this session. So arm the gate only when there is something to compare.
  const hasComparableSource = Boolean(opts?.origin) || Boolean(opts?.sessionKey && activeSessionKey);
  if (hasComparableSource && !doesEmbeddedRunSourceMatch(handle, opts?.origin, activeSessionKey, opts?.sessionKey)) {
    return { reason: "origin_mismatch" };
  }
  return null;
}

export type EmbeddedSteerOutlook =
  | { state: "joins_running_turn" }
  | { state: "queued"; reason: "origin_mismatch" | "busy"; detail?: EmbeddedSteerRejectReason };

/**
 * Read-only outlook for a steer into `sessionId`'s active embedded run (T-7e2c9a14b5f3): returns undefined when no
 * embedded run is active, `joins_running_turn` when the active run would take it, or `queued` with `origin_mismatch`
 * or `busy` when the active run would refuse it.
 */
export function getEmbeddedSteerOutlook(
  sessionId: string,
  opts?: EmbeddedSteerGateOptions,
): EmbeddedSteerOutlook | undefined {
  const refusal = refusalForEmbeddedSteer(sessionId, opts, false);
  if (!refusal) {
    return { state: "joins_running_turn" };
  }
  if (refusal.reason === "no_active_run") {
    return undefined;
  }
  if (refusal.reason === "origin_mismatch") {
    return { state: "queued", reason: "origin_mismatch", detail: "origin_mismatch" };
  }
  return { state: "queued", reason: "busy", detail: refusal.reason };
}

/** Queue one ordered input batch after a single active-run gate. */
export function steerEmbeddedPiMessages(
  sessionId: string,
  messages: readonly EmbeddedSteerMessage[],
  opts?: EmbeddedSteerOptions,
): object[] | null {
  const refuse = (reason: EmbeddedSteerRejectReason, detail = ""): null => {
    if (!opts?.quietRefusal) {
      const line = `steer batch failed: sessionId=${sessionId} sessionKey=${refusalSessionKey(sessionId, opts?.sessionKey)} reason=${reason}${detail}`;
      const steerId = opts?.steerId?.trim();
      const repeated =
        reason !== "no_active_run" && Boolean(steerId) && LAST_STEER_REFUSAL_BY_ID.get(steerId!) === reason;
      if (reason === "no_active_run" || repeated) {
        diag.debug(line);
      } else {
        if (steerId) {
          if (LAST_STEER_REFUSAL_BY_ID.size > 1_000) {
            LAST_STEER_REFUSAL_BY_ID.clear();
          }
          LAST_STEER_REFUSAL_BY_ID.set(steerId, reason);
        }
        diag.info(line);
      }
    }
    opts?.onRejected?.(reason);
    return null;
  };
  const refusal = refusalForEmbeddedSteer(
    sessionId,
    opts,
    messages.some((item) => item.kind === "agent"),
  );
  if (refusal) {
    return refuse(refusal.reason, refusal.detail);
  }
  const handle = ACTIVE_EMBEDDED_RUNS.get(sessionId);
  if (!handle) {
    return refuse("no_active_run");
  }
  // A run that holds the owner's tools takes the runtime's own fixed words in place of the entry, when they are given.
  const chosen = handle.ownerTurn === true && opts?.ownerTurnMessages ? opts.ownerTurnMessages : messages;
  const toPush = opts?.beforePush ? opts.beforePush(chosen) : chosen;
  if (!toPush) {
    return null;
  }
  logMessageQueued({ sessionId, sessionKey: activeRunSessionKey(sessionId), source: "pi-embedded-runner" });
  const refs = toPush.map((item) =>
    item.kind === "custom" ? handle.steerCustom(item.message) : handle.steerMessage!(item.message),
  );
  for (const ref of refs) {
    STEER_OWNERS.set(ref, handle);
  }
  // From here the turn holds another agent's words, as a turn that message started would.
  if (handle.ownerTurn && handle.runId && typeof opts?.refuseOwnerTurn === "object") {
    markRunFromOtherAgent(handle.runId);
  }
  return refs;
}

/**
 * Take a steered batch back out of the run it was pushed into, if that run has
 * not read it yet (`EmbeddedSteerWithdrawal`). The batch goes to the handle
 * that took it, not whichever run the session holds now, so a replaced run is
 * never asked about a message it never had.
 */
export function withdrawEmbeddedPiSteer(refs: readonly object[]): EmbeddedSteerWithdrawal {
  const handle = refs[0] ? STEER_OWNERS.get(refs[0]) : undefined;
  if (!handle?.unsteer || refs.some((ref) => STEER_OWNERS.get(ref) !== handle)) {
    return "unavailable";
  }
  return handle.unsteer(refs);
}

export function getSteeredMessageRunId(ref: object): string | undefined {
  return STEER_OWNERS.get(ref)?.runId;
}

/**
 * Inject an already-canonical message into an active run. This is used for
 * typed system entries, whose provenance and playerOneSystem metadata must be
 * preserved instead of being flattened into a custom runtime message.
 */
export function steerEmbeddedPiAgentMessage(
  sessionId: string,
  message: AgentMessage,
  // Widened to the full steer options so a caller can learn WHY a steer was
  // refused. Without that, "not_streaming" was only ever visible at debug level
  // and an undelivered Engram health check left no trace (old tracker #627).
  opts?: EmbeddedSteerOptions,
): object | null {
  return steerEmbeddedPiMessages(sessionId, [{ kind: "agent", message }], opts)?.[0] ?? null;
}

function normalizeOriginPart(value: string | number | undefined): string | undefined {
  if (value === undefined) {
    return undefined;
  }
  const normalized = String(value).trim();
  return normalized || undefined;
}

function normalizeEmbeddedRunOrigin(origin: EmbeddedRunOrigin | undefined): EmbeddedRunOrigin {
  return {
    provider: normalizeOriginPart(origin?.provider)?.toLowerCase(),
    accountId: normalizeOriginPart(origin?.accountId),
    to: normalizeOriginPart(origin?.to),
    threadId: normalizeOriginPart(origin?.threadId),
  };
}

export function createEmbeddedRunSourceId(origin: EmbeddedRunOrigin | undefined): string | undefined {
  if (!origin) {
    return undefined;
  }
  const normalized = normalizeEmbeddedRunOrigin(origin);
  return JSON.stringify([
    normalized.provider ?? null,
    normalized.accountId ?? null,
    normalized.to ?? null,
    normalized.threadId ?? null,
  ]);
}

export function areEmbeddedRunOriginsEqual(
  active: EmbeddedRunOrigin | undefined,
  incoming: EmbeddedRunOrigin | undefined,
): boolean {
  const activeSourceId = createEmbeddedRunSourceId(active);
  const incomingSourceId = createEmbeddedRunSourceId(incoming);
  return Boolean(activeSourceId && incomingSourceId && activeSourceId === incomingSourceId);
}

function doesEmbeddedRunSourceMatch(
  handle: EmbeddedPiQueueHandle,
  incoming: EmbeddedRunOrigin | undefined,
  activeSessionKey?: string,
  incomingSessionKey?: string,
): boolean {
  const normalizedActiveSessionKey = normalizeOriginPart(activeSessionKey);
  const normalizedIncomingSessionKey = normalizeOriginPart(incomingSessionKey);
  if (
    normalizedActiveSessionKey &&
    normalizedIncomingSessionKey &&
    normalizedActiveSessionKey === normalizedIncomingSessionKey
  ) {
    return true;
  }
  const activeSourceId = handle.sourceId ?? createEmbeddedRunSourceId(handle.origin);
  const incomingSourceId = createEmbeddedRunSourceId(incoming);
  return Boolean(activeSourceId && incomingSourceId && activeSourceId === incomingSourceId);
}

/**
 * Whether an external inbound message may cut through channel serialisation
 * and attempt a steer. Fail closed unless the live run is streaming,
 * non-compacting, and belongs to the exact same channel target.
 */
export function isEmbeddedPiRunSteerEligible(sessionId: string, origin: EmbeddedRunOrigin): boolean {
  const handle = ACTIVE_EMBEDDED_RUNS.get(sessionId);
  return Boolean(
    handle && handle.isStreaming() && !handle.isCompacting() && doesEmbeddedRunSourceMatch(handle, origin),
  );
}

/**
 * Abort embedded PI runs.
 *
 * - With a sessionId, aborts that single run.
 * - With no sessionId, supports targeted abort modes (for example, compacting runs only).
 */
/**
 * Whether the operator's own message, refused by this session's running turn, stops that turn to take one of its own
 * (T-0133da574a66: "it should have just converted them to interrupt mode right? why wait"). His words never enter a
 * turn that may not take them (A-1126-08's contact-held turn, a scheduled task's run, a passive system entry); they
 * stop it instead. Two runs keep going: a run that only compacts, whose one call a stop would waste, and a run holding
 * the owner's authority in a chat another instance opened, which no message here may stop. Nor is a run of another
 * chat's stopped, should one be registered under this session's id.
 */
export function operatorMayInterruptEmbeddedRun(sessionId: string, sessionKey?: string): boolean {
  const handle = ACTIVE_EMBEDDED_RUNS.get(sessionId);
  if (!handle) {
    return false;
  }
  if (handle.closedToSteering === "compaction" || handle.closedToSteering === "owner-turn") {
    return false;
  }
  const activeSessionKey = ACTIVE_EMBEDDED_RUN_INFO.get(sessionId)?.sessionKey;
  return !(sessionKey && activeSessionKey && activeSessionKey !== sessionKey);
}

/**
 * Stop this session's run for `reason` (a `makeAbortReason` value), as Stop stops one: the runner reads the reason,
 * so the run ends as stopped and its chat shows the interrupted line, never a failed request (T-0133da574a66: the
 * operator's message that may not join a turn stops it). Returns the stopped run's id and chat, or undefined when no
 * run is going.
 */
export function abortEmbeddedPiRunFor(
  sessionId: string,
  reason: unknown,
  /** Called with the run about to stop, before it is stopped: where a caller records what its unwinding writes. */
  beforeAbort?: (stopping: { runId?: string; sessionKey?: string }) => void,
): { runId?: string; sessionKey?: string } | undefined {
  const handle = ACTIVE_EMBEDDED_RUNS.get(sessionId);
  if (!handle) {
    const waiting = WAITING_TURNS.get(sessionId);
    if (!waiting) {
      return undefined;
    }
    const stopped = { runId: waiting.runId, sessionKey: waiting.sessionKey };
    beforeAbort?.(stopped);
    stopWaitingTurn(sessionId, reason);
    return stopped;
  }
  const stopped = { runId: handle.runId, sessionKey: ACTIVE_EMBEDDED_RUN_INFO.get(sessionId)?.sessionKey };
  beforeAbort?.(stopped);
  diag.debug(`aborting run: sessionId=${sessionId} reason=given`);
  try {
    handle.abort(reason);
  } catch (err) {
    diag.warn(`abort failed: sessionId=${sessionId} err=${String(err)}`);
    return undefined;
  }
  return stopped;
}

/**
 * The run going in the chat named by any of `sessionKeys`, whoever started it (T-c205449d02e8: a scheduled task's run
 * in a chat, which no client registered for Stop). Undefined when that chat has no run going.
 */
export function findActiveEmbeddedRunForChat(
  sessionKeys: readonly string[],
  /** A turn that waits between two tries too (`WaitingTurn`): for a caller that stops it, never one that steers it. */
  opts?: { orWaiting?: boolean },
): { sessionId: string; runId?: string; sessionKey: string } | undefined {
  const keys = new Set(sessionKeys.map((key) => key.trim()).filter(Boolean));
  for (const [sessionId, handle] of ACTIVE_EMBEDDED_RUNS) {
    const sessionKey = ACTIVE_EMBEDDED_RUN_INFO.get(sessionId)?.sessionKey;
    if (sessionKey && keys.has(sessionKey)) {
      return { sessionId, ...(handle.runId ? { runId: handle.runId } : {}), sessionKey };
    }
  }
  for (const [sessionId, turn] of opts?.orWaiting ? WAITING_TURNS : []) {
    if (turn.sessionKey && keys.has(turn.sessionKey)) {
      return { sessionId, runId: turn.runId, sessionKey: turn.sessionKey };
    }
  }
  return undefined;
}

/** Holds a turn that waits between two tries, or for the second to start; the release ends it for whoever waits on it. */
export function holdWaitingTurn(sessionId: string, turn: WaitingTurn): () => void {
  WAITING_TURNS.set(sessionId, turn);
  return () => {
    if (WAITING_TURNS.get(sessionId) !== turn) {
      return;
    }
    WAITING_TURNS.delete(sessionId);
    if (!ACTIVE_EMBEDDED_RUNS.has(sessionId)) {
      notifyEmbeddedRunEnded(sessionId);
    }
  };
}

function stopWaitingTurn(sessionId: string, reason?: unknown): boolean {
  const waiting = WAITING_TURNS.get(sessionId);
  if (!waiting) {
    return false;
  }
  diag.debug(`stopping waiting turn: sessionId=${sessionId} runId=${waiting.runId}`);
  waiting.stop(reason);
  return true;
}

export function abortEmbeddedPiRun(sessionId: string): boolean;
export function abortEmbeddedPiRun(sessionId: undefined, opts: { mode: "all" | "compacting" }): boolean;
export function abortEmbeddedPiRun(sessionId?: string, opts?: { mode?: "all" | "compacting" }): boolean {
  if (typeof sessionId === "string" && sessionId.length > 0) {
    const stoppedWaiting = stopWaitingTurn(sessionId);
    const handle = ACTIVE_EMBEDDED_RUNS.get(sessionId);
    if (!handle) {
      if (stoppedWaiting) {
        return true;
      }
      diag.debug(`abort failed: sessionId=${sessionId} reason=no_active_run`);
      return false;
    }
    diag.debug(`aborting run: sessionId=${sessionId}`);
    try {
      handle.abort();
    } catch (err) {
      diag.warn(`abort failed: sessionId=${sessionId} err=${String(err)}`);
      return false;
    }
    return true;
  }

  const mode = opts?.mode;
  if (mode === "compacting") {
    let aborted = false;
    for (const [id, handle] of ACTIVE_EMBEDDED_RUNS) {
      if (!handle.isCompacting()) {
        continue;
      }
      diag.debug(`aborting compacting run: sessionId=${id}`);
      try {
        handle.abort();
        aborted = true;
      } catch (err) {
        diag.warn(`abort failed: sessionId=${id} err=${String(err)}`);
      }
    }
    return aborted;
  }

  if (mode === "all") {
    let aborted = false;
    for (const id of WAITING_TURNS.keys()) {
      aborted = stopWaitingTurn(id) || aborted;
    }
    for (const [id, handle] of ACTIVE_EMBEDDED_RUNS) {
      diag.debug(`aborting run: sessionId=${id}`);
      try {
        handle.abort();
        aborted = true;
      } catch (err) {
        diag.warn(`abort failed: sessionId=${id} err=${String(err)}`);
      }
    }
    return aborted;
  }

  return false;
}

/**
 * Mark a session as holding a turn that has been dispatched but is not yet on
 * the session lane, and return the release.
 *
 * A dispatched turn spends real time preparing before `runEmbeddedPiAgent`
 * enqueues it (`[commands/agent] [turn-timing] prepare` measured 100-500 ms on
 * tenant-1a2b3c4e), and during that window nothing is on the lane and no pi run is
 * registered. A caller asking "is a run coming on this session?" -- the armed
 * steer's precondition -- would read a quiet lane and answer no. Callers that
 * dispatch a turn bracket it with this so the answer stays honest from dispatch
 * to run end.
 *
 * Counted, not a flag: two dispatches can overlap on one session key while the
 * lane serialises them, and the first to finish must not clear the second.
 */
export function beginPendingSessionTurn(sessionKey: string): () => void {
  const key = sessionKey.trim();
  if (!key) {
    return () => {};
  }
  PENDING_SESSION_TURNS.set(key, (PENDING_SESSION_TURNS.get(key) ?? 0) + 1);
  let released = false;
  return () => {
    if (released) {
      return;
    }
    released = true;
    const remaining = (PENDING_SESSION_TURNS.get(key) ?? 0) - 1;
    if (remaining > 0) {
      PENDING_SESSION_TURNS.set(key, remaining);
    } else {
      PENDING_SESSION_TURNS.delete(key);
    }
  };
}

/** Has a turn been dispatched for this session key and not yet settled? */
export function hasPendingSessionTurn(sessionKey: string): boolean {
  const key = sessionKey.trim();
  return key ? (PENDING_SESSION_TURNS.get(key) ?? 0) > 0 : false;
}

export function isEmbeddedPiRunActive(
  sessionId: string,
  /** A turn that waits between two tries too: for a caller that asks whether the chat's turn is over. */
  opts?: { orWaiting?: boolean },
): boolean {
  const active = ACTIVE_EMBEDDED_RUNS.has(sessionId) || (opts?.orWaiting === true && WAITING_TURNS.has(sessionId));
  if (active) {
    diag.debug(`run active check: sessionId=${sessionId} active=true`);
  }
  return active;
}

/** The turn the session's active run is, for a limit counted per turn: its start id, else its run id. */
export function getActiveEmbeddedTurnId(sessionId: string): string | undefined {
  const handle = ACTIVE_EMBEDDED_RUNS.get(sessionId);
  return handle?.turnStartId ?? handle?.runId;
}

export function isEmbeddedPiRunStreaming(sessionId: string): boolean {
  const handle = ACTIVE_EMBEDDED_RUNS.get(sessionId);
  if (!handle) {
    return false;
  }
  return handle.isStreaming();
}

export function getActiveEmbeddedRunCount(): number {
  return ACTIVE_EMBEDDED_RUNS.size;
}

export function listActiveEmbeddedRuns(): ActiveEmbeddedRunInfo[] {
  return [...ACTIVE_EMBEDDED_RUNS.keys()].map((sessionId) => {
    const info = ACTIVE_EMBEDDED_RUN_INFO.get(sessionId);
    return info
      ? { ...info }
      : {
          sessionId,
          agentId: sessionId.startsWith("probe-") ? "probe" : "unknown",
        };
  });
}

/** Observe runs at the moment their live steer/abort handle becomes available. */
export function onActiveEmbeddedRunStarted(cb: ActiveEmbeddedRunSubscriber): () => void {
  ACTIVE_EMBEDDED_RUN_SUBSCRIBERS.add(cb);
  return () => {
    ACTIVE_EMBEDDED_RUN_SUBSCRIBERS.delete(cb);
  };
}

/** Abort every active embedded run except those owned by one agent. */
export function abortEmbeddedPiRunsExceptAgent(allowedAgentId: string): string[] {
  const allowed = normalizeAgentId(allowedAgentId);
  const abortedSessionIds: string[] = [];
  for (const [sessionId, handle] of ACTIVE_EMBEDDED_RUNS) {
    const info = ACTIVE_EMBEDDED_RUN_INFO.get(sessionId);
    if (info && normalizeAgentId(info.agentId) === allowed) {
      continue;
    }
    try {
      handle.abort();
      abortedSessionIds.push(sessionId);
    } catch (err) {
      diag.warn(`abort failed: sessionId=${sessionId} err=${String(err)}`);
    }
  }
  return abortedSessionIds;
}

export function getActiveEmbeddedRunSnapshot(sessionId: string): ActiveEmbeddedRunSnapshot | undefined {
  return ACTIVE_EMBEDDED_RUN_SNAPSHOTS.get(sessionId);
}

/**
 * Wait for active embedded runs to drain.
 *
 * Used during restarts so in-flight compaction runs can release session write
 * locks before the next lifecycle starts.
 */
export async function waitForActiveEmbeddedRuns(
  timeoutMs = 15_000,
  opts?: { pollMs?: number },
): Promise<{ drained: boolean }> {
  const pollMsRaw = opts?.pollMs ?? 250;
  const pollMs = Math.max(10, Math.floor(pollMsRaw));
  const maxWaitMs = Math.max(pollMs, Math.floor(timeoutMs));

  const startedAt = Date.now();
  while (true) {
    if (ACTIVE_EMBEDDED_RUNS.size === 0) {
      return { drained: true };
    }
    const elapsedMs = Date.now() - startedAt;
    if (elapsedMs >= maxWaitMs) {
      diag.warn(
        `wait for active embedded runs timed out: activeRuns=${ACTIVE_EMBEDDED_RUNS.size} timeoutMs=${maxWaitMs}`,
      );
      return { drained: false };
    }
    await new Promise<void>((resolve) => setTimeout(resolve, pollMs));
  }
}

export function waitForEmbeddedPiRunEnd(sessionId: string, timeoutMs = 15_000): Promise<boolean> {
  const goesOn = () => ACTIVE_EMBEDDED_RUNS.has(sessionId) || WAITING_TURNS.has(sessionId);
  if (!sessionId || !goesOn()) {
    return Promise.resolve(true);
  }
  diag.debug(`waiting for run end: sessionId=${sessionId} timeoutMs=${timeoutMs}`);
  return new Promise((resolve) => {
    const waiters = EMBEDDED_RUN_WAITERS.get(sessionId) ?? new Set();
    const waiter: EmbeddedRunWaiter = {
      resolve,
      timer: setTimeout(
        () => {
          waiters.delete(waiter);
          if (waiters.size === 0) {
            EMBEDDED_RUN_WAITERS.delete(sessionId);
          }
          diag.warn(`wait timeout: sessionId=${sessionId} timeoutMs=${timeoutMs}`);
          resolve(false);
        },
        Math.max(100, timeoutMs),
      ),
    };
    waiters.add(waiter);
    EMBEDDED_RUN_WAITERS.set(sessionId, waiters);
    if (!goesOn()) {
      waiters.delete(waiter);
      if (waiters.size === 0) {
        EMBEDDED_RUN_WAITERS.delete(sessionId);
      }
      clearTimeout(waiter.timer);
      resolve(true);
    }
  });
}

function notifyEmbeddedRunEnded(sessionId: string) {
  const waiters = EMBEDDED_RUN_WAITERS.get(sessionId);
  if (!waiters || waiters.size === 0) {
    return;
  }
  EMBEDDED_RUN_WAITERS.delete(sessionId);
  diag.debug(`notifying waiters: sessionId=${sessionId} waiterCount=${waiters.size}`);
  for (const waiter of waiters) {
    clearTimeout(waiter.timer);
    waiter.resolve(true);
  }
}

export function setActiveEmbeddedRun(
  sessionId: string,
  handle: EmbeddedPiQueueHandle,
  sessionKey?: string,
  agentId?: string,
) {
  const wasActive = ACTIVE_EMBEDDED_RUNS.has(sessionId);
  ACTIVE_EMBEDDED_RUNS.set(sessionId, handle);
  if (sessionKey) {
    // A wake that carried no teammate record of its own (a harness's start relay) is counted by the turn that takes it.
    advanceTeamChatTurnChain(sessionKey, takeQueuedTeamChatChain(sessionKey));
  }
  ACTIVE_EMBEDDED_RUN_INFO.set(sessionId, {
    sessionId,
    ...(sessionKey ? { sessionKey } : {}),
    agentId: normalizeAgentId(agentId?.trim() || (sessionKey ? resolveAgentIdFromSessionKey(sessionKey) : "unknown")),
  });
  const info = ACTIVE_EMBEDDED_RUN_INFO.get(sessionId);
  if (info) {
    for (const subscriber of ACTIVE_EMBEDDED_RUN_SUBSCRIBERS) {
      try {
        subscriber({ ...info });
      } catch (err) {
        diag.warn(`active run subscriber failed: sessionId=${sessionId} err=${String(err)}`);
      }
    }
  }
  logSessionStateChange({
    sessionId,
    sessionKey,
    state: "processing",
    reason: wasActive ? "run_replaced" : "run_started",
  });
  if (!sessionId.startsWith("probe-")) {
    diag.debug(`run registered: sessionId=${sessionId} totalActive=${ACTIVE_EMBEDDED_RUNS.size}`);
  }
  signalEmbeddedRunSteerabilityChange(sessionId);
}

export function updateActiveEmbeddedRunSnapshot(sessionId: string, snapshot: ActiveEmbeddedRunSnapshot) {
  if (!ACTIVE_EMBEDDED_RUNS.has(sessionId)) {
    return;
  }
  ACTIVE_EMBEDDED_RUN_SNAPSHOTS.set(sessionId, snapshot);
}

export function clearActiveEmbeddedRun(sessionId: string, handle: EmbeddedPiQueueHandle, sessionKey?: string) {
  if (ACTIVE_EMBEDDED_RUNS.get(sessionId) === handle) {
    // The teammate messages steered into the run were its own to answer; the next run starts from its own message.
    const runSessionKey = ACTIVE_EMBEDDED_RUN_INFO.get(sessionId)?.sessionKey ?? sessionKey;
    if (runSessionKey) {
      endTeamChatTurnChain(runSessionKey);
    }
    ACTIVE_EMBEDDED_RUNS.delete(sessionId);
    ACTIVE_EMBEDDED_RUN_INFO.delete(sessionId);
    ACTIVE_EMBEDDED_RUN_SNAPSHOTS.delete(sessionId);
    logSessionStateChange({ sessionId, sessionKey, state: "idle", reason: "run_completed", runEnded: true });
    if (!sessionId.startsWith("probe-")) {
      diag.debug(`run cleared: sessionId=${sessionId} totalActive=${ACTIVE_EMBEDDED_RUNS.size}`);
    }
    // A turn that waited holds its place until the whole of it is over.
    if (!WAITING_TURNS.has(sessionId)) {
      notifyEmbeddedRunEnded(sessionId);
    }
    signalEmbeddedRunSteerabilityChange(sessionId);
  } else {
    diag.debug(`run clear skipped: sessionId=${sessionId} reason=handle_mismatch`);
  }
}

export function getActiveEmbeddedRunPassiveWriter(sessionKey: string): ActiveEmbeddedRunPassiveWriter | undefined {
  const trimmed = sessionKey.trim();
  if (!trimmed) {
    return undefined;
  }
  for (const [sessionId, handle] of ACTIVE_EMBEDDED_RUNS) {
    if (ACTIVE_EMBEDDED_RUN_INFO.get(sessionId)?.sessionKey === trimmed && handle.passiveTranscriptWriter) {
      return handle.passiveTranscriptWriter;
    }
  }
  return undefined;
}

export const __testing = {
  resetActiveEmbeddedRuns() {
    for (const waiters of EMBEDDED_RUN_WAITERS.values()) {
      for (const waiter of waiters) {
        clearTimeout(waiter.timer);
        waiter.resolve(true);
      }
    }
    EMBEDDED_RUN_WAITERS.clear();
    WAITING_TURNS.clear();
    ACTIVE_EMBEDDED_RUNS.clear();
    ACTIVE_EMBEDDED_RUN_INFO.clear();
    ACTIVE_EMBEDDED_RUN_SUBSCRIBERS.clear();
    ACTIVE_EMBEDDED_RUN_SNAPSHOTS.clear();
    LAST_STEER_REFUSAL_BY_ID.clear();
  },
};

export type { EmbeddedPiQueueHandle };
