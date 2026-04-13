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
      requireDmarc: "none",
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
