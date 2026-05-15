// Unit-level coverage for the monitor lifecycle with a fake ImapClient.
// Live IMAP integration (MailHog/Greenmail) is step 7.

import { describe, expect, it, vi } from "vitest";
import { EventEmitter } from "node:events";
import { ImapMonitor, type ImapClient, type ImapClientFactory } from "../src/inbound/imap-monitor.js";
import type { ResolvedEmailAccount } from "../src/types.js";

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

class FakeImapClient extends EventEmitter implements ImapClient {
  connectCalls = 0;
  closeCalls = 0;
  mailboxOpened: string | null = null;
  idleResolver: (() => void) | null = null;
  noopCalls = 0;
  markedSeen: number[] = [];
  markSeenShouldThrow = false;

  private batches: Array<Array<{ uid: number; raw: string; internalDate: Date; seq: number }>> = [];

  queueBatch(batch: Array<{ uid: number; raw: string; internalDate?: Date; seq?: number }>) {
    this.batches.push(
      batch.map((b, i) => ({
        uid: b.uid,
        raw: b.raw,
        internalDate: b.internalDate ?? new Date(),
        seq: b.seq ?? i + 1,
      })),
    );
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
  async mailboxOpen(path: string): Promise<unknown> {
    this.mailboxOpened = path;
    return {};
  }
  async fetchOne(): Promise<undefined> {
    return undefined;
  }
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  async *fetch(): AsyncIterable<any> {
    const batch = this.batches.shift() ?? [];
    for (const m of batch) {
      yield {
        uid: m.uid,
        seq: m.seq,
        source: Buffer.from(m.raw),
        internalDate: m.internalDate,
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
  async messageFlagsAdd(
    range: string | { uid: string },
    flags: string[],
    options?: { uid?: boolean },
  ): Promise<unknown> {
    if (this.markSeenShouldThrow) throw new Error("mark-seen failed");
    if (options?.uid && typeof range === "string" && flags.includes("\\Seen")) {
      this.markedSeen.push(Number(range));
    }
    return true;
  }
}

describe("ImapMonitor (fake client, polling path)", () => {
  it("connects, opens folder, drains unseen, and delivers to handler", async () => {
    const account = makeAccount();
    const fake = new FakeImapClient();
    fake.queueBatch([
      { uid: 1, raw: `Subject: a\nMessage-ID: <1@h>\n\nbody1` },
      { uid: 2, raw: `Subject: b\nMessage-ID: <2@h>\n\nbody2` },
    ]);

    const delivered: number[] = [];
    const handler = vi.fn(async (msg) => {
      delivered.push(msg.uid);
    });

    const factory: ImapClientFactory = () => fake;
    // Enable processExisting so drainUnseen runs on first watch().
    const acct = { ...account };
    acct.inbound = {
      mode: "imap",
      imap: { ...account.inbound.imap, processExisting: true, useIdle: false, pollIntervalMs: 10 },
    } as ResolvedEmailAccount["inbound"];

    const monitor = new ImapMonitor(acct, handler, {}, factory);
    await monitor.start();
    // Give the poll loop a tick.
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

  it("marks each delivered message \\Seen on the IMAP server after the handler succeeds", async () => {
    const account = makeAccount();
    const fake = new FakeImapClient();
    fake.queueBatch([
      { uid: 11, raw: `Subject: a\nMessage-ID: <11@h>\n\nbody1` },
      { uid: 22, raw: `Subject: b\nMessage-ID: <22@h>\n\nbody2` },
    ]);

    const handler = vi.fn(async () => {});
    const acct = { ...account };
    acct.inbound = {
      mode: "imap",
      imap: { ...account.inbound.imap, processExisting: true, useIdle: false, pollIntervalMs: 10 },
    } as ResolvedEmailAccount["inbound"];

    const monitor = new ImapMonitor(acct, handler, {}, () => fake);
    await monitor.start();
    await waitFor(() => fake.markedSeen.length === 2, 500);
    await monitor.stop();

    expect(fake.markedSeen).toEqual([11, 22]);
  });

  it("does NOT mark a message \\Seen when the handler throws (so the next drain retries it)", async () => {
    const account = makeAccount();
    const fake = new FakeImapClient();
    fake.queueBatch([
      { uid: 7, raw: `Subject: x\nMessage-ID: <7@h>\n\nbody` },
    ]);

    const errors: string[] = [];
    const handler = vi.fn(async () => {
      throw new Error("handler boom");
    });
    const acct = { ...account };
    acct.inbound = {
      mode: "imap",
      imap: { ...account.inbound.imap, processExisting: true, useIdle: false, pollIntervalMs: 10 },
    } as ResolvedEmailAccount["inbound"];

    const monitor = new ImapMonitor(
      acct,
      handler,
      { onError: (err) => errors.push(err.message) },
      () => fake,
    );
    await monitor.start();
    await waitFor(() => errors.includes("handler boom"), 500);
    await monitor.stop();

    expect(fake.markedSeen).toEqual([]);
    expect(errors).toContain("handler boom");
  });

  it("logs but tolerates mark-seen failures so the rest of the batch keeps draining", async () => {
    const account = makeAccount();
    const fake = new FakeImapClient();
    fake.markSeenShouldThrow = true;
    fake.queueBatch([
      { uid: 33, raw: `Subject: a\nMessage-ID: <33@h>\n\nbody1` },
      { uid: 44, raw: `Subject: b\nMessage-ID: <44@h>\n\nbody2` },
    ]);

    const delivered: number[] = [];
    const errors: string[] = [];
    const handler = vi.fn(async (msg) => { delivered.push(msg.uid); });
    const acct = { ...account };
    acct.inbound = {
      mode: "imap",
      imap: { ...account.inbound.imap, processExisting: true, useIdle: false, pollIntervalMs: 10 },
    } as ResolvedEmailAccount["inbound"];

    const monitor = new ImapMonitor(
      acct,
      handler,
      { onError: (err) => errors.push(err.message) },
      () => fake,
    );
    await monitor.start();
    await waitFor(() => delivered.length === 2, 500);
    await monitor.stop();

    // Both messages were delivered to the handler even though mark-seen failed.
    expect(delivered).toEqual([33, 44]);
    // mark-seen errors were surfaced via onError.
    expect(errors.filter((e) => e.includes("mark-seen failed")).length).toBe(2);
  });

  it("buffers the full FETCH before invoking handler/mark-seen so a backlog of N drains all N", async () => {
    // Regression for: Gmail aborts an in-progress FETCH if a STORE (\\Seen)
    // is issued mid-iteration, meaning a backlog of unseen mail would only
    // ever advance one message per drain. The fix is to buffer the whole
    // fetch first, then iterate handlers + mark-seens.
    const account = makeAccount();
    const fake = new FakeImapClient();
    fake.queueBatch([
      { uid: 100, raw: `Subject: a\nMessage-ID: <100@h>\n\nbody` },
      { uid: 101, raw: `Subject: b\nMessage-ID: <101@h>\n\nbody` },
      { uid: 102, raw: `Subject: c\nMessage-ID: <102@h>\n\nbody` },
      { uid: 103, raw: `Subject: d\nMessage-ID: <103@h>\n\nbody` },
      { uid: 104, raw: `Subject: e\nMessage-ID: <104@h>\n\nbody` },
    ]);
    const delivered: number[] = [];
    const handler = vi.fn(async (msg) => {
      // Simulate slow async handler so the fetch->store->fetch interleaving
      // would normally cause trouble.
      await new Promise((r) => setTimeout(r, 5));
      delivered.push(msg.uid);
    });
    const acct = { ...account };
    acct.inbound = {
      mode: "imap",
      imap: { ...account.inbound.imap, processExisting: true, useIdle: false, pollIntervalMs: 10 },
    } as ResolvedEmailAccount["inbound"];

    const monitor = new ImapMonitor(acct, handler, {}, () => fake);
    await monitor.start();
    await waitFor(() => fake.markedSeen.length === 5, 1000);
    await monitor.stop();
    expect(delivered).toEqual([100, 101, 102, 103, 104]);
    expect(fake.markedSeen).toEqual([100, 101, 102, 103, 104]);
  });

  it("EXISTS events that fire DURING the initial drain are not lost (race-safe)", async () => {
    // Regression: EXISTS used to be registered AFTER the initial drainUnseen
    // returned, so any new mail that arrived while the drain was still
    // iterating its first batch was silently dropped — those messages then
    // sat unseen until the next reconnect. The fix registers the listener
    // first and serialises drain runs through a re-entrancy flag.
    const account = makeAccount();
    const fake = new FakeImapClient();
    fake.queueBatch([{ uid: 1, raw: `Subject: a\nMessage-ID: <1@h>\n\nbody1` }]);

    let firstHandlerStarted = false;
    let firedExists = false;
    const handler = vi.fn(async () => {
      firstHandlerStarted = true;
      // While the first batch is still being processed, a new message lands
      // and the server emits EXISTS. With the race fix, this triggers a
      // follow-up drain after the current one finishes.
      if (!firedExists) {
        firedExists = true;
        fake.queueBatch([{ uid: 2, raw: `Subject: b\nMessage-ID: <2@h>\n\nbody2` }]);
        fake.emit("exists", { count: 2, prevCount: 1 });
      }
      await new Promise((r) => setTimeout(r, 10));
    });
    const acct = { ...account };
    acct.inbound = {
      mode: "imap",
      imap: { ...account.inbound.imap, processExisting: true, useIdle: false, pollIntervalMs: 10 },
    } as ResolvedEmailAccount["inbound"];

    const monitor = new ImapMonitor(acct, handler, {}, () => fake);
    await monitor.start();
    await waitFor(() => fake.markedSeen.length === 2, 1000);
    await monitor.stop();

    expect(firstHandlerStarted).toBe(true);
    expect(fake.markedSeen).toEqual([1, 2]);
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

function waitFor(pred: () => boolean, timeoutMs: number): Promise<void> {
  const start = Date.now();
  return new Promise((resolve, reject) => {
    const tick = () => {
      if (pred()) return resolve();
      if (Date.now() - start > timeoutMs) return reject(new Error("waitFor timeout"));
      setTimeout(tick, 10);
    };
    tick();
  });
}
