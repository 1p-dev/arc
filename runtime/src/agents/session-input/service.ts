import { randomUUID } from "node:crypto";
import { registerMaintenanceJob } from "../../gateway/maintenance-scheduler.js";
import { formatValidationErrors, validateSessionOverrides } from "../../gateway/protocol/index.js";
import { isSidekickStreamLimitError } from "../../infra/node-process-stream-call.js";
import { queueEnqueued, queueFinished, queueStarted, registerQueueDepthProvider } from "../../infra/queue-metrics.js";
import { withTimeout } from "../../infra/timeout.js";
import { withoutPluginRuntimeGatewayRequestScope } from "../../plugins/runtime/gateway-request-scope.js";
import { isHostedOwnerInputProvenance } from "../../sessions/input-provenance.js";
import { INBOUND_SYSTEM_ENTRY_TYPE_VALUES, SYSTEM_SEVERITY_VALUES } from "../../sessions/system-entry.js";
import { normalizeTeamChatRunContext } from "../../sessions/team-chat.js";
import { isSessionWriteLockTimeoutError } from "../session-write-lock.js";
import type { MidTurnSteerLostReason, MidTurnSteerWithdrawal } from "../steering-pending.js";
import { withoutTurnUseScope } from "../turn-use-scope.js";
import {
  DEFAULT_OUTAGE_RETRY_POLICY,
  isModelOutageFailure,
  type OutageRetryPolicy,
  outageRetryAt,
  readCooldownWaitResetAtFromError,
} from "./outage-retry.js";
import type { SessionInputQueueStore } from "./store.js";
import {
  hasTrustedModelOverrideAuthorization,
  hasTrustedOwnerRunAuthority,
  hasTrustedOwnerTurnAuthorization,
  isSessionInputOnceRetryKey,
  requestsSessionModelOverride,
  sessionInputLockRetryKey,
  sessionInputStreamLimitRetryKey,
} from "./types.js";
import type {
  CancelSessionInputParams,
  CancelSessionInputResult,
  DeliverSessionInputParams,
  DeliverSessionInputResult,
  QueuedSessionInput,
  SessionInput,
  SessionInputDeliveryStatusParams,
  SessionInputDeliveryStatusResult,
  SessionInputRunAuthority,
  SessionInputSteerMode,
  SessionInputSteerRetry,
  StoredSessionInputPayload,
} from "./types.js";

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
  /** The armed steer was never collected: the queued-turn fallback applies. */
  onExpired?: () => void;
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
  /** Idle/busy fallback. This must wait for the queued agent run to finish. */
  runTurn: (item: QueuedSessionInput, signal: AbortSignal, onDispatchStart: () => void) => Promise<void>;
  /** Best-effort visible warning before a terminal item is discarded. */
  appendFailureNotice: (item: QueuedSessionInput, attempts: number) => Promise<void>;
  /**
   * Best-effort word to whoever sent a terminal item, when it has a sender to tell (a teammate's message: T-1206).
   * Called beside `appendFailureNotice`, bounded by the same timeout; the item is discarded either way.
   */
  notifySender?: (item: QueuedSessionInput, attempts: number) => Promise<void>;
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

