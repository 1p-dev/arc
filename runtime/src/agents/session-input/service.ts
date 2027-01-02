import { randomUUID } from "node:crypto";
import { registerMaintenanceJob } from "../../gateway/maintenance-scheduler.js";
import { formatValidationErrors, validateSessionOverrides } from "../../gateway/protocol/index.js";
import type { AgentRunWorkKind } from "../../infra/agent-run-work.js";
import { isSidekickStreamLimitError } from "../../infra/node-process-stream-call.js";
import { queueEnqueued, queueFinished, queueStarted, registerQueueDepthProvider } from "../../infra/queue-metrics.js";
import { TURN_GIVEN_BACK } from "../../infra/run-error-code.js";
import { withTimeout } from "../../infra/timeout.js";
import { lockGrantClaimId } from "../../locks/notice.js";
import { isAttachmentAtFault } from "../../media-understanding/workspace-attachment-error.js";
import { withoutPluginRuntimeGatewayRequestScope } from "../../plugins/runtime/gateway-request-scope.js";
import { isHostedOwnerInputProvenance, type InputProvenance } from "../../sessions/input-provenance.js";
import { INBOUND_SYSTEM_ENTRY_TYPE_VALUES, SYSTEM_SEVERITY_VALUES } from "../../sessions/system-entry.js";
import { normalizeTeamChatRunContext } from "../../sessions/team-chat.js";
import type { CliTurnInspectState } from "../cli-active-runs.js";
import { isSessionWriteLockTimeoutError } from "../session-write-lock.js";
import type { MidTurnSteerLostReason, MidTurnSteerWithdrawal } from "../steering-pending.js";
import { withoutTurnUseScope } from "../turn-use-scope.js";
import { emitComposerQueueChanged } from "./composer-queue-events.js";
import { type WaitingComputerChat, tendComputerWait } from "./computer-wait-rows.js";
import { inboxHoldTargetOf, isInboxHoldableRow } from "./inbox-held.js";
import {
  DEFAULT_OUTAGE_RETRY_POLICY,
  isModelOutageFailure,
  OUTAGE_WAIT_NO_RESET,
  type OutageRetryPolicy,
  outageRetryAt,
  readCooldownWaitResetAtFromError,
  SessionInputFailureNoticePermanentError,
  SessionInputTurnFailedError,
  SessionInputTurnStoppedPartwayError,
  SHORT_OUTAGE_WAIT,
} from "./outage-retry.js";
import { type ClearCooldownWaitOnStopResult, isHeldAlone, type SessionInputQueueStore } from "./store.js";
import {
  acceptedCardPressUiId,
  composerRowTouchableBy,
  hasTrustedModelOverrideAuthorization,
  hasTrustedPoolOverrideAuthorization,
  hasTrustedOwnerRunAuthority,
  hasTrustedOwnerTurnAuthorization,
  hasTrustedSteerProvenance,
  isOperatorQueuedMessage,
  isPrimaryOperatorQueuedMessage,
  isOperatorCooldownBypassItem,
  isSessionInputOnceRetryKey,
  requestsSessionModelOverride,
  resolveSessionInputRunDispatchId,
  SessionInputCardPressRefusedError,
  sessionInputLockRetryKey,
  SessionInputRefusedError,
  sessionInputStreamLimitRetryKey,
} from "./types.js";
import type {
  CancelSessionInputParams,
  CancelSessionInputResult,
  ComposerQueueItemKind,
  ComposerQueueLiveState,
  ComposerQueuePauseReason,
  ComposerQueueWaitReason,
  ComposerRowAuthor,
  ComposerRowEditor,
  DeliverSessionInputParams,
  DeliverSessionInputResult,
  QueuedSessionInput,
  QueueSnapshot,
  ServerComposerQueueItem,
  SessionInput,
  SessionInputDeliveryStatusParams,
  SessionInputDeliveryStatusResult,
  SessionInputRunAuthority,
  SessionInputSteerMode,
  SessionInputSteerRetry,
  SessionInputStreamGate,
  StoredSessionInputPayload,
} from "./types.js";
import type { PersistedUserMessage } from "./user-message-persisted.js";

const DEFAULT_LEASE_MS = 30_000;
const DEFAULT_POLL_MS = 1_000;
const DEFAULT_MAX_CONCURRENT = 2;
const DEFAULT_MAX_ATTEMPTS = 3;
const DEFAULT_RECEIPT_RETENTION_MS = 90 * 24 * 60 * 60_000;
/** Throttle for the "session input waiting" log so a long block writes one line per interval, not one per poll. */
const WAIT_LOG_INTERVAL_MS = 5_000;
const DEFAULT_DEAD_LETTER_TIMEOUT_MS = 10_000;
/** Max expired-lease rows reconciled per drain tick (bounded, no full session scan). */
const EXPIRED_LEASE_RECONCILE_LIMIT = 16;
/**
 * How long the one lock-timeout re-queue of a consume-on-claim input waits
 * before it is claimable (#816). Past the session store's own 30 s stale rule
 * for an ownerless lock, so the retry gets through even where the ownerless
 * watch could not fire. A restart continuation is not urgent, and an operator
 * message in the meantime still supersedes it.
 */
const LOCK_RETRY_DELAY_MS = 30_000;
/**
 * How long the one stream-cap re-queue of a consume-on-claim input waits before
 * it is claimable (T-e55a19c7a89a), when `openNodeProcessStream`'s own slot
 * wait ran out while Sidekick's per-connection cap was still full.
 */
const STREAM_LIMIT_RETRY_DELAY_MS = 15_000;
/** Queue-metrics series names (infra/queue-metrics.ts). */
export const SESSION_INPUT_QUEUE_SERIES = "session-input";
export const SESSION_INPUT_INTERRUPT_SERIES = "session-input:interrupt";
/** The receipt prune's cadence, as a job on the gateway's maintenance scheduler (#13). */
export const RECEIPT_PRUNE_INTERVAL_MS = 24 * 60 * 60_000;
const MAX_USER_ATTACHMENTS = 20;

type Logger = {
  debug?: (message: string) => void;
  info?: (message: string) => void;
  warn: (message: string) => void;
};

/**
 * Offer a steer again past `ARMED_STEER_MAX_WAIT_MS` for a person's or another session's message while a run is still
 * active (taking its own turn once none is coming or on `origin_mismatch` / `queue_cap`).
 */
function offersAgain(item: QueuedSessionInput, lastRefusal: string | undefined): boolean {
  const retryable = Boolean(lastRefusal) && lastRefusal !== "origin_mismatch" && lastRefusal !== "queue_cap";
  return retryable && (item.composerItem === true || item.payload.input.kind === "user");
}

export type SessionInputSteerCallbacks = {
  onDrained: () => void;
  onLost: (reason: MidTurnSteerLostReason) => void;
  /**
   * The steer could not enter a run at this instant, but the session's turn
   * lane says one is coming, so the steering handler is holding it for that
   * run. This delivery is still the steer: it has NOT dispatched a turn.
   */
  onArmed?: () => void;
  /**
   * The batch is ON pi's steering queue for a live run -- pushed now, or armed
   * and later collected by a run. Its place in that run is fixed from here; the
   * model reads it at the next tool-call seam.
   */
  onQueued?: () => void;
  /**
   * The armed steer was never collected: the queued-turn fallback applies. `lastRefusal` is why a run last refused it,
   * given for a steer that waited for an embedded run and not for one a coding harness answered.
   */
  onExpired?: (lastRefusal?: string) => void;
  /** Dropped before reaching the model because it became stale while armed or on pi's queue. */
  onDropped?: (reason: string) => void;
  /** Why an immediate steer attempt was refused, when known (`runs.ts`). */
  onRefused?: (reason: string) => void;
};

/**
 * What the drain and the interrupt worker ask before they run a row of a
 * session a manager is halting or has halted.
 */
export type SessionInputPreHaltGuard = {
  /** The sessions a stop is cutting the turn of or a halt is at work on: nothing is claimed for them meanwhile. */
  heldSessions: () => readonly string[];
  /** The session is halted and the row was queued before its halt: it is never run. */
  shouldDrop: (item: QueuedSessionInput) => boolean;
  /** Called before such a row is dropped, so what a person or a teammate wrote can go to the position's next holder. */
  keep?: (item: QueuedSessionInput) => void | Promise<void>;
  /**
   * A teammate's message (`sourceTool` `teammate`) written after the halt by a session that cannot lift it
   * (A-1125-49): `held` when it is kept on the halted row for the session's resume, `dropped` when it is past the
   * row's cap, `run` when it runs as before. A held or dropped row starts no turn. Other inter-session sources (a job's
   * task, a worker's announcement, a harness's own) and the runtime's callbacks and timers still run, as before.
   */
  holdAfterHalt?: (item: QueuedSessionInput) => Promise<"held" | "dropped" | "run">;
};

export type SessionInputDeliveryDeps = {
  store: SessionInputQueueStore;
  /** Return true only after the input has entered the durable transcript. */
  hasPersisted: (item: QueuedSessionInput) => boolean | Promise<boolean>;
  /** Active-run fast path. The callbacks settle the durable queue lease. */
  trySteer: (item: QueuedSessionInput, callbacks: SessionInputSteerCallbacks) => boolean;
  /**
   * Release a steer this delivery armed for the next run. Called when the
   * delivery stops caring (cancelled, or the service is stopping), so an armed
   * steer can never enter a run after its row has gone back on the queue.
   */
  releaseArmedSteer?: (item: QueuedSessionInput) => void;
  /**
   * Take this delivery's steer back out of the running turn it was pushed
   * into, if that turn has not read it yet (`withdrawMidTurnSteer`, keyed by
   * the delivery id the steer was pushed under). Absent, a steered delivery
   * cannot be cancelled.
   */
  withdrawSteer?: (deliveryId: string) => MidTurnSteerWithdrawal;
  /**
   * Whether the turn this row dispatches takes the rows queued behind it as steers (`kickTurnFollowers`). Absent or
   * false, every row takes a turn of its own, as before. The gateway says no for a coding harness's session, whose
   * turn is reached over ACP rather than an embedded run's steering queue.
   */
  acceptsTurnFollowers?: (item: QueuedSessionInput) => boolean;
  /** Idle/busy fallback. This must wait for the queued agent run to finish. */
  runTurn: (
    item: QueuedSessionInput,
    signal: AbortSignal,
    onDispatchStart: () => void,
    withdrawSignal?: AbortSignal,
    onOwnTurnStarted?: () => void,
  ) => Promise<void>;
  /**
   * Optional audio preprocessing for composer items with workspace-backed audio
   * attachments, run inside delivery BEFORE steer or turn dispatch so Stop / X
   * cancels cleanly during transcription (T-1214).
   */
  preprocessComposerAudio?: (
    item: QueuedSessionInput,
    signal: AbortSignal,
  ) => Promise<
    | {
        text: string;
        displayText?: string;
        attachments?: unknown[];
      }
    | undefined
  >;
  /**
   * Synchronous busy check consulted before marking a composer `session-settings`
   * barrier `"applying"`. When true, the barrier defers quietly without bumping
   * the revision or broadcasting until `notifySessionTurnEnded` pulls it forward.
   */
  isComposerSessionBusy?: (sessionKey: string) => boolean;
  /**
   * Atomic turn-boundary application of a composer `session-settings` barrier
   * (`sessions.patch`). Returning `"busy"` releases the claim without spending
   * an attempt until the active run finishes; `{ failed }` pauses the composer
   * queue with `pauseReason: "error"`.
   */
  applyComposerSessionSettings?: (
    item: QueuedSessionInput,
    signal: AbortSignal,
  ) => Promise<"applied" | "busy" | { failed: string }>;
  /** Optional listener override for composer queue snapshot broadcasts (defaults to `emitComposerQueueChanged`). */
  onComposerQueueSnapshot?: (snapshot: QueueSnapshot) => void;
  /**
   * Transcript writes of user messages that carry a client message id (`onUserMessagePersisted`). A composer row run
   * as its own turn leaves the queue when its own message is written, not when the turn ends (D-3a7025f60c59).
   * Absent, such a row stays listed as delivering for its whole turn.
   */
  subscribeUserMessagePersisted?: (listener: (message: PersistedUserMessage) => void) => () => void;
  /**
   * Whether `sessionKey` is the operator's own direct chat (not a shared/group/channel, hosted, contact, agent, or
   * scheduled session). Only the operator's own message in his own chat may stop a running command-line turn.
   */
  isOperatorsOwnChat?: (sessionKey: string) => boolean;
  /** Inspects active or queued command-line backend runner state for `sessionKey` (`agents/cli-active-runs.ts`). */
  inspectCliTurn?: (sessionKey: string) => CliTurnInspectState;
  /** Asks the command-line runner to stop a specific running turn belonging to `sessionKey`. */
  stopCliTurn?: (sessionKey: string, runId: string) => boolean;
  /** Subscribes to command-line runner state changes (`onCliRunStateChange`) so wait/stop state updates live. */
  subscribeCliTurnState?: (listener: (sessionKey?: string) => void) => () => void;
  /**
   * What must happen once an item is given up on, before anyone is told of it (a lock's grant: the lock is passed on).
   * Bounded by the same timeout as the notices; a failure is logged and the item is discarded either way.
   */
  onGivenUp?: (item: QueuedSessionInput) => Promise<void>;
  /** Tells the person that a card refused the answer they had queued, and why. The row has gone by then. */
  tellCardPressRefused?: (
    item: QueuedSessionInput,
    undelivered: SessionInputCardPressRefusedError["undelivered"],
  ) => Promise<void>;
  /** Best-effort visible warning before a terminal item is discarded. */
  appendFailureNotice: (
    item: QueuedSessionInput,
    attempts: number,
    opts?: { stoppedPartway?: AgentRunWorkKind; finalDrop?: boolean; heldComposer?: boolean },
  ) => Promise<void>;
  /** Called after a terminally failed Inbox reply/answer is held in place instead of dead-lettered. */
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
  /** Called after an Inbox reply/answer parks on an outage or account cooldown retry. */
  onInboxRowWaiting?: (
    item: QueuedSessionInput,
    info: { requestId: string; sessionKey: string; kind: "reply" | "answer"; nextAttemptAt: number },
  ) => void | Promise<void>;
  /** Called after an Inbox reply/answer settles (`processed` or `dropped`). */
  onInboxRowSettled?: (
    item: QueuedSessionInput,
    info: { requestId: string; sessionKey: string; kind: "reply" | "answer"; outcome: "processed" | "dropped" },
  ) => void | Promise<void>;
  /**
   * Called right before dispatching an Inbox reply turn so `orchestration.db`
   * stays synced with the row's `runDispatchId` and refreshes `replyTurnAt`
   * across retry cross-DB crashes and outage retry probes.
   */
  onInboxReplyDispatching?: (
    item: QueuedSessionInput,
    info: { requestId: string; sessionKey: string; idempotencyKey: string; runId: string },
  ) => void | Promise<void>;
  /**
   * Best-effort word to whoever sent a terminal item, when it has a sender to tell (a teammate's message: T-1206).
   * Called beside `appendFailureNotice`, bounded by the same timeout; the item is discarded either way.
   */
  notifySender?: (
    item: QueuedSessionInput,
    attempts: number,
    opts?: { stoppedPartway?: AgentRunWorkKind },
  ) => Promise<void>;
  /**
   * A halt means the session runs nothing that was queued before it
   * (`agents/halted-inputs.ts`, `agents/halt-fence.ts`). Absent, nothing is
   * held and nothing dropped, as for every session no manager halted.
   */
  preHalt?: SessionInputPreHaltGuard;
  /**
   * Pre-delivery check for rows that may become stale while waiting in the
   * queue (for example a `lock` `granted` notice whose claim is no longer held).
   * Returning a non-empty reason drops the row with a receipt so it neither
   * steers an active turn nor starts a new one.
   */
  shouldDropBeforeDelivery?: (item: QueuedSessionInput) => string | null;
  /**
   * Optional best-effort follow-up invoked after `shouldDropBeforeDelivery`
   * finishes dropping a row (for example, clearing undelivered journal wait
   * marks and re-checking current open waits once the dropped row is no longer
   * pending in the queue). Errors are logged and never undo the drop.
   */
  onDroppedBeforeDelivery?: (item: QueuedSessionInput, reason: string) => Promise<void> | void;
  /**
   * Pre-claim gate for paired-computer harnesses. When a session's computer is
   * not connected or at its process-stream cap, returning `{ kind: "wait" }`
   * leaves the row unconsumed in SQLite until it can run, so waking messages
   * (including `consumeOnClaim` rows) survive a gateway restart.
   */
  streamGate?: SessionInputStreamGate;
  /** Tells whoever sent `item` that it waits for `computerName` to connect, when somebody is to be told. */
  tellComputerWait?: (item: QueuedSessionInput, computerName: string) => Promise<void>;
  /**
   * Whether the gateway is draining for a stop or a restart. From then on the
   * service claims nothing, and a turn that fails before its input reaches the
   * transcript goes back on the queue untouched, so the next process delivers
   * it with every retry still in hand.
   */
  isGatewayDraining?: () => boolean;
  logger: Logger;
  now?: () => number;
  leaseMs?: number;
  pollMs?: number;
  /**
   * How many inputs may be preparing to dispatch at once. A number, or a
   * reader asked at every drain so a hot-reloaded limit applies at once: the
   * gateway passes the one turn limit's width (`oneLimitWidth`), and null from
   * it means the constant 2 (`turnLimitMode` "lanes"). A slot is freed when
   * its turn dispatches, so this bounds pre-dispatch work, never running
   * turns: the one limit alone counts those.
   */
  maxConcurrent?: number | (() => number | null);
  maxAttempts?: number;
  retryDelayMs?: (attempts: number) => number;
  /** How a turn that failed for want of a model waits the outage out (`outage-retry.ts`). */
  outageRetry?: Partial<OutageRetryPolicy>;
  receiptRetentionMs?: number;
  deadLetterTimeoutMs?: number;
};

export type SessionInputDeliveryService = ReturnType<typeof createSessionInputDeliveryService>;

/** Logged once for each input a gateway drain leaves in the queue for the next process. */
export const SESSION_INPUT_HELD_FOR_RESTART_EVENT = "session-input-held-for-restart";

/** Signals that part of a compound input persisted and only its missing entry may be retried. */
export class SessionInputPersistenceRepairError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SessionInputPersistenceRepairError";
  }
}

/** Signals that an Inbox reply or answer's delivery could not be checked and it must be held. */
export class SessionInputInboxHoldError extends Error {}

/**
 * A halt newer than the row, or a stop at work on its session, was found just before the row's turn was dispatched. No
 * turn ran. The row goes back with its attempts unspent, so its last attempt is not lost to a halt, and the next claim
 * settles it as any row queued before a halt.
 */
export class SessionInputHeldByHaltError extends Error {
  /** `comesBack`: a steer's restart holds the row, so it is delivered later; a halt drops it. */
  constructor(readonly comesBack = false) {
    super("the session was halted before the turn was dispatched");
    this.name = "SessionInputHeldByHaltError";
  }
}

/**
 * A non-composer row's turn was withdrawn for a waiting operator message before `agent` RPC dispatch began, so no
 * session overrides were applied and the row returns to the queue as-is with no attempt spent.
 */
export class SessionInputWithdrawnBeforeDispatchError extends Error {
  constructor() {
    super("the turn was withdrawn before dispatch so the operator's waiting messages run first");
    this.name = "SessionInputWithdrawnBeforeDispatchError";
  }
}

