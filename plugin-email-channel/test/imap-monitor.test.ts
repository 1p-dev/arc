// Unit-level coverage for the monitor lifecycle with a fake ImapClient.
// Live IMAP integration (MailHog/Greenmail) is step 7.

import { describe, expect, it, vi } from "vitest";
import { EventEmitter } from "node:events";
import {
  ImapMonitor,
  type CursorHooks,
  type ImapClient,
  type ImapClientFactory,
} from "../src/inbound/imap-monitor.js";
import type { ResolvedEmailAccount } from "../src/types.js";

/**
 * Tiny in-memory cursor hooks for tests. Mirrors the caller-owned
 * storage pattern the real host uses (a file), without the I/O.
 */
function makeCursorHooks(): { hooks: CursorHooks; get: () => { lastProcessedUid: number; uidValidity: number | null } | null } {
  let cursor: { lastProcessedUid: number; uidValidity: number | null } | null = null;
  return {
    hooks: {
      getCursor: async () => cursor,
      setCursor: async (_id, c) => { cursor = c; },
    },
    get: () => cursor,
  };
}

function makeAccount(overrides: Partial<ResolvedEmailAccount["inbound"]> = {}): ResolvedEmailAccount {
  const baseImap = {
    host: "imap.example.com",
    port: 993,
    secure: true,
    user: "support@example.com",
    pass: { type: "env" as const, name: "UNUSED" },
    pollIntervalMs: 50,
    useIdle: false, // easier to test polling path
    folder: "INBOX",
    processExisting: false,
  };
  return {
    accountId: "support",
    address: "support@example.com",
    displayName: "",
    inbound: {
      mode: "imap",
      imap: { ...baseImap, ...(overrides.mode === "imap" ? overrides.imap : {}) },
    },
    outbound: {
      smtp: {
        host: "s",
        port: 465,
        secure: true,
        user: "u",
        pass: { type: "env", name: "X" },
      },
      replyToMode: "thread",
      from: "Support <support@example.com>",
    },
    quoteStrip: true,
    filters: {
      requireDmarc: "off",
      rejectAutoSubmitted: true,
      rejectListUnsubscribe: false,
      allowFrom: [],
      blockSubject: [],
      blockBody: [],
      attachment: { maxSizeMb: 25, blockExt: [] },
      rateLimit: {},
    },
    bounce: { surfaceToOperator: true, markTaskFailed: true, retainDays: 30 },
    resolvedSecrets: { inboundPass: "pw", outboundPass: "pw" },
  };
}

interface FakeMsg { uid: number; raw: string; internalDate: Date; seq: number }

class FakeImapClient extends EventEmitter implements ImapClient {
  connectCalls = 0;
  closeCalls = 0;
  mailboxOpened: string | null = null;
  idleResolver: (() => void) | null = null;
  noopCalls = 0;
  // Mailbox state — tests can override before start()
  uidValidity = 1000;
  uidNext = 1;
  // Append-only message store; fetch filters by UID range against this.
  private messages: FakeMsg[] = [];

  /**
   * Append a message to the fake mailbox at the next UID. Mimics a new
   * arrival the way IMAP servers do (assign uid, bump uidNext, emit
   * EXISTS on demand).
   */
  appendOne(raw: string, opts: { internalDate?: Date } = {}): FakeMsg {
    const uid = this.uidNext++;
    const msg: FakeMsg = {
      uid,
      raw,
      internalDate: opts.internalDate ?? new Date(),
      seq: this.messages.length + 1,
    };
    this.messages.push(msg);
    return msg;
  }

  /** Batch append for convenience in tests. */
  appendMany(batch: Array<{ raw: string; internalDate?: Date }>) {
    return batch.map((b) => this.appendOne(b.raw, b));
  }

