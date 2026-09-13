// IMAP monitor.
//
// Connects to an IMAP server, opens the configured folder, and drives
// inbound messages into a handler. Uses IDLE when the server supports it
// (most do) with a polling fallback. Auto-reconnect with exponential backoff.
//
// The raw IMAP client is imapflow. We thin-wrap it so tests can stub the
// whole thing via a fake ImapClient implementation.
//
// This stage runs BEFORE dedupe, filtering, and security. It produces raw
// RFC-822 bytes + a UID. Downstream stages in pipeline.ts do the rest.

import { ImapFlow, type FetchMessageObject, type ImapFlowOptions } from "imapflow";
import { EmailOAuthTokenError } from "../auth/access-token.js";
import type { EmailAccessTokenProvider, ResolvedEmailAccount } from "../types.js";
import {
  DEFAULT_IMAP_RETRY_POLICY,
  classifyImapFailure,
  decideImapRetry,
  describeImapFailureCause,
  describePersistedImapFailureCause,
  isResumableImapFailureKind,
  safeImapDiagnosticCode,
  type ImapFailureClassification,
  type ImapFailureKind,
  type ImapFailureStage,
  type ImapRetryLadder,
  type ImapRetryPolicy,
} from "./imap-retry-policy.js";

export type InboundBytes = {
  uid: number;
  raw: Buffer;
  receivedAt: Date;
  seq?: number;
};

export type ImapMonitorHandler = (msg: InboundBytes, account: ResolvedEmailAccount) => Promise<void>;

export type ImapMonitorHooks = {
  onError?: (err: Error, account: ResolvedEmailAccount) => void;
  onConnect?: (account: ResolvedEmailAccount) => void;
  onDisconnect?: (account: ResolvedEmailAccount) => void;
  onState?: (state: ImapMonitorState, account: ResolvedEmailAccount) => void;
  onDiagnostic?: (diagnostic: ImapMonitorDiagnostic, account: ResolvedEmailAccount) => void;
};

export type ImapMonitorState = {
  phase: "reconnecting" | "cooldown" | "failed" | "stable";
  failureKind: ImapFailureKind | null;
  failureCount: number;
  maxFailures: number | null;
  nextRetryAt: number | null;
  lastError: string | null;
  /** The short cause clause, already stripped of provider text. Null while stable. */
  cause?: string | null;
  /**
   * When the current failure episode began, persisted with it. The identity a
   * chat notice is keyed on, so one episode is announced once however many
   * times the gateway restarts inside it.
   */
  episodeStartedAt?: number | null;
  /**
   * True when this state was read back from disk at start, not reached just
   * now. A restored state is a report of something the operator has already
   * been told about, so nothing announces it again.
   */
  restored?: boolean;
};

export type ImapMonitorDiagnostic = {
  stage: ImapFailureStage;
  kind: ImapFailureKind;
  signal: string;
  code: string | null;
  serverResponseCode: string | null;
  action: "retry" | "fail";
  failureCount: number;
  maxFailures: number;
  /** Which part of the ladder the delay came from; null when the account parked. */
  ladder: ImapRetryLadder | null;
  delayMs: number | null;
  nextRetryAt: number | null;
  /**
   * For a close at the watch stage, why it was counted as a failure instead
   * of a session ending. Null anywhere else. Diagnosing the 2026-09-03 miss
   * meant reading the source and guessing between clauses, because the log
   * said only that a transport failure had happened; this is so the next one
   * arrives with the answer attached.
   */
  watchCycleReason: string | null;
};

/** Why a close at the watch stage was, or was not, a session ending. */
type WatchCloseVerdict =
  | { cycle: true }
  | { cycle: false; reason: "not-watch-stage" | "not-transient" | "never-connected" | "inside-floor" };

export type PersistedImapFailureState = {
  version: 1;
  fingerprint: string;
  failureKind: ImapFailureKind;
  failureStage: ImapFailureStage;
  failureCount: number;
  maxFailures: number;
  retryPhase: "reconnecting" | "cooldown" | null;
  nextRetryAt: number | null;
  failedAt: number | null;
  /**
   * When this episode's first failure landed. Optional: files written before
   * 0.3.x carried no episode identity, and one absent value only means the
   * episode's chat notice is keyed on the restart rather than on its start.
   */
  episodeStartedAt?: number | null;
};

/**
 * Durable circuit-breaker storage. The fingerprint must cover non-secret
 * connection settings and the configured credential reference; persisted
 * state must never contain a password or raw server response.
 */
export interface FailureStateHooks {
  fingerprint: string;
  getFailureState?: (accountId: string) => Promise<PersistedImapFailureState | null>;
  setFailureState?: (accountId: string, state: PersistedImapFailureState) => Promise<void>;
  clearFailureState?: (accountId: string) => Promise<void>;
}

export type ImapMonitorOptions = {
  retryPolicy?: Readonly<ImapRetryPolicy>;
  /**
   * XOAUTH2 sign-in for an oauth2 account: fetched fresh on every connect, so
   * a reconnect after the token's hour is up never signs in with a stale one.
   * Required when the account's auth mode is oauth2; ignored otherwise.
   */
  accessToken?: EmailAccessTokenProvider;
  now?: () => number;
  random?: () => number;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  /**
   * How long the IMAP socket may stay silent before the client breaks IDLE
   * to check the connection. Pinned rather than inherited so the relationship
   * with the account's `idleRefreshMs` is stated in one place: the refresh
   * must land comfortably inside this, or the client breaks IDLE on its own
   * schedule and the watch loop sees a connection that never settles (#673).
   */
  socketTimeoutMs?: number;
};

/**
 * Matches ImapFlow's own default. The IDLE refresh has to stay under it.
 */
export const DEFAULT_IMAP_SOCKET_TIMEOUT_MS = 300_000;

/**
 * Floor on one turn of the watch loop. IDLE ending is normal and the loop
 * re-enters it, so this is what stops a client that returns from IDLE
 * immediately from spinning while the connection is still nominally alive.
 */
