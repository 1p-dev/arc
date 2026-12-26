// Host-wiring runtime.
//
// The Player One channel plugin SDK (player-one/plugin-sdk/core,
// channel-contract, channel-config-helpers, etc.) expects a `ChannelPlugin`
// object with ~30 adapter slots (setup, pairing, threading, security,
// outbound, directory, gateway methods, doctor, agent prompt, ...). The host
// gateway constructs those adapters, wires them together, and drives the
// lifecycle.
//
// This module is the LAYER BELOW that. It exposes a single
// `EmailChannelRuntime` that ties our pure modules together:
//
//   IMAP monitor → normalise → pipeline → operator alerts → accepted dispatch
//   outbound send() → SMTP transport with threading
//
// Two consumers:
//   1. The SDK adapter (lives in channel.ts; built in a dedicated pass with
//      the gateway running, see SPEC step 5b second-half).
//   2. Tests and alternative runners (e.g. MailHog integration test in step 7).
//
// Keeping the wiring here means both consumers share the same lifecycle and
// the same contract: bounces surface to the operator, every reject is visible.

import { createHash } from "node:crypto";
import { readFile, unlink } from "node:fs/promises";
import { join } from "node:path";
import { writeJsonFileAtomically } from "player-one/plugin-sdk/json-store";
import { claimedPeerId, unverifiedPeerId } from "player-one/plugin-sdk/routing";
import {
  normalizePluginHttpPath,
  registerPluginHttpRoute,
  type PluginHttpRouteOutcome,
} from "player-one/plugin-sdk/webhook-ingress";
import { normaliseAddress, resolveAccount, resolveDefaultAccountId } from "./accounts.js";
import { createConnectionAccessTokenProvider } from "./auth/access-token.js";
import { dispatchAcceptedEmail } from "./dispatch.js";
import { DedupeCache } from "./inbound/dedupe.js";
import { RateLimiter } from "./inbound/filtering.js";
import { HandledMailStore } from "./inbound/handled-mail-store.js";
import {
  deliverImapFailureNotice,
  imapFailureNoticeText,
  restartExhaustedNoticeText,
  shouldNoticeImapFailure,
  type ImapFailureNoticeDelivery,
} from "./inbound/imap-failure-notice.js";
import {
  ImapMonitor,
  type ImapClientFactory,
  type ImapMonitorOptions,
  type ImapMonitorState,
  type PersistedImapFailureState,
} from "./inbound/imap-monitor.js";
import { MAX_IMAP_RETRY_DELAY_MS } from "./inbound/imap-retry-policy.js";
import { runInboundPipeline, type InboundOutcome, type PipelineContext } from "./inbound/pipeline.js";
import { createEmailWebhookHandler, defaultEmailWebhookPath } from "./inbound/webhook-ingress.js";
import { logDomain, redactAddresses } from "./log-address.js";
import type { OperatorAlertEmitter } from "./operator-alerts.js";
import { createGmailApiTransport, isGmailApiOutboundAccount } from "./outbound/gmail-api-adapter.js";
import { sendEmail, type OutboundSendInput, type OutboundSendOutcome } from "./outbound/send.js";
import { createNodemailerTransport, type SmtpTransport } from "./outbound/smtp-adapter.js";
import { getEmailRuntime, hasEmailRuntime } from "./runtime.js";
import { JsonFileThreadStore, type ThreadStore } from "./thread-store.js";
import type { EmailAccessTokenProvider, EmailChannelConfig, ResolvedEmailAccount } from "./types.js";

export type AcceptedEmailDispatcher = (
  outcome: Extract<InboundOutcome, { outcome: "accept" | "autoreply" }>,
) => Promise<void> | void;

export type EmailChannelRuntimeOptions = {
  channelConfig: EmailChannelConfig;
  agentIdFor: (accountId: string, peer: { kind: string; id: string }) => string;
  alerts: OperatorAlertEmitter;
  /** Called when the pipeline accepts a message. The captured gateway runtime is used when omitted. */
  dispatch?: AcceptedEmailDispatcher;
  /** Override for tests. */
  imapClientFactory?: ImapClientFactory;
  /** Override for tests. */
  transportFor?: (account: ResolvedEmailAccount) => SmtpTransport;
  /** Override Gmail API HTTP fetch for tests. */
  gmailFetch?: typeof globalThis.fetch;
  /** Where an oauth2 account's sign-in tokens come from. The captured gateway runtime when omitted. */
  accessTokenFor?: (account: ResolvedEmailAccount) => EmailAccessTokenProvider;
  /** Override for tests. */
  threadStoreFor?: (account: ResolvedEmailAccount) => ThreadStore;
  /** Where to keep per-account thread stores on disk. */
  stateDir?: string;
  /** Optional error hook for monitor failures. */
  onMonitorError?: (err: Error, accountId: string) => void;
  /** Override circuit-breaker timing in focused tests. */
  imapMonitorOptions?: ImapMonitorOptions;
  /** Where the one chat notice goes. Overridden in tests; null switches it off. */
  notifyImapFailure?: ImapFailureNoticeDelivery | null;
};