  async connect(): Promise<void> {
    this.connectCalls++;
  }
  async close(): Promise<void> {
    this.closeCalls++;
    if (this.idleResolver) {
      this.idleResolver();
      this.idleResolver = null;
    }
  }
  async mailboxOpen(_path: string): Promise<{ uidValidity: number; uidNext: number; exists: number }> {
    this.mailboxOpened = _path;
    return { uidValidity: this.uidValidity, uidNext: this.uidNext, exists: this.messages.length };
  }
  async fetchOne(): Promise<undefined> {
    return undefined;
  }
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  async *fetch(range: string | object, _query: object, _options?: { uid?: boolean }): AsyncIterable<any> {
    // Real IMAP supports "N:*" semantics — yield every message with UID >= N.
    let startUid = 1;
    if (typeof range === "string") {
      const m = range.match(/^(\d+):(\*|\d+)$/);
      if (m) startUid = Number(m[1]);
    }
    for (const msg of this.messages) {
      if (msg.uid < startUid) continue;
      yield {
        uid: msg.uid,
        seq: msg.seq,
        source: Buffer.from(msg.raw),
        internalDate: msg.internalDate,
      };
    }
  }
  async idle(): Promise<void> {
    await new Promise<void>((resolve) => {
      this.idleResolver = resolve;
    });
  }
  async noop(): Promise<void> {
    this.noopCalls++;
  }
}