const IDLE_MIN_CYCLE_MS = 250;

export interface ImapClient {
  connect(): Promise<void>;
  close(): Promise<void>;
  // ImapFlow's mailboxOpen resolves to a MailboxObject with uidValidity +
  // uidNext among other fields. We type it loosely here so test fakes don't
  // have to mimic the full shape.
  mailboxOpen(path: string): Promise<{ uidValidity?: number | bigint; uidNext?: number; exists?: number } | unknown>;
  fetchOne(seq: string, query: object): Promise<FetchMessageObject | undefined>;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  fetch(range: string | object, query: object, options?: { uid?: boolean }): AsyncIterable<FetchMessageObject>;
  idle(): Promise<void>;
  // Lifecycle events. ImapFlow is an EventEmitter; we MUST own its "error"
  // event because an emitted 'error' with no listener is re-thrown by Node as
  // an uncaught exception — a TLS ECONNRESET mid-IDLE would otherwise crash the
  // whole gateway process. "close" lets us notice a dropped connection that
  // idle() does not surface as a rejection. Neither has an `off`: a closed
  // client can still emit, so those two listeners are never taken off again
  // (see attachConnectionGuards). Only "exists" is per-watch and detachable.
  on(event: "exists", listener: (payload: { count: number; prevCount: number }) => void): void;
  on(event: "error", listener: (err: Error) => void): void;
  on(event: "close", listener: () => void): void;
  off(event: "exists", listener: (payload: { count: number; prevCount: number }) => void): void;
  noop?(): Promise<void>;
}

export type ImapClientFactory = (opts: ImapFlowOptions) => ImapClient;

export const defaultImapClientFactory: ImapClientFactory = (opts) => new ImapFlow(opts) as unknown as ImapClient;

/**
 * Caller-supplied UID cursor hooks. The IMAP monitor only handles the
 * fetch + dispatch loop; the CALLER owns dedupe state. Pick whatever
 * storage you like — file, SQLite, in-memory, none. The monitor calls
 * `getCursor()` on every drain to learn where to start, and calls
 * `setCursor(uid, uidValidity)` after each successfully handled message
 * so the caller can persist progress.
 *
 * When `getCursor` is omitted the monitor falls back to in-memory cursor
 * state seeded from `processExisting` (true=start at uid 0; false=start
 * at uidNext-1). That's fine for tests and short-lived processes but no
 * dedupe across restarts.
 */
export interface CursorHooks {
  /**
   * Return the last successfully processed UID for this account. Return
   * `null` if there's no stored cursor yet — the monitor will seed one
   * based on `processExisting`.
   */
  getCursor?: (accountId: string) => Promise<{ lastProcessedUid: number; uidValidity: number | null } | null>;
  /**
   * Persist a new cursor. Called after every successfully handled message.
   * If this throws, the monitor logs via `onError` and continues — the
   * next drain will re-fetch this UID, so duplicate-handling cost is the
   * worst case from a failed persist.
   */
  setCursor?: (accountId: string, cursor: { lastProcessedUid: number; uidValidity: number | null }) => Promise<void>;
}

export class ImapMonitor {
  private client: ImapClient | null = null;
  private abort: AbortController | null = null;
  private stabilityAbort: AbortController | null = null;
  private stabilityTask: Promise<void> | null = null;
  private runPromise: Promise<void> | null = null;
  private running = false;
  private failureCount = 0;
  // When the current episode's first failure landed. Survives a restart
  // through the persisted state, so the episode keeps one identity and its
  // chat notice is said once rather than once per boot.
  private episodeStartedAt: number | null = null;
  private failureStage: ImapFailureStage = "connect";
  private _draining = false;
  // When the live connection finished opening its mailbox. A connection that
  // watched for longer than the policy's healthy window and then ended with
  // nothing in flight was cycled, not lost (#673).
  private connectedAtMs: number | null = null;
  // In-memory cursor state. Always present; mirrors what the caller (if
  // any) has persisted via the cursorHooks. After a successful handler,
  // both this and the caller's store are updated.
  private cursor: { lastProcessedUid: number; uidValidity: number | null };
  // A promise that REJECTS when the live connection drops via an async socket
  // event ('error' or 'close') rather than through a method we await. watch()
  // races idle() against this so a mid-IDLE reset breaks us out into the
  // reconnect path instead of hanging or escaping as an uncaught exception.
  private connectionLost: Promise<never> | null = null;

  constructor(
    private readonly account: ResolvedEmailAccount,
    private readonly handler: ImapMonitorHandler,
    private readonly hooks: ImapMonitorHooks = {},
    private readonly factory: ImapClientFactory = defaultImapClientFactory,
    private readonly cursorHooks: CursorHooks = {},
    private readonly failureStateHooks: FailureStateHooks | null = null,
    private readonly options: ImapMonitorOptions = {},
  ) {
    if (account.inbound?.mode !== "imap") {
      throw new Error(`ImapMonitor requires inbound.mode = "imap", got ${account.inbound?.mode}`);
    }
    this.cursor = { lastProcessedUid: 0, uidValidity: null };
  }

  async start(): Promise<void> {
    if (this.running) return;
    this.running = true;
    this.abort = new AbortController();
    // Keep the task owned. waitForCompletion() exposes the same settled
    // promise to the gateway lifecycle; no background rejection can escape.
    this.runPromise = this.runLoop()
      .catch((err) => {
        const error = toError(err);
        console.error(`[imap-monitor] run loop crashed account=${logToken(this.account.accountId)}; circuit opened`);
        this.hooks.onError?.(error, this.account);
        this.hooks.onState?.(
          {
            phase: "failed",
            failureKind: "unknown",
            failureCount: Math.max(1, this.failureCount),
            maxFailures: Math.max(1, this.failureCount),
            nextRetryAt: null,
            lastError: "IMAP monitor failed; automatic retries stopped. Save or reconnect the account after fixing it.",
          },
          this.account,
        );
      })
      .finally(() => {
        this.running = false;
      });
  }