function cleanRequiredString(value: unknown, label: string): string {
  if (typeof value !== "string" || !value.trim()) {
    throw new Error(`${label} is required`);
  }
  return value.trim();
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

function assertInput(input: unknown, options: { allowEmptyUserText?: boolean } = {}): asserts input is SessionInput {
  if (!isPlainObject(input)) {
    throw new Error("session input must be an object");
  }
  if (input.kind === "user") {
    if (options.allowEmptyUserText) {
      if (typeof input.text !== "string") {
        throw new Error("session input text must be a string");
      }
    } else {
      cleanRequiredString(input.text, "session input text");
    }
    if (input.sessionOverrides !== undefined && !validateSessionOverrides(input.sessionOverrides)) {
      throw new Error(
        `session input sessionOverrides are invalid: ${formatValidationErrors(validateSessionOverrides.errors)}`,
      );
    }
    if (input.attachments !== undefined) {
      if (!Array.isArray(input.attachments) || input.attachments.length > MAX_USER_ATTACHMENTS) {
        throw new Error(`session input attachments must contain at most ${MAX_USER_ATTACHMENTS} items`);
      }
      for (const [index, attachment] of input.attachments.entries()) {
        if (!isPlainObject(attachment)) {
          throw new Error(`session input attachment ${index + 1} must be an object`);
        }
        cleanRequiredString(attachment.workspaceId, `session input attachment ${index + 1} workspaceId`);
        cleanRequiredString(attachment.path, `session input attachment ${index + 1} path`);
        cleanRequiredString(attachment.fileName, `session input attachment ${index + 1} fileName`);
        cleanRequiredString(attachment.mimeType, `session input attachment ${index + 1} mimeType`);
        if (typeof attachment.size !== "number" || !Number.isSafeInteger(attachment.size) || attachment.size <= 0) {
          throw new Error(`session input attachment ${index + 1} size must be a positive integer`);
        }
        if (attachment.origin !== undefined && attachment.origin !== "voice-recorder") {
          throw new Error(`session input attachment ${index + 1} origin must be voice-recorder when present`);
        }
      }
    }
    if (input.inboundReadGrants !== undefined) {
      if (!Array.isArray(input.inboundReadGrants) || input.inboundReadGrants.length > MAX_USER_ATTACHMENTS) {
        throw new Error(`session input inboundReadGrants must contain at most ${MAX_USER_ATTACHMENTS} items`);
      }
      for (const [index, grant] of input.inboundReadGrants.entries()) {
        if (!isPlainObject(grant)) {
          throw new Error(`session input inboundReadGrant ${index + 1} must be an object`);
        }
        cleanRequiredString(grant.workspaceId, `session input inboundReadGrant ${index + 1} workspaceId`);
        const grantPath = cleanRequiredString(grant.path, `session input inboundReadGrant ${index + 1} path`);
        if (
          grantPath.includes("\0") ||
          grantPath.startsWith("/") ||
          grantPath.startsWith("~") ||
          grantPath.includes("\\") ||
          grantPath.split("/").some((segment) => segment === "..")
        ) {
          throw new Error(`session input inboundReadGrant ${index + 1} path must be a safe relative path`);
        }
      }
    }
    if (input.extraSystemPrompt !== undefined) {
      cleanRequiredString(input.extraSystemPrompt, "session input extraSystemPrompt");
    }
    if (input.inputProvenance !== undefined && !isPlainObject(input.inputProvenance)) {
      throw new Error("session input provenance must be an object");
    }
    if (input.teamChat !== undefined && !normalizeTeamChatRunContext(input.teamChat)) {
      throw new Error("session input teamChat must be a valid team-chat run context");
    }
    return;
  }
  if (input.kind !== "system") {
    throw new Error("session input kind must be user or system");
  }
  cleanRequiredString(input.text, "session input text");
  if (typeof input.type !== "string" || !(INBOUND_SYSTEM_ENTRY_TYPE_VALUES as readonly string[]).includes(input.type)) {
    throw new Error("session system input type is invalid");
  }
  if (
    input.severity !== undefined &&
    (typeof input.severity !== "string" || !(SYSTEM_SEVERITY_VALUES as readonly string[]).includes(input.severity))
  ) {
    throw new Error("session system input severity is invalid");
  }
  if (
    input.modelContextLimit !== undefined &&
    (typeof input.modelContextLimit !== "number" ||
      !Number.isSafeInteger(input.modelContextLimit) ||
      input.modelContextLimit <= 0)
  ) {
    throw new Error("session system input modelContextLimit must be a positive integer");
  }
  if (input.routing !== undefined && !isPlainObject(input.routing)) {
    throw new Error("session system input routing must be an object");
  }
  if (input.data !== undefined && !isPlainObject(input.data)) {
    throw new Error("session system input data must be an object");
  }
}

function assertStringField(value: unknown, label: string): void {
  if (value !== undefined && (typeof value !== "string" || !value.trim())) {
    throw new Error(`${label} must be a non-empty string when supplied`);
  }
}

function assertOrigin(origin: unknown): void {
  if (origin === undefined) {
    return;
  }
  if (!isPlainObject(origin)) {
    throw new Error("session input origin must be an object");
  }
  assertStringField(origin.provider, "session input origin provider");
  assertStringField(origin.accountId, "session input origin accountId");
  assertStringField(origin.to, "session input origin to");
  if (
    origin.threadId !== undefined &&
    ((typeof origin.threadId !== "string" && typeof origin.threadId !== "number") || !String(origin.threadId).trim())
  ) {
    throw new Error("session input origin threadId must be a string or number when supplied");
  }
}

function assertDelivery(delivery: unknown): void {
  if (delivery === undefined) {
    return;
  }
  if (!isPlainObject(delivery) || typeof delivery.deliver !== "boolean") {
    throw new Error("session input delivery must include a boolean deliver value");
  }
  assertStringField(delivery.channel, "session input delivery channel");
  assertStringField(delivery.accountId, "session input delivery accountId");
  assertStringField(delivery.to, "session input delivery to");
  assertStringField(delivery.groupId, "session input delivery groupId");
  assertStringField(delivery.groupChannel, "session input delivery groupChannel");
  assertStringField(delivery.groupSpace, "session input delivery groupSpace");
  if (
    delivery.threadId !== undefined &&
    ((typeof delivery.threadId !== "string" && typeof delivery.threadId !== "number") ||
      !String(delivery.threadId).trim())
  ) {
    throw new Error("session input delivery threadId must be a string or number when supplied");
  }
}

const MAX_STEER_RETRY_ATTEMPTS = 600;
const MIN_STEER_RETRY_DELAY_MS = 100;
const MAX_STEER_RETRY_DELAY_MS = 60_000;

/**
 * `steerRetry` never reaches the durable payload, so it is validated here and
 * carried in memory only. Anything malformed is a caller bug, not a delivery
 * that should silently lose its retries.
 */
function assertSteerRetry(
  value: SessionInputSteerRetry | undefined,
  steerMode: SessionInputSteerMode | undefined,
): void {
  if (value === undefined) {
    return;
  }
  if (steerMode !== "interrupt") {
    throw new Error("session input steerRetry is only available in interrupt mode");
  }
  if (!Number.isSafeInteger(value.attempts) || value.attempts < 1 || value.attempts > MAX_STEER_RETRY_ATTEMPTS) {
    throw new Error(`session input steerRetry.attempts must be an integer in 1..${MAX_STEER_RETRY_ATTEMPTS}`);
  }
  if (
    !Number.isSafeInteger(value.delayMs) ||
    value.delayMs < MIN_STEER_RETRY_DELAY_MS ||
    value.delayMs > MAX_STEER_RETRY_DELAY_MS
  ) {
    throw new Error(
      `session input steerRetry.delayMs must be an integer in ` +
        `${MIN_STEER_RETRY_DELAY_MS}..${MAX_STEER_RETRY_DELAY_MS}`,
    );
  }
}

/**
 * Which inputs may take the out-of-order steer-first path.
 *
 * System inputs have always been able to (browser hand-back, job cancel, ACP
 * terminal). Inter-session user input joined them for the 2026-09-06 ruling: a
 * teammate's reply must reach a busy receiver on its current turn, and the
 * durable queue's head rule (`claimReadyHeads` refuses a row while ANY earlier
 * row for that chat is unsettled) means a reply queued behind other deliveries
 * is not even looked at until the receiver is idle again -- the 0.3.197
 * shakedown's B2, where the reply landed as turn 4 of 4. This path claims it by
 * id, offers it as a steer, and releases the claim back into FIFO order when it
 * cannot be steered, so turn ordering is unchanged.
 *
 * `remote_peer` joined them for the same reason, one boundary further out. A
 * message from an authenticated A2A peer is a teammate's message whose sender
 * happens to run on somebody else's instance, and
 * `private-repo/1p/plans/a2a-agent-sharing/sections/02-conversations.md` states the rule for it in
 * the same words: "Every accepted conversational message, whether authored by a
 * remote human or agent, must reach the receiving chat's agent through the
 * existing durable session-input path: interrupt/steer an active run, or start
 * a turn when idle." Queuing it behind the head instead would make a peer's
 * reply wait for a turn that is answering the peer, which is the deadlock the
 * 2026-09-06 ruling removed locally.
 *
 * Eligibility is not authority and not rendering. A remote peer's steer is
 * attributed as a remote author wherever the model can see it
 * (`agents/steering.ts`, `sessions/remote-author.ts`); it can neither claim nor
 * inherit the session's owner authority, because
 * `agents/session-owner-authority.ts` answers `isOwner: false` for a declared
 * `remote_peer` provenance whatever the session's stamp says. (Until
 * 2026-09-20 this paragraph credited `senderIsExternalUser` for that, which was
 * the inversion the independent review found: `remote_peer` is not
 * `external_user`, so that condition was what let the stamp be inherited.)
 *
 * The owner's message in a chat another instance opened joined them on
 * 2026-09-22. It is the one person's input that reaches the agent through this
 * queue rather than `chat.send`, and it is queued behind the peer's row, which
 * holds the head for the whole turn it started. As an ordinary FIFO row it was
 * not looked at until that turn ended, so it never joined a running turn: the
 * operator's message on mai sat through four tool calls and ran as a turn of its
 * own 45 ms after the peer's turn finished. Only
 * `deliverA2aHostedOwnerSessionInput` writes the owner's block, so this admits
 * nobody else.
 *
 * Other operator input is deliberately NOT eligible: the browser's ordinary send
 * is `chat.send`, which steers on its own and has its own acknowledgement
 * contract (#481).
 */
function isInterruptEligibleInput(input: SessionInput): boolean {
  return (
    input.kind === "system" ||
    input.inputProvenance?.kind === "inter_session" ||
    input.inputProvenance?.kind === "remote_peer" ||
    isHostedOwnerInputProvenance(input.inputProvenance)
  );
}

/** At most this many rows share one turn: the row that starts it and the ones steered into it. */
export const TURN_BATCH_MAX_ROWS = 10;
/** At most this many characters of message text across one turn's rows, the first row's included. */
export const TURN_BATCH_MAX_CHARS = 32_000;

/**
 * A row that may share a turn with the rows around it: another session's plain message, queued to interrupt, with
 * nothing that needs a turn of its own. Anything else (the operator's composer rows, system entries, remote or hosted
 * owners' messages, attachments, session overrides, channel origins or deliveries, owner, model or pool authority
 * stamps) keeps its own turn, as before. So does a message sent on behalf of a scheduled job (`scheduledJobs` or
 * `scheduledJobMakers` in its provenance, present at all): its own turn reads them (`agents/turn-origin.ts`, which can
 * keep the turn outside when an outsider set the job), and a turn it was steered into would not.
 */
export function isTurnBatchRow(item: QueuedSessionInput): boolean {
  const payload = item.payload;
  const input = payload.input;
  return (
    item.composerItem !== true &&
    item.consumedOnClaim !== true &&
    payload.steerMode === "interrupt" &&
    input.kind === "user" &&
    input.inputProvenance?.kind === "inter_session" &&
    !Object.hasOwn(input.inputProvenance, "scheduledJobs") &&
    !Object.hasOwn(input.inputProvenance, "scheduledJobMakers") &&
    input.inputProvenance.ownerAuthorityWithheld !== true &&
    !input.attachments?.length &&
    !input.inboundReadGrants?.length &&
    !input.composerAttachments?.length &&
    input.sessionOverrides === undefined &&
    input.extraSystemPrompt === undefined &&
    input.uiResponse === undefined &&
    input.isSlashCommand !== true &&
    payload.origin === undefined &&
    payload.delivery === undefined &&
    payload.consumeOnClaim === undefined &&
    payload.runAuthority === undefined &&
    payload.ownerTurnAuthorized === undefined &&
    payload.modelOverrideAuthorized === undefined &&
    !Object.hasOwn(payload, "poolOverrideAuthorized") &&
    payload.steerProvenance === undefined
  );
}

/**
 * A batch row's origin stamp, as its own turn would read it (`agents/turn-origin.ts`). A follower joins only a turn
 * whose first row has the same origin (both none counts as the same), with no ranking: outside origins are judged
 * apart (a remote peer, a contact, a hook), and the operator's never meets an outside one, so no row runs under rules
 * its own turn would not have.
 */
function batchRowOrigin(item: QueuedSessionInput): string | undefined {
  const input = item.payload.input;
  return input.kind === "user" ? input.inputProvenance?.origin : undefined;
}

function normalizeDelivery(params: DeliverSessionInputParams): DeliverSessionInputParams {
  const sessionKey = cleanRequiredString(params.sessionKey, "sessionKey");
  const idempotencyKey = cleanRequiredString(params.idempotencyKey, "idempotencyKey");
  assertInput(params.input);
  assertOrigin(params.origin);
  assertDelivery(params.delivery);
  if (
    params.steerMode !== undefined &&
    params.steerMode !== "allow" &&
    params.steerMode !== "defer" &&
    params.steerMode !== "interrupt"
  ) {
    throw new Error("session input steerMode must be allow, defer, or interrupt");
  }
  if (params.steerMode === "interrupt" && !isInterruptEligibleInput(params.input)) {
    throw new Error(
      "session input interrupt mode is only available for system inputs and inter-session, remote-peer or hosted-owner user input",
    );
  }
  const consumeOnClaim = (params as { consumeOnClaim?: unknown }).consumeOnClaim;
  if (consumeOnClaim !== undefined && consumeOnClaim !== true) {
    throw new Error("consumeOnClaim must be true when supplied");
  }
  if (consumeOnClaim === true && params.input.kind !== "system") {
    throw new Error("consumeOnClaim is only available for system inputs");
  }
  if (consumeOnClaim === true && params.steerMode === "interrupt") {
    throw new Error("consumeOnClaim cannot be combined with session input interrupt mode");
  }
  assertSteerRetry(params.steerRetry, params.steerMode);
  const input = {
    ...params.input,
    text: params.input.text.trim(),
  } as SessionInput;
  const normalized: DeliverSessionInputParams = {
    sessionKey,
    idempotencyKey,
    input,
    ...(params.origin ? { origin: params.origin } : {}),
    ...(params.delivery ? { delivery: params.delivery } : {}),
    ...(params.steerMode ? { steerMode: params.steerMode } : {}),
    ...(consumeOnClaim === true ? { consumeOnClaim: true as const } : {}),
  };
  try {
    JSON.stringify({
      version: 1,
      input,
      ...(params.origin ? { origin: params.origin } : {}),
      ...(params.delivery ? { delivery: params.delivery } : {}),
      ...(params.steerMode ? { steerMode: params.steerMode } : {}),
      ...(consumeOnClaim === true ? { consumeOnClaim: true } : {}),
    });
  } catch (error) {
    throw new Error(
      `session input must be JSON-serializable: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    );
  }
  return normalized;
}

function isInterruptEligibleItem(item: Pick<QueuedSessionInput, "composerItem" | "itemKind" | "payload">): boolean {
  if (item.composerItem === true) {
    return item.itemKind !== "session-settings" && item.payload.input.kind === "user";
  }
  return isInterruptEligibleInput(item.payload.input);
}

/** A lock's grant, which the next in line waits behind, or a recording each try transcribes: a reference, or bytes. */
function keepsShortOutageWait(input: SessionInput): boolean {
  const user = input.kind === "user" ? input : undefined;
  const sent = (user?.composerAttachments ?? []) as Array<{ mimeType?: unknown; content?: unknown } | null>;
  const files = [...(user?.attachments ?? []), ...sent.filter((file) => typeof file?.content === "string")];
  return lockGrantClaimId(input) !== undefined || files.some((file) => /^\s*audio\//i.test(String(file?.mimeType)));
}

function validateStoredPayload(
  payload: unknown,
  options: { composerItem?: boolean; itemKind?: ComposerQueueItemKind; hasComposerAttachments?: boolean } = {},
): payload is StoredSessionInputPayload {
  if (!isPlainObject(payload) || payload.version !== 1) {
    return false;
  }
  const allowEmptyUserText =
    options.composerItem === true &&
    (options.itemKind === "session-settings" ||
      options.hasComposerAttachments === true ||
      (isPlainObject(payload.input) &&
        payload.input.kind === "user" &&
        ((Array.isArray(payload.input.attachments) && payload.input.attachments.length > 0) ||
          (Array.isArray(payload.input.composerAttachments) && payload.input.composerAttachments.length > 0))));
  try {
    assertInput(payload.input, { allowEmptyUserText });
    assertOrigin(payload.origin);
    assertDelivery(payload.delivery);
  } catch {
    return false;
  }
  const interruptEligible =
    options.composerItem === true
      ? options.itemKind !== "session-settings" && payload.input.kind === "user"
      : isInterruptEligibleInput(payload.input);
  return (
    (payload.runDispatchId === undefined ||
      (typeof payload.runDispatchId === "string" && payload.runDispatchId.trim().length > 0)) &&
    (payload.steerMode === undefined ||
      payload.steerMode === "allow" ||
      payload.steerMode === "defer" ||
      payload.steerMode === "interrupt") &&
    (payload.consumeOnClaim === undefined || payload.consumeOnClaim === true) &&
    (payload.steerMode !== "interrupt" || (interruptEligible && payload.consumeOnClaim === undefined)) &&
    (payload.runAuthority === undefined || hasTrustedOwnerRunAuthority(payload)) &&
    (payload.modelOverrideAuthorized === undefined || hasTrustedModelOverrideAuthorization(payload)) &&
    (payload.poolOverrideAuthorized === undefined ||
      (options.composerItem === true && hasTrustedPoolOverrideAuthorization(payload))) &&
    (payload.ownerTurnAuthorized === undefined || hasTrustedOwnerTurnAuthorization(payload)) &&
    (payload.steerProvenance === undefined || (options.composerItem === true && hasTrustedSteerProvenance(payload))) &&
    (payload.operatorConnection === undefined ||
      isOperatorQueuedMessage({ composerItem: options.composerItem, payload })) &&
    (payload.primaryOperatorQueued === undefined ||
      isPrimaryOperatorQueuedMessage({ composerItem: options.composerItem, payload })) &&
    (payload.cardPressAccepted === undefined ||
      (options.composerItem === true && acceptedCardPressUiId(payload) !== undefined))
  );
}

function errorText(error: unknown): string {
  const text = error instanceof Error ? error.message : String(error);
  return text.replaceAll(/\s+/g, " ").trim().slice(0, 1_000) || "unknown delivery error";
}

function defaultRetryDelayMs(attempts: number): number {
  if (attempts <= 1) {
    return 1_000;
  }
  if (attempts === 2) {
    return 5_000;
  }
  return 30_000;
}

/** Resolves true when the delay elapsed, false when the worker was aborted. */
function sleepUnlessAborted(delayMs: number, signal: AbortSignal): Promise<boolean> {
  if (signal.aborted) {
    return Promise.resolve(false);
  }
  if (delayMs <= 0) {
    return Promise.resolve(true);
  }
  return new Promise<boolean>((resolve) => {
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve(true);
    }, delayMs);
    timer.unref?.();
    const onAbort = () => {
      clearTimeout(timer);
      resolve(false);
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * Runs detached queue wakes and drains outside both the caller's gateway request scope (#924) and turn-use scope
 * (T-1208), so a sender's AsyncLocalStorage never bleeds into a woken session's run. Clearing `turnUseScope` leaves
 * unscoped key calls as `UNKNOWN_TURN_USE_CONTEXT` (outside), while each woken run enters its own durable turn.
 */
function withoutCallerScopes<T>(run: () => T): T {
  return withoutPluginRuntimeGatewayRequestScope(() => withoutTurnUseScope(run));
}

export function createSessionInputDeliveryService(deps: SessionInputDeliveryDeps) {
  const owner = randomUUID();
  const now = deps.now ?? Date.now;
  const leaseMs = Math.max(1_000, deps.leaseMs ?? DEFAULT_LEASE_MS);
  const pollMs = Math.max(50, deps.pollMs ?? DEFAULT_POLL_MS);
  const maxConcurrent = (): number => {
    const configured = typeof deps.maxConcurrent === "function" ? deps.maxConcurrent() : deps.maxConcurrent;
    return Math.max(1, Math.floor(configured ?? DEFAULT_MAX_CONCURRENT));
  };
  const maxAttempts = Math.max(1, deps.maxAttempts ?? DEFAULT_MAX_ATTEMPTS);
  const retryDelayMs = deps.retryDelayMs ?? defaultRetryDelayMs;
  const outagePolicy: OutageRetryPolicy = { ...DEFAULT_OUTAGE_RETRY_POLICY, ...deps.outageRetry };
  // A claimed row never carries more attempts than the larger of the two budgets: one past it is dead-lettered.
  const claimAttemptLimit = Math.max(maxAttempts, outagePolicy.maxAttempts);
  /**
   * Each chat's head row that is waiting out a model outage, by its delivery id (in process only: after a restart the
   * row keeps its stored retry time, and is found again at its next failure). A new row behind it pulls its retry
   * forward, at most once per `pullForwardDebounceMs`, so a message sent after the models came back never waits on
   * the head's backoff (T-1206).
   */
  const outageWaiting = new Map<string, string>();
  const lastPullForward = new Map<string, number>();
  /**
   * One line per step of a delivery, at info, naming the delivery and the worker (A-1125-51, 25 Nov 2026): one
   * `manager_respond` row was both dispatched as a turn and armed into it, and with these steps at debug the log could
   * not say which worker made the second attempt. Lower them again once that race is proved and fixed.
   */
  const trace = (step: string, item: QueuedSessionInput, worker: "fifo" | "interrupt", detail = ""): void => {
    const tail = detail ? ` ${detail}` : "";
    deps.logger.info?.(
      `evt=session-input-${step} deliveryId=${item.deliveryId} sessionKey=${item.sessionKey} worker=${worker}${tail}`,
    );
  };
  const receiptRetentionMs = Math.max(24 * 60 * 60_000, deps.receiptRetentionMs ?? DEFAULT_RECEIPT_RETENTION_MS);
  const deadLetterTimeoutMs = Math.max(100, deps.deadLetterTimeoutMs ?? DEFAULT_DEAD_LETTER_TIMEOUT_MS);
  const isGatewayDraining = deps.isGatewayDraining ?? (() => false);

  let started = false;
  let unregisterDepthProvider: (() => void) | undefined;
  let stopped = false;
  let draining = false;
  let pollTimer: NodeJS.Timeout | undefined;
  /** Takes the receipt prune off the maintenance scheduler; set from start() to stop(). */
  let unregisterReceiptPrune: (() => void) | undefined;
  let kickHandle: NodeJS.Immediate | undefined;
  const inFlight = new Map<string, Promise<void>>();
  const inFlightInterrupts = new Map<string, Promise<void>>();
  const inFlightReconciles = new Map<string, Promise<void>>();
  const streamWaiting = new Map<
    string,
    {
      deliveryId: string;
      composerItem: boolean;
      controller: AbortController;
      task: Promise<void>;
      /** Set while the row waits for its computer to connect rather than for a stream slot. */
      computerChat?: WaitingComputerChat;
    }
  >();
  /** Stream-wait tasks still finishing cleanup after abort/stop so `waitForIdle` awaits them too. */
  const settlingStreamWaits = new Set<Promise<void>>();
  /** Stream-gate failures keyed by `deliveryId` so one row's failure never attaches to a different row. */
  const streamWaitFailure = new Map<string, { error: Error; terminal: boolean }>();
  /** Handoff reservations granted by `streamGate` waiting for their row's `runTurn`, released if no turn runs. */
  const streamGrantedReleases = new Map<string, { deliveryId: string; release: () => void }>();
  // In-process only, by design: a restart loses the budget and the item falls
  // back to the queued turn exactly as it did before old tracker #627.
  const steerRetries = new Map<string, SessionInputSteerRetry>();
  const heartbeatTimers = new Map<string, NodeJS.Timeout>();
  const deliveryControllers = new Map<string, AbortController>();
  const dispatchedDeliveries = new Set<string>();
  const armedDeliveries = new Map<string, QueuedSessionInput>();
  const inFlightSessions = new Set<string>();
  const liveComposerStates = new Map<string, ComposerQueueLiveState>();
  /** Composer rows running as their own turn whose message is not in the transcript yet, by client message id. */
  const composerTurnsAwaitingEntry = new Map<string, QueuedSessionInput>();
  let unsubscribeUserMessages: (() => void) | undefined;
  /** Running command-line turns already asked to stop for the operator, by session -> runId. */
  const stoppingCliTurns = new Map<string, string>();
  /** Current wait reason while a chat waits on a command-line backend (`other_chat` or `after_reply`). */
  const sessionCliWaitReasons = new Map<string, ComposerQueueWaitReason>();
  /** Chats with command-line turn state being watched for state-change wakeups. */
  const cliWatchedSessions = new Set<string>();
  /**
   * Composer turns currently executing `runTurn`, paired with the composer rows that were already queued before the turn
   * began. Pre-existing burst rows wait behind the running turn rather than stopping it; a message written after the
   * turn began stops a resumable CLI turn.
   */
  const inFlightComposerTurns = new Map<string, { deliveryId: string; preExistingWaitingIds: ReadonlySet<string> }>();
  let unsubscribeCliTurnState: (() => void) | undefined;

  const listWaitingComposerRows = (
    sessionKey: string,
    includeDeliveryIds?: ReadonlySet<string>,
  ): QueuedSessionInput[] => {
    const runningComposerId = inFlightComposerTurns.get(sessionKey)?.deliveryId;
    return deps.store
      .listComposerItems(sessionKey)
      .filter(
        (row) =>
          !isHeldAlone(row) &&
          !isConsumedComposerRow(row) &&
          (!inFlight.has(row.deliveryId) ||
            includeDeliveryIds?.has(row.deliveryId) === true ||
            (deliveryControllers.get(row.deliveryId)?.signal.aborted === true &&
              !dispatchedDeliveries.has(row.deliveryId))) &&
          row.deliveryId !== runningComposerId,
      );
  };

  const hasDeliveringComposerTurn = (sessionKey: string): boolean => {
    const id = inFlightComposerTurns.get(sessionKey)?.deliveryId;
    return id !== undefined && liveComposerStates.get(id)?.state === "delivering";
  };

  const currentCliWaitReason = (sessionKey: string): ComposerQueueWaitReason | undefined => {
    const stored = sessionCliWaitReasons.get(sessionKey);
    if (stored) {
      return stored;
    }
    const cliState = deps.inspectCliTurn?.(sessionKey);
    if (!cliState || cliState.kind === "none") {
      return undefined;
    }
    const paused = deps.store.getComposerQueueState(sessionKey).paused;
    const hasWaitingMessage =
      !paused && listWaitingComposerRows(sessionKey).some((row) => row.itemKind !== "session-settings");
    if (cliState.kind === "waiting_behind_other_chat") {
      return cliState.ownRunQueued || hasWaitingMessage || hasDeliveringComposerTurn(sessionKey)
        ? "other_chat"
        : undefined;
    }
    if (cliState.kind === "running_unresumable" && hasWaitingMessage) {
      return "after_reply";
    }
    return undefined;
  };

  const readComposerSnapshot = (sessionKey: string): QueueSnapshot =>
    deps.store.readComposerSnapshot(sessionKey, liveComposerStates, currentCliWaitReason(sessionKey));

  const publishComposerSnapshot = (sessionKey: string): QueueSnapshot => {
    const snapshot = readComposerSnapshot(sessionKey);
    (deps.onComposerQueueSnapshot ?? emitComposerQueueChanged)(snapshot);
    return snapshot;
  };

  const updateCliWaitReason = (
    sessionKey: string,
    nextReason: ComposerQueueWaitReason | undefined,
    options: { publish?: boolean } = {},
  ): boolean => {
    const prev = sessionCliWaitReasons.get(sessionKey);
    if (prev === nextReason) {
      return false;
    }
    if (nextReason) {
      sessionCliWaitReasons.set(sessionKey, nextReason);
    } else {
      sessionCliWaitReasons.delete(sessionKey);
    }
    if (options.publish !== false) {
      deps.store.bumpComposerRevision(sessionKey, now());
      publishComposerSnapshot(sessionKey);
    }
    return true;
  };

  const setLiveComposerState = (
    item: Pick<QueuedSessionInput, "deliveryId" | "sessionKey" | "composerItem">,
    live: ComposerQueueLiveState | undefined,
    options: { bumpRevision?: boolean; publish?: boolean } = {},
  ): void => {
    if (!item.composerItem) {
      return;
    }
    const prev = liveComposerStates.get(item.deliveryId);
    const unchanged =
      prev?.state === live?.state &&
      prev?.processingKind === live?.processingKind &&
      prev?.agentRead === live?.agentRead &&
      prev?.ownTurn === live?.ownTurn &&
      prev?.ownTurnStarted === live?.ownTurnStarted;
    if (live) {
      liveComposerStates.set(item.deliveryId, live);
    } else {
      liveComposerStates.delete(item.deliveryId);
    }
    if (unchanged) {
      return;
    }
    if (options.bumpRevision !== false) {
      deps.store.bumpComposerRevision(item.sessionKey, now());
    }
    if (options.publish !== false) {
      publishComposerSnapshot(item.sessionKey);
    }
  };

  /**
   * The message of a composer row running as its own turn was written to the transcript: the row has done its job,
   * so it leaves the queue now rather than when the turn ends. Matched on the row's own client message id (and its
   * session, when the write names one), never on a turn starting. The durable row keeps its lease, receipt and
   * retry path until the turn ends; only the listing changes.
   */
  const retireComposerRowOnEntry = (message: PersistedUserMessage): void => {
    const item = composerTurnsAwaitingEntry.get(message.clientMessageId);
    if (!item || (message.sessionKey !== undefined && message.sessionKey !== item.sessionKey)) {
      return;
    }
    composerTurnsAwaitingEntry.delete(message.clientMessageId);
    // The write broadcasts its `session.message` synchronously: retire after it, so the message shows in the thread
    // before its row leaves the queue.
    queueMicrotask(() => {
      if (stopped || liveComposerStates.get(item.deliveryId)?.state !== "delivering") {
        return;
      }
      setLiveComposerState(item, { state: "entered", agentRead: true });
      offerWaitingComposerRows(item.sessionKey);
    });
  };

  /** Whether the operator's message waits for an earlier one. A row whose message is in the chat holds nothing back. */
  const waitsBehindComposerRow = (sessionKey: string, deliveryId: string): boolean => {
    const inChat = [...liveComposerStates].filter(([, live]) => live.state === "entered").map(([id]) => id);
    return deps.store.hasEarlierComposerSteerBlocker(sessionKey, deliveryId, inChat);
  };

  /**
   * A composer row that failed stays in the queue with its reason. A message holds only itself. A settings change, a
   * command or a message with picks holds the queue: what comes after it would run on the choice it replaces, perhaps
   * on another account. The caller has saved the reason and released the claim.
   */
  const holdFailedComposerRow = (item: QueuedSessionInput): void => {
    const stored = deps.store.get(item.deliveryId);
    if (stored && isHeldAlone(stored)) {
      deps.store.bumpComposerRevision(item.sessionKey, now());
    } else {
      deps.store.setComposerQueuePaused({
        sessionKey: item.sessionKey,
        paused: true,
        pauseReason: "error",
        now: now(),
      });
    }
    publishComposerSnapshot(item.sessionKey);
    kick();
  };

  const itemNeedsAudioPreprocessing = (item: QueuedSessionInput): boolean =>
    item.composerItem === true &&
    item.itemKind !== "session-settings" &&
    item.payload.input.kind === "user" &&
    Boolean(deps.preprocessComposerAudio) &&
    Boolean(item.payload.input.attachments?.some((att) => att.mimeType.startsWith("audio/")));

  const runComposerAudioPreprocessing = async (
    item: QueuedSessionInput,
    signal: AbortSignal,
  ): Promise<{ ok: true; item: QueuedSessionInput } | { ok: false; aborted: boolean }> => {
    if (!itemNeedsAudioPreprocessing(item) || !deps.preprocessComposerAudio) {
      return { ok: true, item };
    }
    setLiveComposerState(item, { state: "preprocessing", processingKind: "audio" });
    try {
      const preprocessed = await deps.preprocessComposerAudio(item, signal);
      if (stopped || signal.aborted) {
        liveComposerStates.delete(item.deliveryId);
        return { ok: false, aborted: true };
      }
      if (!preprocessed || item.payload.input.kind !== "user") {
        return { ok: true, item };
      }
      const remainingWorkspaceAttachments = (item.payload.input.attachments ?? []).filter(
        (att) => !att.mimeType.startsWith("audio/"),
      );
      const nextInput = {
        ...item.payload.input,
        text: preprocessed.text,
        ...(preprocessed.displayText !== undefined ? { displayText: preprocessed.displayText } : {}),
        ...(remainingWorkspaceAttachments.length > 0
          ? { attachments: remainingWorkspaceAttachments }
          : { attachments: undefined }),
        ...(preprocessed.attachments !== undefined ? { composerAttachments: preprocessed.attachments } : {}),
      };
      const nextPayload: StoredSessionInputPayload = {
        ...item.payload,
        input: nextInput,
      };
      const nextDisplayText = preprocessed.displayText ?? preprocessed.text;
      deps.store.updateComposerItemFields({
        deliveryId: item.deliveryId,
        sessionKey: item.sessionKey,
        owner,
        deliveryIssue: null,
        payload: nextPayload,
        displayText: nextDisplayText,
        ...(preprocessed.attachments !== undefined ? { attachments: preprocessed.attachments } : {}),
        bumpRevision: true,
        now: now(),
      });
      const updatedItem: QueuedSessionInput = {
        ...item,
        payload: nextPayload,
        displayText: nextDisplayText,
        ...(preprocessed.attachments !== undefined ? { attachmentsJson: preprocessed.attachments } : {}),
      };
      publishComposerSnapshot(item.sessionKey);
      return { ok: true, item: updatedItem };
    } catch (error) {
      liveComposerStates.delete(item.deliveryId);
      if (stopped || signal.aborted) {
        return { ok: false, aborted: true };
      }
      const message = errorText(error);
      deps.store.updateComposerItemFields({
        deliveryId: item.deliveryId,
        sessionKey: item.sessionKey,
        owner,
        deliveryIssue: message,
        attachmentAtFault: isAttachmentAtFault(error),
        bumpRevision: false,
        now: now(),
      });
      deps.store.releaseClaim({ deliveryId: item.deliveryId, owner, now: now() });
      holdFailedComposerRow(item);
      return { ok: false, aborted: false };
    }
  };
  // The global concurrency slots, held only from claim until the turn is
  // DISPATCHED -- not for the whole run. This is the fix for old tracker #595:
  // one entry used to occupy a slot for its entire run, so two 15-minute turns
  // held both of the runtime's two slots for 15 minutes and every other
  // session's queued delivery starved (a lint verdict waited 13m23s with
  // nothing logged). Splitting the slot's lifetime from the run's lets a long
  // run continue off the critical path while new sessions dispatch. `inFlight`
  // still holds the whole task promise (shutdown awaits it) and
  // `inFlightSessions` still holds the session until run-end (ordering); only
  // the capacity accounting is freed early.
  const capacityHeld = new Set<string>();

  const deliver = (
    params: DeliverSessionInputParams,
    authorization: {
      runAuthority?: SessionInputRunAuthority;
      modelOverrideAuthorized?: true;
      ownerTurnAuthorized?: true;
    } = {},
  ): DeliverSessionInputResult => {
    const { runAuthority, modelOverrideAuthorized, ownerTurnAuthorized } = authorization;
    if (runAuthority && params.input.kind !== "system") {
      throw new Error("session input run authority is only available for system inputs");
    }
    if (modelOverrideAuthorized && !requestsSessionModelOverride(params.input)) {
      throw new Error("session input model override authorization requires a user input with a model override");
    }
    const normalized = normalizeDelivery(
      runAuthority || modelOverrideAuthorized
        ? {
            ...params,
            // Stored authorization cannot be added to an already-running
            // turn. Give this input its own queued turn so the stamp applies.
            steerMode: "defer",
          }
        : params,
    );
    // Not forced to `defer` as the two stamps above are: the owner's message
    // keeps its door's `interrupt` and may join a running turn, and joins it
    // WITHOUT the authority, which applies only to a turn this row starts.
    const result = deps.store.enqueue(normalized, {
      now: now(),
      ...(runAuthority ? { runAuthority } : {}),
      ...(modelOverrideAuthorized ? { modelOverrideAuthorized: true } : {}),
      ...(ownerTurnAuthorized ? { ownerTurnAuthorized: true } : {}),
    });
    if (result.status === "queued" || result.status === "duplicate") {
      if (normalized.steerMode === "interrupt") {
        // A repeat delivery of the same identity refreshes the budget rather
        // than stacking a second worker: `kickInterrupt` is a no-op while this
        // delivery is already in flight, and the running loop reads the map.
        if (params.steerRetry) {
          steerRetries.set(result.deliveryId, params.steerRetry);
        } else {
          steerRetries.delete(result.deliveryId);
        }
        kickInterrupt(result.deliveryId, normalized.sessionKey);
      }
      kick();
    }
    if (result.status === "queued") {
      queueEnqueued(SESSION_INPUT_QUEUE_SERIES);
      pullOutageHeadForward(normalized.sessionKey, result.deliveryId);
    }
    if (result.status === "queued" && isGatewayDraining()) {
      // Accepted, and not claimed until the next process starts the queue.
      deps.logger.info?.(
        `evt=${SESSION_INPUT_HELD_FOR_RESTART_EVENT} deliveryId=${result.deliveryId} ` +
          `sessionKey=${normalized.sessionKey} reason=arrived-during-drain`,
      );
    }
    return result;
  };

  /**
   * A new row arrived behind a head that is waiting out an outage: the head tries again now instead of at its backoff,
   * and the new row runs right after it if the models are back. Nothing jumps the head; the early try counts against
   * its window and cap like any other, and a burst of arrivals buys one early try per debounce.
   */
  const pullOutageHeadForward = (sessionKey: string, arrivedId: string): void => {
    const headId = outageWaiting.get(sessionKey);
    if (!headId || headId === arrivedId || stopped) {
      return;
    }
    const at = now();
    const last = lastPullForward.get(sessionKey);
    if (last !== undefined && at - last < outagePolicy.pullForwardDebounceMs) {
      return;
    }
    lastPullForward.set(sessionKey, at);
    const pulled = deps.store.pullForward({ deliveryId: headId, now: at });
    deps.logger.info?.(
      `evt=session-input-outage-pull-forward deliveryId=${headId} sessionKey=${sessionKey} arrived=${arrivedId} pulled=${pulled}`,
    );
  };

  const forgetOutageWait = (item: QueuedSessionInput): void => {
    if (outageWaiting.get(item.sessionKey) === item.deliveryId) {
      outageWaiting.delete(item.sessionKey);
      lastPullForward.delete(item.sessionKey);
    }
  };

  const finish = (item: QueuedSessionInput, outcome: "processed" | "dropped"): void => {
    forgetOutageWait(item);
    if (item.consumedOnClaim) {
      return;
    }
    if (stopped) {
      return;
    }
    const finished = deps.store.finish({
      deliveryId: item.deliveryId,
      owner,
      sessionKey: item.sessionKey,
      idempotencyKey: item.idempotencyKey,
      outcome,
      now: now(),
    });
    if (!finished) {
      deps.logger.debug?.(`session input finish lost its lease: deliveryId=${item.deliveryId} outcome=${outcome}`);
      return;
    }
    if (!item.composerItem && deps.onInboxRowSettled) {
      const target = inboxHoldTargetOf(item.payload.input);
      if (target) {
        void Promise.resolve(
          deps.onInboxRowSettled(item, {
            requestId: target.requestId,
            sessionKey: item.sessionKey,
            kind: target.kind,
            outcome,
          }),
        ).catch((error) => {
          deps.logger.warn(
            `session input inbox settled hook failed: deliveryId=${item.deliveryId} ${errorText(error)}`,
          );
        });
      }
    }
  };

  /**
   * Hold a terminally failed Inbox reply or answer in `session_input_queue`
   * (`composer_item = 0`, `delivery_issue` set, claim released) so words and
   * files are never lost and nothing behind it in the chat is blocked.
   */
  const holdFailedInboxRow = async (
    item: QueuedSessionInput,
    failure: string,
    attachmentAtFault: boolean,
  ): Promise<boolean> => {
    const target = inboxHoldTargetOf(item.payload.input);
    if (!target || item.composerItem) {
      return false;
    }
    try {
      if (await deps.hasPersisted(item)) {
        finish(item, "processed");
        return true;
      }
    } catch (error) {
      if (error instanceof SessionInputInboxHoldError) {
        failure = error.message;
        attachmentAtFault = false;
      }
      // Best-effort pre-hold persistence check; fall through to hold rather than silently dropping.
    }
    forgetOutageWait(item);
    const held = deps.store.holdInboxItem({
      deliveryId: item.deliveryId,
      owner,
      deliveryIssue: failure,
      attachmentAtFault,
      now: now(),
    });
    if (!held) {
      return false;
    }
    dispatchedDeliveries.delete(item.deliveryId);
    deps.logger.warn(
      `evt=session-input-inbox-held deliveryId=${item.deliveryId} sessionKey=${item.sessionKey} ` +
        `requestId=${target.requestId} kind=${target.kind} attachmentAtFault=${attachmentAtFault} error=${failure}`,
    );
    if (deps.onInboxRowHeld) {
      try {
        await deps.onInboxRowHeld(item, {
          requestId: target.requestId,
          sessionKey: item.sessionKey,
          kind: target.kind,
          deliveryIssue: failure,
          attachmentAtFault,
        });
      } catch (hookError) {
        deps.logger.warn(`session input inbox held hook failed: deliveryId=${item.deliveryId} ${errorText(hookError)}`);
      }
    }
    kick();
    return true;
  };

  const holdIfUncertainInbox = async (item: QueuedSessionInput, error: unknown): Promise<boolean> => {
    if (!(error instanceof SessionInputInboxHoldError)) {
      return false;
    }
    await holdFailedInboxRow(item, error.message, false);
    return true;
  };

  const deadLetter = async (
    item: QueuedSessionInput,
    attempts: number,
    opts?: { stoppedPartway?: AgentRunWorkKind; senderAlreadyTold?: boolean },
  ): Promise<void> => {
    const noticeOpts = opts?.stoppedPartway ? { stoppedPartway: opts.stoppedPartway } : undefined;
    if (!opts?.stoppedPartway && !item.deliveryIssue) {
      try {
        const onGivenUp = deps.onGivenUp;
        if (onGivenUp) {
          await withTimeout(() => onGivenUp(item), { timeoutMs: deadLetterTimeoutMs, label: "given-up item" });
        }
      } catch (error) {
        deps.logger.warn(
          `session input given-up step failed: deliveryId=${item.deliveryId} sessionKey=${item.sessionKey} ${errorText(error)}`,
        );
      }
    }
    const keepUser = !opts?.stoppedPartway && !item.composerItem && item.payload.input.kind === "user";
    const finalDrop = keepUser && now() - item.createdAt >= 3 * 24 * 60 * 60_000;
    const failOpts = noticeOpts ?? (finalDrop ? { finalDrop: true } : undefined);
    let parked = false;
    try {
      // Stop waiting only: the notice writer takes no signal, so it may still land late.
      await withTimeout(
        () =>
          failOpts ? deps.appendFailureNotice(item, attempts, failOpts) : deps.appendFailureNotice(item, attempts),
        {
          timeoutMs: deadLetterTimeoutMs,
          label: "failure notice",
        },
      );
    } catch (error) {
      deps.logger.warn(
        `session input failure notice could not be appended: deliveryId=${item.deliveryId} ${errorText(error)}`,
      );
      if (keepUser && !finalDrop && !(error instanceof SessionInputFailureNoticePermanentError)) {
        const deliveryIssue = item.lastError?.trim() || errorText(error);
        const hold = { deliveryId: item.deliveryId, owner, deliveryIssue, retryAt: now() + 5 * 60_000, now: now() };
        parked = Boolean(deps.store.holdInboxItem?.(hold));
      } else if (finalDrop) {
        deps.logger.warn(`session input give-up expired after 3d: ${item.deliveryId} ${item.sessionKey}`);
      }
    }
    if (!opts?.senderAlreadyTold && !item.deliveryIssue) {
      try {
        const notifySender = deps.notifySender;
        if (notifySender) {
          await withTimeout(
            () => (noticeOpts ? notifySender(item, attempts, noticeOpts) : notifySender(item, attempts)),
            {
              timeoutMs: deadLetterTimeoutMs,
              label: "sender notice",
            },
          );
        }
      } catch (error) {
        deps.logger.warn(
          `session input sender notice could not be queued: deliveryId=${item.deliveryId} ${errorText(error)}`,
        );
      }
    }
    if (parked) {
      return;
    }
    // A broken notice writer must never wedge this queue. The compact receipt
    // keeps callback retries idempotent while the raw payload is removed.
    finish(item, "dropped");
    if (item.composerItem) {
      publishComposerSnapshot(item.sessionKey);
    }
  };

  /** Drops an answer its card refused, without pausing the queue: what waits behind it goes on. */
  const dropRefusedCardPress = async (
    item: QueuedSessionInput,
    refusal: SessionInputCardPressRefusedError,
  ): Promise<void> => {
    liveComposerStates.delete(item.deliveryId);
    finish(item, "dropped");
    publishComposerSnapshot(item.sessionKey);
    const tell = deps.tellCardPressRefused;
    if (!tell) {
      return;
    }
    try {
      await withTimeout(() => tell(item, refusal.undelivered), {
        timeoutMs: deadLetterTimeoutMs,
        label: "card answer notice",
      });
    } catch (error) {
      deps.logger.warn(
        `card answer notice could not be appended: deliveryId=${item.deliveryId} sessionKey=${item.sessionKey} ${errorText(error)}`,
      );
    }
  };

  /**
   * A consume-on-claim input is at most once: its receipt is written when it
   * is claimed, so a failed turn is normally gone. Two pre-turn failures never
   * reach the transcript and are safe to try once more, under a marked key,
   * delayed (the copy is never re-queued again):
   * - a session write lock timeout (#816),
   * - Sidekick's per-connection stream cap (`SIDEKICK_STREAM_LIMIT`,
   *   T-e55a19c7a89a), only when `hasPersisted` confirmed nothing reached the
   *   transcript.
   */
  const requeueConsumeOnClaimOnce = (
    item: QueuedSessionInput,
    error: unknown,
    opts?: { confirmedUnpersisted?: boolean },
  ): boolean => {
    if (isSessionInputOnceRetryKey(item.idempotencyKey)) {
      return false;
    }
    let retryKey: string;
    let delayMs: number;
    let why: string;
    if (isSessionWriteLockTimeoutError(error)) {
      retryKey = sessionInputLockRetryKey(item.idempotencyKey);
      delayMs = LOCK_RETRY_DELAY_MS;
      why = "could not take a session lock";
    } else if (opts?.confirmedUnpersisted === true && isSidekickStreamLimitError(error)) {
      retryKey = sessionInputStreamLimitRetryKey(item.idempotencyKey);
      delayMs = STREAM_LIMIT_RETRY_DELAY_MS;
      why = "hit Sidekick's process stream cap before starting";
    } else {
      return false;
    }
    try {
      const payload = item.payload;
      const runAuthority = payload.runAuthority === "owner" ? payload.runAuthority : undefined;
      const result = deps.store.enqueue(
        normalizeDelivery({
          sessionKey: item.sessionKey,
          idempotencyKey: retryKey,
          input: payload.input,
          consumeOnClaim: true,
          ...(payload.origin ? { origin: payload.origin } : {}),
          ...(payload.delivery ? { delivery: payload.delivery } : {}),
          ...(payload.steerMode ? { steerMode: payload.steerMode } : {}),
        }),
        {
          now: now(),
          availableAt: now() + delayMs,
          ...(runAuthority ? { runAuthority } : {}),
        },
      );
      deps.logger.warn(
        `consume-on-claim session input ${why}; re-queued once as ${retryKey} ` +
          `(${result.status}, in ${delayMs / 1000} s): deliveryId=${item.deliveryId} ` +
          `sessionKey=${item.sessionKey} ${errorText(error)}`,
      );
      return true;
    } catch (requeueError) {
      deps.logger.warn(
        `consume-on-claim session input retry could not be queued: deliveryId=${item.deliveryId} ${errorText(requeueError)}`,
      );
      return false;
    }
  };

  const fail = async (
    item: QueuedSessionInput,
    error: unknown,
    opts?: { confirmedUnpersisted?: boolean; forceTerminal?: boolean; forceDeadLetter?: boolean },
  ): Promise<void> => {
    if (stopped) {
      return;
    }
    if (item.consumedOnClaim) {
      if (!opts?.forceTerminal && requeueConsumeOnClaimOnce(item, error, opts)) {
        return;
      }
      deps.logger.warn(
        `consume-on-claim session input failed and will not be retried: deliveryId=${item.deliveryId} sessionKey=${item.sessionKey} ${errorText(error)}`,
      );
      if (opts?.forceTerminal) {
        try {
          await withTimeout(
            () =>
              deps.appendFailureNotice(
                { ...item, attempts: item.attempts + 1, lastError: errorText(error) },
                item.attempts + 1,
              ),
            { timeoutMs: deadLetterTimeoutMs, label: "failure notice" },
          );
        } catch (noticeError) {
          deps.logger.warn(
            `consume-on-claim failure notice could not be appended: deliveryId=${item.deliveryId} ${errorText(noticeError)}`,
          );
        }
      }
      return;
    }
    const nextAttempts = item.attempts + 1;
    const failedAt = now();
    // Known-reset account cooldown wait: hold an unpersisted input until the
    // reset rather than spending the outage's retries or dead-lettering
    // it. A composer item from the owner that bypassed a cooldown park onto the
    // same still-cooled account fails once visibly (pausing the composer queue
    // with the error) instead of silently parking or looping. Non-composer
    // owner-marked rows (hosted-chat owner messages, owner-authority callbacks)
    // keep the normal cooldown wait and are never dropped here.
    const cooldownResetAt = readCooldownWaitResetAtFromError(error, failedAt);
    const composerCooldownFailure =
      item.composerItem === true &&
      isOperatorCooldownBypassItem(item) &&
      (cooldownResetAt !== undefined ||
        (error instanceof SessionInputTurnFailedError &&
          error.failoverReason === "rate_limit" &&
          deps.store.hasCooldownWait(item.sessionKey, failedAt)));
    if (composerCooldownFailure) {
      const failure = errorText(error);
      const recordedAttempts = deps.store.recordFailure({
        deliveryId: item.deliveryId,
        owner,
        now: failedAt,
        retryAt: failedAt,
        cooldownUntil: null,
        error: failure,
        terminal: true,
      });
      if (recordedAttempts === null) {
        return;
      }
      try {
        await withTimeout(
          () =>
            deps.appendFailureNotice({ ...item, attempts: recordedAttempts, lastError: failure }, recordedAttempts, {
              heldComposer: true,
            }),
          { timeoutMs: deadLetterTimeoutMs, label: "failure notice" },
        );
      } catch (noticeError) {
        deps.logger.warn(
          `session input failure notice could not be appended: deliveryId=${item.deliveryId} ${errorText(noticeError)}`,
        );
      }
      liveComposerStates.delete(item.deliveryId);
      deps.store.updateComposerItemFields({
        deliveryId: item.deliveryId,
        sessionKey: item.sessionKey,
        owner,
        deliveryIssue: failure,
        attachmentAtFault: isAttachmentAtFault(error),
        bumpRevision: false,
        now: now(),
      });
      deps.store.releaseClaim({ deliveryId: item.deliveryId, owner, now: now() });
      holdFailedComposerRow(item);
      return;
    }
    if (cooldownResetAt !== undefined && nextAttempts < SHORT_OUTAGE_WAIT.maxAttempts) {
      const retryAt = cooldownResetAt + 1_000;
      const failure = errorText(error);
      const recordedAttempts = deps.store.recordFailure({
        deliveryId: item.deliveryId,
        owner,
        now: failedAt,
        retryAt,
        cooldownUntil: retryAt,
        error: failure,
        terminal: false,
      });
      if (recordedAttempts !== null) {
        if (item.composerItem) {
          liveComposerStates.delete(item.deliveryId);
          publishComposerSnapshot(item.sessionKey);
        }
        deps.logger.info?.(
          `evt=session-input-cooldown-wait deliveryId=${item.deliveryId} sessionKey=${item.sessionKey} ` +
            `attempts=${recordedAttempts} retryAt=${new Date(retryAt).toISOString()}`,
        );
        if (!item.composerItem && deps.onInboxRowWaiting) {
          const target = inboxHoldTargetOf(item.payload.input);
          if (target) {
            void Promise.resolve(
              deps.onInboxRowWaiting(item, {
                requestId: target.requestId,
                sessionKey: item.sessionKey,
                kind: target.kind,
                nextAttemptAt: retryAt,
              }),
            ).catch((hookError) => {
              deps.logger.warn(
                `session input inbox waiting hook failed: deliveryId=${item.deliveryId} ${errorText(hookError)}`,
              );
            });
          }
        }
        setLiveComposerState(item, undefined);
      }
      return;
    }
    // No model could serve the turn, for a reason that passes: keep it and go on trying slowly.
    const attachmentFault = isAttachmentAtFault(error);
    const forceTerminal =
      opts?.forceTerminal === true || (!opts?.forceDeadLetter && isInboxHoldableRow(item) && attachmentFault);
    const shortWait = isModelOutageFailure(error) && keepsShortOutageWait(item.payload.input);
    const outage = forceTerminal ? false : isModelOutageFailure(error, shortWait);
    const outageAt = outage
      ? outageRetryAt({
          attempts: nextAttempts,
          createdAt: item.createdAt,
          now: failedAt,
          ordinaryMaxAttempts: maxAttempts,
          policy: shortWait ? { ...outagePolicy, ...SHORT_OUTAGE_WAIT } : outagePolicy,
        })
      : null;
    const terminal = forceTerminal ? true : outage ? outageAt === null : nextAttempts >= maxAttempts;
    const retryAt = Math.max(outageAt ?? failedAt + retryDelayMs(nextAttempts), (cooldownResetAt ?? 0) + 1_000);
    const retryInMs = Math.max(1, retryAt - failedAt);
    const failure = errorText(error);
    const recordedAttempts = deps.store.recordFailure({
      deliveryId: item.deliveryId,
      owner,
      now: failedAt,
      retryAt: failedAt + (terminal ? 0 : retryInMs),
      // Parked like a wait for a reset: the chat says so, another model or *Run now* sends it, the owner goes past it.
      cooldownUntil: outageAt !== null ? OUTAGE_WAIT_NO_RESET : null,
      error: failure,
      terminal,
    });
    if (recordedAttempts === null) {
      return;
    }
    if (!terminal) {
      if (item.composerItem) {
        liveComposerStates.delete(item.deliveryId);
        publishComposerSnapshot(item.sessionKey);
      }
      if (outage) {
        outageWaiting.set(item.sessionKey, item.deliveryId);
        if (!item.composerItem && deps.onInboxRowWaiting) {
          const target = inboxHoldTargetOf(item.payload.input);
          if (target) {
            void Promise.resolve(
              deps.onInboxRowWaiting(item, {
                requestId: target.requestId,
                sessionKey: item.sessionKey,
                kind: target.kind,
                nextAttemptAt: failedAt + retryInMs,
              }),
            ).catch((hookError) => {
              deps.logger.warn(
                `session input inbox waiting hook failed: deliveryId=${item.deliveryId} ${errorText(hookError)}`,
              );
            });
          }
        }
      }
      deps.logger.info?.(
        `evt=session-input-retry deliveryId=${item.deliveryId} sessionKey=${item.sessionKey} attempts=${recordedAttempts} ` +
          `retryInMs=${retryInMs}${outage ? " outage=true" : ""} error=${JSON.stringify(failure.slice(0, 200))}`,
      );
      setLiveComposerState(item, undefined);
    }
    if (terminal) {
      if (item.composerItem) {
        liveComposerStates.delete(item.deliveryId);
        deps.store.updateComposerItemFields({
          deliveryId: item.deliveryId,
          sessionKey: item.sessionKey,
          owner,
          deliveryIssue: failure,
          attachmentAtFault: attachmentFault,
          bumpRevision: false,
          now: now(),
        });
        deps.store.releaseClaim({ deliveryId: item.deliveryId, owner, now: now() });
        holdFailedComposerRow(item);
        return;
      }
      if (
        !opts?.forceDeadLetter &&
        (await holdFailedInboxRow(
          { ...item, attempts: recordedAttempts, lastError: failure },
          failure,
          attachmentFault,
        ))
      ) {
        return;
      }
      deps.logger.warn(
        `session input dropped after ${recordedAttempts} attempts: deliveryId=${item.deliveryId} sessionKey=${item.sessionKey} error=${failure}`,
      );
      await deadLetter({ ...item, attempts: recordedAttempts, lastError: failure }, recordedAttempts);
    }
  };

  /**
   * A turn the drain kept from running is not a delivery. Its row goes back
   * on the queue as it was, its attempts unspent, and waits there for the next
   * process: this one claims nothing more. The failed-turn writers leave an
   * input the drain refused at admission out of the transcript
   * (`drain-hold.ts`), so the next process runs it, and writes it, once. A
   * turn that started and then failed is written by them as ever; its row is
   * released here all the same when the transcript check cannot finish during
   * the drain, and the next process settles it from the transcript without
   * running it. A consume-on-claim row has no row left to hold and keeps its
   * own rule.
   */
  const holdForNextProcess = (item: QueuedSessionInput, reason: string): boolean => {
    if (item.consumedOnClaim || !isGatewayDraining()) {
      return false;
    }
    if (stopped) {
      // The lease runs out on its own; the next process claims the row then.
      return true;
    }
    const released = deps.store.releaseClaim({ deliveryId: item.deliveryId, owner, now: now() });
    deps.logger.info?.(
      `evt=${SESSION_INPUT_HELD_FOR_RESTART_EVENT} deliveryId=${item.deliveryId} sessionKey=${item.sessionKey} ` +
        `reason=${reason} attempts=${item.attempts} released=${released}`,
    );
    return true;
  };

  /**
   * A row of a halted session that was queued before the halt is not run: it
   * is dropped with a receipt, as the halt's own sweep drops what it finds, and
   * what a person or a teammate wrote is kept for the position's next holder.
   * It is claimed late only because a turn the stop cut was holding it; rows
   * written after the halt are not touched.
   */
  const discardedBeforeHalt = async (item: QueuedSessionInput): Promise<boolean> => {
    const guard = deps.preHalt;
    if (!guard || item.consumedOnClaim) {
      return false;
    }
    try {
      if (!guard.shouldDrop(item)) {
        return false;
      }
    } catch (error) {
      deps.logger.warn(
        `session input halt check failed, delivering as before: deliveryId=${item.deliveryId} ${errorText(error)}`,
      );
      return false;
    }
    // A row the stopped turn had already read is in the transcript: it was
    // delivered, and is settled as it would be, not kept for anyone.
    try {
      if (await deps.hasPersisted(item)) {
        finish(item, "processed");
        return true;
      }
    } catch (error) {
      if (await holdIfUncertainInbox(item, error)) {
        return true;
      }
      deps.logger.debug?.(
        `session input persistence preflight failed before a halt drop: deliveryId=${item.deliveryId} ${errorText(error)}`,
      );
    }
    try {
      await guard.keep?.(item);
    } catch (error) {
      deps.logger.warn(
        `session input queued before a halt could not be kept: deliveryId=${item.deliveryId} ${errorText(error)}`,
      );
    }
    finish(item, "dropped");
    if (item.composerItem) {
      publishComposerSnapshot(item.sessionKey);
    }
    deps.logger.info?.(
      `evt=session-input-dropped-before-halt deliveryId=${item.deliveryId} sessionKey=${item.sessionKey} attempts=${item.attempts}`,
    );
    return true;
  };

  /**
   * A teammate's message to a halted session, written after the halt by a session that cannot lift it, is not run: it
   * is kept on the halted row for its resume (`pre-halt.ts`, `resumed-inputs.ts`), or past the row's cap dropped with a
   * receipt. Its sender was told which when it sent (`team-chat/stopped-target.ts`). A hold that fails is retried.
   */
  const heldAfterHalt = async (item: QueuedSessionInput): Promise<boolean> => {
    const hold = deps.preHalt?.holdAfterHalt;
    if (!hold || item.consumedOnClaim) {
      return false;
    }
    let outcome: "held" | "dropped" | "run";
    try {
      outcome = await hold(item);
    } catch (error) {
      // Fails closed: a hold that cannot be decided is tried again later, as a failed delivery is, and never wakes the
      // halted session meanwhile (5d06abdb's review of #319).
      deps.logger.warn(
        `session input halt hold failed, retrying later: deliveryId=${item.deliveryId} ${errorText(error)}`,
      );
      await fail(item, error);
      return true;
    }
    if (outcome === "run") {
      return false;
    }
    finish(item, outcome === "held" ? "processed" : "dropped");
    deps.logger.info?.(
      `evt=session-input-${outcome}-while-halted deliveryId=${item.deliveryId} sessionKey=${item.sessionKey}`,
    );
    return true;
  };

  /**
   * Pre-delivery staleness check (for example, a `lock` `granted` notice whose
   * claim is no longer held). Drops with a receipt on a non-empty reason and
   * fails closed on an unexpected check error.
   */
  const checkDropBeforeDelivery = async (
    item: QueuedSessionInput,
  ): Promise<"keep" | "dropped" | { error: unknown }> => {
    const check = deps.shouldDropBeforeDelivery;
    if (!check || item.consumedOnClaim) {
      return "keep";
    }
    let reason: string | null;
    try {
      reason = check(item);
    } catch (error) {
      deps.logger.warn(
        `session input pre-delivery check failed, retrying later: deliveryId=${item.deliveryId} ${errorText(error)}`,
      );
      return { error };
    }
    if (!reason) {
      return "keep";
    }
    finish(item, "dropped");
    deps.logger.info?.(
      `evt=session-input-dropped-before-delivery deliveryId=${item.deliveryId} sessionKey=${item.sessionKey} reason=${reason}`,
    );
    if (deps.onDroppedBeforeDelivery) {
      try {
        await deps.onDroppedBeforeDelivery(item, reason);
      } catch (error) {
        deps.logger.warn(
          `session input post-drop follow-up failed: deliveryId=${item.deliveryId} reason=${reason} ${errorText(error)}`,
        );
      }
    }
    return "dropped";
  };

  /**
   * When a reply ends without reading a steered composer row (Stop, failure,
   * timeout, or normal end), release its claim cleanly and disarm any later
   * composer rows that armed for the next turn while this row was leased, so
   * re-offering preserves operator order.
   */
  const releaseLostComposerSteer = (
    item: QueuedSessionInput,
    releaseClaim: () => void,
    onReofferComposer?: (waitFor: readonly Promise<void>[]) => void,
  ): void => {
    dispatchedDeliveries.delete(item.deliveryId);
    liveComposerStates.delete(item.deliveryId);
    releaseClaim();
    const leavingLater: Promise<void>[] = [];
    let seenItem = false;
    for (const row of deps.store.listComposerItems(item.sessionKey)) {
      if (row.deliveryId === item.deliveryId) {
        seenItem = true;
        continue;
      }
      if (!seenItem) {
        continue;
      }
      if (armedDeliveries.has(row.deliveryId)) {
        deps.releaseArmedSteer?.(row);
        armedDeliveries.delete(row.deliveryId);
        liveComposerStates.delete(row.deliveryId);
        deps.store.releaseClaim({ deliveryId: row.deliveryId, owner, now: now() });
        deliveryControllers.get(row.deliveryId)?.abort(new Error("earlier operator message returned to queue"));
        const worker = inFlightInterrupts.get(row.deliveryId) ?? inFlight.get(row.deliveryId);
        if (worker) {
          leavingLater.push(worker);
        }
      } else if (!dispatchedDeliveries.has(row.deliveryId)) {
        const worker = inFlightInterrupts.get(row.deliveryId);
        if (worker) {
          leavingLater.push(worker);
        }
      }
    }
    publishComposerSnapshot(item.sessionKey);
    if (!deps.store.getComposerQueueState(item.sessionKey).paused) {
      onReofferComposer?.(leavingLater);
    }
  };

  const processOne = async (
    item: QueuedSessionInput,
    onReofferComposer?: (waitFor: readonly Promise<void>[]) => void,
  ): Promise<void> => {
    const gateFailure = streamWaitFailure.get(item.deliveryId);
    if (gateFailure) {
      streamWaitFailure.delete(item.deliveryId);
    }
    let handedOffToRunTurn = false;
    try {
      if (await discardedBeforeHalt(item)) {
        return;
      }
      if (await heldAfterHalt(item)) {
        return;
      }
      if (
        !validateStoredPayload(item.payload, {
          composerItem: item.composerItem,
          itemKind: item.itemKind,
          hasComposerAttachments: Boolean(item.attachmentsJson && item.attachmentsJson.length > 0),
        })
      ) {
        await fail(item, new Error("stored session input payload is invalid"), { forceDeadLetter: true });
        return;
      }
      if (item.composerItem && deps.store.getComposerQueueState(item.sessionKey).paused) {
        deps.store.releaseClaim({ deliveryId: item.deliveryId, owner, now: now() });
        return;
      }
      if (item.payload.workStarted) {
        const durableWork = item.payload.workStarted;
        const recordedAttempts = Math.max(1, item.attempts);
        deps.logger.warn(
          `evt=session-input-reclaimed-after-work-started deliveryId=${item.deliveryId} sessionKey=${item.sessionKey} ` +
            `work=${durableWork} attempts=${recordedAttempts}`,
        );
        await deadLetter(item, recordedAttempts, { stoppedPartway: durableWork });
        return;
      }
      if (item.attempts >= claimAttemptLimit) {
        if (item.composerItem) {
          const failure = item.lastError?.trim() || "Message could not be sent after repeated attempts.";
          liveComposerStates.delete(item.deliveryId);
          const updated = deps.store.updateComposerItemFields({
            deliveryId: item.deliveryId,
            sessionKey: item.sessionKey,
            owner,
            deliveryIssue: failure,
            bumpRevision: false,
            now: now(),
          });
          if (!updated) {
            return;
          }
          deps.logger.warn(
            `evt=session-input-composer-attempt-limit deliveryId=${item.deliveryId} sessionKey=${item.sessionKey} ` +
              `attempts=${item.attempts}`,
          );
          deps.store.releaseClaim({ deliveryId: item.deliveryId, owner, now: now() });
          holdFailedComposerRow(item);
          return;
        }
        if (isInboxHoldableRow(item)) {
          const failure = item.lastError?.trim() || "Message could not be sent after repeated attempts.";
          if (await holdFailedInboxRow(item, failure, false)) {
            return;
          }
        }
        await deadLetter(item, item.attempts);
        return;
      }

      const controller = new AbortController();
      const withdrawController = new AbortController();
      deliveryControllers.set(item.deliveryId, controller);
      if (!item.composerItem && !item.consumedOnClaim) {
        inFlightTurns.set(item.sessionKey, {
          deliveryId: item.deliveryId,
          composerItem: false,
          consumedOnClaim: false,
          withdraw: () => {
            if (!withdrawController.signal.aborted) {
              withdrawController.abort(new Error("operator message takes precedence"));
            }
          },
        });
      }
      const heartbeat = item.consumedOnClaim
        ? undefined
        : setInterval(
            () => {
              if (stopped) {
                return;
              }
              const extended = deps.store.extendLease({
                deliveryId: item.deliveryId,
                owner,
                now: now(),
                leaseMs,
              });
              if (!extended) {
                deps.logger.debug?.(`session input lease was not extended: deliveryId=${item.deliveryId}`);
              }
            },
            Math.max(250, Math.floor(leaseMs / 3)),
          );
      heartbeat?.unref?.();
      if (heartbeat) {
        heartbeatTimers.set(item.deliveryId, heartbeat);
      }

      try {
        if (item.composerItem && item.itemKind === "session-settings") {
          if (deps.isComposerSessionBusy?.(item.sessionKey)) {
            putBackWhileBusy(item);
            return;
          }
          setLiveComposerState(item, { state: "applying" });
          const appliedPatchJson = JSON.stringify(item.patch ?? {});
          const outcome = await (deps.applyComposerSessionSettings?.(item, controller.signal) ??
            Promise.resolve("applied" as const));
          if (stopped || controller.signal.aborted) {
            liveComposerStates.delete(item.deliveryId);
            return;
          }
          if (outcome === "busy") {
            liveComposerStates.delete(item.deliveryId);
            putBackWhileBusy(item);
            publishComposerSnapshot(item.sessionKey);
            return;
          }
          if (typeof outcome === "object" && "failed" in outcome) {
            liveComposerStates.delete(item.deliveryId);
            deps.store.updateComposerItemFields({
              deliveryId: item.deliveryId,
              sessionKey: item.sessionKey,
              owner,
              deliveryIssue: outcome.failed,
              bumpRevision: false,
              now: now(),
            });
            deps.store.releaseClaim({ deliveryId: item.deliveryId, owner, now: now() });
            holdFailedComposerRow(item);
            return;
          }
          const latest = deps.store.get(item.deliveryId);
          if (latest && JSON.stringify(latest.patch ?? {}) !== appliedPatchJson) {
            liveComposerStates.delete(item.deliveryId);
            deps.store.releaseClaim({ deliveryId: item.deliveryId, owner, now: now() });
            deps.store.bumpComposerRevision(item.sessionKey, now());
            publishComposerSnapshot(item.sessionKey);
            kick();
            return;
          }
          liveComposerStates.delete(item.deliveryId);
          finish(item, "processed");
          publishComposerSnapshot(item.sessionKey);
          return;
        }

        if (item.composerItem) {
          const audio = await runComposerAudioPreprocessing(item, controller.signal);
          if (!audio.ok) {
            return;
          }
          item = audio.item;
        }

        try {
          if (await deps.hasPersisted(item)) {
            liveComposerStates.delete(item.deliveryId);
            finish(item, "processed");
            if (item.composerItem) {
              publishComposerSnapshot(item.sessionKey);
            }
            return;
          }
        } catch (error) {
          if (await holdIfUncertainInbox(item, error)) {
            return;
          }
          if (error instanceof SessionInputPersistenceRepairError) {
            await fail(item, error);
            return;
          }
          deps.logger.debug?.(
            `session input persistence preflight failed: deliveryId=${item.deliveryId} ${errorText(error)}`,
          );
        }

        const beforeSteer = await checkDropBeforeDelivery(item);
        if (beforeSteer === "dropped") {
          return;
        }
        if (beforeSteer !== "keep") {
          await fail(item, beforeSteer.error);
          return;
        }

        if (gateFailure) {
          if (holdForNextProcess(item, "stream-wait-during-drain")) {
            liveComposerStates.delete(item.deliveryId);
            return;
          }
          await fail(item, gateFailure.error, {
            confirmedUnpersisted: true,
            ...(gateFailure.terminal ? { forceTerminal: true } : {}),
          });
          return;
        }

        // A card's answer is checked against the card when it is sent on, so it waits here for the chat to be free, not
        // behind the running turn: the agent may still change or close the card in that turn.
        if (
          item.composerItem &&
          acceptedCardPressUiId(item.payload) !== undefined &&
          deps.isComposerSessionBusy?.(item.sessionKey)
        ) {
          putBackWhileBusy(item);
          return;
        }

        // True while the steering handler holds this input for the next run on
        // the session rather than for a run that is streaming now.
        let armed = false;
        let composerSteerRefusal: string | undefined;
        let droppedReason: string | undefined;
        const composerBlockedByEarlier =
          item.composerItem === true && waitsBehindComposerRow(item.sessionKey, item.deliveryId);
        const steerOutcome =
          item.payload.steerMode === "defer" || composerBlockedByEarlier
            ? "not-active"
            : await new Promise<"not-active" | "drained" | "dropped" | MidTurnSteerLostReason | "stopped">(
                (resolve) => {
                  let settled = false;
                  const settle = (value: "not-active" | "drained" | "dropped" | MidTurnSteerLostReason | "stopped") => {
                    if (settled) {
                      return;
                    }
                    settled = true;
                    resolve(value);
                  };
                  controller.signal.addEventListener("abort", () => settle("stopped"), {
                    once: true,
                  });
                  const offer = (): void => {
                    if (settled || stopped || controller.signal.aborted) {
                      settle("stopped");
                      return;
                    }
                    if (isHeldByHalt(item)) {
                      settle("not-active");
                      return;
                    }
                    armed = false;
                    armedDeliveries.delete(item.deliveryId);
                    try {
                      let refusalReason: string | undefined;
                      if (item.composerItem) {
                        setLiveComposerState(item, { state: "delivering" });
                      }
                      const accepted = deps.trySteer(item, {
                        onDrained: () => {
                          if (item.composerItem) {
                            setLiveComposerState(item, { state: "read", agentRead: true });
                          }
                          settle("drained");
                        },
                        onLost: (reason) => settle(reason),
                        onQueued: () => {
                          armedDeliveries.delete(item.deliveryId);
                          dispatchedDeliveries.add(item.deliveryId);
                          if (item.composerItem) {
                            setLiveComposerState(item, { state: "steered" });
                          }
                        },
                        onArmed: () => {
                          armed = true;
                          armedDeliveries.set(item.deliveryId, item);
                        },
                        onDropped: (reason) => {
                          droppedReason = reason;
                          settle("dropped");
                        },
                        // No run collected the armed steer, so this delivery starts
                        // the turn it would have started had the handler refused.
                        onExpired: (lastRefusal) => (offersAgain(item, lastRefusal) ? offer() : settle("not-active")),
                        onRefused: (reason) => {
                          refusalReason = reason;
                          composerSteerRefusal = reason;
                        },
                      });
                      trace(
                        "steer",
                        item,
                        "fifo",
                        `accepted=${accepted} armed=${armed}${!accepted && refusalReason ? ` reason=${refusalReason}` : ""}`,
                      );
                      if (accepted) {
                        // An armed steer has dispatched nothing yet, so it must stay
                        // cancellable; its capacity slot is still freed, because it
                        // is waiting on another session's run, not holding one.
                        if (!armed) {
                          dispatchedDeliveries.add(item.deliveryId);
                          if (item.composerItem) {
                            setLiveComposerState(item, { state: "steered" });
                          }
                        }
                        releaseCapacity(item.deliveryId);
                      } else {
                        settle("not-active");
                      }
                    } catch (error) {
                      deps.logger.debug?.(
                        `session input active steer failed; falling back to a queued turn: deliveryId=${item.deliveryId} ${errorText(error)}`,
                      );
                      settle("not-active");
                    }
                  };
                  offer();
                },
              );
        if (armed) {
          armedDeliveries.delete(item.deliveryId);
          // Whatever happens next -- the steer drained, it expired into a turn,
          // the delivery was cancelled -- nothing may collect it a second time.
          deps.releaseArmedSteer?.(item);
        }

        if (stopped || steerOutcome === "stopped") {
          liveComposerStates.delete(item.deliveryId);
          return;
        }
        if (steerOutcome === "dropped") {
          finish(item, "dropped");
          deps.logger.info?.(
            `evt=session-input-dropped-before-delivery deliveryId=${item.deliveryId} sessionKey=${item.sessionKey} reason=${droppedReason ?? "stale"}`,
          );
          return;
        }
        if (steerOutcome === "drained") {
          if (item.composerItem) {
            // Ensure synchronous `session.message` broadcast from transcript write
            // precedes the retiring `"chat.queue"` snapshot.
            await Promise.resolve();
            liveComposerStates.delete(item.deliveryId);
          }
          finish(item, "processed");
          if (item.composerItem) {
            publishComposerSnapshot(item.sessionKey);
          }
          return;
        }
        if (steerOutcome === "ended" || steerOutcome === "aborted" || steerOutcome === "timed_out") {
          if (item.composerItem) {
            releaseLostComposerSteer(
              item,
              () => void deps.store.releaseClaim({ deliveryId: item.deliveryId, owner, now: now() }),
              onReofferComposer,
            );
            return;
          }
          if (holdForNextProcess(item, `steer-${steerOutcome}`)) {
            liveComposerStates.delete(item.deliveryId);
            return;
          }
          await fail(item, new Error(`active steer was lost (${steerOutcome})`));
          return;
        }
        if (item.composerItem && composerSteerRefusal) {
          deps.store.updateComposerItemFields({
            deliveryId: item.deliveryId,
            sessionKey: item.sessionKey,
            owner,
            steerRejectReason: composerSteerRefusal,
            bumpRevision: false,
            now: now(),
          });
        }
        if (item.composerItem && deps.store.getComposerQueueState(item.sessionKey).paused) {
          liveComposerStates.delete(item.deliveryId);
          deps.store.releaseClaim({ deliveryId: item.deliveryId, owner, now: now() });
          publishComposerSnapshot(item.sessionKey);
          return;
        }
        // A stop began cutting this session's turn after the row was claimed (the
        // steer found no run because it was just cut): back on the queue, held
        // until the halt is done and the row is dropped, not run by the session
        // that was stopped.
        if (isHeldByHalt(item)) {
          liveComposerStates.delete(item.deliveryId);
          deps.store.releaseClaim({ deliveryId: item.deliveryId, owner, now: now() });
          return;
        }
        // Claimed before the drain began: dispatching now only earns a refusal.
        if (holdForNextProcess(item, "before-dispatch")) {
          liveComposerStates.delete(item.deliveryId);
          return;
        }
        const beforeDispatch = await checkDropBeforeDelivery(item);
        if (beforeDispatch === "dropped") {
          liveComposerStates.delete(item.deliveryId);
          return;
        }
        if (beforeDispatch !== "keep") {
          await fail(item, beforeDispatch.error);
          return;
        }

        if (withdrawController.signal.aborted) {
          liveComposerStates.delete(item.deliveryId);
          takeBackArmedWith(item);
          const released = deps.store.releaseClaim({ deliveryId: item.deliveryId, owner, now: now() });
          trace("release", item, "fifo", `released=${released} reason=operator-first-before-dispatch`);
          return;
        }
        if (item.composerItem) {
          setLiveComposerState(item, { state: "delivering", ownTurn: true });
          composerTurnsAwaitingEntry.set(item.idempotencyKey, item);
          const preExistingWaitingIds = new Set(
            deps.store
              .listComposerItems(item.sessionKey)
              .filter(
                (row) =>
                  row.deliveryId !== item.deliveryId &&
                  !isHeldAlone(row) &&
                  !isConsumedComposerRow(row) &&
                  !inFlight.has(row.deliveryId),
              )
              .map((row) => row.deliveryId),
          );
          inFlightComposerTurns.set(item.sessionKey, { deliveryId: item.deliveryId, preExistingWaitingIds });
        }
        const markOwnTurnStarted = (): void => {
          if (!item.composerItem || stopped) {
            return;
          }
          const current = liveComposerStates.get(item.deliveryId);
          if (current?.state === "delivering" && current.ownTurn && !current.ownTurnStarted) {
            setLiveComposerState(item, { ...current, ownTurnStarted: true });
          }
        };
        if (!item.composerItem && deps.onInboxReplyDispatching) {
          const inboxTarget = inboxHoldTargetOf(item.payload.input);
          if (inboxTarget?.kind === "reply") {
            try {
              await deps.onInboxReplyDispatching(item, {
                requestId: inboxTarget.requestId,
                sessionKey: item.sessionKey,
                idempotencyKey: item.idempotencyKey,
                runId: resolveSessionInputRunDispatchId(item),
              });
            } catch (hookError) {
              deps.logger.warn(
                `session input inbox dispatch sync hook failed: deliveryId=${item.deliveryId} ${errorText(hookError)}`,
              );
            }
          }
        }
        trace("dispatch", item, "fifo");
        handedOffToRunTurn = true;
        streamGrantedReleases.delete(item.sessionKey);
        let followersKicked = false;
        try {
          await deps.runTurn(
            item,
            controller.signal,
            () => {
              dispatchedDeliveries.add(item.deliveryId);
              releaseCapacity(item.deliveryId);
              if (!followersKicked) {
                followersKicked = true;
                offerWaitingComposerRows(item.sessionKey);
                kickTurnFollowers(item);
              }
            },
            !item.composerItem && !item.consumedOnClaim ? withdrawController.signal : undefined,
            markOwnTurnStarted,
          );
          if (item.composerItem) {
            await Promise.resolve();
            liveComposerStates.delete(item.deliveryId);
          }
          finish(item, "processed");
          if (item.composerItem) {
            publishComposerSnapshot(item.sessionKey);
          }
        } catch (error) {
          if (error instanceof SessionInputHeldByHaltError) {
            liveComposerStates.delete(item.deliveryId);
            deps.store.releaseClaim({ deliveryId: item.deliveryId, owner, now: now() });
            if (item.composerItem) {
              publishComposerSnapshot(item.sessionKey);
            }
            return;
          }
          if (error instanceof SessionInputTurnStoppedPartwayError) {
            // The turn already called a tool, emitted visible output, or entered
            // an unobservable external run: settle it once without repeating it
            // and tell the person and/or sending agent that it stopped partway.
            const failedAt = now();
            const failure = errorText(error);
            const recordedAttempts = item.consumedOnClaim
              ? item.attempts + 1
              : deps.store.recordFailure({
                  deliveryId: item.deliveryId,
                  owner,
                  now: failedAt,
                  retryAt: failedAt,
                  cooldownUntil: null,
                  error: failure,
                  terminal: true,
                });
            if (recordedAttempts === null) {
              return;
            }
            liveComposerStates.delete(item.deliveryId);
            deps.logger.warn(
              `evt=session-input-stopped-partway deliveryId=${item.deliveryId} sessionKey=${item.sessionKey} ` +
                `work=${error.work} attempts=${recordedAttempts} error=${failure}`,
            );
            await deadLetter({ ...item, attempts: recordedAttempts, lastError: failure }, recordedAttempts, {
              stoppedPartway: error.work,
              senderAlreadyTold: error.senderAlreadyTold,
            });
            return;
          }
          if (error instanceof SessionInputWithdrawnBeforeDispatchError) {
            liveComposerStates.delete(item.deliveryId);
            takeBackArmedWith(item);
            const released = deps.store.releaseClaim({ deliveryId: item.deliveryId, owner, now: now() });
            trace("release", item, "fifo", `released=${released} reason=operator-first-before-dispatch`);
            return;
          }
          let confirmedUnpersisted = error instanceof SessionInputTurnFailedError && error.reclaimed === true;
          try {
            if (!confirmedUnpersisted && (await deps.hasPersisted(item))) {
              // The turn entered transcript history, so it was consumed even if
              // the provider later failed. Retrying would duplicate user input.
              liveComposerStates.delete(item.deliveryId);
              finish(item, "processed");
              if (item.composerItem) {
                publishComposerSnapshot(item.sessionKey);
              }
              return;
            }
            confirmedUnpersisted = true;
          } catch (persistenceError) {
            if (await holdIfUncertainInbox(item, persistenceError)) {
              return;
            }
            if (persistenceError instanceof SessionInputPersistenceRepairError) {
              await fail(item, persistenceError);
              return;
            }
            // Without durable proof, use the bounded retry path below.
          }
          // A steer's restart or an operator-first withdrawal took the turn out of its lane before it began
          // (`given-back-turn.ts`): no failed try.
          if (error instanceof SessionInputTurnFailedError && error.code === TURN_GIVEN_BACK) {
            liveComposerStates.delete(item.deliveryId);
            takeBackArmedWith(item);
            const released = deps.store.giveBack({ deliveryId: item.deliveryId, owner, now: now() });
            const reason = withdrawController.signal.aborted ? "operator-first" : "steer-restart";
            trace("release", item, "fifo", `released=${released} reason=${reason}`);
            if (item.composerItem) {
              publishComposerSnapshot(item.sessionKey);
            }
            return;
          }
          if (error instanceof SessionInputCardPressRefusedError) {
            await dropRefusedCardPress(item, error);
            return;
          }
          if (item.composerItem && deps.store.getComposerQueueState(item.sessionKey).paused) {
            liveComposerStates.delete(item.deliveryId);
            deps.store.releaseClaim({ deliveryId: item.deliveryId, owner, now: now() });
            publishComposerSnapshot(item.sessionKey);
            return;
          }
          if (holdForNextProcess(item, "turn-failed-during-drain")) {
            liveComposerStates.delete(item.deliveryId);
            return;
          }
          await fail(item, error, {
            confirmedUnpersisted,
            ...(error instanceof SessionInputRefusedError ? { forceTerminal: true } : {}),
          });
        }
      } finally {
        if (heartbeat) {
          clearInterval(heartbeat);
        }
        heartbeatTimers.delete(item.deliveryId);
        deliveryControllers.delete(item.deliveryId);
        if (inFlightTurns.get(item.sessionKey)?.deliveryId === item.deliveryId) {
          inFlightTurns.delete(item.sessionKey);
        }
        if (inFlightComposerTurns.get(item.sessionKey)?.deliveryId === item.deliveryId) {
          inFlightComposerTurns.delete(item.sessionKey);
        }
        armedDeliveries.delete(item.deliveryId);
        dispatchedDeliveries.delete(item.deliveryId);
        liveComposerStates.delete(item.deliveryId);
        if (composerTurnsAwaitingEntry.get(item.idempotencyKey) === item) {
          composerTurnsAwaitingEntry.delete(item.idempotencyKey);
        }
      }
    } finally {
      if (!handedOffToRunTurn) {
        releaseGrantedStream(item.sessionKey, item.deliveryId);
      }
    }
  };

  const releaseInterrupt = (item: QueuedSessionInput): void => {
    if (stopped) {
      return;
    }
    const released = deps.store.releaseClaim({
      deliveryId: item.deliveryId,
      owner,
      now: now(),
    });
    trace("release", item, "interrupt", `released=${released}`);
  };

  /**
   * Release the rows armed to join the turn of `item`, which goes back to the queue: the operator's others with one of
   * theirs, and every non-composer row armed on that session with a non-composer row so none jumps ahead of it or into
   * the turn that replaced it. Released in the same step as `item`, they wait behind it again.
   */
  const takeBackArmedWith = (item: QueuedSessionInput): void => {
    const joinsWithItem = (row: QueuedSessionInput): boolean =>
      item.composerItem ? row.composerItem === true : row.composerItem !== true;
    for (const row of armedDeliveries.values()) {
      if (row.sessionKey !== item.sessionKey || row.deliveryId === item.deliveryId || !joinsWithItem(row)) {
        continue;
      }
      deps.releaseArmedSteer?.(row);
      armedDeliveries.delete(row.deliveryId);
      liveComposerStates.delete(row.deliveryId);
      deliveryControllers.get(row.deliveryId)?.abort(new Error("the turn it was to join went back to the queue"));
      deps.store.releaseClaim({ deliveryId: row.deliveryId, owner, now: now() });
    }
  };

  /**
   * @param onSteerPushed Called once the batch is on pi's steering queue for a
   *   live run. From that instant the next interrupt worker for this session may
   *   run: pi's own queue is FIFO within a run, so a later push cannot overtake
   *   this one, and waiting for the model to reach the drain seam only delays
   *   the next message by a whole reply cycle.
   */
  const processInterrupt = async (
    deliveryId: string,
    onSteerPushed?: () => void,
    onReofferComposer?: (waitFor: readonly Promise<void>[]) => void,
  ): Promise<void> => {
    // A drain claims nothing: the row waits in the queue for the next process.
    // Never concurrently claim a row already running in processOne or reconciling.
    if (!started || stopped || isGatewayDraining() || inFlight.has(deliveryId) || inFlightReconciles.has(deliveryId)) {
      return;
    }
    const claimed = deps.store.claimForInterrupt({
      deliveryId,
      owner,
      now: now(),
      leaseMs,
    });
    if (!claimed) {
      return;
    }
    if (claimed.payload.workStarted) {
      const durableWork = claimed.payload.workStarted;
      const recordedAttempts = Math.max(1, claimed.attempts);
      deps.logger.warn(
        `evt=session-input-interrupt-after-work-started deliveryId=${claimed.deliveryId} sessionKey=${claimed.sessionKey} ` +
          `work=${durableWork} attempts=${recordedAttempts}`,
      );
      await deadLetter(claimed, recordedAttempts, { stoppedPartway: durableWork });
      return;
    }
    let item: QueuedSessionInput = claimed;
    trace("claim", item, "interrupt", `attempts=${item.attempts}`);
    if (item.composerItem) {
      if (deps.store.getComposerQueueState(item.sessionKey).paused) {
        releaseInterrupt(item);
        return;
      }
      if (waitsBehindComposerRow(item.sessionKey, item.deliveryId)) {
        releaseInterrupt(item);
        kick();
        return;
      }
    }
    // A stop is cutting this session's turn: the halt sweeps what waits. The
    // row goes back, held rather than steered into a turn that is going.
    if (isHeldByHalt(item)) {
      releaseInterrupt(item);
      return;
    }
    if (await discardedBeforeHalt(item)) {
      return;
    }
    if (await heldAfterHalt(item)) {
      return;
    }
    if (
      !validateStoredPayload(item.payload, {
        composerItem: item.composerItem,
        itemKind: item.itemKind,
        hasComposerAttachments: Boolean(item.attachmentsJson && item.attachmentsJson.length > 0),
      }) ||
      item.payload.steerMode !== "interrupt" ||
      !isInterruptEligibleItem(item) ||
      item.consumedOnClaim
    ) {
      releaseInterrupt(item);
      kick();
      return;
    }

    const controller = new AbortController();
    deliveryControllers.set(item.deliveryId, controller);
    const heartbeat = setInterval(
      () => {
        if (stopped) {
          return;
        }
        const extended = deps.store.extendLease({
          deliveryId: item.deliveryId,
          owner,
          now: now(),
          leaseMs,
        });
        if (!extended) {
          deps.logger.debug?.(`session input interrupt lease was not extended: deliveryId=${item.deliveryId}`);
        }
      },
      Math.max(250, Math.floor(leaseMs / 3)),
    );
    heartbeat.unref?.();
    heartbeatTimers.set(item.deliveryId, heartbeat);

    // True while the steering handler holds this input for the next run on the
    // session rather than for a run that is streaming now.
    let armed = false;
    let lastSteerRefusalReason: string | undefined;
    let droppedReason: string | undefined;
    const attemptSteer = (): Promise<
      "not-active" | "rejected" | "drained" | "dropped" | MidTurnSteerLostReason | "stopped"
    > =>
      new Promise((resolve) => {
        armed = false;
        droppedReason = undefined;
        let settled = false;
        const settle = (
          value: "not-active" | "rejected" | "drained" | "dropped" | MidTurnSteerLostReason | "stopped",
        ): void => {
          if (settled) {
            return;
          }
          settled = true;
          resolve(value);
        };
        controller.signal.addEventListener("abort", () => settle("stopped"), {
          once: true,
        });
        const offer = (): void => {
          if (settled || stopped || controller.signal.aborted) {
            settle("stopped");
            return;
          }
          if (isHeldByHalt(item)) {
            settle("rejected");
            return;
          }
          armed = false;
          armedDeliveries.delete(item.deliveryId);
          try {
            let refusalReason: string | undefined;
            if (item.composerItem) {
              setLiveComposerState(item, { state: "delivering" });
            }
            const accepted = deps.trySteer(item, {
              onDrained: () => {
                if (item.composerItem) {
                  setLiveComposerState(item, { state: "read", agentRead: true });
                }
                settle("drained");
              },
              onLost: (reason) => settle(reason),
              // On pi's queue for a live run: this batch's place in that run is
              // fixed, so the next interrupt worker for the session may push
              // behind it. Waiting for the model to READ it instead costs a whole
              // reply cycle per message (the 0.3.198 shakedown's A3).
              // Also record `dispatchedDeliveries` so an armed steer promoted onto
              // pi's queue stays withdrawable via `cancel()` until drained.
              onQueued: () => {
                armedDeliveries.delete(item.deliveryId);
                dispatchedDeliveries.add(item.deliveryId);
                if (item.composerItem) {
                  setLiveComposerState(item, { state: "steered" });
                }
                onSteerPushed?.();
              },
              // Between two back-to-back turns there is no steerable run for a
              // second or two, and the retry budget used to be the only way
              // across that gap. Arming crosses it exactly: the handler holds
              // the batch and pushes it into the very next run on this session,
              // whatever the depth of the turn queue behind it.
              onArmed: () => {
                armed = true;
                armedDeliveries.set(item.deliveryId, item);
              },
              onDropped: (reason) => {
                droppedReason = reason;
                settle("dropped");
              },
              // Nothing collected it: this attempt refused, so the retry budget
              // and the FIFO fallback run as before.
              onExpired: (lastRefusal) =>
                offersAgain(item, lastRefusal)
                  ? offer()
                  : settle(lastRefusal === "origin_mismatch" ? "rejected" : "not-active"),
              onRefused: (reason) => {
                refusalReason = reason;
                lastSteerRefusalReason = reason;
              },
            });
            trace(
              "steer",
              item,
              "interrupt",
              `accepted=${accepted} armed=${armed}${!accepted && refusalReason ? ` reason=${refusalReason}` : ""}`,
            );
            if (accepted) {
              // An armed steer has dispatched nothing yet, so it stays
              // cancellable, exactly as on the FIFO path.
              if (!armed) {
                dispatchedDeliveries.add(item.deliveryId);
                if (item.composerItem) {
                  setLiveComposerState(item, { state: "steered" });
                }
              }
            } else {
              // An origin_mismatch refusal (such as refuseOwnerTurn on a live owner turn)
              // will not clear while that run is active; hand off immediately to the FIFO
              // drain so it queues on the session lane right behind the active turn.
              settle(refusalReason === "origin_mismatch" ? "rejected" : "not-active");
            }
          } catch (error) {
            deps.logger.debug?.(
              `session input interrupt steer failed; preserving FIFO fallback: deliveryId=${item.deliveryId} ${errorText(error)}`,
            );
            settle("rejected");
          }
        };
        offer();
      });

    try {
      if (item.composerItem) {
        const audio = await runComposerAudioPreprocessing(item, controller.signal);
        if (!audio.ok) {
          return;
        }
        item = audio.item;
        if (deps.store.getComposerQueueState(item.sessionKey).paused) {
          releaseInterrupt(item);
          publishComposerSnapshot(item.sessionKey);
          return;
        }
        if (waitsBehindComposerRow(item.sessionKey, item.deliveryId)) {
          releaseInterrupt(item);
          kick();
          return;
        }
      }

      // The claim and its heartbeat are held across every attempt, so a retry
      // never releases the row back into the FIFO drain mid-loop. Exhausting
      // the budget lands on exactly the fallback this path always had.
      let attemptsLeft = steerRetries.get(item.deliveryId)?.attempts ?? 0;
      for (;;) {
        try {
          if (await deps.hasPersisted(item)) {
            liveComposerStates.delete(item.deliveryId);
            finish(item, "processed");
            if (item.composerItem) {
              publishComposerSnapshot(item.sessionKey);
            }
            return;
          }
        } catch (error) {
          if (await holdIfUncertainInbox(item, error)) {
            return;
          }
          deps.logger.debug?.(
            `session input interrupt persistence preflight failed: deliveryId=${item.deliveryId} ${errorText(error)}`,
          );
        }

        const beforeSteer = await checkDropBeforeDelivery(item);
        if (beforeSteer === "dropped") {
          return;
        }
        if (beforeSteer !== "keep") {
          break;
        }
        if (item.composerItem && waitsBehindComposerRow(item.sessionKey, item.deliveryId)) {
          releaseInterrupt(item);
          kick();
          return;
        }

        const outcome = await attemptSteer();
        if (armed) {
          armedDeliveries.delete(item.deliveryId);
          // Whatever happened next -- drained, expired, cancelled -- nothing
          // may collect this batch a second time.
          deps.releaseArmedSteer?.(item);
        }

        if (stopped || outcome === "stopped") {
          liveComposerStates.delete(item.deliveryId);
          return;
        }
        if (outcome === "dropped") {
          finish(item, "dropped");
          deps.logger.info?.(
            `evt=session-input-dropped-before-delivery deliveryId=${item.deliveryId} sessionKey=${item.sessionKey} reason=${droppedReason ?? "stale"}`,
          );
          return;
        }
        if (outcome === "drained") {
          if (item.composerItem) {
            await Promise.resolve();
            liveComposerStates.delete(item.deliveryId);
          }
          finish(item, "processed");
          if (item.composerItem) {
            publishComposerSnapshot(item.sessionKey);
          }
          return;
        }
        if (item.composerItem && (outcome === "aborted" || outcome === "ended" || outcome === "timed_out")) {
          releaseLostComposerSteer(item, () => releaseInterrupt(item), onReofferComposer);
          if (!onReofferComposer && !deps.store.getComposerQueueState(item.sessionKey).paused) {
            kick();
          }
          return;
        }
        // Only a plain refusal ("not streaming right now") is worth another
        // try. A THROWN steer means the target itself rejected the input --
        // an Engram admission that is no longer valid, a session that is gone
        // -- and waiting changes nothing (old tracker #627: ninety seconds of
        // two-second hammering against a run that had already been aborted).
        if (outcome !== "not-active" || attemptsLeft <= 0) {
          break;
        }
        attemptsLeft -= 1;
        const delayMs = steerRetries.get(item.deliveryId)?.delayMs ?? 0;
        if (!(await sleepUnlessAborted(delayMs, controller.signal))) {
          return;
        }
        if (stopped) {
          return;
        }
      }
      if (item.composerItem) {
        liveComposerStates.delete(item.deliveryId);
        if (lastSteerRefusalReason) {
          deps.store.updateComposerItemFields({
            deliveryId: item.deliveryId,
            sessionKey: item.sessionKey,
            owner,
            steerRejectReason: lastSteerRefusalReason,
            bumpRevision: true,
            now: now(),
          });
        }
        releaseInterrupt(item);
        publishComposerSnapshot(item.sessionKey);
        if (!deps.store.getComposerQueueState(item.sessionKey).paused) {
          kick();
        }
        return;
      }
      releaseInterrupt(item);
      kick();
    } finally {
      steerRetries.delete(item.deliveryId);
      clearInterval(heartbeat);
      heartbeatTimers.delete(item.deliveryId);
      deliveryControllers.delete(item.deliveryId);
      armedDeliveries.delete(item.deliveryId);
      dispatchedDeliveries.delete(item.deliveryId);
      liveComposerStates.delete(item.deliveryId);
    }
  };

  /**
   * Interrupt workers for one session run one after another.
   *
   * They claim by delivery id, which is how they reach a busy receiver at all,
   * so they are not protected by the queue's head rule. Two teammate replies
   * sent a moment apart would otherwise race their steers into the same run and
   * reach the model out of rowid order -- the one ordering guarantee the
   * durable queue makes within a chat.
   *
   * The link is released the moment a worker's batch is ON pi's steering queue,
   * NOT when the model reaches the drain seam and reads it. That distinction is
   * the whole of the 0.3.198 shakedown's A3: four teammate messages into one
   * receiver, and the fourth (the marker) waited three full ~600-word replies --
   * turnNo 4, 3m20s -- because each worker held the chain from its push until
   * its own drain, and pi drains a steer only at the next tool-call seam. So
   * every message cost a whole reply cycle before the next could even be
   * claimed. Once a batch is queued, order is pi's to keep: its steering queue
   * is FIFO within a run, so a later push cannot overtake an earlier one.
   * An ARMED batch is on no queue at all, so it holds the link until it pushes,
   * expires or is cancelled.
   */
  const interruptChains = new Map<string, Promise<void>>();
  const interruptChainTails = new Map<string, string>();

  /**
   * A follower of a batch (`kickTurnFollowers`) whose row is neither settled nor on the run's steering queue once its
   * worker ends (refused, armed then expired, lost with its run) is back on the queue for FIFO. The batch is broken
   * then: the followers after it do not steer, so none overtakes it, and each waits for the turn FIFO gives it.
   */
  const processBatchFollower = async (
    deliveryId: string,
    batch: { broken: boolean },
    onSteerPushed: () => void,
  ): Promise<void> => {
    if (batch.broken) {
      return;
    }
    let pushed = false;
    try {
      await processInterrupt(deliveryId, () => {
        pushed = true;
        onSteerPushed();
      });
    } finally {
      if (!pushed && deps.store.get(deliveryId)) {
        batch.broken = true;
      }
    }
  };

  /**
   * The row `head` has just dispatched a turn on an idle session: the rows queued behind it that may share that turn
   * are steered into it, one stamped entry each, through the interrupt worker, rather than each waiting out a whole
   * turn of its own (a desk of 21 queued teammate messages took 3-4 hours, one message a turn). Only plain
   * inter-session messages join (`isTurnBatchRow`), only on the head's side of the trust line, and the scan stops at
   * the first row that may not join, or that is leased, waiting out a retry, or past the caps, so no row ever overtakes
   * one queued before it. Each follower is claimed, steered, drained or released exactly as an interrupt row is: a
   * release spends no attempt, and the steer gate still judges every push against the run's own held turn.
   */
  const kickTurnFollowers = (head: QueuedSessionInput): void => {
    if (!started || stopped || isGatewayDraining() || !isTurnBatchRow(head)) {
      return;
    }
    try {
      if (deps.acceptsTurnFollowers?.(head) !== true) {
        return;
      }
      const at = now();
      const origin = batchRowOrigin(head);
      let chars = head.payload.input.text.length;
      const followers: QueuedSessionInput[] = [];
      for (const row of deps.store.listQueuedAfter({
        sessionKey: head.sessionKey,
        afterDeliveryId: head.deliveryId,
        limit: TURN_BATCH_MAX_ROWS - 1,
      })) {
        chars += row.payload.input.text.length;
        if (
          chars > TURN_BATCH_MAX_CHARS ||
          !isTurnBatchRow(row) ||
          batchRowOrigin(row) !== origin ||
          row.availableAt > at ||
          (row.leaseExpiresAt !== undefined && row.leaseExpiresAt > at) ||
          inFlightInterrupts.has(row.deliveryId)
        ) {
          break;
        }
        followers.push(row);
      }
      if (followers.length === 0) {
        return;
      }
      deps.logger.info?.(
        `evt=session-input-turn-batch sessionKey=${head.sessionKey} headDeliveryId=${head.deliveryId} followers=${followers.length}`,
      );
      const batch = { broken: false };
      for (const row of followers) {
        kickInterrupt(row.deliveryId, row.sessionKey, batch);
      }
    } catch (error) {
      deps.logger.warn(
        `session input turn batch skipped: deliveryId=${head.deliveryId} sessionKey=${head.sessionKey} ${errorText(error)}`,
      );
    }
  };

  const kickInterrupt = (deliveryId: string, sessionKey: string, batch?: { broken: boolean }): void => {
    if (
      !started ||
      stopped ||
      inFlightInterrupts.has(deliveryId) ||
      inFlight.has(deliveryId) ||
      inFlightReconciles.has(deliveryId)
    ) {
      return;
    }
    const previous = interruptChains.get(sessionKey);
    interruptChainTails.set(sessionKey, deliveryId);
    let releaseChain: () => void = () => {};
    const chainLink = new Promise<void>((resolve) => {
      releaseChain = resolve;
    });
    // Counters only (infra/queue-metrics.ts): the wait is this worker's time
    // behind the session's earlier interrupt workers, the run its own time.
    const chainedAt = now();
    let workerStartedAt = chainedAt;
    let reofferComposer: readonly Promise<void>[] | undefined;
    queueEnqueued(SESSION_INPUT_INTERRUPT_SERIES);
    const task = withoutCallerScopes(() =>
      (previous ?? Promise.resolve())
        .then(() => {
          workerStartedAt = now();
          queueStarted(SESSION_INPUT_INTERRUPT_SERIES, workerStartedAt - chainedAt);
          return batch
            ? processBatchFollower(deliveryId, batch, () => releaseChain())
            : processInterrupt(
                deliveryId,
                () => releaseChain(),
                (waitFor) => {
                  reofferComposer = waitFor;
                },
              );
        })
        .catch((error) => {
          deps.logger.warn(
            `session input interrupt worker failed unexpectedly: deliveryId=${deliveryId} ${errorText(error)}`,
          );
          const released = deps.store.releaseClaim({
            deliveryId,
            owner,
            now: now(),
          });
          if (released) {
            kick();
          }
        })
        .finally(async () => {
          queueFinished(SESSION_INPUT_INTERRUPT_SERIES, now() - workerStartedAt);
          // A worker that never pushed (refused, armed then expired, cancelled,
          // stopped) releases its link here instead.
          releaseChain();
          const hasLeavingLater = Boolean(reofferComposer && reofferComposer.length > 0);
          if (hasLeavingLater) {
            beginReofferComposerHold(sessionKey);
          }
          try {
            if (hasLeavingLater) {
              await Promise.allSettled(reofferComposer!);
            }
          } finally {
            if (hasLeavingLater) {
              endReofferComposerHold(sessionKey);
            }
            inFlightInterrupts.delete(deliveryId);
            // Only the tail clears the chain: an earlier link finishing must not
            // drop the entry a later one is queued behind.
            if (interruptChainTails.get(sessionKey) === deliveryId) {
              interruptChainTails.delete(sessionKey);
              interruptChains.delete(sessionKey);
            }
          }
          if (reofferComposer) {
            offerWaitingComposerRows(sessionKey);
            kick();
          }
        }),
    );
    interruptChains.set(sessionKey, chainLink);
    // `waitForIdle` and shutdown still await the WHOLE worker, not the link.
    inFlightInterrupts.set(deliveryId, task);
  };

  /** In-flight non-composer FIFO turns by session, so the central helper can withdraw a not-yet-started lane turn. */
  const inFlightTurns = new Map<
    string,
    { deliveryId: string; composerItem: boolean; consumedOnClaim: boolean; withdraw: () => void }
  >();

  /** The first message of a queue that has just gone on again, by delivery id, with its chat, until its worker ends. */
  const resumedHeads = new Map<string, { sessionKey: string; worker: Promise<void>; recheckOnExit: boolean }>();

  const isConsumedComposerRow = (row: QueuedSessionInput): boolean => {
    const live = liveComposerStates.get(row.deliveryId);
    return live?.agentRead === true || live?.state === "read" || live?.state === "entered";
  };

  /**
   * The first runnable composer item waiting in `sessionKey`, skipping failed-alone and already-read/entered rows and a
   * lone trailing `session-settings` barrier with no runnable message after it.
   */
  const firstRunnableComposerHead = (sessionKey: string): QueuedSessionInput | undefined => {
    const rows = deps.store.listComposerItems(sessionKey);
    const index = rows.findIndex((row) => !isHeldAlone(row) && !isConsumedComposerRow(row));
    if (index === -1) {
      return undefined;
    }
    const head = rows[index];
    if (
      head.itemKind === "session-settings" &&
      !rows
        .slice(index + 1)
        .some((row) => !isHeldAlone(row) && !isConsumedComposerRow(row) && row.itemKind !== "session-settings")
    ) {
      return undefined;
    }
    return head;
  };

  const trackResumedHead = (
    deliveryId: string,
    sessionKey: string,
    worker: Promise<void>,
    recheckOnExit?: boolean,
  ): void => {
    const existing = resumedHeads.get(deliveryId);
    if (existing) {
      if (recheckOnExit) {
        existing.recheckOnExit = true;
      }
      if (existing.worker === worker) {
        return;
      }
      recheckOnExit = existing.recheckOnExit || recheckOnExit;
    }
    const entry = { sessionKey, worker, recheckOnExit: Boolean(recheckOnExit) };
    resumedHeads.set(deliveryId, entry);
    void worker.then(() => {
      if (resumedHeads.get(deliveryId) === entry) {
        resumedHeads.delete(deliveryId);
      }
      if (started && !stopped) {
        const nextHead = firstRunnableComposerHead(sessionKey);
        const nextWorker = nextHead
          ? (inFlightInterrupts.get(nextHead.deliveryId) ?? inFlight.get(nextHead.deliveryId))
          : undefined;
        if (entry.recheckOnExit || (nextWorker && nextWorker !== worker)) {
          steerComposerHead(sessionKey);
        }
      }
      kick();
    });
  };

  /** The operator's own connection queued this message, and it acts for the owner: only such a row withdraws another turn. */
  const isOwnersQueuedComposerMessage = (row: QueuedSessionInput): boolean =>
    isOperatorQueuedMessage(row) && row.payload.composerAuthor?.ownerAuthority === true;

  /**
   * The first runnable operator composer item waiting in `sessionKey`. Returns undefined when the head row is not the
   * operator's (e.g. a non-owner app or write-only connection) or when a `session-settings` barrier is not followed by
   * a runnable operator message.
   */
  const firstRunnableOperatorComposerHead = (sessionKey: string): QueuedSessionInput | undefined => {
    const rows = deps.store.listComposerItems(sessionKey);
    const index = rows.findIndex((row) => !isHeldAlone(row) && !isConsumedComposerRow(row));
    if (index === -1) {
      return undefined;
    }
    const head = rows[index];
    if (head.itemKind === "session-settings") {
      if (head.payload.settingsAuthor?.ownerAuthority !== true) {
        return undefined;
      }
      const nextMessage = rows
        .slice(index + 1)
        .find((row) => !isHeldAlone(row) && !isConsumedComposerRow(row) && row.itemKind !== "session-settings");
      return nextMessage && isOwnersQueuedComposerMessage(nextMessage) ? head : undefined;
    }
    return isOwnersQueuedComposerMessage(head) ? head : undefined;
  };

  /**
   * When the operator's queue is unpaused and has runnable operator items waiting, withdraw any not-yet-started
   * non-composer turn already handed to the chat's lane so its message returns to the queue with no attempt spent and
   * the operator's messages go first. A turn that has already started ignores the withdrawal signal.
   */
  const withdrawWaitingTurnForOperator = (sessionKey: string): boolean => {
    if (deps.store.getComposerQueueState(sessionKey).paused) {
      return false;
    }
    const head = firstRunnableOperatorComposerHead(sessionKey);
    if (!head) {
      return false;
    }
    const turn = inFlightTurns.get(sessionKey);
    if (!turn || turn.composerItem || turn.consumedOnClaim) {
      return false;
    }
    deps.store.pullForwardComposerRowsWaitingForChat(sessionKey, now());
    rememberResumedRows(sessionKey);
    const headWorker = inFlightInterrupts.get(head.deliveryId) ?? inFlight.get(head.deliveryId);
    if (headWorker) {
      trackResumedHead(head.deliveryId, sessionKey, headWorker);
    }
    turn.withdraw();
    return true;
  };

  /** Chats whose lost composer steer is awaiting later workers before re-offering, ref-counted per session. */
  const reofferingComposerSessions = new Map<string, number>();

  const beginReofferComposerHold = (sessionKey: string): void => {
    reofferingComposerSessions.set(sessionKey, (reofferingComposerSessions.get(sessionKey) ?? 0) + 1);
  };

  const endReofferComposerHold = (sessionKey: string): void => {
    const remaining = (reofferingComposerSessions.get(sessionKey) ?? 0) - 1;
    if (remaining > 0) {
      reofferingComposerSessions.set(sessionKey, remaining);
    } else {
      reofferingComposerSessions.delete(sessionKey);
    }
  };

  /**
   * The operator's rows that wait for a free chat (`waitsForFreeChat`) and were in the queue when it went on again, by
   * chat. The reply a Stop ended, or the turn of the message before such a row, may hold the chat a moment longer: while
   * one of them is first, no other session's row starts there (`heldForOperator`). None is leased meanwhile, so the
   * person can still take it back.
   */
  const resumedRows = new Map<string, Set<string>>();

  /** A settings change or a card's answer that has not been tried. A retry has its own delay and holds nobody back. */
  const waitsForFreeChat = (row: QueuedSessionInput): boolean =>
    row.attempts === 0 &&
    !isHeldAlone(row) &&
    (row.itemKind === "session-settings" || acceptedCardPressUiId(row.payload) !== undefined);

  const rememberResumedRows = (sessionKey: string): void => {
    const waiting = deps.store.listComposerItems(sessionKey).filter(waitsForFreeChat);
    if (waiting.length > 0) {
      resumedRows.set(sessionKey, new Set(waiting.map((row) => row.deliveryId)));
    } else {
      resumedRows.delete(sessionKey);
    }
  };

  /** Whether a row of `resumedRows` is first in this chat and waits for it to be free. Forgets the chat once none is left. */
  const resumedRowWaits = (sessionKey: string, resumed: ReadonlySet<string>): boolean => {
    const rows = deps.store.listComposerItems(sessionKey);
    if (
      deps.store.getComposerQueueState(sessionKey).paused ||
      !rows.some((row) => resumed.has(row.deliveryId) && waitsForFreeChat(row))
    ) {
      resumedRows.delete(sessionKey);
      return false;
    }
    const index = rows.findIndex(
      (row) => !isHeldAlone(row) && liveComposerStates.get(row.deliveryId)?.state !== "entered",
    );
    const first = rows[index];
    if (!first || !resumed.has(first.deliveryId) || !waitsForFreeChat(first)) {
      return false;
    }
    // A settings change goes only with a message after it (`claimReadyHeads`), so alone it holds nobody back.
    const goes =
      first.itemKind !== "session-settings" || rows.slice(index + 1).some((row) => row.itemKind !== "session-settings");
    return goes && deps.isComposerSessionBusy?.(sessionKey) === true;
  };

  /** Put a claimed row that waits for a free chat back: for some seconds, or with no delay while the chat is held for it. */
  const putBackWhileBusy = (item: QueuedSessionInput): void => {
    const at = now();
    const resumed = resumedRows.get(item.sessionKey);
    const chatIsHeld = resumed !== undefined && resumedRowWaits(item.sessionKey, resumed);
    deps.store.deferComposerRowWhileBusy({
      deliveryId: item.deliveryId,
      owner,
      availableAt: chatIsHeld ? at : at + Math.max(pollMs * 5, 5_000),
      now: at,
    });
  };

  /**
   * Central decision helper for command-line backend turns when the operator writes a message.
   *
   * Inspects runner state through `deps.inspectCliTurn` and enforces the command-line stop rules:
   * - Only the operator's own message in his own chat (`deps.isOperatorsOwnChat`) may stop a running CLI turn; another
   *   chat's turn on the shared backend queue is never stopped, and an agent's message never stops a turn.
   * - Only a turn whose backend supports resume and has already saved its session id (`running_resumable`) is asked to
   *   stop; otherwise the turn finishes.
   * - Publishes the wait state (`other_chat` or `after_reply`) on the composer queue snapshot while waiting.
   */
  const reconcileCliTurnForOperator = (
    sessionKey: string,
    options: { publish?: boolean } = {},
  ): "none" | "stopped" | "waiting_other_chat" | "waiting_after_reply" => {
    if (!deps.inspectCliTurn) {
      return "none";
    }
    const cliState = deps.inspectCliTurn(sessionKey);
    if (cliState.kind === "none") {
      const wasStopping = stoppingCliTurns.delete(sessionKey);
      const changedWait = updateCliWaitReason(sessionKey, undefined, options);
      cliWatchedSessions.delete(sessionKey);
      if (wasStopping || changedWait) {
        kick();
      }
      return "none";
    }

    cliWatchedSessions.add(sessionKey);
    // Disarm any composer row that armed for an embedded run before this CLI turn registered.
    const disarmedIds = new Set<string>();
    for (const armedItem of Array.from(armedDeliveries.values())) {
      if (armedItem.sessionKey !== sessionKey || !armedItem.composerItem) {
        continue;
      }
      disarmedIds.add(armedItem.deliveryId);
      deps.releaseArmedSteer?.(armedItem);
      armedDeliveries.delete(armedItem.deliveryId);
      liveComposerStates.delete(armedItem.deliveryId);
      deps.store.releaseClaim({ deliveryId: armedItem.deliveryId, owner, now: now() });
      deliveryControllers.get(armedItem.deliveryId)?.abort(new Error("session is running a command-line turn"));
      const unwindingWorker = inFlightInterrupts.get(armedItem.deliveryId) ?? inFlight.get(armedItem.deliveryId);
      if (unwindingWorker) {
        void unwindingWorker.finally(() => {
          if (!stopped) {
            kick();
          }
        });
      }
    }

    const paused = deps.store.getComposerQueueState(sessionKey).paused;
    const runningComposer = inFlightComposerTurns.get(sessionKey);
    const waitingRows = listWaitingComposerRows(sessionKey, disarmedIds);
    const waitingHead = waitingRows[0];
    const hasWaitingMessage = waitingRows.some((row) => row.itemKind !== "session-settings");

    if (cliState.kind === "waiting_behind_other_chat") {
      stoppingCliTurns.delete(sessionKey);
      if (cliState.ownRunQueued || (!paused && hasWaitingMessage) || hasDeliveringComposerTurn(sessionKey)) {
        updateCliWaitReason(sessionKey, "other_chat", options);
        return "waiting_other_chat";
      }
      updateCliWaitReason(sessionKey, undefined, options);
      return "none";
    }

    if (cliState.kind === "running_unresumable") {
      stoppingCliTurns.delete(sessionKey);
      if (!paused && hasWaitingMessage) {
        updateCliWaitReason(sessionKey, "after_reply", options);
        return "waiting_after_reply";
      }
      updateCliWaitReason(sessionKey, undefined, options);
      return "none";
    }

    // `running_resumable`: stop only for an unpaused operator message in the operator's own chat.
    let operatorMessageToRun: QueuedSessionInput | undefined;
    if (!paused && waitingHead) {
      if (waitingHead.itemKind === "session-settings") {
        if (waitingHead.payload.settingsAuthor?.ownerAuthority === true) {
          const nextMessage = waitingRows.slice(1).find((row) => row.itemKind !== "session-settings");
          if (nextMessage && isOwnersQueuedComposerMessage(nextMessage)) {
            operatorMessageToRun = nextMessage;
          }
        }
      } else if (isOwnersQueuedComposerMessage(waitingHead)) {
        operatorMessageToRun = waitingHead;
      }
    }

    const hasNewOperatorMessage =
      operatorMessageToRun !== undefined &&
      (runningComposer === undefined ||
        waitingRows.some(
          (row) =>
            row.itemKind !== "session-settings" &&
            isOwnersQueuedComposerMessage(row) &&
            !runningComposer.preExistingWaitingIds.has(row.deliveryId),
        ));

    if (hasNewOperatorMessage && operatorMessageToRun && deps.isOperatorsOwnChat?.(sessionKey) === true) {
      if (stoppingCliTurns.get(sessionKey) !== cliState.runId) {
        stoppingCliTurns.set(sessionKey, cliState.runId);
        const stoppedRun = deps.stopCliTurn?.(sessionKey, cliState.runId) === true;
        if (!stoppedRun) {
          stoppingCliTurns.delete(sessionKey);
          updateCliWaitReason(sessionKey, "after_reply", options);
          return "waiting_after_reply";
        }
        deps.logger.info?.(
          `evt=session-input-stopped-cli-turn sessionKey=${sessionKey} runId=${cliState.runId} ` +
            `deliveryId=${operatorMessageToRun.deliveryId}`,
        );
      }
      updateCliWaitReason(sessionKey, undefined, options);
      return "stopped";
    }

    stoppingCliTurns.delete(sessionKey);
    if (!paused && hasWaitingMessage) {
      updateCliWaitReason(sessionKey, "after_reply", options);
      return "waiting_after_reply";
    }
    updateCliWaitReason(sessionKey, undefined, options);
    return "none";
  };

  const handleCliTurnStateChange = (changedSessionKey?: string): void => {
    if (!started || stopped) {
      return;
    }
    const targets = new Set<string>([
      ...cliWatchedSessions,
      ...stoppingCliTurns.keys(),
      ...sessionCliWaitReasons.keys(),
    ]);
    if (changedSessionKey) {
      const normalizedChanged = changedSessionKey.trim().toLowerCase();
      const alreadyTracked = Array.from(targets).some((key) => key.trim().toLowerCase() === normalizedChanged);
      if (!alreadyTracked) {
        targets.add(changedSessionKey);
      }
    }
    for (const target of targets) {
      reconcileCliTurnForOperator(target);
    }
  };

  /**
   * Offer the first message of a queue that goes on again to the turn now running, or the next one. A worker that is
   * still letting go of that message (its steer was just taken back) is waited for: a second one cannot start beside it.
   */
  const steerComposerHead = (sessionKey: string): void => {
    if (reconcileCliTurnForOperator(sessionKey) !== "none") {
      return;
    }
    const head = firstRunnableComposerHead(sessionKey);
    if (
      !head ||
      head.itemKind === "session-settings" ||
      head.payload.steerMode !== "interrupt" ||
      deps.store.getComposerQueueState(sessionKey).paused ||
      waitsBehindComposerRow(sessionKey, head.deliveryId)
    ) {
      return;
    }
    const { deliveryId } = head;
    const leaving = deliveryControllers.get(deliveryId)?.signal.aborted
      ? (inFlightInterrupts.get(deliveryId) ?? inFlight.get(deliveryId))
      : undefined;
    if (!leaving) {
      offerWaitingComposerRows(sessionKey);
    }
    const worker = leaving ?? inFlightInterrupts.get(deliveryId) ?? inFlight.get(deliveryId);
    if (!worker) {
      return;
    }
    trackResumedHead(deliveryId, sessionKey, worker, Boolean(leaving));
  };

  /**
   * Offer the operator's waiting messages to their chat's running or coming turn, in their order, so what they wrote
   * together is read together rather than a turn each. It stops at a settings change, and at a message that takes a turn
   * of its own until that one is in the chat: what comes after those waits for them. A failed one is passed.
   */
  const offerWaitingComposerRows = (sessionKey: string): void => {
    if (!started || stopped || isGatewayDraining() || deps.store.getComposerQueueState(sessionKey).paused) {
      return;
    }
    if (reconcileCliTurnForOperator(sessionKey) !== "none") {
      return;
    }
    for (const row of deps.store.listComposerItems(sessionKey)) {
      if (isHeldAlone(row) || liveComposerStates.get(row.deliveryId)?.state === "entered") {
        continue;
      }
      if (row.itemKind === "session-settings" || row.payload.steerMode !== "interrupt") {
        return;
      }
      if (!inFlight.has(row.deliveryId)) {
        kickInterrupt(row.deliveryId, sessionKey);
      }
    }
  };

  const kick = (): void => {
    if (!started || stopped || kickHandle) {
      return;
    }
    kickHandle = withoutCallerScopes(() =>
      setImmediate(() => {
        kickHandle = undefined;
        void drainNow();
      }),
    );
    kickHandle.unref?.();
  };

  // Free a global-capacity slot the moment its turn is dispatched, and kick so
  // the next waiting session can claim it. The session stays in
  // `inFlightSessions` (its own next delivery still waits) and the run stays in
  // `inFlight` (shutdown awaits it); only the slot is released.
  const releaseCapacity = (deliveryId: string): void => {
    if (capacityHeld.delete(deliveryId)) {
      kick();
    }
  };

  const releaseGrantedStream = (sessionKey: string, deliveryId?: string): void => {
    const granted = streamGrantedReleases.get(sessionKey);
    if (!granted) {
      return;
    }
    if (deliveryId !== undefined && granted.deliveryId !== deliveryId) {
      return;
    }
    streamGrantedReleases.delete(sessionKey);
    granted.release();
  };

  const abortStreamWait = (sessionKey: string): void => {
    releaseGrantedStream(sessionKey);
    const entry = streamWaiting.get(sessionKey);
    if (!entry) {
      return;
    }
    streamWaiting.delete(sessionKey);
    entry.controller.abort(new Error("session input stream wait cancelled"));
  };

  /** Give up on a row behind the one that waits for its computer: its own time is over. */
  const giveUpBehindComputerWait = async (row: QueuedSessionInput, error: Error): Promise<void> => {
    const item = deps.store.claimForInterrupt({ deliveryId: row.deliveryId, owner, now: now(), leaseMs });
    if (!item) {
      return;
    }
    const verdict = await checkDropBeforeDelivery(item);
    if (verdict === "keep") {
      await fail(item, error, { confirmedUnpersisted: true, forceTerminal: true });
    } else if (verdict !== "dropped") {
      deps.store.releaseClaim({ deliveryId: item.deliveryId, owner, now: now() });
    }
  };

  const tendComputerWaits = (): void => {
    for (const { computerChat } of streamWaiting.values()) {
      if (!computerChat) {
        continue;
      }
      try {
        const started = tendComputerWait(computerChat, {
          store: deps.store,
          now: now(),
          giveUp: giveUpBehindComputerWait,
          ...(deps.tellComputerWait ? { tell: deps.tellComputerWait } : {}),
        });
        for (const work of started) {
          const tracked: Promise<void> = work
            .catch((error) => {
              deps.logger.warn(
                `session input computer wait step failed: sessionKey=${computerChat.sessionKey} ${errorText(error)}`,
              );
            })
            .finally(() => {
              settlingStreamWaits.delete(tracked);
            });
          settlingStreamWaits.add(tracked);
        }
      } catch (error) {
        deps.logger.warn(
          `session input computer wait check failed: sessionKey=${computerChat.sessionKey} ${errorText(error)}`,
        );
      }
    }
  };

  // The queue logged nothing while an item waited, so a 13-minute starvation
  // left no trace in the journal (old tracker #595). This makes the wait
  // visible without spamming: at most one line per interval while blocked.
  let lastWaitLogAt = 0;
  const logBlockedWaiters = (): void => {
    let waiting: number;
    try {
      waiting = deps.store.countReadyHeads({
        now: now(),
        excludeSessionKeys: [...inFlightSessions, ...streamWaiting.keys()],
      });
    } catch {
      return;
    }
    if (waiting <= 0) {
      return;
    }
    const at = now();
    if (at - lastWaitLogAt < WAIT_LOG_INTERVAL_MS) {
      return;
    }
    lastWaitLogAt = at;
    deps.logger.info?.(`session input waiting: ${waiting} ahead, held by [${[...inFlightSessions].join(", ")}]`);
  };

  /**
   * Chats where the operator's queued message is first in line and a steer worker has it: armed for the next run, or
   * just offered again by a resume. The drain starts no other row there meanwhile: another session's row never waits
   * for the operator's, so it would take the turn the moment the running one ends, just before the armed message
   * expires into a turn of its own. The wait ends with that worker: a run reads the message, or ends without it.
   */
  const heldForOperator = (): string[] => {
    const held = [
      ...Array.from(resumedHeads.values(), (entry) => entry.sessionKey),
      ...reofferingComposerSessions.keys(),
      ...stoppingCliTurns.keys(),
    ];
    for (const [sessionKey, waitReason] of sessionCliWaitReasons) {
      if (
        (waitReason === "other_chat" || waitReason === "after_reply") &&
        !deps.store.getComposerQueueState(sessionKey).paused &&
        listWaitingComposerRows(sessionKey).some((row) => row.itemKind !== "session-settings")
      ) {
        held.push(sessionKey);
      }
    }
    for (const [sessionKey, resumed] of resumedRows) {
      if (resumedRowWaits(sessionKey, resumed)) {
        held.push(sessionKey);
      }
    }
    for (const item of armedDeliveries.values()) {
      if (item.composerItem && deps.store.isFirstWaiting(item.sessionKey, item.deliveryId, now())) {
        held.push(item.sessionKey);
      }
    }
    return held;
  };

  const heldByHalt = (): readonly string[] => {
    try {
      return deps.preHalt?.heldSessions() ?? [];
    } catch {
      return [];
    }
  };
  const isHeldByHalt = (item: QueuedSessionInput): boolean =>
    !item.consumedOnClaim && heldByHalt().includes(item.sessionKey.toLowerCase());

  const reconcileExpiredLease = async (item: QueuedSessionInput): Promise<void> => {
    if (stopped) {
      return;
    }
    // Keep the reconcile lease live while `hasPersisted` waits (for example, a
    // team-chat guidance repair queued behind a busy session's running turn).
    const heartbeat = setInterval(
      () => {
        if (stopped) {
          return;
        }
        const extended = deps.store.extendLease({
          deliveryId: item.deliveryId,
          owner,
          now: now(),
          leaseMs,
        });
        if (!extended) {
          deps.logger.debug?.(`session input reconcile lease was not extended: deliveryId=${item.deliveryId}`);
        }
      },
      Math.max(250, Math.floor(leaseMs / 3)),
    );
    heartbeat.unref?.();
    heartbeatTimers.set(item.deliveryId, heartbeat);
    try {
      if (item.payload.workStarted) {
        const durableWork = item.payload.workStarted;
        const recordedAttempts = Math.max(1, item.attempts);
        deps.logger.warn(
          `evt=session-input-expired-lease-stopped-partway deliveryId=${item.deliveryId} sessionKey=${item.sessionKey} ` +
            `work=${durableWork} attempts=${recordedAttempts}`,
        );
        await deadLetter(item, recordedAttempts, { stoppedPartway: durableWork });
        kick();
        return;
      }
      if (!item.payload.consumeOnClaim) {
        try {
          if (await deps.hasPersisted(item)) {
            finish(item, "processed");
            deps.logger.info?.(
              `evt=session-input-expired-lease-settled deliveryId=${item.deliveryId} sessionKey=${item.sessionKey} attempts=${item.attempts}`,
            );
            kick();
            return;
          }
        } catch (error) {
          if (await holdIfUncertainInbox(item, error)) {
            return;
          }
          if (error instanceof SessionInputPersistenceRepairError) {
            deps.logger.warn(
              `session input expired lease persistence repair deferred: deliveryId=${item.deliveryId} ${errorText(error)}`,
            );
          } else {
            deps.logger.debug?.(
              `session input expired lease persistence check failed: deliveryId=${item.deliveryId} ${errorText(error)}`,
            );
          }
        }
      }
      if (stopped) {
        return;
      }
      const released = deps.store.releaseClaim({
        deliveryId: item.deliveryId,
        owner,
        now: now(),
      });
      deps.logger.info?.(
        `evt=session-input-expired-lease-released deliveryId=${item.deliveryId} sessionKey=${item.sessionKey} attempts=${item.attempts} released=${released}`,
      );
      if (released) {
        kick();
      }
    } finally {
      clearInterval(heartbeat);
      heartbeatTimers.delete(item.deliveryId);
    }
  };

  const reconcileExpiredLeases = (): void => {
    const expired = deps.store.claimExpiredLeases({
      owner,
      now: now(),
      leaseMs,
      limit: EXPIRED_LEASE_RECONCILE_LIMIT,
      excludeDeliveryIds: [...inFlight.keys(), ...inFlightInterrupts.keys(), ...inFlightReconciles.keys()],
      excludeSessionKeys: [...heldByHalt()],
    });
    for (const item of expired) {
      const task = reconcileExpiredLease(item)
        .catch((error) => {
          deps.logger.warn(
            `session input expired lease reconcile failed unexpectedly: deliveryId=${item.deliveryId} ${errorText(error)}`,
          );
          const released = deps.store.releaseClaim({
            deliveryId: item.deliveryId,
            owner,
            now: now(),
          });
          if (released) {
            kick();
          }
        })
        .finally(() => {
          inFlightReconciles.delete(item.deliveryId);
        });
      inFlightReconciles.set(item.deliveryId, task);
    }
    for (const item of deps.store.claimPendingGiveUp?.(owner, now(), leaseMs, EXPIRED_LEASE_RECONCILE_LIMIT) ?? []) {
      const retry = deadLetter(item, item.attempts)
        .catch((err) => deps.logger.warn(`session input give-up retry failed: ${item.deliveryId} ${errorText(err)}`))
        .finally(() => inFlightReconciles.delete(item.deliveryId));
      inFlightReconciles.set(item.deliveryId, retry);
    }
  };

  const drainNow = async (): Promise<void> => {
    // Once the gateway drains for a stop or a restart, anything claimed now
    // would only be refused (mai, 2026-11-10): what arrives waits in 1p.db, and
    // the next process delivers it when it starts the queue.
    if (!started || stopped || draining) {
      return;
    }
    if (isGatewayDraining()) {
      for (const sessionKey of Array.from(streamWaiting.keys())) {
        abortStreamWait(sessionKey);
      }
      for (const sessionKey of Array.from(streamGrantedReleases.keys())) {
        releaseGrantedStream(sessionKey);
      }
      return;
    }
    draining = true;
    try {
      const haltedSessions = heldByHalt();
      const operatorFirst = heldForOperator();
      if (haltedSessions.length > 0 && streamWaiting.size > 0) {
        const haltedSet = new Set(haltedSessions.map((key) => key.toLowerCase()));
        for (const sessionKey of Array.from(streamWaiting.keys())) {
          if (haltedSet.has(sessionKey.toLowerCase())) {
            abortStreamWait(sessionKey);
          }
        }
      }
      // Capacity now bounds concurrent DISPATCH, not concurrent run-lifetime: a
      // slot is held only until its turn dispatches (see `capacityHeld`).
      const capacity = maxConcurrent() - capacityHeld.size;
      if (capacity <= 0) {
        logBlockedWaiters();
      } else {
        if (deps.streamGate && typeof deps.store.peekReadyHeads === "function") {
          const checkedProceed = new Set<string>();
          for (;;) {
            const needed = capacity - checkedProceed.size;
            if (needed <= 0) {
              break;
            }
            const readyHeads = deps.store.peekReadyHeads({
              now: now(),
              limit: needed,
              excludeSessionKeys: [
                ...inFlightSessions,
                ...haltedSessions,
                ...operatorFirst,
                ...streamWaiting.keys(),
                ...checkedProceed,
              ],
              excludeDeliveryIds: [...inFlightReconciles.keys()],
            });
            if (readyHeads.length === 0) {
              break;
            }
            let gatedAny = false;
            for (const head of readyHeads) {
              // The operator's row and another session's can both be first in one chat: one wait covers both.
              if (streamWaiting.has(head.sessionKey)) {
                continue;
              }
              if (
                streamWaitFailure.has(head.deliveryId) ||
                (head.composerItem && head.itemKind === "session-settings")
              ) {
                checkedProceed.add(head.sessionKey);
                continue;
              }
              let decision: ReturnType<NonNullable<typeof deps.streamGate>["check"]>;
              try {
                decision = deps.streamGate.check(head.sessionKey, () => deps.store.get(head.deliveryId));
              } catch (error) {
                deps.logger.warn(
                  `session input stream gate check failed, proceeding without pre-claim wait: sessionKey=${head.sessionKey} deliveryId=${head.deliveryId} ${errorText(error)}`,
                );
                checkedProceed.add(head.sessionKey);
                continue;
              }
              if (decision.kind !== "wait") {
                checkedProceed.add(head.sessionKey);
                continue;
              }
              gatedAny = true;
              const controller = new AbortController();
              const task = withoutCallerScopes(() =>
                decision
                  .wait(controller.signal)
                  .then((outcome) => {
                    const current = streamWaiting.get(head.sessionKey);
                    if (current?.controller === controller) {
                      streamWaiting.delete(head.sessionKey);
                    }
                    if (outcome.outcome === "granted") {
                      if (stopped || isGatewayDraining() || controller.signal.aborted) {
                        outcome.release?.();
                        return;
                      }
                      if (outcome.release) {
                        streamGrantedReleases.set(head.sessionKey, {
                          deliveryId: head.deliveryId,
                          release: outcome.release,
                        });
                      }
                      kick();
                      return;
                    }
                    if (outcome.outcome === "aborted" || stopped || isGatewayDraining() || controller.signal.aborted) {
                      return;
                    }
                    streamWaitFailure.set(head.deliveryId, {
                      error: outcome.error,
                      terminal: outcome.outcome === "timeout",
                    });
                    kick();
                  })
                  .catch((error) => {
                    const current = streamWaiting.get(head.sessionKey);
                    if (current?.controller === controller) {
                      streamWaiting.delete(head.sessionKey);
                    }
                    if (stopped || isGatewayDraining() || controller.signal.aborted) {
                      return;
                    }
                    deps.logger.warn(
                      `session input stream gate wait failed unexpectedly: sessionKey=${head.sessionKey} ${errorText(error)}`,
                    );
                    kick();
                  }),
              );
              const trackedTask = task.finally(() => {
                settlingStreamWaits.delete(trackedTask);
              });
              settlingStreamWaits.add(trackedTask);
              if (decision.computer) {
                deps.logger.info?.(
                  `evt=session-input-waits-for-computer deliveryId=${head.deliveryId} sessionKey=${head.sessionKey}`,
                );
              }
              streamWaiting.set(head.sessionKey, {
                deliveryId: head.deliveryId,
                composerItem: head.composerItem,
                controller,
                task: trackedTask,
                ...(decision.computer
                  ? {
                      computerChat: {
                        sessionKey: head.sessionKey,
                        deliveryId: head.deliveryId,
                        computer: decision.computer,
                        since: now(),
                        told: new Set<string>(),
                      },
                    }
                  : {}),
              });
            }
            if (!gatedAny) {
              break;
            }
          }
        }
        const claimed = deps.store.claimReadyHeads({
          owner,
          now: now(),
          leaseMs,
          limit: capacity,
          excludeSessionKeys: [...inFlightSessions, ...haltedSessions, ...operatorFirst, ...streamWaiting.keys()],
          excludeDeliveryIds: [...inFlightReconciles.keys()],
        });
        for (const item of claimed) {
          // Counters only (infra/queue-metrics.ts): the row's wait from its
          // enqueue to this claim, and its worker's time to the finally below.
          const claimedAt = now();
          queueStarted(SESSION_INPUT_QUEUE_SERIES, claimedAt - item.createdAt);
          inFlightSessions.add(item.sessionKey);
          capacityHeld.add(item.deliveryId);
          trace("claim", item, "fifo", `attempts=${item.attempts}`);
          // A fresh claim means we are no longer idle-blocked; let the next block
          // log immediately rather than waiting out the interval.
          lastWaitLogAt = 0;
          let reofferComposer: readonly Promise<void>[] | undefined;
          const task = processOne(item, (waitFor) => {
            reofferComposer = waitFor;
          })
            .catch((error) => {
              deps.logger.warn(
                `session input worker failed unexpectedly: deliveryId=${item.deliveryId} ${errorText(error)}`,
              );
            })
            .finally(async () => {
              queueFinished(SESSION_INPUT_QUEUE_SERIES, now() - claimedAt);
              // Belt-and-braces: an item that ended before it ever dispatched
              // (persistence short-circuit, failure, dead-letter) still frees its
              // slot here. A dispatched item was already removed.
              capacityHeld.delete(item.deliveryId);
              try {
                if (reofferComposer && reofferComposer.length > 0) {
                  await Promise.allSettled(reofferComposer);
                }
              } finally {
                inFlight.delete(item.deliveryId);
                inFlightSessions.delete(item.sessionKey);
              }
              if (reofferComposer) {
                offerWaitingComposerRows(item.sessionKey);
              }
              kick();
            });
          inFlight.set(item.deliveryId, task);
        }
      }
      tendComputerWaits();
      // Settle or release expired leases that FIFO did not claim (for example,
      // an interrupted turn's row sitting behind a busy restart continuation).
      reconcileExpiredLeases();
    } catch (error) {
      deps.logger.warn(`session input queue drain failed: ${errorText(error)}`);
    } finally {
      draining = false;
    }
  };

  return {
    cancel(params: CancelSessionInputParams): CancelSessionInputResult {
      const normalized = {
        sessionKey: cleanRequiredString(params.sessionKey, "session input sessionKey"),
        idempotencyKey: cleanRequiredString(params.idempotencyKey, "session input idempotencyKey"),
      };
      const status = deps.store.deliveryStatus(normalized, { now: now() });
      if (status.status === "missing") {
        return { cancelled: false, reason: "missing" };
      }
      if (status.status === "processed" || status.status === "dropped") {
        return {
          cancelled: false,
          deliveryId: status.deliveryId,
          reason: status.status,
        };
      }
      if (dispatchedDeliveries.has(status.deliveryId)) {
        // Steered into a running turn, it can still be taken back until that
        // turn reads it. Withdrawn, its worker settles "stopped" on the abort
        // below and leaves the row to this cancel, as for an armed steer.
        const steer = deps.withdrawSteer?.(status.deliveryId) ?? "unknown";
        if (steer !== "withdrawn") {
          return {
            cancelled: false,
            deliveryId: status.deliveryId,
            reason: steer === "read" || steer === "stopping" ? steer : "started",
          };
        }
      } else {
        const armedItem = armedDeliveries.get(status.deliveryId);
        if (armedItem) {
          armedDeliveries.delete(status.deliveryId);
          // Disarm synchronously so no sweep in the same tick can promote it
          // onto pi's queue before the abort continuation runs.
          deps.releaseArmedSteer?.(armedItem);
        }
      }
      deliveryControllers.get(status.deliveryId)?.abort(new Error("session input delivery cancelled"));
      releaseGrantedStream(normalized.sessionKey, status.deliveryId);
      streamWaitFailure.delete(status.deliveryId);
      if (streamWaiting.get(normalized.sessionKey)?.deliveryId === status.deliveryId) {
        abortStreamWait(normalized.sessionKey);
        kick();
      }
      return deps.store.cancel(normalized, { now: now() });
    },

    deliveryStatus(params: SessionInputDeliveryStatusParams): SessionInputDeliveryStatusResult {
      return deps.store.deliveryStatus(
        {
          sessionKey: cleanRequiredString(params.sessionKey, "session input sessionKey"),
          idempotencyKey: cleanRequiredString(params.idempotencyKey, "session input idempotencyKey"),
        },
        { now: now() },
      );
    },

    deliver(params: DeliverSessionInputParams): DeliverSessionInputResult {
      return deliver(params);
    },

    /** Runtime-only authority seam. Public runtime delivery never calls this method. */
    deliverWithRunAuthority(
      params: DeliverSessionInputParams,
      runAuthority: SessionInputRunAuthority,
    ): DeliverSessionInputResult {
      return deliver(params, { runAuthority });
    },

    /** Runtime-only authorization seam. Public runtime callers cannot stamp rows. */
    deliverWithModelOverrideAuthorization(params: DeliverSessionInputParams): DeliverSessionInputResult {
      return deliver(params, { modelOverrideAuthorized: true });
    },

    /**
     * Runtime-only authorization seam for the owner's own message in a chat
     * another instance opened (`deliverA2aHostedOwnerSessionInput`, when the
     * person wrote it on an owner-bearing connection).
     */
    deliverWithOwnerTurnAuthorization(
      params: DeliverSessionInputParams,
      options: { modelOverrideAuthorized?: true } = {},
    ): DeliverSessionInputResult {
      return deliver(params, { ownerTurnAuthorized: true, ...options });
    },

    start(): void {
      if (started && !stopped) {
        return;
      }
      started = true;
      stopped = false;
      // The queue's true depth is its rows in 1p.db, read only when the queue
      // windows are (once a minute, and per system.queues.status).
      unregisterDepthProvider?.();
      unregisterDepthProvider = registerQueueDepthProvider(SESSION_INPUT_QUEUE_SERIES, () => deps.store.countQueued());
      unsubscribeUserMessages?.();
      unsubscribeUserMessages = deps.subscribeUserMessagePersisted?.(retireComposerRowOnEntry);
      unsubscribeCliTurnState?.();
      unsubscribeCliTurnState = deps.subscribeCliTurnState?.(handleCliTurnStateChange);
      // Defence in depth if start() is ever invoked from a request or turn scope; gateway boot runs outside one.
      pollTimer = withoutCallerScopes(() => setInterval(() => void drainNow(), pollMs));
      pollTimer.unref?.();
      // The prune is maintenance, not dispatch: a job on the gateway's
      // maintenance scheduler, first run at its start and then daily, so its
      // DELETE on 1p.db never shares a tick with another maintenance job. The
      // queue poll above stays on its own timer, because dispatch cannot wait
      // behind other jobs.
      try {
        unregisterReceiptPrune = registerMaintenanceJob({
          name: "session-input-receipt-prune",
          label: "Delivery receipt pruning",
          description:
            "Deletes old receipts of delivered chat messages, which are kept for a while so that no message is delivered twice.",
          intervalMs: RECEIPT_PRUNE_INTERVAL_MS,
          initialDelayMs: 0,
          run: () => deps.store.pruneReceipts(now() - receiptRetentionMs),
          onError: (error) => deps.logger.warn(`session input receipt cleanup failed: ${errorText(error)}`),
        });
      } catch (error) {
        // Only a second service started beside a running one gets here; the
        // queue still runs, and the first service's prune covers the table.
        deps.logger.warn(`session input receipt prune not scheduled: ${errorText(error)}`);
      }
      kick();
    },

    stop(): void {
      stopped = true;
      unregisterDepthProvider?.();
      unregisterDepthProvider = undefined;
      unsubscribeUserMessages?.();
      unsubscribeUserMessages = undefined;
      unsubscribeCliTurnState?.();
      unsubscribeCliTurnState = undefined;
      composerTurnsAwaitingEntry.clear();
      stoppingCliTurns.clear();
      sessionCliWaitReasons.clear();
      cliWatchedSessions.clear();
      inFlightComposerTurns.clear();
      if (pollTimer) {
        clearInterval(pollTimer);
      }
      pollTimer = undefined;
      unregisterReceiptPrune?.();
      unregisterReceiptPrune = undefined;
      if (kickHandle) {
        clearImmediate(kickHandle);
      }
      kickHandle = undefined;
      for (const timer of heartbeatTimers.values()) {
        clearInterval(timer);
      }
      heartbeatTimers.clear();
      for (const controller of deliveryControllers.values()) {
        controller.abort();
      }
      deliveryControllers.clear();
      for (const sessionKey of Array.from(streamWaiting.keys())) {
        abortStreamWait(sessionKey);
      }
      for (const sessionKey of Array.from(streamGrantedReleases.keys())) {
        releaseGrantedStream(sessionKey);
      }
      streamWaitFailure.clear();
      steerRetries.clear();
      resumedRows.clear();
      reofferingComposerSessions.clear();
      inFlightTurns.clear();
    },

    /** Deterministic test/diagnostic seam; ordinary callers only use deliver(). */
    async drainNow(): Promise<void> {
      await withoutCallerScopes(() => drainNow());
    },

    notifySessionTurnEnded(sessionKey: string): void {
      const cleanKey = cleanRequiredString(sessionKey, "sessionKey");
      deps.store.pullForwardComposerRowsWaitingForChat(cleanKey, now());
      reconcileCliTurnForOperator(cleanKey);
      kick();
    },

    withdrawWaitingTurnForOperator(sessionKey: string): boolean {
      return withdrawWaitingTurnForOperator(cleanRequiredString(sessionKey, "sessionKey"));
    },

    getComposerQueueSnapshot(sessionKey: string): QueueSnapshot {
      return readComposerSnapshot(cleanRequiredString(sessionKey, "sessionKey"));
    },

    enqueueComposerMessage(params: {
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
    }): {
      status: "queued" | "duplicate" | "processed" | "dropped";
      deliveryId: string;
      item?: ServerComposerQueueItem;
      queue: QueueSnapshot;
    } {
      const sessionKey = cleanRequiredString(params.delivery.sessionKey, "sessionKey");
      const idempotencyKey = cleanRequiredString(params.delivery.idempotencyKey, "idempotencyKey");
      // A stored authorization applies only to a turn the row starts, never to one it joins.
      const effectiveSteerMode: SessionInputSteerMode =
        params.modelOverrideAuthorized || params.poolOverrideAuthorized ? "defer" : params.steerMode;
      const result = deps.store.enqueueComposerMessage({
        delivery: {
          ...params.delivery,
          sessionKey,
          idempotencyKey,
        },
        displayText: params.displayText,
        attachments: params.attachments,
        steerMode: effectiveSteerMode,
        ...(params.modelOverrideAuthorized ? { modelOverrideAuthorized: true } : {}),
        ...(params.poolOverrideAuthorized ? { poolOverrideAuthorized: true } : {}),
        ...(params.ownerTurnAuthorized ? { ownerTurnAuthorized: true } : {}),
        ...(params.steerProvenance ? { steerProvenance: params.steerProvenance } : {}),
        ...(params.operatorConnection ? { operatorConnection: true as const } : {}),
        ...(params.operatorConnection && params.primaryOperatorQueued ? { primaryOperatorQueued: true as const } : {}),
        ...(params.operatorConnection && params.gatewayClientScopes?.length
          ? { gatewayClientScopes: [...params.gatewayClientScopes] }
          : {}),
        ...(params.operatorConnection && params.gatewayClientDeviceId?.trim()
          ? { gatewayClientDeviceId: params.gatewayClientDeviceId.trim() }
          : {}),
        ...(params.cardPressAccepted ? { cardPressAccepted: true as const } : {}),
        ...(params.composerAuthor ? { composerAuthor: params.composerAuthor } : {}),
        now: now(),
      });
      if (result.status === "queued") {
        reconcileCliTurnForOperator(sessionKey, { publish: false });
      }
      const queue = result.status === "queued" ? publishComposerSnapshot(sessionKey) : readComposerSnapshot(sessionKey);
      if (result.status === "queued") {
        queueEnqueued(SESSION_INPUT_QUEUE_SERIES);
        // The ones refused or released before are offered again with it.
        offerWaitingComposerRows(sessionKey);
        pullOutageHeadForward(sessionKey, result.deliveryId);
        kick();
      }
      const item = queue.items.find((entry) => entry.deliveryId === result.deliveryId);
      return {
        status: result.status,
        deliveryId: result.deliveryId,
        ...(item ? { item } : {}),
        queue,
      };
    },

    upsertComposerSessionSettings(params: {
      sessionKey: string;
      idempotencyKey: string;
      patch: Record<string, unknown>;
      unsetFields?: readonly string[];
      author: ComposerRowAuthor;
    }): {
      status: "queued" | "merged" | "removed" | "noop" | "duplicate" | "processed" | "dropped";
      deliveryId?: string;
      item?: ServerComposerQueueItem;
      queue: QueueSnapshot;
    } {
      const sessionKey = cleanRequiredString(params.sessionKey, "sessionKey");
      const idempotencyKey = cleanRequiredString(params.idempotencyKey, "idempotencyKey");
      const applyingIds = new Set<string>();
      for (const [deliveryId, live] of liveComposerStates) {
        if (live.state === "applying") {
          applyingIds.add(deliveryId);
        }
      }
      const result = deps.store.upsertComposerSessionSettings({
        sessionKey,
        idempotencyKey,
        patch: params.patch,
        unsetFields: params.unsetFields,
        author: params.author,
        nonMergeableDeliveryIds: applyingIds,
        now: now(),
      });
      const mutated = result.status === "queued" || result.status === "merged" || result.status === "removed";
      if (mutated) {
        reconcileCliTurnForOperator(sessionKey, { publish: false });
      }
      const queue = mutated ? publishComposerSnapshot(sessionKey) : readComposerSnapshot(sessionKey);
      if (mutated) {
        kick();
      }
      const item = result.deliveryId ? queue.items.find((entry) => entry.deliveryId === result.deliveryId) : undefined;
      return {
        status: result.status,
        ...(result.deliveryId ? { deliveryId: result.deliveryId } : {}),
        ...(item ? { item } : {}),
        queue,
      };
    },

    editComposerItem(params: {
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
    }):
      | { ok: true; item: ServerComposerQueueItem; queue: QueueSnapshot }
      | {
          ok: false;
          reason: "started" | "read" | "processed" | "dropped" | "missing" | "not_author" | "card_answer";
          queue: QueueSnapshot;
        } {
      const sessionKey = cleanRequiredString(params.sessionKey, "sessionKey");
      const idempotencyKey = cleanRequiredString(params.idempotencyKey, "idempotencyKey");
      const existing = deps.store.findComposerItemByKey(sessionKey, idempotencyKey);
      if (existing) {
        const live = liveComposerStates.get(existing.deliveryId);
        if (live?.agentRead || live?.state === "read") {
          return {
            ok: false,
            reason: "read",
            queue: readComposerSnapshot(sessionKey),
          };
        }
        if (live || dispatchedDeliveries.has(existing.deliveryId)) {
          return {
            ok: false,
            reason: "started",
            queue: readComposerSnapshot(sessionKey),
          };
        }
      }
      const nonEditableIds = new Set<string>([
        ...liveComposerStates.keys(),
        ...dispatchedDeliveries,
        ...inFlight.keys(),
        ...inFlightInterrupts.keys(),
      ]);
      const result = deps.store.editComposerItem({
        sessionKey,
        idempotencyKey,
        text: params.text,
        displayText: params.displayText,
        ...(params.steerProvenance ? { steerProvenance: params.steerProvenance } : {}),
        ...(params.operatorConnection ? { operatorConnection: true as const } : {}),
        ...(params.operatorConnection && params.primaryOperatorQueued ? { primaryOperatorQueued: true as const } : {}),
        ...(params.operatorConnection && params.gatewayClientScopes?.length
          ? { gatewayClientScopes: [...params.gatewayClientScopes] }
          : {}),
        ...(params.operatorConnection && params.gatewayClientDeviceId?.trim()
          ? { gatewayClientDeviceId: params.gatewayClientDeviceId.trim() }
          : {}),
        ...(params.keepsPoolStamp ? { keepsPoolStamp: true as const } : {}),
        ...(params.keepsModelStamp ? { keepsModelStamp: true as const } : {}),
        editor: params.editor,
        nonEditableDeliveryIds: nonEditableIds,
        now: now(),
      });
      if (!result.ok) {
        return {
          ok: false,
          reason: result.reason,
          queue: readComposerSnapshot(sessionKey),
        };
      }
      reconcileCliTurnForOperator(sessionKey, { publish: false });
      const queue = publishComposerSnapshot(sessionKey);
      const item = queue.items.find((entry) => entry.deliveryId === result.item.deliveryId)!;
      return { ok: true, item, queue };
    },

    removeComposerItem(params: { sessionKey: string; idempotencyKey: string; editor: ComposerRowEditor }):
      | {
          cancelled: true;
          deliveryId: string;
          removedKind: ComposerQueueItemKind;
          removedPatch?: Record<string, unknown>;
          queue: QueueSnapshot;
        }
      | {
          cancelled: false;
          deliveryId?: string;
          reason: "read" | "stopping" | "started" | "processed" | "dropped" | "missing" | "not_author";
          queue: QueueSnapshot;
        } {
      const sessionKey = cleanRequiredString(params.sessionKey, "sessionKey");
      const idempotencyKey = cleanRequiredString(params.idempotencyKey, "idempotencyKey");
      const existing = deps.store.findComposerItemByKey(sessionKey, idempotencyKey);
      // Before any withdrawal or abort below: someone else's row is left exactly as it is, steer and run included.
      if (
        existing &&
        !composerRowTouchableBy({ itemKind: existing.itemKind ?? "message", payload: existing.payload }, params.editor)
      ) {
        return {
          cancelled: false,
          deliveryId: existing.deliveryId,
          reason: "not_author",
          queue: readComposerSnapshot(sessionKey),
        };
      }
      if (existing) {
        const live = liveComposerStates.get(existing.deliveryId);
        if (existing.itemKind === "session-settings" && live?.state === "applying") {
          return {
            cancelled: false,
            deliveryId: existing.deliveryId,
            reason: "started",
            queue: readComposerSnapshot(sessionKey),
          };
        }
        if (live?.agentRead || live?.state === "read") {
          return {
            cancelled: false,
            deliveryId: existing.deliveryId,
            reason: "read",
            queue: readComposerSnapshot(sessionKey),
          };
        }
        if (dispatchedDeliveries.has(existing.deliveryId)) {
          const steer = deps.withdrawSteer?.(existing.deliveryId) ?? "unknown";
          if (steer !== "withdrawn") {
            if (steer === "read") {
              setLiveComposerState(existing, { state: "read", agentRead: true });
            }
            return {
              cancelled: false,
              deliveryId: existing.deliveryId,
              reason: steer === "read" || steer === "stopping" ? steer : "started",
              queue: readComposerSnapshot(sessionKey),
            };
          }
        }
        if (armedDeliveries.has(existing.deliveryId)) {
          deps.releaseArmedSteer?.(existing);
          armedDeliveries.delete(existing.deliveryId);
        }
        liveComposerStates.delete(existing.deliveryId);
        deliveryControllers.get(existing.deliveryId)?.abort(new Error("composer queue item removed"));
        releaseGrantedStream(sessionKey, existing.deliveryId);
        streamWaitFailure.delete(existing.deliveryId);
        if (streamWaiting.get(sessionKey)?.deliveryId === existing.deliveryId) {
          abortStreamWait(sessionKey);
        }
      }
      const removed = deps.store.removeComposerItem({ sessionKey, idempotencyKey, editor: params.editor, now: now() });
      if (!removed.cancelled) {
        return {
          cancelled: false,
          ...(removed.deliveryId ? { deliveryId: removed.deliveryId } : {}),
          reason: removed.reason,
          queue: readComposerSnapshot(sessionKey),
        };
      }
      reconcileCliTurnForOperator(sessionKey, { publish: false });
      const queue = publishComposerSnapshot(sessionKey);
      kick();
      return {
        cancelled: true,
        deliveryId: removed.deliveryId,
        removedKind: removed.removedKind,
        ...(removed.removedPatch ? { removedPatch: removed.removedPatch } : {}),
        queue,
      };
    },

    clearComposerQueue(params: { sessionKey: string; editor: ComposerRowEditor }): {
      removedCount: number;
      keptNotAuthorCount: number;
      queue: QueueSnapshot;
    } {
      const sessionKey = cleanRequiredString(params.sessionKey, "sessionKey");
      const excludeDeliveryIds = new Set<string>([
        ...liveComposerStates.keys(),
        ...dispatchedDeliveries,
        ...inFlight.keys(),
        ...inFlightInterrupts.keys(),
      ]);
      const result = deps.store.clearComposerQueue({
        sessionKey,
        editor: params.editor,
        excludeDeliveryIds,
        now: now(),
      });
      if (result.removedCount > 0) {
        reconcileCliTurnForOperator(sessionKey, { publish: false });
      }
      const queue = result.removedCount > 0 ? publishComposerSnapshot(sessionKey) : readComposerSnapshot(sessionKey);
      return { removedCount: result.removedCount, keptNotAuthorCount: result.keptNotAuthorCount, queue };
    },

    pauseComposerQueue(params: {
      sessionKey: string;
      pauseReason?: ComposerQueuePauseReason;
      revertUnread?: boolean;
      /** The queue goes on in the same step (a Stop): nobody is shown the pause. */
      unannounced?: boolean;
    }): { ok: true; queue: QueueSnapshot } {
      const sessionKey = cleanRequiredString(params.sessionKey, "sessionKey");
      const pauseReason = params.pauseReason ?? "user";
      if (params.revertUnread) {
        const items = deps.store.listComposerItems(sessionKey);
        const revertedIds: string[] = [];
        for (const item of items) {
          const live = liveComposerStates.get(item.deliveryId);
          const isArmed = armedDeliveries.has(item.deliveryId);
          const isDispatched = dispatchedDeliveries.has(item.deliveryId);
          if (!live && !isArmed && !isDispatched) {
            continue;
          }
          if (live?.agentRead || live?.state === "read") {
            continue;
          }
          if (item.itemKind === "session-settings" && live?.state === "applying") {
            continue;
          }
          if (isDispatched) {
            const steer = deps.withdrawSteer?.(item.deliveryId) ?? "unknown";
            if (steer === "withdrawn") {
              liveComposerStates.delete(item.deliveryId);
              deliveryControllers.get(item.deliveryId)?.abort(new Error("composer queue paused on abort"));
              revertedIds.push(item.deliveryId);
            } else if (steer === "read") {
              liveComposerStates.set(item.deliveryId, { state: "read", agentRead: true });
            }
            continue;
          }
          if (isArmed) {
            deps.releaseArmedSteer?.(item);
            armedDeliveries.delete(item.deliveryId);
          }
          liveComposerStates.delete(item.deliveryId);
          deliveryControllers.get(item.deliveryId)?.abort(new Error("composer queue paused on abort"));
          revertedIds.push(item.deliveryId);
        }
        deps.store.revertComposerRowsToPaused({
          sessionKey,
          deliveryIds: revertedIds,
          pauseReason,
          now: now(),
        });
      } else {
        deps.store.setComposerQueuePaused({
          sessionKey,
          paused: true,
          pauseReason,
          now: now(),
        });
      }
      reconcileCliTurnForOperator(sessionKey, { publish: false });
      const queue = params.unannounced ? readComposerSnapshot(sessionKey) : publishComposerSnapshot(sessionKey);
      if (streamWaiting.get(sessionKey)?.composerItem) {
        abortStreamWait(sessionKey);
      }
      return { ok: true, queue };
    },

    resumeComposerQueue(params: {
      sessionKey: string;
      /** A message that failed stays held: a Stop is no *Try again*. */
      keepFailed?: boolean;
      /** Only an operator Stop withdraws a waiting non-composer turn ahead of waiting operator messages. */
      withdrawWaitingTurn?: boolean;
      /** Retry this one failed message only, leaving any other failed rows held. */
      idempotencyKey?: string;
    }): { ok: true; queue: QueueSnapshot } {
      const sessionKey = cleanRequiredString(params.sessionKey, "sessionKey");
      const at = now();
      if (params.idempotencyKey !== undefined) {
        const idempotencyKey = cleanRequiredString(params.idempotencyKey, "idempotencyKey");
        const { retried } = deps.store.retryComposerItem({ sessionKey, idempotencyKey, now: at });
        if (!retried) {
          return { ok: true, queue: readComposerSnapshot(sessionKey) };
        }
        reconcileCliTurnForOperator(sessionKey, { publish: false });
        const queue = publishComposerSnapshot(sessionKey);
        steerComposerHead(sessionKey);
        kick();
        return { ok: true, queue };
      }
      deps.store.setComposerQueuePaused({
        sessionKey,
        paused: false,
        pauseReason: null,
        ...(params.keepFailed ? { keepFailed: true } : {}),
        now: at,
      });
      deps.store.releaseCooldownWait(sessionKey, at);
      deps.store.pullForwardComposerRowsWaitingForChat(sessionKey, at);
      rememberResumedRows(sessionKey);
      reconcileCliTurnForOperator(sessionKey, { publish: false });
      const queue = publishComposerSnapshot(sessionKey);
      if (params.withdrawWaitingTurn) {
        withdrawWaitingTurnForOperator(sessionKey);
      }
      steerComposerHead(sessionKey);
      kick();
      return { ok: true, queue };
    },

    releaseCooldownWait(sessionKey: string): number {
      const cleanKey = cleanRequiredString(sessionKey, "sessionKey");
      const released = deps.store.releaseCooldownWait(cleanKey, now());
      if (released > 0) {
        kick();
      }
      return released;
    },

    clearCooldownWaitOnStop(sessionKey: string): ClearCooldownWaitOnStopResult {
      const cleanKey = cleanRequiredString(sessionKey, "sessionKey");
      return deps.store.clearCooldownWaitOnStop(cleanKey, now());
    },

    listHeldInboxItems(options?: { requestIds?: readonly string[]; heldOnly?: boolean }): QueuedSessionInput[] {
      return deps.store.listHeldInboxItems({ ...options, now: now() });
    },

    retryHeldInboxItem(params: { requestId: string; idempotencyKey?: string; deliveryId?: string }) {
      const result = deps.store.retryHeldInboxItem({ ...params, now: now() });
      if (result.retried) {
        if (outageWaiting.get(result.sessionKey) === result.deliveryId) {
          outageWaiting.delete(result.sessionKey);
          lastPullForward.delete(result.sessionKey);
        }
        kick();
      }
      return result;
    },

    reorderComposerQueue(params: { sessionKey: string; orderedIds: readonly string[]; editor: ComposerRowEditor }): {
      ok: true;
      queue: QueueSnapshot;
    } {
      const sessionKey = cleanRequiredString(params.sessionKey, "sessionKey");
      const nonEditableDeliveryIds = new Set<string>([
        ...liveComposerStates.keys(),
        ...dispatchedDeliveries,
        ...inFlight.keys(),
        ...inFlightInterrupts.keys(),
      ]);
      deps.store.reorderComposerQueue({
        sessionKey,
        orderedIds: params.orderedIds,
        editor: params.editor,
        nonEditableDeliveryIds,
        now: now(),
      });
      const queue = publishComposerSnapshot(sessionKey);
      if (streamWaiting.get(sessionKey)?.composerItem) {
        abortStreamWait(sessionKey);
      }
      return { ok: true, queue };
    },

    async waitForIdle(): Promise<void> {
      while (true) {
        if (
          inFlight.size > 0 ||
          inFlightInterrupts.size > 0 ||
          inFlightReconciles.size > 0 ||
          streamWaiting.size > 0 ||
          settlingStreamWaits.size > 0
        ) {
          await Promise.allSettled([
            ...inFlight.values(),
            ...inFlightInterrupts.values(),
            ...inFlightReconciles.values(),
            ...[...streamWaiting.values()].map((entry) => entry.task),
            ...settlingStreamWaits.values(),
          ]);
          continue;
        }
        if (draining || kickHandle) {
          await new Promise<void>((resolve) => setImmediate(resolve));
          continue;
        }
        return;
      }
    },
  };
}