describe("ImapMonitor (fake client, polling path)", () => {
  it("connects, opens folder, drains since cursor, and delivers to handler", async () => {
    const account = makeAccount();
    const fake = new FakeImapClient();
    fake.appendMany([
      { raw: `Subject: a\nMessage-ID: <1@h>\n\nbody1` },
      { raw: `Subject: b\nMessage-ID: <2@h>\n\nbody2` },
    ]);

    const delivered: number[] = [];
    const handler = vi.fn(async (msg) => {
      delivered.push(msg.uid);
    });

    const factory: ImapClientFactory = () => fake;
    // Enable processExisting so the initial cursor is 0 (process all existing).
    const acct = { ...account };
    acct.inbound = {
      mode: "imap",
      imap: { ...account.inbound.imap, processExisting: true, useIdle: false, pollIntervalMs: 10 },
    } as ResolvedEmailAccount["inbound"];

    const cs = makeCursorHooks();
    const monitor = new ImapMonitor(acct, handler, {}, factory, cs.hooks);
    await monitor.start();
    await waitFor(() => delivered.length === 2, 500);
    await monitor.stop();

    expect(fake.connectCalls).toBe(1);
    expect(fake.mailboxOpened).toBe("INBOX");
    expect(delivered).toEqual([1, 2]);
  });

  it("emits onError and retries on connect failure", async () => {
    const account = makeAccount();
    let attempts = 0;
    const factory: ImapClientFactory = () => {
      attempts++;
      const fake = new FakeImapClient();
      if (attempts === 1) {
        fake.connect = async () => {
          throw new Error("boom");
        };
      }
      return fake;
    };

    const errors: string[] = [];
    const monitor = new ImapMonitor(
      account,
      async () => {},
      { onError: (err) => errors.push(err.message) },
      factory,
    );
    await monitor.start();
    await waitFor(() => attempts >= 2, 5000);
    await monitor.stop();
    expect(errors).toContain("boom");
    expect(attempts).toBeGreaterThanOrEqual(2);
  });

  it("advances the persisted UID cursor after each delivered message", async () => {
    const account = makeAccount();
    const fake = new FakeImapClient();
    // Skip uids 1-10 to simulate prior history; cursor should still land
    // on the highest delivered uid regardless of starting point.
    fake.uidNext = 11;
    fake.appendMany([
      { raw: `Subject: a\nMessage-ID: <11@h>\n\nbody1` },
      { raw: `Subject: b\nMessage-ID: <22@h>\n\nbody2` },
    ]);

    const handler = vi.fn(async () => {});
    const acct = { ...account };
    acct.inbound = {
      mode: "imap",
      imap: { ...account.inbound.imap, processExisting: true, useIdle: false, pollIntervalMs: 10 },
    } as ResolvedEmailAccount["inbound"];

    const cs = makeCursorHooks();
    const monitor = new ImapMonitor(acct, handler, {}, () => fake, cs.hooks);
    await monitor.start();
    await waitFor(async () => {
      const c = await Promise.resolve(cs.get());
      return c?.lastProcessedUid === 12;
    }, 500);
    await monitor.stop();

    const final = await Promise.resolve(cs.get());
    expect(final?.lastProcessedUid).toBe(12);
    expect(final?.uidValidity).toBe(1000);
  });

  it("does NOT advance the cursor when the handler throws (so the next drain retries it)", async () => {
    const account = makeAccount();
    const fake = new FakeImapClient();
    fake.appendOne(`Subject: x\nMessage-ID: <7@h>\n\nbody`);

    const errors: string[] = [];
    const handler = vi.fn(async () => {
      throw new Error("handler boom");
    });
    const acct = { ...account };
    acct.inbound = {
      mode: "imap",
      imap: { ...account.inbound.imap, processExisting: true, useIdle: false, pollIntervalMs: 10 },
    } as ResolvedEmailAccount["inbound"];

    const cs = makeCursorHooks();
    const monitor = new ImapMonitor(
      acct,
      handler,
      { onError: (err) => errors.push(err.message) },
      () => fake,
      cs.hooks,
    );
    await monitor.start();
    await waitFor(() => errors.includes("handler boom"), 500);
    await monitor.stop();

    const final = await Promise.resolve(cs.get());
    // Cursor stayed at 0 (initial for processExisting:true) because the
    // single message failed; the next drain will re-fetch uid=1.
    expect(final?.lastProcessedUid).toBe(0);
    expect(errors).toContain("handler boom");
  });

  it("does NOT use the \\Seen flag — adapter dedupe is independent of the user's reading state", async () => {
    // The whole point of the cursor: if the user reads a message in Gmail
    // web, \Seen flips to true, but our adapter still processes it because
    // we don't filter on \Seen.
    const account = makeAccount();
    const fake = new FakeImapClient();
    fake.appendMany([
      { raw: `Subject: a\nMessage-ID: <1@h>\n\nbody1` },
      { raw: `Subject: b\nMessage-ID: <2@h>\n\nbody2` },
    ]);

    const delivered: number[] = [];
    const handler = vi.fn(async (msg) => { delivered.push(msg.uid); });
    const acct = { ...account };
    acct.inbound = {
      mode: "imap",
      imap: { ...account.inbound.imap, processExisting: true, useIdle: false, pollIntervalMs: 10 },
    } as ResolvedEmailAccount["inbound"];

    const cs = makeCursorHooks();
    const monitor = new ImapMonitor(acct, handler, {}, () => fake, cs.hooks);
    await monitor.start();
    await waitFor(() => delivered.length === 2, 500);
    await monitor.stop();

    // Both messages were delivered. The FakeImapClient has no \Seen state
    // at all — proof we never called messageFlagsAdd.
    expect(delivered).toEqual([1, 2]);
  });

  it("buffers the full FETCH before invoking handler so a backlog of N drains all N in order", async () => {
    // ImapFlow serialises commands per connection. Issuing a second command
    // mid-fetch silently aborts the fetch on real Gmail. We buffer the
    // whole fetch before invoking handlers + cursor-persist for each.
    const account = makeAccount();
    const fake = new FakeImapClient();
    fake.appendMany([
      { raw: `Subject: a\nMessage-ID: <100@h>\n\nbody` },
      { raw: `Subject: b\nMessage-ID: <101@h>\n\nbody` },
      { raw: `Subject: c\nMessage-ID: <102@h>\n\nbody` },
      { raw: `Subject: d\nMessage-ID: <103@h>\n\nbody` },
      { raw: `Subject: e\nMessage-ID: <104@h>\n\nbody` },
    ]);
    const delivered: number[] = [];
    const handler = vi.fn(async (msg) => {
      // Simulate slow async handler.
      await new Promise((r) => setTimeout(r, 5));
      delivered.push(msg.uid);
    });
    const acct = { ...account };
    acct.inbound = {
      mode: "imap",
      imap: { ...account.inbound.imap, processExisting: true, useIdle: false, pollIntervalMs: 10 },
    } as ResolvedEmailAccount["inbound"];

    const cs = makeCursorHooks();
    const monitor = new ImapMonitor(acct, handler, {}, () => fake, cs.hooks);
    await monitor.start();
    await waitFor(async () => (await Promise.resolve(cs.get()))?.lastProcessedUid === 5, 1000);
    await monitor.stop();
    expect(delivered).toEqual([1, 2, 3, 4, 5]);
  });

  it("EXISTS events that fire DURING the initial drain are not lost (race-safe)", async () => {
    // Regression: EXISTS used to be registered AFTER the initial drain
    // returned, so any new mail that arrived while the drain was still
    // iterating its first batch was silently dropped. The fix registers
    // the listener first and serialises drain runs through a re-entrancy
    // flag. With cursor-based dedupe, the new message is fetched on the
    // follow-up drain because its UID is above the cursor we just persisted.
    const account = makeAccount();
    const fake = new FakeImapClient();
    fake.appendOne(`Subject: a\nMessage-ID: <1@h>\n\nbody1`);

    let firstHandlerStarted = false;
    let firedExists = false;
    const handler = vi.fn(async () => {
      firstHandlerStarted = true;
      if (!firedExists) {
        firedExists = true;
        fake.appendOne(`Subject: b\nMessage-ID: <2@h>\n\nbody2`);
        fake.emit("exists", { count: 2, prevCount: 1 });
      }
      await new Promise((r) => setTimeout(r, 10));
    });
    const acct = { ...account };
    acct.inbound = {
      mode: "imap",
      imap: { ...account.inbound.imap, processExisting: true, useIdle: false, pollIntervalMs: 10 },
    } as ResolvedEmailAccount["inbound"];

    const cs = makeCursorHooks();
    const monitor = new ImapMonitor(acct, handler, {}, () => fake, cs.hooks);
    await monitor.start();
    await waitFor(async () => (await Promise.resolve(cs.get()))?.lastProcessedUid === 2, 1000);
    await monitor.stop();

    expect(firstHandlerStarted).toBe(true);
    const final = await Promise.resolve(cs.get());
    expect(final?.lastProcessedUid).toBe(2);
  });

  it("processExisting:false starts the cursor at uidNext-1 so existing mail is ignored", async () => {
    // Day-one default for new accounts: don't replay history on first run.
    const account = makeAccount();
    const fake = new FakeImapClient();
    fake.uidNext = 50;
    fake.appendMany([
      { raw: `Subject: a\nMessage-ID: <50@h>\n\nbody` },
      { raw: `Subject: b\nMessage-ID: <51@h>\n\nbody` },
    ]);

    const delivered: number[] = [];
    const handler = vi.fn(async (msg) => { delivered.push(msg.uid); });
    const acct = { ...account };
    acct.inbound = {
      mode: "imap",
      imap: { ...account.inbound.imap, processExisting: false, useIdle: false, pollIntervalMs: 10 },
    } as ResolvedEmailAccount["inbound"];

    const cs = makeCursorHooks();
    const monitor = new ImapMonitor(acct, handler, {}, () => fake, cs.hooks);
    await monitor.start();
    // Let two poll cycles run.
    await new Promise((r) => setTimeout(r, 80));
    await monitor.stop();

    expect(delivered).toEqual([]);
    const final = await Promise.resolve(cs.get());
    // After appending 2 messages starting at uid=50, uidNext is 52.
    // Cursor starts at uidNext-1 = 51, meaning "we've already processed
    // everything through uid=51"; the existing 50 and 51 are skipped.
    expect(final?.lastProcessedUid).toBe(51);
  });

  it("UIDVALIDITY change resets the cursor to tail (old UID space is meaningless)", async () => {
    const account = makeAccount();
    const fake = new FakeImapClient();
    fake.uidValidity = 9999;
    fake.uidNext = 100;
    fake.appendOne(`Subject: a\nMessage-ID: <100@h>\n\nbody`);

    const errors: string[] = [];
    const handler = vi.fn(async () => {});
    const acct = { ...account };
    acct.inbound = {
      mode: "imap",
      imap: { ...account.inbound.imap, processExisting: false, useIdle: false, pollIntervalMs: 10 },
    } as ResolvedEmailAccount["inbound"];

    const cs = makeCursorHooks();
    // Pre-seed cursor from a DIFFERENT uidValidity — simulating a mailbox rebuild.
    await cs.hooks.setCursor!("support", { lastProcessedUid: 500, uidValidity: 1234 });

    const monitor = new ImapMonitor(
      acct,
      handler,
      { onError: (err) => errors.push(err.message) },
      () => fake,
      cs.hooks,
    );
    await monitor.start();
    await new Promise((r) => setTimeout(r, 80));
    await monitor.stop();

    const final = await Promise.resolve(cs.get());
    // Cursor reset to the new mailbox's tail (uidNext-1 = 100).
    expect(final?.lastProcessedUid).toBe(100);
    expect(final?.uidValidity).toBe(9999);
    // A diagnostic error was raised for the operator to see.
    expect(errors.some((e) => e.includes("UIDVALIDITY changed"))).toBe(true);
  });

  it("rejects non-imap inbound mode at construction", () => {
    const account = makeAccount();
    const bad = {
      ...account,
      inbound: {
        mode: "webhook",
        webhook: { provider: "postmark", path: "/w" },
      },
    } as unknown as ResolvedEmailAccount;
    expect(() => new ImapMonitor(bad, async () => {})).toThrow(/inbound\.mode/);
  });
});