  async stop(): Promise<void> {
    this.running = false;
    this.abort?.abort();
    this.stabilityAbort?.abort();
    const client = this.client;
    this.client = null;
    if (client) {
      try {
        await client.close();
      } catch {
        // swallow — we're shutting down
      }
    }
    await this.runPromise?.catch(() => undefined);
    this.runPromise = null;
  }

  /** Settles only when the monitor is stopped or its retry sequence terminates. */
  async waitForCompletion(): Promise<void> {
    await this.runPromise;
  }

  private async runLoop(): Promise<void> {
    if (!(await this.restoreFailureState())) {
      return;
    }
    while (this.running) {
      let retryDelayMs: number | null = null;
      try {
        this.failureStage = "connect";
        await this.connectOnce();
        this.failureStage = "watch";
        this.scheduleStableReset(this.client);
        await this.watch();
        if (this.running) {
          throw Object.assign(new Error("imap connection closed"), {
            code: "EConnectionClosed",
          });
        }
      } catch (err) {
        if (!this.running) break;
        // A connection can fail exactly as its stability timer fires. Settle
        // any state clear before recording this new failure so an old timer
        // can never erase the new cooldown.
        await this.cancelStableReset();
        const error = toError(err);
        const classification = classifyImapFailure(error, this.failureStage);
        const verdict = this.classifyWatchClose(classification);
        if (verdict.cycle) {
          // Not a failure, so the ladder is untouched -- but the provider has
          // just closed a socket and wants a moment before the next one. The
          // `finally` below closes and detaches the client first; the grace is
          // taken at the foot of the loop like any other delay.
          const graceMs = this.watchCycleGraceMs();
          await this.reportWatchCycle(graceMs);
          retryDelayMs = graceMs;
        } else {
          retryDelayMs = await this.handleConnectionFailure(error, classification, verdict);
        }
      } finally {
        this.connectedAtMs = null;
        await this.cancelStableReset();
        if (this.client) {
          try {
            await this.client.close();
          } catch {
            // ignored
          }
          this.client = null;
        }
        // The guards stay attached: see attachConnectionGuards. imapflow can
        // still emit on a closed client, and an 'error' with no listener is
        // process-fatal.
        this.connectionLost = null;
        this.hooks.onDisconnect?.(this.account);
      }
      if (retryDelayMs !== null && this.running) {
        await this.sleep(retryDelayMs, this.abort?.signal);
      }
    }
  }

  /**
   * Record one genuine failure and say what happens next: a delay in
   * milliseconds, or null when the account has parked.
   *
   * Only authentication and configuration park. Everything else -- a transport
   * drop, a throttle, a refusal nobody can classify -- climbs the named ladder
   * and then keeps trying on the cooldown ladder for as long as it takes.
   */
  private async handleConnectionFailure(
    error: Error,
    classification: ImapFailureClassification,
    verdict: Extract<WatchCloseVerdict, { cycle: false }>,
  ): Promise<number | null> {
    this.failureCount += 1;
    this.episodeStartedAt ??= this.now();
    const decision = decideImapRetry({
      classification,
      failureCount: this.failureCount,
      nowMs: this.now(),
      random: this.options.random,
      policy: this.retryPolicy,
    });
    this.hooks.onError?.(error, this.account);

    const cause = describeImapFailureCause(classification);
    const lastError = operatorErrorMessage(cause, classification.kind, decision.action);
    const diagnostic: ImapMonitorDiagnostic = {
      stage: classification.stage,
      kind: classification.kind,
      signal: classification.signal,
      code: safeImapDiagnosticCode(classification.code) ?? null,
      serverResponseCode: safeImapDiagnosticCode(classification.serverResponseCode) ?? null,
      action: decision.action,
      failureCount: this.failureCount,
      maxFailures: decision.maxFailures,
      ladder: decision.action === "retry" ? decision.ladder : null,
      delayMs: decision.action === "retry" ? decision.delayMs : null,
      nextRetryAt: decision.action === "retry" ? decision.retryAt : null,
      watchCycleReason: classification.stage === "watch" ? verdict.reason : null,
    };
    this.hooks.onDiagnostic?.(diagnostic, this.account);
    if (decision.action === "fail") {
      console.warn(formatDiagnosticLog(this.account.accountId, diagnostic, "failed"));
      try {
        await this.persistFailureState({
          version: 1,
          fingerprint: this.failureStateHooks?.fingerprint ?? "",
          failureKind: classification.kind,
          failureStage: classification.stage,
          failureCount: this.failureCount,
          maxFailures: decision.maxFailures,
          retryPhase: null,
          nextRetryAt: null,
          failedAt: this.now(),
          episodeStartedAt: this.episodeStartedAt,
        });
      } catch (err) {
        const persistError = toError(err);
        console.error(
          `[imap-monitor] terminal retry state persist failed account=${logToken(this.account.accountId)}; in-process circuit remains open`,
        );
        this.hooks.onError?.(persistError, this.account);
      }
      this.hooks.onState?.(
        {
          phase: "failed",
          failureKind: classification.kind,
          failureCount: this.failureCount,
          maxFailures: decision.maxFailures,
          nextRetryAt: null,
          lastError,
          cause,
          episodeStartedAt: this.episodeStartedAt,
        },
        this.account,
      );
      this.running = false;
      return null;
    }

    const phase = decision.delayMs >= this.retryPolicy.cooldownThresholdMs ? "cooldown" : "reconnecting";
    console.warn(formatDiagnosticLog(this.account.accountId, diagnostic, phase));
    try {
      await this.persistFailureState({
        version: 1,
        fingerprint: this.failureStateHooks?.fingerprint ?? "",
        failureKind: classification.kind,
        failureStage: classification.stage,
        failureCount: this.failureCount,
        maxFailures: decision.maxFailures,
        retryPhase: phase,
        nextRetryAt: decision.retryAt,
        failedAt: null,
        episodeStartedAt: this.episodeStartedAt,
      });
    } catch (err) {
      const persistError = toError(err);
      const persistMessage =
        "IMAP retry state could not be saved; automatic connections stopped to protect the provider.";
      console.error(
        `[imap-monitor] retry state persist failed account=${logToken(this.account.accountId)}; circuit opened`,
      );
      this.hooks.onError?.(persistError, this.account);
      this.hooks.onState?.(
        {
          phase: "failed",
          failureKind: "configuration",
          failureCount: this.failureCount,
          maxFailures: this.failureCount,
          nextRetryAt: null,
          lastError: persistMessage,
          cause: "retry state could not be saved",
          episodeStartedAt: this.episodeStartedAt,
        },
        this.account,
      );
      this.running = false;
      return null;
    }
    this.hooks.onState?.(
      {
        phase,
        failureKind: classification.kind,
        failureCount: this.failureCount,
        maxFailures: decision.maxFailures,
        nextRetryAt: decision.retryAt,
        lastError,
        cause,
        episodeStartedAt: this.episodeStartedAt,
      },
      this.account,
    );
    return decision.delayMs;
  }