type AccountRuntime = {
  account: ResolvedEmailAccount;
  monitor: ImapMonitor | null;
  pipeline: PipelineContext;
  handledMail: HandledMailStore;
  transport: SmtpTransport;
  threadStore: ThreadStore;
  generation: number;
  statusSink?: EmailAccountStatusSink;
  /** Set for a webhook-mode account: tears the HTTP route down with the account. */
  unregisterWebhook?: () => void;
};

const stateWriteQueues = new Map<string, Promise<void>>();
const INBOUND_DEGRADED_HEALTH_STATES = new Set<EmailAccountRuntimeStatus["healthState"]>([
  "connecting",
  "reconnecting",
  "cooldown",
  "logged-out",
  "plugin-error",
]);

export type EmailAccountStatusSink = (status: EmailAccountRuntimeStatus) => void;

export type EmailAccountRuntimeStatus = {
  running: boolean;
  connected: boolean;
  healthState:
    | "stopped"
    | "connecting"
    | "connected"
    | "reconnecting"
    | "cooldown"
    | "logged-out"
    | "plugin-error"
    | "error";
  lastError: string | null;
  reconnectAttempts: number;
  nextRetryAt: number | null;
  failureKind: ImapMonitorState["failureKind"];
  lastConnectedAt: number | null;
  lastInboundAt: number | null;
  lastOutboundAt: number | null;
};

function stoppedStatus(): EmailAccountRuntimeStatus {
  return {
    running: false,
    connected: false,
    healthState: "stopped",
    lastError: null,
    reconnectAttempts: 0,
    nextRetryAt: null,
    failureKind: null,
    lastConnectedAt: null,
    lastInboundAt: null,
    lastOutboundAt: null,
  };
}

export class EmailChannelRuntime {
  private accounts = new Map<string, AccountRuntime>();
  private accountStatus = new Map<string, EmailAccountRuntimeStatus>();
  private accountGenerations = new Map<string, number>();
  private stoppedAccountIds = new Set<string>();
  // The failure episode each account was last announced for, so one episode
  // costs the operator one turn even though it produces many state changes.
  private noticedEpisodes = new Map<string, string>();
  private started = false;

  constructor(private readonly opts: EmailChannelRuntimeOptions) {}

  listAccountIds(): string[] {
    return Object.keys(this.opts.channelConfig.accounts);
  }

  defaultAccountId(): string {
    return resolveDefaultAccountId(this.opts.channelConfig);
  }

  getAccountStatus(accountId: string): EmailAccountRuntimeStatus {
    return { ...(this.accountStatus.get(accountId) ?? stoppedStatus()) };
  }

  /** Update the underlying channel config so subsequent startAccount calls see fresh accounts. */
  updateChannelConfig(cfg: EmailChannelConfig): void {
    this.opts.channelConfig = cfg;
  }

  async start(): Promise<void> {
    if (this.started) return;
    this.started = true;
    for (const accountId of this.listAccountIds()) {
      await this.startAccount(accountId);
    }
  }

  async stop(): Promise<void> {
    this.started = false;
    for (const accountId of [...this.accounts.keys()]) {
      await this.stopAccount(accountId);
    }
  }

  /**
   * Start (or restart) the IMAP monitor + SMTP transport for one account.
   * Idempotent: if the account is already up, it is stopped and reopened so
   * config changes (rotated app password, changed folder) take effect.
   */
  async startAccount(accountId: string, statusSink?: EmailAccountStatusSink): Promise<void> {
    let resetFailureState = this.stoppedAccountIds.delete(accountId);
    if (this.accounts.has(accountId)) {
      await this.stopAccount(accountId);
      this.stoppedAccountIds.delete(accountId);
      resetFailureState = true;
    }
    this.updateAccountStatus(accountId, {
      running: true,
      connected: false,
      healthState: "connecting",
      lastError: null,
      reconnectAttempts: 0,
      nextRetryAt: null,
      failureKind: null,
    });
    statusSink?.(this.getAccountStatus(accountId));
    try {
      await this.bringUpAccount(accountId, statusSink, resetFailureState);
    } catch (err) {
      this.markAccountError(accountId, err);
      throw err;
    }
  }

