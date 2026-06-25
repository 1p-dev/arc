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
  // idle() does not surface as a rejection.
  on(event: "exists", listener: (payload: { count: number; prevCount: number }) => void): void;
  on(event: "error", listener: (err: Error) => void): void;
  on(event: "close", listener: () => void): void;
  off(event: "exists", listener: (payload: { count: number; prevCount: number }) => void): void;
  off(event: "error", listener: (err: Error) => void): void;
  off(event: "close", listener: () => void): void;
  noop?(): Promise<void>;
}

export type ImapClientFactory = (opts: ImapFlowOptions) => ImapClient;

export const defaultImapClientFactory: ImapClientFactory = (opts) =>
  new ImapFlow(opts) as unknown as ImapClient;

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
  private reconnectMs = 2_000;
  private readonly reconnectCapMs = 60_000;
  private running = false;
  private _draining = false;
  // In-memory cursor state. Always present; mirrors what the caller (if
  // any) has persisted via the cursorHooks. After a successful handler,
  // both this and the caller's store are updated.
  private cursor: { lastProcessedUid: number; uidValidity: number | null };
  // A promise that REJECTS when the live connection drops via an async socket
  // event ('error' or 'close') rather than through a method we await. watch()
  // races idle() against this so a mid-IDLE reset breaks us out into the
  // reconnect path instead of hanging or escaping as an uncaught exception.
  private connectionLost: Promise<never> | null = null;
  private detachGuards: (() => void) | null = null;

  constructor(
    private readonly account: ResolvedEmailAccount,
    private readonly handler: ImapMonitorHandler,
    private readonly hooks: ImapMonitorHooks = {},
    private readonly factory: ImapClientFactory = defaultImapClientFactory,
    private readonly cursorHooks: CursorHooks = {},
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
    // runLoop is designed never to reject, but guard the background promise
    // anyway: an unhandled rejection here must never escape to the process.
    void this.runLoop().catch((err) => {
      console.error(
        `[imap-monitor] run loop crashed account=${this.account.accountId}: ${(err as Error)?.message ?? err}`,
      );
      this.hooks.onError?.(err as Error, this.account);
    });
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
        const e = err as Error;
        // Single choke point for every connection failure (connect, mailbox
        // open, socket 'error'/'close', idle rejection). Always log directly
        // so the error is NEVER swallowed even when no onError hook is wired,
        // then surface to the operator hook and reconnect with backoff.
        console.warn(
          `[imap-monitor] connection lost account=${this.account.accountId}; reconnecting in ${this.reconnectMs}ms: ${e?.message ?? e}`,
        );
        this.hooks.onError?.(e, this.account);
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
        // Detach AFTER close so a close-time 'error' still has our listener
        // (removing it first would re-expose the uncaught-exception crash).
        this.detachGuards?.();
        this.connectionLost = null;
        this.hooks.onDisconnect?.(this.account);
      }
    }
  }

  private async connectOnce(): Promise<void> {
    const inbound = this.account.inbound;
    if (inbound?.mode !== "imap") throw new Error("not imap");
    const cfg = inbound.imap;
    const client = this.factory({
      host: cfg.host,
      port: cfg.port,
      secure: cfg.secure,
      auth: { user: cfg.user, pass: this.account.resolvedSecrets.inboundPass },
      logger: false,
    });
    // Own the connection's async failure events BEFORE we connect, and keep
    // this.client pointed at it so teardown always closes it — even if
    // connect()/mailboxOpen() throws. This is what stops a socket-level
    // ECONNRESET from ever reaching the process as an uncaught exception.
    this.attachConnectionGuards(client);
    this.client = client;
    await client.connect();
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
        this.hooks.onError?.(
          new Error(`cursor read failed: ${(err as Error).message}`),
          this.account,
        );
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

    this.hooks.onConnect?.(this.account);
  }

  /**
   * Attach error/close listeners to a freshly created client. ImapFlow is an
   * EventEmitter: an 'error' event with no listener is re-thrown by Node as an
   * uncaught exception, so a TLS reset (ECONNRESET) mid-IDLE would crash the
   * gateway. We turn both 'error' and 'close' into a single rejected
   * `connectionLost` promise that watch() races against, dropping us cleanly
   * into the reconnect-with-backoff path. Replaces any previous guards.
   */
  private attachConnectionGuards(client: ImapClient): void {
    this.detachGuards?.();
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
    this.detachGuards = () => {
      client.off("error", onError);
      client.off("close", onClose);
      this.detachGuards = null;
    };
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

    const onExists = () => { void triggerDrain(); };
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
        // idle() resolves when the server drops the connection or we call
        // close(); the server sends EXISTS notifications during IDLE which
        // trigger onExists above. A TLS reset, though, can fire as an async
        // 'error'/'close' event WITHOUT rejecting idle() — so race idle()
        // against connectionLost to guarantee we break out and reconnect.
        const idleDone = client.idle();
        // If idle() rejects after connectionLost already won the race, don't
        // let that orphaned rejection surface as an unhandledRejection.
        idleDone.catch(() => {});
        await Promise.race([
          idleDone,
          this.connectionLost ?? new Promise<never>(() => {}),
        ]);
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
        await this.handler(
          { uid: item.uid, raw: item.raw, receivedAt: item.receivedAt, seq: item.seq },
          this.account,
        );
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
