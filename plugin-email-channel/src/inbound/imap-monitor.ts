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
import type { ResolvedEmailAccount } from "../types.js";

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
};

export interface ImapClient {
  connect(): Promise<void>;
  close(): Promise<void>;
  mailboxOpen(path: string): Promise<unknown>;
  fetchOne(seq: string, query: object): Promise<FetchMessageObject | undefined>;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  fetch(range: string | object, query: object): AsyncIterable<FetchMessageObject>;
  idle(): Promise<void>;
  on(event: "exists", listener: (payload: { count: number; prevCount: number }) => void): void;
  off(event: "exists", listener: (payload: { count: number; prevCount: number }) => void): void;
  noop?(): Promise<void>;
  // Mark messages \\Seen so the next unseen-fetch skips them. Without this,
  // every gateway restart replays the entire backlog of unprocessed unseen
  // mail. The first arg is a uid string when options.uid=true, which avoids
  // races against concurrent sequence renumbers on the server.
  messageFlagsAdd?(
    range: string | { uid: string },
    flags: string[],
    options?: { uid?: boolean },
  ): Promise<unknown>;
}

export type ImapClientFactory = (opts: ImapFlowOptions) => ImapClient;

export const defaultImapClientFactory: ImapClientFactory = (opts) =>
  new ImapFlow(opts) as unknown as ImapClient;

export class ImapMonitor {
  private client: ImapClient | null = null;
  private abort: AbortController | null = null;
  private reconnectMs = 2_000;
  private readonly reconnectCapMs = 60_000;
  private running = false;
  private _draining = false;

  constructor(
    private readonly account: ResolvedEmailAccount,
    private readonly handler: ImapMonitorHandler,
    private readonly hooks: ImapMonitorHooks = {},
    private readonly factory: ImapClientFactory = defaultImapClientFactory,
  ) {
    if (account.inbound.mode !== "imap") {
      throw new Error(`ImapMonitor requires inbound.mode = "imap", got ${account.inbound.mode}`);
    }
  }

  async start(): Promise<void> {
    if (this.running) return;
    this.running = true;
    this.abort = new AbortController();
    void this.runLoop();
  }

  async stop(): Promise<void> {
    this.running = false;
    this.abort?.abort();
    if (this.client) {
      try {
        await this.client.close();
      } catch {
        // swallow — we're shutting down
      }
      this.client = null;
    }
  }

  private async runLoop(): Promise<void> {
    while (this.running) {
      try {
        await this.connectOnce();
        this.reconnectMs = 2_000; // reset backoff on clean connect
        await this.watch();
      } catch (err) {
        this.hooks.onError?.(err as Error, this.account);
        if (!this.running) break;
        await sleep(this.reconnectMs, this.abort?.signal);
        this.reconnectMs = Math.min(this.reconnectMs * 2, this.reconnectCapMs);
      } finally {
        if (this.client) {
          try {
            await this.client.close();
          } catch {
            // ignored
          }
          this.client = null;
        }
        this.hooks.onDisconnect?.(this.account);
      }
    }
  }

  private async connectOnce(): Promise<void> {
    if (this.account.inbound.mode !== "imap") throw new Error("not imap");
    const cfg = this.account.inbound.imap;
    const client = this.factory({
      host: cfg.host,
      port: cfg.port,
      secure: cfg.secure,
      auth: { user: cfg.user, pass: this.account.resolvedSecrets.inboundPass },
      logger: false,
    });
    await client.connect();
    await client.mailboxOpen(cfg.folder);
    this.client = client;
    this.hooks.onConnect?.(this.account);
  }

  private async watch(): Promise<void> {
    if (!this.client) throw new Error("no client");
    if (this.account.inbound.mode !== "imap") throw new Error("not imap");
    const cfg = this.account.inbound.imap;

    // Register the EXISTS listener BEFORE the initial drain so any new
    // arrivals during the drain are queued for follow-up. Without this,
    // EXISTS events that fire while drainUnseen is iterating get dropped
    // and those messages stall until the next reconnect. drainUnseen is
    // serialised by the _draining flag so concurrent EXISTS triggers fold
    // into a single follow-up pass.
    let pendingDrain = false;
    const triggerDrain = async () => {
      if (this._draining) {
        pendingDrain = true;
        return;
      }
      pendingDrain = false;
      this._draining = true;
      try {
        await this.drainUnseen();
      } catch (err) {
        this.hooks.onError?.(err as Error, this.account);
      } finally {
        this._draining = false;
      }
      if (pendingDrain && this.running) {
        await triggerDrain();
      }
    };

    const onExists = () => { void triggerDrain(); };
    this.client.on("exists", onExists);

    if (cfg.processExisting) {
      // Initial drain — also flushes any EXISTS that fired during it via the
      // pendingDrain flag above.
      await triggerDrain();
    }

    try {
      if (cfg.useIdle) {
        // idle() resolves only when the server drops the connection or we
        // call close(). The server sends EXISTS notifications during IDLE
        // which triggers onExists above.
        await this.client.idle();
      } else {
        // Polling fallback.
        while (this.running) {
          await sleep(cfg.pollIntervalMs, this.abort?.signal);
          if (!this.running) break;
          if (this.client.noop) await this.client.noop();
          await this.drainUnseen();
        }
      }
    } finally {
      this.client.off("exists", onExists);
    }
  }

  private async drainUnseen(): Promise<void> {
    if (!this.client) return;
    const range = { seen: false };
    const query = { uid: true, envelope: true, source: true, internalDate: true };

    // Buffer the entire fetch BEFORE invoking handlers / mark-seen. ImapFlow
    // runs one command at a time per connection: issuing a STORE (mark seen)
    // while a FETCH is mid-iteration silently aborts the fetch on real Gmail,
    // so on a backlog of N unseen we'd only ever process the first one before
    // the iterator ends. Collect raw bytes first, release the FETCH, THEN
    // invoke the handler and mark-seen for each.
    const buffered: Array<{ uid: number; raw: Buffer; receivedAt: Date; seq?: number }> = [];
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    for await (const msg of this.client.fetch(range as any, query)) {
      if (!this.running) return;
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
      buffered.push({ uid: msg.uid ?? 0, raw, receivedAt, seq: msg.seq });
    }

    for (const item of buffered) {
      if (!this.running) return;
      let handled = false;
      try {
        await this.handler(
          { uid: item.uid, raw: item.raw, receivedAt: item.receivedAt, seq: item.seq },
          this.account,
        );
        handled = true;
      } catch (err) {
        // Surface the error but DO NOT mark seen — leave the message unseen
        // so the next drain retries it.
        this.hooks.onError?.(err as Error, this.account);
      }
      if (handled && item.uid > 0) {
        await this.markSeen(item.uid);
      }
    }
  }

  // Mark a uid as \\Seen on the IMAP server. Best-effort: log but do not
  // throw on failure. Worst case is the message is reprocessed on the next
  // drain, which the in-memory dedupe cache catches anyway.
  private async markSeen(uid: number): Promise<void> {
    if (!this.client?.messageFlagsAdd) return;
    try {
      await this.client.messageFlagsAdd(String(uid), ["\\Seen"], { uid: true });
    } catch (err) {
      this.hooks.onError?.(
        new Error(`mark-seen failed for uid=${uid}: ${(err as Error).message}`),
        this.account,
      );
    }
  }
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