  /**
   * Keep the gateway-owned account task alive until IMAP reaches a terminal
   * state or the gateway aborts it. Send-only accounts wait only for abort.
   */
  async waitForAccountCompletion(accountId: string, abortSignal?: AbortSignal): Promise<void> {
    const rt = this.accounts.get(accountId);
    if (!rt) return;
    if (abortSignal?.aborted) return;
    const aborted = abortSignal
      ? new Promise<void>((resolve) => {
          abortSignal.addEventListener("abort", () => resolve(), { once: true });
        })
      : new Promise<void>(() => {});
    if (rt.monitor) {
      await Promise.race([rt.monitor.waitForCompletion(), aborted]);
      if (abortSignal?.aborted || !abortSignal) return;
      // A terminal inbound monitor remains owned until the gateway aborts the
      // account. This keeps outbound SMTP live while ensuring config removal
      // can still find and clean up the retained runtime.
      await aborted;
      return;
    }
    await aborted;
  }

  /** Stop the monitor + close SMTP for one account. No-op if already stopped. */
  async stopAccount(accountId: string): Promise<void> {
    const rt = this.accounts.get(accountId);
    if (!rt) return;
    if (rt.monitor) {
      await rt.monitor.stop().catch(() => undefined);
    }
    await rt.handledMail.close();
    await rt.transport.close().catch(() => undefined);
    rt.unregisterWebhook?.();
    this.accounts.delete(accountId);
    this.noticedEpisodes.delete(accountId);
    this.stoppedAccountIds.add(accountId);
    this.updateAccountStatus(accountId, {
      running: false,
      connected: false,
      healthState: "stopped",
      reconnectAttempts: 0,
      nextRetryAt: null,
      failureKind: null,
    });
  }

  async send(accountId: string, msg: OutboundSendInput): Promise<OutboundSendOutcome> {
    const rt = this.accounts.get(accountId);
    if (!rt) throw new Error(`email account not started: ${accountId}`);
    try {
      const outcome = await sendEmail(
        { account: rt.account, transport: rt.transport, threadStore: rt.threadStore },
        msg,
      );
      const current = this.getAccountStatus(accountId);
      this.updateAccountStatus(accountId, {
        lastOutboundAt: Date.now(),
        ...(INBOUND_DEGRADED_HEALTH_STATES.has(current.healthState) ? {} : { lastError: null }),
      });
      return outcome;
    } catch (err) {
      if (!INBOUND_DEGRADED_HEALTH_STATES.has(this.getAccountStatus(accountId).healthState)) {
        this.markAccountError(accountId, err);
      }
      throw err;
    }
  }

  /**
   * Session key for a BRAND-NEW outbound email, mirroring inbound DM derivation
   * (route/session-key.ts) on the RECIPIENT address so a later reply from that
   * peer threads onto a consistent key. Keeps agentIdFor + normalisation inside
   * the runtime so the outbound adapter never reaches into private opts.
   */
  sessionKeyForOutbound(accountId: string, toAddress: string): string {
    const rt = this.accounts.get(accountId);
    if (!rt) throw new Error(`email account not started: ${accountId}`);
    // An `unverified:<address>` conversation keeps its own session, and so its
    // own reply thread, apart from the address's verified one.
    const claimed = claimedPeerId(toAddress);
    const addr = normaliseAddress(claimed ?? toAddress, {
      preserveSubaddress: rt.account.preserveSubaddress ?? false,
    });
    const agentId = this.opts.agentIdFor(accountId, { kind: "dm", id: rt.account.address });
    return getEmailRuntime().channel.routing.buildAgentSessionKey({
      agentId,
      channel: "email",
      accountId,
      peer: { kind: "direct", id: claimed ? unverifiedPeerId(addr) : addr },
      dmScope: "per-account-channel-peer",
    });
  }