  private get retryPolicy(): Readonly<ImapRetryPolicy> {
    return this.options.retryPolicy ?? DEFAULT_IMAP_RETRY_POLICY;
  }

  private now(): number {
    return this.options.now?.() ?? Date.now();
  }

  private get socketTimeoutMs(): number {
    const configured = this.options.socketTimeoutMs;
    return configured !== undefined && configured > 0 ? configured : DEFAULT_IMAP_SOCKET_TIMEOUT_MS;
  }

  /**
   * How often to break and re-issue IDLE, capped at half the socket timeout
   * so two refreshes always fit inside one timeout window. Without that cap a
   * configured refresh at or above the timeout would let the client break
   * IDLE on its own schedule, which is the failure this exists to prevent.
   */
  private get idleRefreshMs(): number {
    const inbound = this.account.inbound;
    const configured = inbound?.mode === "imap" ? inbound.imap.idleRefreshMs : undefined;
    const ceiling = Math.max(1, Math.floor(this.socketTimeoutMs / 2));
    return Math.min(Math.max(1, configured ?? ceiling), ceiling);
  }

  private async sleep(ms: number, signal?: AbortSignal): Promise<void> {
    await (this.options.sleep ?? sleep)(ms, signal);
  }

  /**
   * Resume a persisted cooldown, resume a persisted transient park, or stay
   * parked after a terminal failure. A changed non-secret connection
   * fingerprint resets the saved episode. Explicit account restart also clears
   * it in the host runtime.
   */
  private async restoreFailureState(): Promise<boolean> {
    const hooks = this.failureStateHooks;
    if (!hooks?.getFailureState) return true;

    let state: PersistedImapFailureState | null;
    try {
      state = await hooks.getFailureState(this.account.accountId);
    } catch (err) {
      const error = toError(err);
      const message = "IMAP retry state could not be read; automatic connections stopped to protect the provider.";
      console.warn(
        `[imap-monitor] retry state read failed account=${logToken(this.account.accountId)}; circuit opened`,
      );
      this.hooks.onError?.(error, this.account);
      this.hooks.onState?.(
        {
          phase: "failed",
          failureKind: "configuration",
          failureCount: 0,
          maxFailures: 0,
          nextRetryAt: null,
          lastError: message,
        },
        this.account,
      );
      this.running = false;
      return false;
    }

    if (!state) return true;
    if (state.fingerprint !== hooks.fingerprint) {
      await this.clearFailureState();
      this.failureCount = 0;
      this.episodeStartedAt = null;
      return this.running;
    }

    this.failureCount = state.failureCount;
    this.episodeStartedAt = state.episodeStartedAt ?? null;
    const persistedCause = describePersistedImapFailureCause(state.failureStage, state.failureKind);
    if (state.failedAt !== null) {
      // A park an operator cannot lift by editing the account is not the
      // operator's to lift: authentication and configuration stay parked and
      // say so. Everything else is the provider's state at one moment in the
      // past, and honouring it across every boot is what left mai and one
      // tenant without email for a day (2026-09-11). Those resume.
      if (!isResumableImapFailureKind(state.failureKind)) {
        console.warn(
          `[imap-monitor] persisted circuit remains open account=${logToken(this.account.accountId)} kind=${state.failureKind} stage=${state.failureStage} failures=${state.failureCount} budget=${state.maxFailures}; connection settings are unchanged`,
        );
        this.hooks.onState?.(
          {
            phase: "failed",
            failureKind: state.failureKind,
            failureCount: state.failureCount,
            maxFailures: state.maxFailures,
            nextRetryAt: null,
            lastError: operatorErrorMessage(persistedCause, state.failureKind, "fail"),
            cause: persistedCause,
            episodeStartedAt: this.episodeStartedAt,
            restored: true,
          },
          this.account,
        );
        this.running = false;
        return false;
      }

      const resumeInMs = this.resumeDelayMs();
      const parkedForMs = Math.max(0, this.now() - state.failedAt);
      console.warn(
        `[imap-monitor] resuming after a persisted transient failure account=${logToken(this.account.accountId)} kind=${state.failureKind} stage=${state.failureStage} failures=${state.failureCount} parkedForMs=${parkedForMs} resumeInMs=${resumeInMs}`,
      );
      this.hooks.onState?.(
        {
          phase: "cooldown",
          failureKind: state.failureKind,
          failureCount: state.failureCount,
          maxFailures: state.maxFailures,
          nextRetryAt: this.now() + resumeInMs,
          lastError: operatorErrorMessage(persistedCause, state.failureKind, "retry"),
          cause: persistedCause,
          episodeStartedAt: this.episodeStartedAt,
          restored: true,
        },
        this.account,
      );
      await this.sleep(resumeInMs, this.abort?.signal);
      return this.running;
    }

    if (state.nextRetryAt !== null && state.nextRetryAt > this.now()) {
      const remainingMs = state.nextRetryAt - this.now();
      const phase = state.retryPhase ?? "reconnecting";
      console.warn(
        `[imap-monitor] persisted retry resumed account=${logToken(this.account.accountId)} kind=${state.failureKind} failures=${state.failureCount} budget=${state.maxFailures} phase=${phase} remainingMs=${remainingMs} nextRetryAt=${new Date(state.nextRetryAt).toISOString()}`,
      );
      this.hooks.onState?.(
        {
          phase,
          failureKind: state.failureKind,
          failureCount: state.failureCount,
          maxFailures: state.maxFailures,
          nextRetryAt: state.nextRetryAt,
          lastError: operatorErrorMessage(persistedCause, state.failureKind, "retry"),
          cause: persistedCause,
          episodeStartedAt: this.episodeStartedAt,
          restored: true,
        },
        this.account,
      );
      await this.sleep(remainingMs, this.abort?.signal);
    }
    return this.running;
  }

