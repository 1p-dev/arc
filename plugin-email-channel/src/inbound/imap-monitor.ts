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

    if (!cfg.processExisting) {
      // Fast-forward past whatever is already in the box; step 5 revisits this
      // when we add persistent cursor state for "last seen UID".
    } else {
      await this.drainUnseen();
    }

    const onExists = async () => {
      try {
        await this.drainUnseen();
      } catch (err) {
        this.hooks.onError?.(err as Error, this.account);
      }
    };
    this.client.on("exists", onExists);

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
      await this.handler(
        {
          uid: msg.uid ?? 0,
          raw,
          receivedAt,
          seq: msg.seq,
        },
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