  /** For tests / integration: feed raw bytes directly into the pipeline. */
  async ingestRaw(
    accountId: string,
    raw: Buffer | string,
    source: "imap" | "webhook" = "imap",
  ): Promise<InboundOutcome> {
    const rt = this.accounts.get(accountId);
    if (!rt) throw new Error(`email account not started: ${accountId}`);
    const outcome = await runInboundPipeline(rt.pipeline, { source, accountId, raw });
    if (outcome.outcome === "accept" || outcome.outcome === "autoreply") {
      try {
        await this.dispatchAcceptedOutcome(accountId, outcome);
      } catch (err) {
        // Direct ingestion has no IMAP UID retry state, so undo the pipeline
        // dedupe record before returning the failure to its caller.
        rt.pipeline.dedupe.forget(outcome.message.messageId);
        throw err;
      }
    }
    return outcome;
  }

  private async dispatchAcceptedOutcome(
    accountId: string,
    outcome: Extract<InboundOutcome, { outcome: "accept" | "autoreply" }>,
  ): Promise<"host" | "runtime"> {
    try {
      let path: "host" | "runtime";
      if (this.opts.dispatch) {
        await this.opts.dispatch(outcome);
        path = "host";
      } else {
        if (!hasEmailRuntime()) {
          throw new Error(
            `accepted email has no dispatch path (host callback unset and gateway runtime unavailable) account=${accountId}`,
          );
        }
        await dispatchAcceptedEmail({
          runtime: getEmailRuntime(),
          accountId,
          outcome,
        });
        path = "runtime";
      }
      this.accounts.get(accountId)?.handledMail.markHandled(outcome.message.messageId);
      this.updateAccountStatus(accountId, {
        connected: true,
        healthState: "connected",
        lastError: null,
        lastInboundAt: Date.now(),
      });
      return path;
    } catch (err) {
      this.markAccountError(accountId, err);
      throw err;
    }
  }