  /**
   * How long a resumed transient park waits before its first attempt: inside
   * the policy's resume window, jittered, so a fleet of accounts that all came
   * back with the same pod do not knock on the same provider together.
   */
  private resumeDelayMs(): number {
    const window = Math.max(0, this.retryPolicy.resumeWithinMs);
    const sampled = this.options.random?.() ?? Math.random();
    const random = Number.isFinite(sampled) ? Math.min(1, Math.max(0, sampled)) : 0;
    return Math.floor(window * random);
  }

  /** The pause after a provider ended a session, jittered inside the policy's band. */
  private watchCycleGraceMs(): number {
    const base = Math.max(0, this.retryPolicy.watchCycleGraceMs);
    const spread = Math.max(0, this.retryPolicy.watchCycleGraceJitterMs);
    const sampled = this.options.random?.() ?? Math.random();
    const random = Number.isFinite(sampled) ? Math.min(1, Math.max(0, sampled)) : 0;
    return base + Math.floor(spread * random);
  }

  /**
   * Did an established session simply end? Providers cycle IMAP connections
   * on their own schedules -- Gmail ends a watched session at around thirty
   * minutes whatever the client is sending, and not only then -- and before
   * #673 every such close was counted as a transport failure: the ladder
   * climbed, the account reported "reconnecting", and mail waited for the
   * next retry.
   *
   * By the time we are watching, the connection has authenticated, opened the
   * folder and drained, so the account demonstrably works. The only thing the
   * uptime is asked is whether the close came back fast enough to be a hot
   * loop, which `watchCycleFloorMs` answers.
   *
   * A drain in flight used to disqualify a close as well, on the reasoning
   * that a session lost mid-fetch might be a fault rather than a session
   * ending. It is not a usable signal, and it was wrong twice over.
   *
   * It is not measurable: whether `_draining` is still set when the close
   * surfaces depends on which of a dead socket's two consequences -- the
   * rejected fetch and the 'close' event -- reaches a microtask first. The
   * same provider close therefore classified itself differently from one
   * session to the next. On mai on 2026-09-03 an 83-minute session took the
   * failure path with a 5s backoff at 06:52:24 while a 60-second session
   * cycled correctly a minute later.
   *
   * And it was not protecting anything. Nothing is lost when a drain is
   * interrupted: the cursor advances only after a handler returns, so the
   * next connect refetches. The case it was meant to catch -- a message whose
   * fetch kills the connection every time -- is caught better by the floor,
   * because the retry's drain runs immediately after SELECT and so dies well
   * inside it.
   */
  private classifyWatchClose(classification: ImapFailureClassification): WatchCloseVerdict {
    if (classification.stage !== "watch") return { cycle: false, reason: "not-watch-stage" };
    if (classification.kind !== "transient") return { cycle: false, reason: "not-transient" };
    if (this.connectedAtMs === null) return { cycle: false, reason: "never-connected" };
    if (this.now() - this.connectedAtMs < this.retryPolicy.watchCycleFloorMs) {
      return { cycle: false, reason: "inside-floor" };
    }
    return { cycle: true };
  }

  /**
   * Close the retry episode a healthy session has just disproved, and say so
   * once. A session this long is the account working, so the durable breaker
   * clears here rather than waiting for the stability timer -- which a
   * provider whose idle cadence matches `stableAfterMs` never let land.
   */
  private async reportWatchCycle(graceMs: number): Promise<void> {
    const uptimeMs = this.connectedAtMs === null ? 0 : this.now() - this.connectedAtMs;
    console.info(
      `[imap-monitor] watch cycle account=${logToken(this.account.accountId)} uptimeMs=${uptimeMs}; reconnecting after graceMs=${graceMs}`,
    );
    if (this.failureCount === 0) return;
    try {
      await this.clearFailureState();
    } catch (err) {
      console.warn(`[imap-monitor] retry state clear failed account=${logToken(this.account.accountId)}`);
      this.hooks.onError?.(toError(err), this.account);
    }
    this.failureCount = 0;
    this.episodeStartedAt = null;
    this.hooks.onState?.(
      {
        phase: "stable",
        failureKind: null,
        failureCount: 0,
        maxFailures: null,
        nextRetryAt: null,
        lastError: null,
        cause: null,
        episodeStartedAt: null,
      },
      this.account,
    );
  }

