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
  /** Called when the pipeline accepts a message. Default is a no-op; host wiring supplies dispatch into openclaw's inbound-envelope. */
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

export class EmailChannelRuntime {
  private accounts = new Map<string, AccountRuntime>();
  private started = false;

  constructor(private readonly opts: EmailChannelRuntimeOptions) {}

  listAccountIds(): string[] {
    return Object.keys(this.opts.channelConfig.accounts);
  }

  defaultAccountId(): string {
    return resolveDefaultAccountId(this.opts.channelConfig);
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
    await this.bringUpAccount(accountId);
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
  }

  async send(accountId: string, msg: OutboundSendInput): Promise<OutboundSendOutcome> {
    const rt = this.accounts.get(accountId);
    if (!rt) throw new Error(`email account not started: ${accountId}`);
    return sendEmail(
      { account: rt.account, transport: rt.transport, threadStore: rt.threadStore },
      msg,
    );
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
      await this.opts.dispatch?.(outcome);
    }
    return outcome;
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
      monitor = new ImapMonitor(
        account,
        async (bytes, acct) => {
          console.log(`[email-channel] imap fetched uid=${bytes.uid} bytes=${bytes.raw.length} account=${acct.accountId}`);
          try {
            const outcome = await runInboundPipeline(pipeline, {
              source: "imap",
              accountId: acct.accountId,
              raw: bytes.raw,
            });
            const reason = (outcome as { reason?: string }).reason ?? "";
            const stage = (outcome as { stage?: string }).stage ?? "";
            console.log(`[email-channel] pipeline outcome=${outcome.outcome}${stage ? " stage=" + stage : ""}${reason ? " reason=" + reason : ""} account=${acct.accountId}`);
            if (outcome.outcome === "accept" || outcome.outcome === "autoreply") {
              // Two delivery paths, in priority order:
              //
              // 1. Host-supplied `dispatch` callback (legacy, used by
              //    tests + alternative hosts that want raw outcomes).
              // 2. The standard openclaw inbound entry point via
              //    `runtime.channel.reply.dispatchReplyFromConfig`. This
              //    is the same call every other channel plugin makes; it
              //    fires `message_received` so flow-trigger systems
              //    pick up the inbound and dispatch matching flows.
              if (this.opts.dispatch) {
                await this.opts.dispatch(outcome);
                console.log(`[email-channel] dispatched accepted message via host callback account=${acct.accountId}`);
              } else if (hasEmailRuntime()) {
                try {
                  await dispatchAcceptedEmail({
                    runtime: getEmailRuntime(),
                    accountId: acct.accountId,
                    outcome,
                  });
                  console.log(`[email-channel] dispatched via runtime.channel.reply account=${acct.accountId} from=${outcome.message.from.address} subject=${JSON.stringify(outcome.message.subject)}`);
                } catch (err) {
                  console.warn(`[email-channel] runtime dispatch failed account=${acct.accountId}: ${(err as Error).message}`);
                }
              } else {
                console.warn(`[email-channel] outcome=${outcome.outcome} but no dispatch path available (host callback unset + runtime not captured) account=${acct.accountId}`);
              }
            }
          } catch (err) {
            this.opts.onMonitorError?.(err as Error, accountId);
          }
        },
        {
          onConnect: (acct) => {
            console.log(`[email-channel] imap connected account=${acct.accountId} host=${acct.inbound?.mode === "imap" ? acct.inbound.imap.host : "?"}`);
          },
          onDisconnect: (acct) => {
            console.log(`[email-channel] imap disconnected account=${acct.accountId}`);
          },
          onError: (err) => {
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
    if (monitor) await monitor.start();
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