  private async bringUpAccount(
    accountId: string,
    statusSink?: EmailAccountStatusSink,
    resetFailureState = false,
  ): Promise<void> {
    const account = await resolveAccount(this.opts.channelConfig, accountId);
    const generation = (this.accountGenerations.get(accountId) ?? 0) + 1;
    this.accountGenerations.set(accountId, generation);
    const accessToken = account.auth?.mode === "oauth2" ? this.accessTokenProviderFor(account) : undefined; // secret-scan-ok: a provider function, not a value
    const transport =
      this.opts.transportFor?.(account) ??
      (isGmailApiOutboundAccount(account)
        ? createGmailApiTransport(account, {
            accessToken,
            ...(this.opts.gmailFetch ? { fetch: this.opts.gmailFetch } : {}),
          })
        : createNodemailerTransport(account, { accessToken }));
    const threadStore =
      this.opts.threadStoreFor?.(account) ?? new JsonFileThreadStore(this.defaultThreadStorePath(accountId));

    const dedupe = new DedupeCache(10_000);
    const handledMail = new HandledMailStore({
      filePath: this.defaultHandledMailPath(accountId),
      cache: dedupe,
      // The code or the name only: a parse error quotes the file, which holds Message-IDs.
      onError: (err) =>
        console.warn(
          `[email-channel] handled mail list not read or written account=${accountId} reason=${(err as NodeJS.ErrnoException).code ?? err.name}`,
        ),
    });
    await handledMail.load();

    const pipeline: PipelineContext = {
      account,
      dedupe,
      rateLimiter: new RateLimiter(account.filters.rateLimit.perSender, account.filters.rateLimit.perDomain),
      alerts: this.opts.alerts,
    };

    let monitor: ImapMonitor | null = null;
    if (account.inbound?.mode === "imap") {
      // Persist the UID cursor on disk so adapter dedupe survives restarts
      // AND is independent of the user's \Seen flag (Gmail web, mobile, etc.
      // flip \Seen on read; we cannot rely on it). The ImapMonitor exposes
      // cursor hooks; this host stores them in a tiny JSON file alongside
      // the existing thread store.
      const cursorPath = this.defaultCursorPath(accountId);
      const failurePath = this.defaultFailureStatePath(accountId);
      if (resetFailureState) {
        await removeFileIfPresent(failurePath);
      }
      let pendingDispatch: {
        uid: number;
        outcome: Extract<InboundOutcome, { outcome: "accept" | "autoreply" }>;
      } | null = null;
      monitor = new ImapMonitor(
        account,
        async (bytes, acct) => {
          console.log(
            `[email-channel] imap fetched uid=${bytes.uid} bytes=${bytes.raw.length} account=${acct.accountId}`,
          );
          const outcome =
            pendingDispatch?.uid === bytes.uid
              ? pendingDispatch.outcome
              : await runInboundPipeline(pipeline, {
                  source: "imap",
                  accountId: acct.accountId,
                  raw: bytes.raw,
                });
          const reason = (outcome as { reason?: string }).reason ?? "";
          const stage = (outcome as { stage?: string }).stage ?? "";
          console.log(
            `[email-channel] pipeline outcome=${outcome.outcome}${stage ? " stage=" + stage : ""}${reason ? " reason=" + redactAddresses(reason) : ""} account=${acct.accountId}`,
          );
          if (outcome.outcome === "accept" || outcome.outcome === "autoreply") {
            // Retain the accepted outcome until dispatch succeeds. A failed
            // handler leaves the IMAP cursor untouched, and the next drain
            // reuses this outcome without repeating filters or rate limits.
            pendingDispatch = { uid: bytes.uid, outcome };
            const path = await this.dispatchAcceptedOutcome(acct.accountId, outcome);
            pendingDispatch = null;
            if (path === "host") {
              console.log(`[email-channel] dispatched accepted message via host callback account=${acct.accountId}`);
            } else {
              console.log(
                `[email-channel] dispatched via runtime.channel.reply account=${acct.accountId} fromDomain=${logDomain(outcome.message.from.address)} subjectLength=${outcome.message.subject.length}`,
              );
            }
          }
        },
        {
          onConnect: (acct) => {
            if (!this.isCurrentGeneration(accountId, generation)) return;
            this.updateAccountStatus(accountId, {
              running: true,
              connected: true,
              healthState: "connected",
              lastError: null,
              lastConnectedAt: Date.now(),
            });
            console.log(
              `[email-channel] imap connected account=${acct.accountId} host=${acct.inbound?.mode === "imap" ? acct.inbound.imap.host : "?"}`,
            );
          },
          onDisconnect: (acct) => {
            if (!this.isCurrentGeneration(accountId, generation)) return;
            const current = this.getAccountStatus(accountId);
            this.updateAccountStatus(accountId, {
              connected: false,
              healthState:
                current.healthState === "logged-out" || current.healthState === "plugin-error"
                  ? current.healthState
                  : current.lastError
                    ? current.healthState
                    : current.running
                      ? "connecting"
                      : "stopped",
            });
            console.log(`[email-channel] imap disconnected account=${acct.accountId}`);
          },
          onError: (err) => {
            this.opts.onMonitorError?.(err, accountId);
          },
          onState: (state) => {
            if (!this.isCurrentGeneration(accountId, generation)) return;
            this.applyMonitorState(accountId, state);
          },
        },
        this.opts.imapClientFactory,
        {
          getCursor: () => readCursorFile(cursorPath),
          setCursor: (_id, cursor) => writeCursorFile(cursorPath, cursor),
        },
        {
          fingerprint: imapConfigFingerprint(account),
          getFailureState: () => readFailureStateFile(failurePath),
          setFailureState: (_id, state) => writeJsonAtomic(failurePath, state),
          clearFailureState: () => removeFileIfPresent(failurePath),
        },
        accessToken ? { ...this.opts.imapMonitorOptions, accessToken } : this.opts.imapMonitorOptions,
      );
    }

    this.accounts.set(accountId, {
      account,
      monitor,
      pipeline,
      handledMail,
      transport,
      threadStore,
      generation,
      statusSink,
    });
    if (monitor) {
      await monitor.start();
    } else if (account.inbound?.mode === "webhook") {
      // A webhook account has no connection to hold open: its health IS the
      // route being bound. Left reporting `connected: false` -- the value
      // startAccount seeds before the transport is up -- the gateway's health
      // monitor read it as disconnected, restarted it every ten minutes and
      // then parked it as restart-exhausted (mai, account "probe", 2026-09-13).
      const outcome = this.registerWebhookRoute(accountId, account);
      this.updateAccountStatus(accountId, {
        running: true,
        connected: outcome.registered,
        healthState: outcome.registered ? "connected" : "error",
        lastError: outcome.registered
          ? null
          : `Inbound webhook route could not be registered: ${outcome.reason ?? "unknown reason"}.`,
      });
    } else {
      // Send-only: no inbound at all. Nothing can disconnect, so nothing may
      // report itself disconnected. Said out loud because silence here is what
      // made an account whose IMAP block had been removed look like a dead
      // connection for two hours with no line naming the reason.
      console.log(`[email-channel] no inbound configured account=${accountId}; outbound only`);
      this.updateAccountStatus(accountId, {
        running: true,
        connected: true,
        healthState: "connected",
        lastError: null,
      });
    }
    statusSink?.(this.getAccountStatus(accountId));
  }