  private scheduleStableReset(client: ImapClient | null): void {
    if (!client || this.failureCount === 0) return;
    this.stabilityAbort?.abort();
    const abort = new AbortController();
    this.stabilityAbort = abort;
    const task = this.sleep(this.retryPolicy.stableAfterMs, abort.signal)
      .then(async () => {
        if (abort.signal.aborted || !this.running || this.client !== client) return;
        try {
          await this.clearFailureState();
          this.failureCount = 0;
          this.episodeStartedAt = null;
          console.info(
            `[imap-monitor] retry episode cleared account=${logToken(this.account.accountId)} after stableMs=${this.retryPolicy.stableAfterMs}`,
          );
          this.hooks.onState?.(
            {
              phase: "stable",
              failureKind: null,
              failureCount: 0,
              maxFailures: null,
              nextRetryAt: null,
              lastError: null,
              cause: null,
              episodeStartedAt: null,
            },
            this.account,
          );
        } catch (err) {
          const error = toError(err);
          console.warn(`[imap-monitor] retry state clear failed account=${logToken(this.account.accountId)}`);
          this.hooks.onError?.(error, this.account);
        }
      })
      .catch((err) => {
        if (abort.signal.aborted) return;
        const error = toError(err);
        console.warn(`[imap-monitor] stable timer failed account=${logToken(this.account.accountId)}`);
        this.hooks.onError?.(error, this.account);
      })
      .finally(() => {
        if (this.stabilityTask === task) this.stabilityTask = null;
        if (this.stabilityAbort === abort) this.stabilityAbort = null;
      });
    this.stabilityTask = task;
  }

  private async cancelStableReset(): Promise<void> {
    const task = this.stabilityTask;
    this.stabilityAbort?.abort();
    await task?.catch(() => undefined);
    if (this.stabilityTask === task) this.stabilityTask = null;
    this.stabilityAbort = null;
  }

  private async persistFailureState(state: PersistedImapFailureState): Promise<void> {
    if (!this.failureStateHooks?.setFailureState) return;
    try {
      await this.failureStateHooks.setFailureState(this.account.accountId, state);
    } catch (err) {
      throw new Error(`retry state persist failed: ${toError(err).message}`);
    }
  }

  private async clearFailureState(): Promise<void> {
    if (!this.failureStateHooks?.clearFailureState) return;
    await this.failureStateHooks.clearFailureState(this.account.accountId);
  }

  private async connectOnce(): Promise<void> {
    const inbound = this.account.inbound;
    if (inbound?.mode !== "imap") throw new Error("not imap");
    const cfg = inbound.imap;
    const auth = await this.signInCredentials(cfg.user);
    const client = this.factory({
      host: cfg.host,
      port: cfg.port,
      secure: cfg.secure,
      auth,
      logger: false,
      socketTimeout: this.socketTimeoutMs,
      // Break and re-issue IDLE on our own schedule, comfortably inside the
      // socket timeout, so a quiet mailbox never goes silent long enough for
      // the client, the provider or a middlebox to decide the connection is
      // dead (#673).
      maxIdleTime: this.idleRefreshMs,
      // watch() is the only thing that enters IDLE. Left on, the client also
      // idles by itself 15s after any command, and an IDLE we did not start
      // makes our own idle() return immediately.
      disableAutoIdle: true,
    });
    // Own the connection's async failure events BEFORE we connect, and keep
    // this.client pointed at it so teardown always closes it — even if
    // connect()/mailboxOpen() throws. This is what stops a socket-level
    // ECONNRESET from ever reaching the process as an uncaught exception.
    this.attachConnectionGuards(client);
    this.client = client;
    await client.connect();
    this.failureStage = "mailbox";
    const mailbox = await client.mailboxOpen(cfg.folder);

    // Read the caller's stored cursor (if any). If UIDVALIDITY changed
    // since the caller last saw this mailbox, the stored UID is meaningless
    // — reset to tail and tell the caller via setCursor so their record
    // matches reality. If there's no stored cursor, seed from processExisting.
    const uidValidity = readUidValidity(mailbox);
    let stored: { lastProcessedUid: number; uidValidity: number | null } | null = null;
    if (this.cursorHooks.getCursor) {
      try {
        stored = await this.cursorHooks.getCursor(this.account.accountId);
      } catch (err) {
        // Caller's read failed — fall back to fresh init. Surface so the
        // operator can fix it; the monitor will run at-most-once-from-tail
        // until the read works again.
        this.hooks.onError?.(new Error(`cursor read failed: ${(err as Error).message}`), this.account);
      }
    }
    if (!stored) {
      const initial = cfg.processExisting ? 0 : Math.max(0, readUidNext(mailbox) - 1);
      this.cursor = { lastProcessedUid: initial, uidValidity };
      await this.persistCursor();
    } else if (uidValidity != null && stored.uidValidity != null && stored.uidValidity !== uidValidity) {
      const initial = Math.max(0, readUidNext(mailbox) - 1);
      this.cursor = { lastProcessedUid: initial, uidValidity };
      await this.persistCursor();
      this.hooks.onError?.(
        new Error(`UIDVALIDITY changed (${stored.uidValidity} → ${uidValidity}); cursor reset to ${initial}`),
        this.account,
      );
    } else {
      this.cursor = { lastProcessedUid: stored.lastProcessedUid, uidValidity };
    }

    this.connectedAtMs = this.now();
    this.hooks.onConnect?.(this.account);
  }

  /**
   * What the client signs in with. The password pair as before, or for an
   * oauth2 account an access token fetched now: imapflow turns it into the
   * XOAUTH2 (or OAUTHBEARER) SASL exchange itself. A token that cannot be
   * fetched fails at the connect stage with a typed error the retry policy
   * classifies, before any socket is opened.
   */
  private async signInCredentials(user: string): Promise<ImapFlowOptions["auth"]> {
    if (this.account.auth?.mode !== "oauth2") {
      return { user, pass: this.account.resolvedSecrets.inboundPass };
    }
    const provider = this.options.accessToken;
    if (!provider) {
      throw new EmailOAuthTokenError("OAUTH_TOKEN_UNAVAILABLE", this.account.address);
    }
    const token = await provider({ renew: false }); // secret-scan-ok: short-lived sign-in token
    return { user, accessToken: token.accessToken }; // secret-scan-ok: handed straight to the SASL exchange
  }