describe("ImapMonitor (idle path — connection guards)", () => {
  function makeIdleAccount(): ResolvedEmailAccount {
    const account = makeAccount();
    return {
      ...account,
      inbound: {
        mode: "imap",
        imap: { ...account.inbound.imap, useIdle: true, processExisting: false },
      },
    } as ResolvedEmailAccount;
  }

  it("a socket 'error' during IDLE (e.g. TLS ECONNRESET) does not crash the process and triggers a reconnect", async () => {
    // Regression for the CrashLoopBackOff incident: ImapFlow is an
    // EventEmitter, and an emitted 'error' with no listener is re-thrown by
    // Node as an uncaught exception, taking down the whole gateway. This test
    // emits 'error' on the live client — which would itself throw here if the
    // monitor had not attached an 'error' listener — and asserts we recover.
    const acct = makeIdleAccount();
    const clients: FakeImapClient[] = [];
    const factory: ImapClientFactory = () => {
      const c = new FakeImapClient();
      clients.push(c);
      return c;
    };

    const errors: string[] = [];
    const monitor = new ImapMonitor(
      acct,
      async () => {},
      { onError: (err) => errors.push(err.message) },
      factory,
    );
    await monitor.start();
    // Wait until the first client is sitting in IDLE.
    await waitFor(() => clients.length >= 1 && clients[0].idleResolver !== null, 1000);

    // Simulate the production trigger: the TLS socket resets mid-IDLE.
    clients[0].emit("error", new Error("read ECONNRESET"));

    // A second client is created => we reconnected rather than crashed.
    await waitFor(() => clients.length >= 2, 5000);
    await monitor.stop();

    expect(errors.some((e) => e.includes("ECONNRESET"))).toBe(true);
    expect(clients.length).toBeGreaterThanOrEqual(2);
  });

  it("a 'close' event during IDLE breaks out and reconnects", async () => {
    const acct = makeIdleAccount();
    const clients: FakeImapClient[] = [];
    const factory: ImapClientFactory = () => {
      const c = new FakeImapClient();
      clients.push(c);
      return c;
    };

    const monitor = new ImapMonitor(acct, async () => {}, {}, factory);
    await monitor.start();
    await waitFor(() => clients.length >= 1 && clients[0].idleResolver !== null, 1000);

    clients[0].emit("close");

    await waitFor(() => clients.length >= 2, 5000);
    await monitor.stop();
    expect(clients.length).toBeGreaterThanOrEqual(2);
  });
});

function waitFor(pred: () => boolean | Promise<boolean>, timeoutMs: number): Promise<void> {
  const start = Date.now();
  return new Promise((resolve, reject) => {
    const tick = async () => {
      try {
        if (await pred()) return resolve();
      } catch (err) { return reject(err as Error); }
      if (Date.now() - start > timeoutMs) return reject(new Error("waitFor timeout"));
      setTimeout(tick, 10);
    };
    tick();
  });
}