  /**
   * Bind a webhook-mode account's HTTP route.
   *
   * `replaceExisting: false` so a restart of one account can never take over
   * another account's path; named accounts get distinct default paths, and two
   * accounts that explicitly name the same path fail closed in the shared route
   * registry rather than silently swapping owners.
   */
  private registerWebhookRoute(accountId: string, account: ResolvedEmailAccount): PluginHttpRouteOutcome {
    if (account.inbound?.mode !== "webhook") {
      return { registered: false, path: null, reason: "account is not in webhook mode" };
    }
    const configured = account.inbound.webhook.path?.trim();
    const fallback = defaultEmailWebhookPath(accountId);
    const path = normalizePluginHttpPath(configured || null, fallback) ?? fallback;
    const handler = createEmailWebhookHandler({
      accountId,
      signingSecret: account.inbound.webhook.signingSecret,
      ingest: (id, raw) => this.ingestRaw(id, raw, "webhook"),
      log: (message) => console.log(`[email-channel] ${message}`),
    });
    let outcome: PluginHttpRouteOutcome = {
      registered: false,
      path,
      reason: "the route registry reported no outcome",
    };
    const unregister = registerPluginHttpRoute({
      path,
      auth: "plugin",
      replaceExisting: false,
      pluginId: "email",
      accountId,
      handler,
      log: (message) => console.log(`[email-channel] ${message}`),
      onOutcome: (result) => {
        outcome = result;
      },
    });
    const existing = this.accounts.get(accountId);
    if (existing) {
      existing.unregisterWebhook = unregister;
    }
    if (outcome.registered) {
      console.log(`[email-channel] webhook inbound registered account=${accountId} path=${path}`);
    } else {
      console.warn(
        `[email-channel] webhook inbound NOT registered account=${accountId} path=${path}: ${outcome.reason ?? "unknown reason"}`,
      );
    }
    return outcome;
  }

  private accessTokenProviderFor(account: ResolvedEmailAccount): EmailAccessTokenProvider {
    return (
      this.opts.accessTokenFor?.(account) ??
      createConnectionAccessTokenProvider(account, () => getEmailRuntime().connections)
    );
  }

  private updateAccountStatus(accountId: string, patch: Partial<EmailAccountRuntimeStatus>): void {
    const status = {
      ...(this.accountStatus.get(accountId) ?? stoppedStatus()),
      ...patch,
    };
    this.accountStatus.set(accountId, status);
    this.accounts.get(accountId)?.statusSink?.({ ...status });
  }

  private markAccountError(accountId: string, err: unknown): void {
    const message = err instanceof Error ? err.message : String(err);
    this.updateAccountStatus(accountId, {
      connected: false,
      healthState: "error",
      lastError: message,
    });
  }

  private applyMonitorState(accountId: string, state: ImapMonitorState): void {
    const terminalHealth = state.failureKind === "authentication" ? "logged-out" : "plugin-error";
    this.updateAccountStatus(accountId, {
      running: state.phase !== "failed",
      connected: state.phase === "stable",
      healthState: state.phase === "failed" ? terminalHealth : state.phase === "stable" ? "connected" : state.phase,
      lastError: state.lastError,
      reconnectAttempts: state.failureCount,
      nextRetryAt: state.nextRetryAt,
      failureKind: state.failureKind,
    });
    void this.maybeNoticeImapFailure(accountId, state);
  }

  /**
   * Say it once, in chat, when an account stops receiving for long enough to
   * matter. An episode that recovers closes the door behind it, so the next
   * one is announced again.
   */
  private async maybeNoticeImapFailure(accountId: string, state: ImapMonitorState): Promise<void> {
    if (state.phase === "stable") {
      this.noticedEpisodes.delete(accountId);
      return;
    }
    const deliver =
      this.opts.notifyImapFailure === null ? null : (this.opts.notifyImapFailure ?? deliverImapFailureNotice);
    if (!deliver) return;
    const nowMs = Date.now();
    if (
      !shouldNoticeImapFailure({ phase: state.phase, restored: state.restored, nextRetryAt: state.nextRetryAt, nowMs })
    ) {
      return;
    }
    // No episode identity means the state predates the field; key on the
    // account so this boot says it at most once rather than once per retry.
    const episodeKey =
      state.episodeStartedAt === null || state.episodeStartedAt === undefined
        ? "unkeyed"
        : String(state.episodeStartedAt);
    if (this.noticedEpisodes.get(accountId) === episodeKey) return;
    this.noticedEpisodes.set(accountId, episodeKey);
    const account = this.accounts.get(accountId)?.account;
    const address = account?.address ?? accountId;
    const parked = state.phase === "failed";
    const cause = state.cause ?? "connection failed";
    try {
      await deliver({
        accountId,
        address,
        agentId: this.opts.agentIdFor(accountId, { kind: "dm", id: address }),
        parked,
        cause,
        nextRetryAt: state.nextRetryAt,
        episodeKey,
        text: imapFailureNoticeText({ address, parked, cause, nextRetryAt: state.nextRetryAt, nowMs }),
      });
    } catch (err) {
      // A notice that could not be delivered must never touch the connection
      // loop. Forget the episode so the next qualifying transition tries again.
      this.noticedEpisodes.delete(accountId);
      this.opts.onMonitorError?.(err instanceof Error ? err : new Error(String(err)), accountId);
    }
  }