  /**
   * Attach error/close listeners to a freshly created client. ImapFlow is an
   * EventEmitter: an 'error' event with no listener is re-thrown by Node as an
   * uncaught exception, so a TLS reset (ECONNRESET) mid-IDLE would crash the
   * gateway. We turn both 'error' and 'close' into a single rejected
   * `connectionLost` promise that watch() races against, dropping us cleanly
   * into the reconnect-with-backoff path.
   *
   * The guards are attached for the LIFE of the client and never removed.
   * ImapFlow starts its session handshake in a promise chain it does not hand
   * to anyone (`beginSession` fires `startSession()` and only attaches
   * `.then`/`.catch`), and once the connect promise has settled that catch has
   * nowhere left to go, so it re-routes the failure into `emit("error")`.
   * Closing the client is what makes that chain fail, and it fails some
   * microtasks LATER, so a client we have already closed and dropped can still
   * emit. Detaching on teardown left that window unguarded and Node turned the
   * emit into an unhandled rejection (`Connection not available`,
   * `code: NoConnection`, raised inside imapflow's COMPRESS step). Each client
   * is a fresh object whose listeners die with it, so keeping them costs
   * nothing; a late signal only rejects that client's own `connectionLost`,
   * which is already observed.
   */
  private attachConnectionGuards(client: ImapClient): void {
    let signalLost: (err: Error) => void = () => {};
    this.connectionLost = new Promise<never>((_, reject) => {
      signalLost = reject;
    });
    // Poll mode never races this promise; make sure its rejection is always
    // observed so it can't surface as an unhandledRejection.
    this.connectionLost.catch(() => {});

    const toError = (e: unknown): Error =>
      e instanceof Error ? e : new Error(typeof e === "string" ? e : "imap connection error");
    const onError = (err: Error) => {
      // Trip the reconnect path; runLoop's catch is the single place that
      // logs and surfaces to the onError hook, so we don't report twice here.
      // Crucially this listener EXISTS, which is what stops Node re-throwing
      // an unhandled 'error' event as a process-fatal uncaught exception.
      signalLost(toError(err));
    };
    const onClose = () => {
      // A bare close (no error) is normal on shutdown/reconnect; route it
      // through the same reconnect path. runLoop's catch logs it.
      signalLost(new Error("imap connection closed"));
    };
    client.on("error", onError);
    client.on("close", onClose);
  }

  private async persistCursor(): Promise<void> {
    if (!this.cursorHooks.setCursor) return;
    try {
      await this.cursorHooks.setCursor(this.account.accountId, {
        lastProcessedUid: this.cursor.lastProcessedUid,
        uidValidity: this.cursor.uidValidity,
      });
    } catch (err) {
      this.hooks.onError?.(
        new Error(`cursor persist failed for uid=${this.cursor.lastProcessedUid}: ${(err as Error).message}`),
        this.account,
      );
    }
  }

  private async watch(): Promise<void> {
    if (!this.client) throw new Error("no client");
    // Capture the client locally: stop() may null this.client mid-flight, and
    // the finally below must still detach the listener from THIS connection.
    const client = this.client;
    const inbound = this.account.inbound;
    if (inbound?.mode !== "imap") throw new Error("not imap");
    const cfg = inbound.imap;

    // Register the EXISTS listener BEFORE the initial drain so any new
    // arrivals during the drain are queued for follow-up. drainSinceCursor
    // is serialised by the _draining flag so concurrent EXISTS triggers
    // fold into a single follow-up pass.
    let pendingDrain = false;
    const triggerDrain = async () => {
      if (this._draining) {
        pendingDrain = true;
        return;
      }
      pendingDrain = false;
      this._draining = true;
      try {
        await this.drainSinceCursor();
      } catch (err) {
        this.hooks.onError?.(err as Error, this.account);
      } finally {
        this._draining = false;
      }
      if (pendingDrain && this.running) {
        await triggerDrain();
      }
    };

    const onExists = () => {
      void triggerDrain();
    };
    client.on("exists", onExists);

    // Always drain on connect — the cursor (not processExisting) decides
    // how far back we go. A fresh install with processExisting:false starts
    // the cursor at uidNext-1 so this drain is a no-op; a longstanding
    // install resumes from the last successfully handled UID, catching up
    // anything that arrived while the adapter was down — regardless of
    // whether the user has read those messages in their normal Gmail UI.
    await triggerDrain();

    try {
      if (cfg.useIdle) {
        // idle() resolves whenever IDLE ENDS, which is not the same as the
        // connection going away: the keep-alive breaks it on purpose every
        // `idleRefreshMs`, and so does any command we run — including a drain
        // triggered by EXISTS. Treating that as a lost connection is what made
        // a healthy account cycle every five minutes (#673), so re-enter IDLE
        // instead. A connection that really has gone rejects `connectionLost`
        // (an async 'error'/'close' that idle() never surfaces), and that
        // rejection is what leaves this loop for the reconnect path.
        while (this.running) {
          const idleDone = client.idle();
          // If idle() rejects after connectionLost already won the race, don't
          // let that orphaned rejection surface as an unhandledRejection.
          idleDone.catch(() => {});
          const startedAt = this.now();
          // connectionLost first: when both have already settled, Promise.race
          // takes the earlier array entry, and a lost connection is the
          // truthful outcome to report rather than whatever IDLE returned on
          // the way down.
          await Promise.race([this.connectionLost ?? new Promise<never>(() => {}), idleDone]);
          if (!this.running) break;
          const elapsedMs = this.now() - startedAt;
          if (elapsedMs < IDLE_MIN_CYCLE_MS) {
            await this.sleep(IDLE_MIN_CYCLE_MS - elapsedMs, this.abort?.signal);
            if (!this.running) break;
          }
          // IDLE was broken rather than lost: pick up anything that landed
          // while it was down before going back to sleep.
          await triggerDrain();
        }
      } else {
        // Polling fallback.
        while (this.running) {
          await sleep(cfg.pollIntervalMs, this.abort?.signal);
          if (!this.running) break;
          if (client.noop) await client.noop();
          await this.drainSinceCursor();
        }
      }
    } finally {
      client.off("exists", onExists);
    }
  }

