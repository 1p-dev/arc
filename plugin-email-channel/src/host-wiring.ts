// Host-wiring runtime.
//
// The EasyClaw channel plugin SDK (openclaw/plugin-sdk/core,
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

import { normaliseAddress, resolveAccount, resolveDefaultAccountId } from "./accounts.js";
import { buildSessionKey } from "./route/session-key.js";
import { ImapMonitor, type ImapClientFactory } from "./inbound/imap-monitor.js";
import { mkdir, readFile, writeFile, rename } from "node:fs/promises";
import { dirname, join } from "node:path";
import { DedupeCache } from "./inbound/dedupe.js";
import { RateLimiter } from "./inbound/filtering.js";
import {
  runInboundPipeline,
  type InboundOutcome,
  type PipelineContext,
} from "./inbound/pipeline.js";
import { createNodemailerTransport, type SmtpTransport } from "./outbound/smtp-adapter.js";
import { sendEmail, type OutboundSendInput, type OutboundSendOutcome } from "./outbound/send.js";
import { JsonFileThreadStore, type ThreadStore } from "./thread-store.js";
import type {
  EmailChannelConfig,
  ResolvedEmailAccount,
} from "./types.js";
import type { OperatorAlertEmitter } from "./operator-alerts.js";
import { getEmailRuntime, hasEmailRuntime } from "./runtime.js";
import { dispatchAcceptedEmail } from "./dispatch.js";

export type AcceptedEmailDispatcher = (outcome: Extract<InboundOutcome, { outcome: "accept" | "autoreply" }>) => Promise<void> | void;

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
  /** Override for tests. */
  threadStoreFor?: (account: ResolvedEmailAccount) => ThreadStore;
  /** Where to keep per-account thread stores on disk. */
  stateDir?: string;
  /** Optional error hook for monitor failures. */
  onMonitorError?: (err: Error, accountId: string) => void;
};

type AccountRuntime = {
  account: ResolvedEmailAccount;
  monitor: ImapMonitor | null;
  pipeline: PipelineContext;
  transport: SmtpTransport;
  threadStore: ThreadStore;
};

export type EmailAccountRuntimeStatus = {
  running: boolean;
  connected: boolean;
  healthState: "stopped" | "connecting" | "connected" | "error";
  lastError: string | null;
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
    lastConnectedAt: null,
    lastInboundAt: null,
    lastOutboundAt: null,
  };
}

export class EmailChannelRuntime {
  private accounts = new Map<string, AccountRuntime>();
  private accountStatus = new Map<string, EmailAccountRuntimeStatus>();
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
  async startAccount(accountId: string): Promise<void> {
    if (this.accounts.has(accountId)) {
      await this.stopAccount(accountId);
    }
    this.updateAccountStatus(accountId, {
      running: true,
      connected: false,
      healthState: "connecting",
      lastError: null,
    });
    try {
      await this.bringUpAccount(accountId);
    } catch (err) {
      this.markAccountError(accountId, err);
      throw err;
    }
  }