  /**
   * The gateway has parked this account: automatic restarts have stopped and
   * an operator has to act. Say it once, in the same chat and with the same
   * rollup key the IMAP layer uses, so an operator sees one card per account
   * however the account came to be parked.
   *
   * Before this existed, the one path that told the operator anything was the
   * IMAP retry ladder's own park. The health monitor's three-strike budget
   * parked an operator email account on a live host and said it only to the
   * journal.
   */
  async noticeRestartExhausted(accountId: string, diagnostic: string, nowMs = Date.now()): Promise<void> {
    const deliver =
      this.opts.notifyImapFailure === null ? null : (this.opts.notifyImapFailure ?? deliverImapFailureNotice);
    if (!deliver) return;
    // One key per park, so a park that follows a recovery is announced again
    // while the same park is never announced twice.
    const episodeKey = `restart-exhausted:${Math.floor(nowMs / 60_000)}`;
    if (this.noticedEpisodes.get(accountId) === episodeKey) return;
    this.noticedEpisodes.set(accountId, episodeKey);
    const address = this.accounts.get(accountId)?.account.address ?? accountId;
    try {
      await deliver({
        accountId,
        address,
        agentId: this.opts.agentIdFor(accountId, { kind: "dm", id: address }),
        parked: true,
        cause: diagnostic,
        nextRetryAt: null,
        episodeKey,
        text: restartExhaustedNoticeText({ address, diagnostic }),
      });
    } catch (err) {
      this.noticedEpisodes.delete(accountId);
      this.opts.onMonitorError?.(err instanceof Error ? err : new Error(String(err)), accountId);
    }
  }

  private isCurrentGeneration(accountId: string, generation: number): boolean {
    return this.accounts.get(accountId)?.generation === generation;
  }

  private defaultThreadStorePath(accountId: string): string {
    const base = this.opts.stateDir ?? "./.state/email-channel";
    return `${base}/threads-${accountId}.json`;
  }

  private defaultCursorPath(accountId: string): string {
    const base = this.opts.stateDir ?? "./.state/email-channel";
    return join(base, `imap-cursor-${accountId.replace(/[^a-zA-Z0-9._-]/g, "_")}.json`);
  }

  private defaultHandledMailPath(accountId: string): string {
    const base = this.opts.stateDir ?? "./.state/email-channel";
    return join(base, `handled-mail-${stateFileStem(accountId)}.json`);
  }

  private defaultFailureStatePath(accountId: string): string {
    const base = this.opts.stateDir ?? "./.state/email-channel";
    return join(base, `imap-failure-${stateFileStem(accountId)}.json`);
  }
}

async function readCursorFile(path: string): Promise<{ lastProcessedUid: number; uidValidity: number | null } | null> {
  try {
    const raw = await readFile(path, "utf-8");
    const parsed = JSON.parse(raw) as Partial<{
      lastProcessedUid: number;
      uidValidity: number | null;
    }>;
    if (typeof parsed.lastProcessedUid !== "number") return null;
    return {
      lastProcessedUid: parsed.lastProcessedUid,
      uidValidity: typeof parsed.uidValidity === "number" ? parsed.uidValidity : null,
    };
  } catch {
    return null;
  }
}

async function writeCursorFile(
  path: string,
  cursor: { lastProcessedUid: number; uidValidity: number | null },
): Promise<void> {
  await writeJsonAtomic(path, { ...cursor, updatedAt: new Date().toISOString() });
}