  // Fetch every message with UID > cursor.lastProcessedUid. Does NOT filter
  // on the \Seen flag — that's the user's reading state, not ours. We track
  // our processing state in the persisted cursor so the user can read mail
  // freely without making it invisible to the adapter.
  //
  // After each successful handler call we advance + persist the cursor so a
  // crash mid-batch resumes from the right place. A handler failure leaves
  // the cursor untouched for that UID, so the next drain retries it.
  private async drainSinceCursor(): Promise<void> {
    if (!this.client) return;
    const startAfter = this.cursor.lastProcessedUid;
    // UID range "N:*" is INCLUSIVE of N, so ask for startAfter+1 onwards.
    const range = `${startAfter + 1}:*`;
    const query = { uid: true, envelope: true, source: true, internalDate: true };

    // Buffer first to avoid issuing other commands while the fetch iterates
    // — ImapFlow serialises commands per connection and a concurrent command
    // mid-fetch silently aborts the fetch on real Gmail.
    const buffered: Array<{ uid: number; raw: Buffer; receivedAt: Date; seq?: number }> = [];
    for await (const msg of this.client.fetch(range, query, { uid: true })) {
      if (!this.running) return;
      const uid = msg.uid ?? 0;
      // Defensive: if the server returns a UID <= cursor (shouldn't happen
      // with N:* but some servers are quirky), skip it.
      if (uid <= startAfter) continue;
      const src = msg.source;
      const raw = Buffer.isBuffer(src) ? src : typeof src === "string" ? Buffer.from(src) : null;
      if (!raw) continue;
      const rawInternalDate = msg.internalDate;
      const receivedAt =
        rawInternalDate instanceof Date
          ? rawInternalDate
          : typeof rawInternalDate === "string"
            ? new Date(rawInternalDate)
            : new Date();
      buffered.push({ uid, raw, receivedAt, seq: msg.seq });
    }

    // Process in UID order so the cursor only moves forward.
    buffered.sort((a, b) => a.uid - b.uid);
    for (const item of buffered) {
      if (!this.running) return;
      try {
        await this.handler({ uid: item.uid, raw: item.raw, receivedAt: item.receivedAt, seq: item.seq }, this.account);
      } catch (err) {
        // Surface the error and STOP advancing the cursor — leaving this UID
        // unprocessed means the next drain retries it. Continuing past a
        // failed UID would mean silently dropping mail.
        this.hooks.onError?.(err as Error, this.account);
        return;
      }
      this.cursor = {
        lastProcessedUid: item.uid,
        uidValidity: this.cursor.uidValidity,
      };
      // Persist after every message so a mid-batch crash resumes cleanly.
      // Caller's persist failure is non-fatal here — we already handled the
      // message; next drain may re-process it (idempotent at the caller's
      // dedupe layer is the caller's responsibility).
      await this.persistCursor();
    }
  }
}

function readUidValidity(mailbox: unknown): number | null {
  if (!mailbox || typeof mailbox !== "object") return null;
  const v = (mailbox as { uidValidity?: number | bigint }).uidValidity;
  if (typeof v === "number") return v;
  if (typeof v === "bigint") return Number(v);
  return null;
}

function readUidNext(mailbox: unknown): number {
  if (!mailbox || typeof mailbox !== "object") return 1;
  const v = (mailbox as { uidNext?: number }).uidNext;
  return typeof v === "number" && v > 0 ? v : 1;
}

function toError(value: unknown): Error {
  return value instanceof Error ? value : new Error(typeof value === "string" ? value : "unknown IMAP error");
}

/**
 * What the operator reads on the account, with the cause in front of it.
 *
 * The cause is built from the classifier's vocabulary and codes that have been
 * through `safeImapDiagnosticCode`, never from provider text, so this stays
 * safe to show in the UI and to log.
 */
function operatorErrorMessage(cause: string, kind: ImapFailureKind, action: "retry" | "fail"): string {
  if (action === "retry") {
    return `IMAP ${cause}. Retries are cooling down automatically.`;
  }
  if (kind === "authentication") {
    return `IMAP ${cause}. Automatic retries stopped. Check the credentials, then save or reconnect the account to retry.`;
  }
  if (kind === "configuration") {
    return `IMAP ${cause}. Automatic retries stopped. Check the settings, then save or reconnect the account to retry.`;
  }
  return `IMAP ${cause}. Automatic retries stopped. Check the provider, then save or reconnect the account to retry.`;
}

function formatDiagnosticLog(
  accountId: string,
  diagnostic: ImapMonitorDiagnostic,
  phase: ImapMonitorState["phase"],
): string {
  const fields = [
    "[imap-monitor] connection transition",
    `account=${logToken(accountId)}`,
    `stage=${diagnostic.stage}`,
    `kind=${diagnostic.kind}`,
    `signal=${diagnostic.signal}`,
    `code=${logToken(diagnostic.code ?? "none")}`,
    `serverCode=${logToken(diagnostic.serverResponseCode ?? "none")}`,
    `action=${diagnostic.action}`,
    `phase=${phase}`,
    `failures=${diagnostic.failureCount}`,
  ];
  // "budget" is only honest while the named ladder is running. Past it the
  // episode has no budget left to spend and no end: it retries on the cooldown
  // ladder until the provider comes back, and the line says which it is on.
  if (diagnostic.ladder === "cooldown") {
    fields.push("ladder=cooldown");
  } else {
    fields.push(`budget=${diagnostic.maxFailures}`);
  }
  if (diagnostic.watchCycleReason !== null) {
    fields.push(`cycle=no:${logToken(diagnostic.watchCycleReason)}`);
  }
  if (diagnostic.delayMs !== null) fields.push(`delayMs=${diagnostic.delayMs}`);
  if (diagnostic.nextRetryAt !== null) {
    fields.push(`nextRetryAt=${new Date(diagnostic.nextRetryAt).toISOString()}`);
  }
  return fields.join(" ");
}

function logToken(value: string): string {
  const safe = value.replace(/[^a-zA-Z0-9._:@+-]/g, "_").slice(0, 160);
  return safe || "none";
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      resolve();
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}