  /** Stop the monitor + close SMTP for one account. No-op if already stopped. */
  async stopAccount(accountId: string): Promise<void> {
    const rt = this.accounts.get(accountId);
    if (!rt) return;
    if (rt.monitor) {
      await rt.monitor.stop().catch(() => undefined);
    }
    await rt.transport.close().catch(() => undefined);
    this.accounts.delete(accountId);
    this.updateAccountStatus(accountId, {
      running: false,
      connected: false,
      healthState: "stopped",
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
      this.updateAccountStatus(accountId, {
        lastOutboundAt: Date.now(),
        lastError: null,
      });
      return outcome;
    } catch (err) {
      this.markAccountError(accountId, err);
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
    const addr = normaliseAddress(toAddress, {
      preserveSubaddress: rt.account.preserveSubaddress ?? false,
    });
    const agentId = this.opts.agentIdFor(accountId, { kind: "dm", id: rt.account.address });
    return buildSessionKey({ kind: "dm", id: addr, address: addr }, { agentId });
  }

  /** For tests / integration: feed raw bytes directly into the pipeline. */
  async ingestRaw(accountId: string, raw: Buffer | string, source: "imap" | "webhook" = "imap"): Promise<InboundOutcome> {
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

  private async bringUpAccount(accountId: string): Promise<void> {
    const account = await resolveAccount(this.opts.channelConfig, accountId);
    const transport = this.opts.transportFor?.(account) ?? createNodemailerTransport(account);
    const threadStore =
      this.opts.threadStoreFor?.(account) ??
      new JsonFileThreadStore(this.defaultThreadStorePath(accountId));

    const pipeline: PipelineContext = {
      account,
      agentId: this.opts.agentIdFor(accountId, { kind: "dm", id: account.address }),
      dedupe: new DedupeCache(10_000),
      rateLimiter: new RateLimiter(
        account.filters.rateLimit.perSender,
        account.filters.rateLimit.perDomain,
      ),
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
      let pendingDispatch: {
        uid: number;
        outcome: Extract<InboundOutcome, { outcome: "accept" | "autoreply" }>;
      } | null = null;
      monitor = new ImapMonitor(
        account,
        async (bytes, acct) => {
          console.log(`[email-channel] imap fetched uid=${bytes.uid} bytes=${bytes.raw.length} account=${acct.accountId}`);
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
          console.log(`[email-channel] pipeline outcome=${outcome.outcome}${stage ? " stage=" + stage : ""}${reason ? " reason=" + reason : ""} account=${acct.accountId}`);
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
              console.log(`[email-channel] dispatched via runtime.channel.reply account=${acct.accountId} from=${outcome.message.from.address} subject=${JSON.stringify(outcome.message.subject)}`);
            }
          }
        },
        {
          onConnect: (acct) => {
            this.updateAccountStatus(accountId, {
              running: true,
              connected: true,
              healthState: "connected",
              lastError: null,
              lastConnectedAt: Date.now(),
            });
            console.log(`[email-channel] imap connected account=${acct.accountId} host=${acct.inbound?.mode === "imap" ? acct.inbound.imap.host : "?"}`);
          },
          onDisconnect: (acct) => {
            const current = this.getAccountStatus(accountId);
            this.updateAccountStatus(accountId, {
              connected: false,
              healthState: current.lastError ? "error" : current.running ? "connecting" : "stopped",
            });
            console.log(`[email-channel] imap disconnected account=${acct.accountId}`);
          },
          onError: (err) => {
            this.markAccountError(accountId, err);
            console.warn(`[email-channel] imap error account=${accountId}: ${err.message}`);
            this.opts.onMonitorError?.(err, accountId);
          },
        },
        this.opts.imapClientFactory,
        {
          getCursor: () => readCursorFile(cursorPath),
          setCursor: (_id, cursor) => writeCursorFile(cursorPath, cursor),
        },
      );
    }

    this.accounts.set(accountId, { account, monitor, pipeline, transport, threadStore });
    if (monitor) {
      await monitor.start();
    } else {
      this.updateAccountStatus(accountId, {
        running: true,
        healthState: "connected",
        lastError: null,
      });
    }
  }

  private updateAccountStatus(
    accountId: string,
    patch: Partial<EmailAccountRuntimeStatus>,
  ): void {
    this.accountStatus.set(accountId, {
      ...(this.accountStatus.get(accountId) ?? stoppedStatus()),
      ...patch,
    });
  }

  private markAccountError(accountId: string, err: unknown): void {
    const message = err instanceof Error ? err.message : String(err);
    this.updateAccountStatus(accountId, {
      connected: false,
      healthState: "error",
      lastError: message,
    });
  }

  private defaultThreadStorePath(accountId: string): string {
    const base = this.opts.stateDir ?? "./.state/email-channel";
    return `${base}/threads-${accountId}.json`;
  }

  private defaultCursorPath(accountId: string): string {
    const base = this.opts.stateDir ?? "./.state/email-channel";
    return join(base, `imap-cursor-${accountId.replace(/[^a-zA-Z0-9._-]/g, "_")}.json`);
  }
}

async function readCursorFile(
  path: string,
): Promise<{ lastProcessedUid: number; uidValidity: number | null } | null> {
  try {
    const raw = await readFile(path, "utf-8");
    const parsed = JSON.parse(raw) as Partial<{ lastProcessedUid: number; uidValidity: number | null }>;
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
  await mkdir(dirname(path), { recursive: true });
  const tmp = `${path}.tmp`;
  await writeFile(tmp, JSON.stringify({ ...cursor, updatedAt: new Date().toISOString() }, null, 2), "utf-8");
  await rename(tmp, path);
}