async function readFailureStateFile(path: string): Promise<PersistedImapFailureState | null> {
  try {
    const parsed = JSON.parse(await readFile(path, "utf-8")) as Partial<PersistedImapFailureState>;
    const failureCount = parsed.failureCount;
    const maxFailures = parsed.maxFailures;
    const retryState =
      (parsed.retryPhase === "reconnecting" || parsed.retryPhase === "cooldown") &&
      isFutureRetryTimestamp(parsed.nextRetryAt) &&
      parsed.failedAt === null;
    const failedState = parsed.retryPhase === null && parsed.nextRetryAt === null && isSafeTimestamp(parsed.failedAt);
    // Optional, and absent in every file written before this field existed: an
    // unreadable value is dropped rather than failing the whole read, because
    // losing the episode's identity costs one repeated notice while failing
    // the read closed costs the account its inbox.
    const episodeStartedAt = isSafeTimestamp(parsed.episodeStartedAt) ? parsed.episodeStartedAt : null;
    if (
      parsed.version !== 1 ||
      typeof parsed.fingerprint !== "string" ||
      !/^[a-f0-9]{64}$/.test(parsed.fingerprint) ||
      !isFailureKind(parsed.failureKind) ||
      !isFailureStage(parsed.failureStage) ||
      !Number.isSafeInteger(failureCount) ||
      !Number.isSafeInteger(maxFailures) ||
      (failureCount ?? 0) < 1 ||
      (maxFailures ?? 0) < 1 ||
      (maxFailures ?? 0) > 100 ||
      (!retryState && !failedState)
    ) {
      throw new Error("invalid persisted IMAP retry state");
    }
    return {
      version: 1,
      fingerprint: parsed.fingerprint,
      failureKind: parsed.failureKind,
      failureStage: parsed.failureStage,
      failureCount: failureCount!,
      maxFailures: maxFailures!,
      retryPhase: parsed.retryPhase ?? null,
      nextRetryAt: parsed.nextRetryAt ?? null,
      failedAt: parsed.failedAt ?? null,
      episodeStartedAt,
    };
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw err;
  }
}

async function writeJsonAtomic(path: string, value: unknown): Promise<void> {
  await queueStateFileOperation(path, () => writeJsonFileAtomically(path, value));
}

async function queueStateFileOperation(path: string, operation: () => Promise<void>): Promise<void> {
  const previous = stateWriteQueues.get(path) ?? Promise.resolve();
  const next = previous.catch(() => undefined).then(operation);
  stateWriteQueues.set(path, next);
  try {
    await next;
  } finally {
    if (stateWriteQueues.get(path) === next) stateWriteQueues.delete(path);
  }
}

async function removeFileIfPresent(path: string): Promise<void> {
  await queueStateFileOperation(path, async () => {
    try {
      await unlink(path);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    }
  });
}

function stateFileStem(accountId: string): string {
  const safe = accountId.replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 80) || "account";
  const hash = createHash("sha256").update(accountId).digest("hex").slice(0, 12);
  return `${safe}-${hash}`;
}

function isFailureKind(value: unknown): value is PersistedImapFailureState["failureKind"] {
  return value === "authentication" || value === "configuration" || value === "transient" || value === "unknown";
}

function isFailureStage(value: unknown): value is PersistedImapFailureState["failureStage"] {
  return value === "connect" || value === "mailbox" || value === "watch";
}

function isSafeTimestamp(value: unknown): value is number {
  return Number.isSafeInteger(value) && (value as number) >= 0 && (value as number) <= 8_640_000_000_000_000;
}

function isFutureRetryTimestamp(value: unknown): value is number {
  return isSafeTimestamp(value) && value <= Date.now() + MAX_IMAP_RETRY_DELAY_MS + 60_000;
}

function imapConfigFingerprint(account: ResolvedEmailAccount): string {
  const inbound = account.inbound;
  if (inbound?.mode !== "imap") return "not-imap";
  // Fingerprint only non-secret connection metadata and the SecretRef. A
  // resolved password digest would become an offline password verifier if the
  // breaker file were copied. Explicit save/reconnect clears the circuit.
  return createHash("sha256")
    .update(
      JSON.stringify({
        host: inbound.imap.host.trim().toLowerCase(),
        port: inbound.imap.port,
        secure: inbound.imap.secure,
        user: inbound.imap.user,
        folder: inbound.imap.folder,
        credentialRef: inbound.imap.pass,
        // Present only for oauth2 accounts, so a password account's saved
        // episode keeps its identity across this change.
        ...(account.auth?.mode === "oauth2" ? { auth: account.auth } : {}),
      }),
    )
    .digest("hex");
}