function cleanRequiredString(value: unknown, label: string): string {
  if (typeof value !== "string" || !value.trim()) {
    throw new Error(`${label} is required`);
  }
  return value.trim();
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

function assertInput(input: unknown): asserts input is SessionInput {
  if (!isPlainObject(input)) {
    throw new Error("session input must be an object");
  }
  if (input.kind === "user") {
    cleanRequiredString(input.text, "session input text");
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

function validateStoredPayload(payload: unknown): payload is StoredSessionInputPayload {
  if (!isPlainObject(payload) || payload.version !== 1) {
    return false;
  }
  try {
    assertInput(payload.input);
    assertOrigin(payload.origin);
    assertDelivery(payload.delivery);
  } catch {
    return false;
  }
  return (
    (payload.runDispatchId === undefined ||
      (typeof payload.runDispatchId === "string" && payload.runDispatchId.trim().length > 0)) &&
    (payload.steerMode === undefined ||
      payload.steerMode === "allow" ||
      payload.steerMode === "defer" ||
      payload.steerMode === "interrupt") &&
    (payload.consumeOnClaim === undefined || payload.consumeOnClaim === true) &&
    (payload.steerMode !== "interrupt" ||
      (isInterruptEligibleInput(payload.input) && payload.consumeOnClaim === undefined)) &&
    (payload.runAuthority === undefined || hasTrustedOwnerRunAuthority(payload)) &&
    (payload.modelOverrideAuthorized === undefined || hasTrustedModelOverrideAuthorization(payload)) &&
    (payload.ownerTurnAuthorized === undefined || hasTrustedOwnerTurnAuthorization(payload))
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
  // In-process only, by design: a restart loses the budget and the item falls
  // back to the queued turn exactly as it did before old tracker #627.
  const steerRetries = new Map<string, SessionInputSteerRetry>();
  const heartbeatTimers = new Map<string, NodeJS.Timeout>();
  const deliveryControllers = new Map<string, AbortController>();
  const dispatchedDeliveries = new Set<string>();
  const armedDeliveries = new Map<string, QueuedSessionInput>();
  const inFlightSessions = new Set<string>();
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
    }
  };

  const deadLetter = async (item: QueuedSessionInput, attempts: number): Promise<void> => {
    try {
      // Stop waiting only: the notice writer takes no signal, so it may still land late.
      await withTimeout(() => deps.appendFailureNotice(item, attempts), {
        timeoutMs: deadLetterTimeoutMs,
        label: "failure notice",
      });
    } catch (error) {
      deps.logger.warn(
        `session input failure notice could not be appended: deliveryId=${item.deliveryId} ${errorText(error)}`,
      );
    }
    try {
      const notifySender = deps.notifySender;
      if (notifySender) {
        await withTimeout(() => notifySender(item, attempts), {
          timeoutMs: deadLetterTimeoutMs,
          label: "sender notice",
        });
      }
    } catch (error) {
      deps.logger.warn(
        `session input sender notice could not be queued: deliveryId=${item.deliveryId} ${errorText(error)}`,
      );
    } finally {
      // A broken notice writer must never wedge this queue. The compact receipt
      // keeps callback retries idempotent while the raw payload is removed.
      finish(item, "dropped");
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
    opts?: { confirmedUnpersisted?: boolean },
  ): Promise<void> => {
    if (stopped) {
      return;
    }
    if (item.consumedOnClaim) {
      if (requeueConsumeOnClaimOnce(item, error, opts)) {
        return;
      }
      deps.logger.warn(
        `consume-on-claim session input failed and will not be retried: deliveryId=${item.deliveryId} sessionKey=${item.sessionKey} ${errorText(error)}`,
      );
      return;
    }
    const nextAttempts = item.attempts + 1;
    const failedAt = now();
    // Known-reset account cooldown wait (T-1210): hold an unpersisted input
    // until the reset rather than burning the 10-minute outage retry cap or
    // dead-lettering it. A persisted input already exited above via hasPersisted.
    const cooldownResetAt = readCooldownWaitResetAtFromError(error, failedAt);
    if (cooldownResetAt !== undefined && nextAttempts < outagePolicy.maxAttempts) {
      const retryAt = cooldownResetAt + 1_000;
      const failure = errorText(error);
      const recordedAttempts = deps.store.recordFailure({
        deliveryId: item.deliveryId,
        owner,
        now: failedAt,
        retryAt,
        error: failure,
        terminal: false,
      });
      if (recordedAttempts !== null) {
        deps.logger.info?.(
          `evt=session-input-cooldown-wait deliveryId=${item.deliveryId} sessionKey=${item.sessionKey} ` +
            `attempts=${recordedAttempts} retryAt=${new Date(retryAt).toISOString()}`,
        );
      }
      return;
    }
    // No model could serve the turn, for a reason that passes: wait it out for minutes, not seconds (T-1206).
    const outage = isModelOutageFailure(error);
    const outageAt = outage
      ? outageRetryAt({
          attempts: nextAttempts,
          createdAt: item.createdAt,
          now: failedAt,
          ordinaryMaxAttempts: maxAttempts,
          policy: outagePolicy,
        })
      : null;
    const terminal = outage ? outageAt === null : nextAttempts >= maxAttempts;
    const retryInMs = outageAt !== null ? Math.max(1, outageAt - failedAt) : Math.max(1, retryDelayMs(nextAttempts));
    const failure = errorText(error);
    const recordedAttempts = deps.store.recordFailure({
      deliveryId: item.deliveryId,
      owner,
      now: failedAt,
      retryAt: failedAt + (terminal ? 0 : retryInMs),
      error: failure,
      terminal,
    });
    if (recordedAttempts === null) {
      return;
    }
    if (!terminal) {
      if (outage) {
        outageWaiting.set(item.sessionKey, item.deliveryId);
      }
      deps.logger.info?.(
        `evt=session-input-retry deliveryId=${item.deliveryId} sessionKey=${item.sessionKey} attempts=${recordedAttempts} ` +
          `retryInMs=${retryInMs}${outage ? " outage=true" : ""} error=${JSON.stringify(failure.slice(0, 200))}`,
      );
    }
    if (terminal) {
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
  const checkDropBeforeDelivery = (item: QueuedSessionInput): "keep" | "dropped" | { error: unknown } => {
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
    return "dropped";
  };

  const processOne = async (item: QueuedSessionInput): Promise<void> => {
    if (await discardedBeforeHalt(item)) {
      return;
    }
    if (await heldAfterHalt(item)) {
      return;
    }
    if (!validateStoredPayload(item.payload)) {
      await fail(item, new Error("stored session input payload is invalid"));
      return;
    }
    if (item.attempts >= claimAttemptLimit) {
      await deadLetter(item, item.attempts);
      return;
    }

    const controller = new AbortController();
    deliveryControllers.set(item.deliveryId, controller);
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
      try {
        if (await deps.hasPersisted(item)) {
          finish(item, "processed");
          return;
        }
      } catch (error) {
        if (error instanceof SessionInputPersistenceRepairError) {
          await fail(item, error);
          return;
        }
        deps.logger.debug?.(
          `session input persistence preflight failed: deliveryId=${item.deliveryId} ${errorText(error)}`,
        );
      }

      const beforeSteer = checkDropBeforeDelivery(item);
      if (beforeSteer === "dropped") {
        return;
      }
      if (beforeSteer !== "keep") {
        await fail(item, beforeSteer.error);
        return;
      }

      // True while the steering handler holds this input for the next run on
      // the session rather than for a run that is streaming now.
      let armed = false;
      let droppedReason: string | undefined;
      const steerOutcome =
        item.payload.steerMode === "defer"
          ? "not-active"
          : await new Promise<"not-active" | "drained" | "dropped" | MidTurnSteerLostReason | "stopped">((resolve) => {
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
              try {
                let refusalReason: string | undefined;
                const accepted = deps.trySteer(item, {
                  onDrained: () => settle("drained"),
                  onLost: (reason) => settle(reason),
                  onQueued: () => {
                    armedDeliveries.delete(item.deliveryId);
                    dispatchedDeliveries.add(item.deliveryId);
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
                  onExpired: () => settle("not-active"),
                  onRefused: (reason) => {
                    refusalReason = reason;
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
            });
      if (armed) {
        armedDeliveries.delete(item.deliveryId);
        // Whatever happens next -- the steer drained, it expired into a turn,
        // the delivery was cancelled -- nothing may collect it a second time.
        deps.releaseArmedSteer?.(item);
      }

      if (stopped || steerOutcome === "stopped") {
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
        finish(item, "processed");
        return;
      }
      if (steerOutcome === "ended" || steerOutcome === "aborted" || steerOutcome === "timed_out") {
        if (holdForNextProcess(item, `steer-${steerOutcome}`)) {
          return;
        }
        await fail(item, new Error(`active steer was lost (${steerOutcome})`));
        return;
      }
      // A stop began cutting this session's turn after the row was claimed (the
      // steer found no run because it was just cut): back on the queue, held
      // until the halt is done and the row is dropped, not run by the session
      // that was stopped.
      if (isHeldByHalt(item)) {
        deps.store.releaseClaim({ deliveryId: item.deliveryId, owner, now: now() });
        return;
      }
      // Claimed before the drain began: dispatching now only earns a refusal.
      if (holdForNextProcess(item, "before-dispatch")) {
        return;
      }
      const beforeDispatch = checkDropBeforeDelivery(item);
      if (beforeDispatch === "dropped") {
        return;
      }
      if (beforeDispatch !== "keep") {
        await fail(item, beforeDispatch.error);
        return;
      }

      trace("dispatch", item, "fifo");
      try {
        await deps.runTurn(item, controller.signal, () => {
          dispatchedDeliveries.add(item.deliveryId);
          releaseCapacity(item.deliveryId);
        });
        finish(item, "processed");
      } catch (error) {
        let confirmedUnpersisted = false;
        try {
          if (await deps.hasPersisted(item)) {
            // The turn entered transcript history, so it was consumed even if
            // the provider later failed. Retrying would duplicate user input.
            finish(item, "processed");
            return;
          }
          confirmedUnpersisted = true;
        } catch (persistenceError) {
          if (persistenceError instanceof SessionInputPersistenceRepairError) {
            await fail(item, persistenceError);
            return;
          }
          // Without durable proof, use the bounded retry path below.
        }
        if (holdForNextProcess(item, "turn-failed-during-drain")) {
          return;
        }
        await fail(item, error, { confirmedUnpersisted });
      }
    } finally {
      if (heartbeat) {
        clearInterval(heartbeat);
      }
      heartbeatTimers.delete(item.deliveryId);
      deliveryControllers.delete(item.deliveryId);
      armedDeliveries.delete(item.deliveryId);
      dispatchedDeliveries.delete(item.deliveryId);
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
   * @param onSteerPushed Called once the batch is on pi's steering queue for a
   *   live run. From that instant the next interrupt worker for this session may
   *   run: pi's own queue is FIFO within a run, so a later push cannot overtake
   *   this one, and waiting for the model to reach the drain seam only delays
   *   the next message by a whole reply cycle.
   */
  const processInterrupt = async (deliveryId: string, onSteerPushed?: () => void): Promise<void> => {
    // A drain claims nothing: the row waits in the queue for the next process.
    if (!started || stopped || isGatewayDraining()) {
      return;
    }
    const item = deps.store.claimForInterrupt({
      deliveryId,
      owner,
      now: now(),
      leaseMs,
    });
    if (!item) {
      return;
    }
    trace("claim", item, "interrupt", `attempts=${item.attempts}`);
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
      !validateStoredPayload(item.payload) ||
      item.payload.steerMode !== "interrupt" ||
      !isInterruptEligibleInput(item.payload.input) ||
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
        try {
          let refusalReason: string | undefined;
          const accepted = deps.trySteer(item, {
            onDrained: () => settle("drained"),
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
            // Nothing collected it and the lane went quiet: this attempt
            // refused, so the retry budget and the FIFO fallback run as before.
            onExpired: () => settle("not-active"),
            onRefused: (reason) => {
              refusalReason = reason;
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
            }
          } else {
            settle("not-active");
          }
        } catch (error) {
          deps.logger.debug?.(
            `session input interrupt steer failed; preserving FIFO fallback: deliveryId=${item.deliveryId} ${errorText(error)}`,
          );
          settle("rejected");
        }
      });

    try {
      // The claim and its heartbeat are held across every attempt, so a retry
      // never releases the row back into the FIFO drain mid-loop. Exhausting
      // the budget lands on exactly the fallback this path always had.
      let attemptsLeft = steerRetries.get(item.deliveryId)?.attempts ?? 0;
      for (;;) {
        try {
          if (await deps.hasPersisted(item)) {
            finish(item, "processed");
            return;
          }
        } catch (error) {
          deps.logger.debug?.(
            `session input interrupt persistence preflight failed: deliveryId=${item.deliveryId} ${errorText(error)}`,
          );
        }

        const beforeSteer = checkDropBeforeDelivery(item);
        if (beforeSteer === "dropped") {
          return;
        }
        if (beforeSteer !== "keep") {
          break;
        }

        const outcome = await attemptSteer();
        if (armed) {
          armedDeliveries.delete(item.deliveryId);
          // Whatever happened next -- drained, expired, cancelled -- nothing
          // may collect this batch a second time.
          deps.releaseArmedSteer?.(item);
        }

        if (stopped || outcome === "stopped") {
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
          finish(item, "processed");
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
      releaseInterrupt(item);
      kick();
    } finally {
      steerRetries.delete(item.deliveryId);
      clearInterval(heartbeat);
      heartbeatTimers.delete(item.deliveryId);
      deliveryControllers.delete(item.deliveryId);
      armedDeliveries.delete(item.deliveryId);
      dispatchedDeliveries.delete(item.deliveryId);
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

  const kickInterrupt = (deliveryId: string, sessionKey: string): void => {
    if (!started || stopped || inFlightInterrupts.has(deliveryId)) {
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
    queueEnqueued(SESSION_INPUT_INTERRUPT_SERIES);
    const task = withoutCallerScopes(() =>
      (previous ?? Promise.resolve())
        .then(() => {
          workerStartedAt = now();
          queueStarted(SESSION_INPUT_INTERRUPT_SERIES, workerStartedAt - chainedAt);
          return processInterrupt(deliveryId, () => releaseChain());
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
        .finally(() => {
          queueFinished(SESSION_INPUT_INTERRUPT_SERIES, now() - workerStartedAt);
          // A worker that never pushed (refused, armed then expired, cancelled,
          // stopped) releases its link here instead.
          releaseChain();
          inFlightInterrupts.delete(deliveryId);
          // Only the tail clears the chain: an earlier link finishing must not
          // drop the entry a later one is queued behind.
          if (interruptChainTails.get(sessionKey) === deliveryId) {
            interruptChainTails.delete(sessionKey);
            interruptChains.delete(sessionKey);
          }
        }),
    );
    interruptChains.set(sessionKey, chainLink);
    // `waitForIdle` and shutdown still await the WHOLE worker, not the link.
    inFlightInterrupts.set(deliveryId, task);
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

  // The queue logged nothing while an item waited, so a 13-minute starvation
  // left no trace in the journal (old tracker #595). This makes the wait
  // visible without spamming: at most one line per interval while blocked.
  let lastWaitLogAt = 0;
  const logBlockedWaiters = (): void => {
    let waiting: number;
    try {
      waiting = deps.store.countReadyHeads({
        now: now(),
        excludeSessionKeys: [...inFlightSessions],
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
  };

  const drainNow = async (): Promise<void> => {
    // Once the gateway drains for a stop or a restart, anything claimed now
    // would only be refused (mai, 2026-11-10): what arrives waits in 1p.db, and
    // the next process delivers it when it starts the queue.
    if (!started || stopped || draining || isGatewayDraining()) {
      return;
    }
    draining = true;
    try {
      // Capacity now bounds concurrent DISPATCH, not concurrent run-lifetime: a
      // slot is held only until its turn dispatches (see `capacityHeld`).
      const capacity = maxConcurrent() - capacityHeld.size;
      if (capacity <= 0) {
        logBlockedWaiters();
      } else {
        const claimed = deps.store.claimReadyHeads({
          owner,
          now: now(),
          leaseMs,
          limit: capacity,
          excludeSessionKeys: [...inFlightSessions, ...heldByHalt()],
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
          const task = processOne(item)
            .catch((error) => {
              deps.logger.warn(
                `session input worker failed unexpectedly: deliveryId=${item.deliveryId} ${errorText(error)}`,
              );
            })
            .finally(() => {
              queueFinished(SESSION_INPUT_QUEUE_SERIES, now() - claimedAt);
              inFlight.delete(item.deliveryId);
              inFlightSessions.delete(item.sessionKey);
              // Belt-and-braces: an item that ended before it ever dispatched
              // (persistence short-circuit, failure, dead-letter) still frees its
              // slot here. A dispatched item was already removed.
              capacityHeld.delete(item.deliveryId);
              kick();
            });
          inFlight.set(item.deliveryId, task);
        }
      }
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
      steerRetries.clear();
    },

    /** Deterministic test/diagnostic seam; ordinary callers only use deliver(). */
    async drainNow(): Promise<void> {
      await withoutCallerScopes(() => drainNow());
    },

    async waitForIdle(): Promise<void> {
      while (true) {
        if (inFlight.size > 0 || inFlightInterrupts.size > 0 || inFlightReconciles.size > 0) {
          await Promise.allSettled([
            ...inFlight.values(),
            ...inFlightInterrupts.values(),
            ...inFlightReconciles.values(),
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
