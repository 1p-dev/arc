// Unit-level coverage for the monitor lifecycle with a fake ImapClient.
// Live IMAP integration (MailHog/Greenmail) is step 7.

import { EventEmitter } from "node:events";
import { describe, expect, it, vi } from "vitest";
import {
  ImapMonitor,
  type CursorHooks,
  type ImapClient,
  type ImapClientFactory,
  type PersistedImapFailureState,
} from "../src/inbound/imap-monitor.js";
import type { ResolvedEmailAccount } from "../src/types.js";

/** The IMAP half of a fixture account; every account these suites build is IMAP-inbound. */
function imapOf(account: ResolvedEmailAccount) {
  const inbound = account.inbound;
  if (inbound?.mode !== "imap") throw new Error("fixture account is not IMAP-inbound");
  return inbound.imap;
}

const fastRetryPolicy = {
  transientDelaysMs: [1, 1],
  unknownDelaysMs: [1, 1],
  cooldownThresholdMs: 30 * 60_000,
  jitterRatio: 0,
  stableAfterMs: 50,
  // High on purpose: these suites assert the escalation ladder, so their
  // connections must never qualify as a watch cycle (#673).
  watchCycleFloorMs: 60_000,
  // Zero unless a case is about the grace itself, so these suites keep timing
  // what they timed before the grace existed.
  watchCycleGraceMs: 0,
  watchCycleGraceJitterMs: 0,
  resumeWithinMs: 0,
} as const;

/**
 * Tiny in-memory cursor hooks for tests. Mirrors the caller-owned
 * storage pattern the real host uses (a file), without the I/O.
 */
function makeCursorHooks(): {
  hooks: CursorHooks;
  get: () => { lastProcessedUid: number; uidValidity: number | null } | null;
} {
  let cursor: { lastProcessedUid: number; uidValidity: number | null } | null = null;
  return {
    hooks: {
      getCursor: async () => cursor,
      setCursor: async (_id, c) => {
        cursor = c;
      },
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
    idleRefreshMs: 120000,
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

interface FakeMsg {
  uid: number;
  raw: string;
  internalDate: Date;
  seq: number;
}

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
      imap: { ...imapOf(account), processExisting: true, useIdle: false, pollIntervalMs: 10 },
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
      {},
      null,
      { retryPolicy: fastRetryPolicy },
    );
    await monitor.start();
    await waitFor(() => attempts >= 2, 5000);
    await monitor.stop();
    expect(errors).toContain("boom");
    expect(attempts).toBeGreaterThanOrEqual(2);
  });

  it("opens the circuit immediately for a definite authentication failure", async () => {
    const account = makeAccount();
    let attempts = 0;
    const authError = Object.assign(new Error("Command failed"), {
      serverResponseCode: "AUTHENTICATIONFAILED",
      authenticationFailed: true,
    });
    const terminalStates: string[] = [];
    const monitor = new ImapMonitor(
      account,
      async () => {},
      {
        onState: (state) => terminalStates.push(`${state.phase}:${state.failureKind}`),
      },
      () => {
        attempts += 1;
        const fake = new FakeImapClient();
        fake.connect = async () => {
          throw authError;
        };
        return fake;
      },
      {},
      null,
      { retryPolicy: fastRetryPolicy },
    );

    await monitor.start();
    await monitor.waitForCompletion();

    expect(attempts).toBe(1);
    expect(terminalStates).toEqual(["failed:authentication"]);
  });

  it("keeps retrying an ambiguous failure on the cooldown ladder instead of parking", async () => {
    // The mai episode (2026-09-11). Three refusals used to be the whole
    // unknown budget and the account parked for good; now the third and every
    // one after it is a cooldown, and the account is still trying.
    const account = makeAccount();
    let attempts = 0;
    const states: string[] = [];
    const ladders: string[] = [];
    const monitor = new ImapMonitor(
      account,
      async () => {},
      {
        onState: (state) => states.push(`${state.phase}:${state.failureCount}`),
        onDiagnostic: (diagnostic) => ladders.push(`${diagnostic.action}:${diagnostic.ladder}`),
      },
      () => {
        attempts += 1;
        const fake = new FakeImapClient();
        fake.connect = async () => {
          throw Object.assign(new Error("Command failed"), { serverResponseCode: "OTHER" });
        };
        return fake;
      },
      {},
      null,
      // A cooldown floor of one millisecond so the ladder past the named
      // delays is observable in a unit test; in production it is thirty
      // minutes doubling to a day.
      { retryPolicy: { ...fastRetryPolicy, cooldownThresholdMs: 1 } },
    );

    await monitor.start();
    await waitFor(() => attempts >= 5, 2000);
    await monitor.stop();

    // Two named unknown delays, then the cooldown ladder, and no end to it.
    expect(ladders.slice(0, 5)).toEqual([
      "retry:delays",
      "retry:delays",
      "retry:cooldown",
      "retry:cooldown",
      "retry:cooldown",
    ]);
    expect(states.slice(0, 5).map((state) => state.split(":")[1])).toEqual(["1", "2", "3", "4", "5"]);
    expect(states.some((state) => state.startsWith("failed"))).toBe(false);
  });

  it("recovers on the cooldown ladder once the provider comes back", async () => {
    // The whole point of not parking: the episode ends by connecting, with no
    // operator action at all. On mai this needed a human and never got one.
    const account = makeAccount();
    let attempts = 0;
    let connected = 0;
    const states: string[] = [];
    const monitor = new ImapMonitor(
      account,
      async () => {},
      {
        onConnect: () => {
          connected += 1;
        },
        onState: (state) => states.push(state.phase),
      },
      () => {
        attempts += 1;
        const fake = new FakeImapClient();
        if (attempts <= 3) {
          fake.connect = async () => {
            throw Object.assign(new Error("Command failed"), { serverResponseCode: "OTHER" });
          };
        }
        return fake;
      },
      {},
      null,
      { retryPolicy: { ...fastRetryPolicy, cooldownThresholdMs: 1 } },
    );

    await monitor.start();
    await waitFor(() => connected === 1, 2000);
    await waitFor(() => states.includes("stable"), 2000);
    await monitor.stop();

    expect(attempts).toBe(4);
    expect(states.some((phase) => phase === "failed")).toBe(false);
  });

  it("resumes a persisted transient park on the next start and says so", async () => {
    // The file mai and one tenant were left holding: failureKind unknown,
    // stage connect, three failures, failedAt set. Every boot read it, logged
    // "persisted circuit remains open" and never tried again.
    const account = makeAccount();
    let attempts = 0;
    const sleeps: number[] = [];
    const states: string[] = [];
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    let saved: PersistedImapFailureState | null = {
      version: 1 as const,
      fingerprint: "same",
      failureKind: "unknown" as const,
      failureStage: "connect" as const,
      failureCount: 3,
      maxFailures: 3,
      retryPhase: null,
      nextRetryAt: null,
      failedAt: 900,
      episodeStartedAt: 500,
    };
    const monitor = new ImapMonitor(
      account,
      async () => {},
      { onState: (state) => states.push(`${state.phase}:${state.failureCount}:${state.restored === true}`) },
      () => {
        attempts += 1;
        return new FakeImapClient();
      },
      {},
      {
        fingerprint: "same",
        getFailureState: async () => saved,
        clearFailureState: async () => {
          saved = null;
        },
      },
      {
        now: () => 1_000,
        random: () => 0.5,
        sleep: async (ms) => {
          sleeps.push(ms);
        },
        retryPolicy: { ...fastRetryPolicy, resumeWithinMs: 60_000 },
      },
    );

    await monitor.start();
    await waitFor(() => attempts === 1, 500);
    await monitor.stop();

    expect(sleeps[0]).toBe(30_000);
    expect(states[0]).toBe("cooldown:3:true");
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("resuming after a persisted transient failure"));
    expect(warn).not.toHaveBeenCalledWith(expect.stringContaining("persisted circuit remains open"));
    warn.mockRestore();
  });

  it("clears the resumed park's file once the connection has been stable", async () => {
    const account = makeAccount({
      mode: "imap",
      imap: { ...imapOf(makeAccount()), useIdle: true },
    });
    let releaseWatch: (() => void) | undefined;
    let cleared = 0;
    const phases: string[] = [];
    const monitor = new ImapMonitor(
      account,
      async () => {},
      { onState: (state) => phases.push(state.phase) },
      () => {
        const fake = new FakeImapClient();
        fake.idle = async () => {
          await new Promise<void>((resolve) => {
            releaseWatch = resolve;
          });
        };
        return fake;
      },
      {},
      {
        fingerprint: "same",
        getFailureState: async () => ({
          version: 1,
          fingerprint: "same",
          failureKind: "unknown",
          failureStage: "connect",
          failureCount: 3,
          maxFailures: 3,
          retryPhase: null,
          nextRetryAt: null,
          failedAt: 900,
          episodeStartedAt: 500,
        }),
        clearFailureState: async () => {
          cleared += 1;
        },
      },
      { random: () => 0, retryPolicy: { ...fastRetryPolicy, stableAfterMs: 5, resumeWithinMs: 0 } },
    );

    await monitor.start();
    await waitFor(() => phases.includes("stable"), 1000);
    expect(cleared).toBe(1);
    releaseWatch?.();
    await monitor.stop();
  });

  it("keeps a persisted authentication park parked", async () => {
    const account = makeAccount();
    let attempts = 0;
    const states: string[] = [];
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const monitor = new ImapMonitor(
      account,
      async () => {},
      { onState: (state) => states.push(`${state.phase}:${state.failureKind}`) },
      () => {
        attempts += 1;
        return new FakeImapClient();
      },
      {},
      {
        fingerprint: "same",
        getFailureState: async () => ({
          version: 1,
          fingerprint: "same",
          failureKind: "authentication",
          failureStage: "connect",
          failureCount: 1,
          maxFailures: 1,
          retryPhase: null,
          nextRetryAt: null,
          failedAt: 900,
        }),
      },
      { now: () => 1_000, retryPolicy: fastRetryPolicy },
    );

    await monitor.start();
    await monitor.waitForCompletion();

    expect(attempts).toBe(0);
    expect(states).toEqual(["failed:authentication"]);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("persisted circuit remains open"));
    warn.mockRestore();
  });

  it("honors a persisted cooldown and keeps a persisted configuration circuit parked", async () => {
    const account = makeAccount();
    let attempts = 0;
    const sleeps: number[] = [];
    const phases: string[] = [];
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    let state: PersistedImapFailureState = {
      version: 1 as const,
      fingerprint: "same",
      failureKind: "transient" as const,
      failureStage: "connect" as const,
      failureCount: 2,
      maxFailures: 10,
      retryPhase: "cooldown" as const,
      nextRetryAt: 1_500,
      failedAt: null,
    };
    const monitor = new ImapMonitor(
      account,
      async () => {},
      { onState: (next) => phases.push(next.phase) },
      () => {
        attempts += 1;
        return new FakeImapClient();
      },
      {},
      {
        fingerprint: "same",
        getFailureState: async () => state,
        setFailureState: async (_id, next) => {
          state = next as typeof state;
        },
      },
      {
        now: () => 1_000,
        sleep: async (ms) => {
          sleeps.push(ms);
        },
        retryPolicy: fastRetryPolicy,
      },
    );

    await monitor.start();
    await waitFor(() => attempts === 1, 500);
    await monitor.stop();
    expect(sleeps[0]).toBe(500);
    expect(phases[0]).toBe("cooldown");
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("phase=cooldown"));

    attempts = 0;
    // A configuration park stays parked: only the operator can lift it.
    state = { ...state, failureKind: "configuration", retryPhase: null, nextRetryAt: null, failedAt: 900 };
    const parked = new ImapMonitor(
      account,
      async () => {},
      {},
      () => {
        attempts += 1;
        return new FakeImapClient();
      },
      {},
      { fingerprint: "same", getFailureState: async () => state },
      { now: () => 1_000, retryPolicy: fastRetryPolicy },
    );
    await parked.start();
    await parked.waitForCompletion();
    expect(attempts).toBe(0);
    warn.mockRestore();
  });

  it("logs one safe structured cooldown transition without provider text", async () => {
    const canary = "password=do-not-log\nINJECTED";
    const codeCanary = "PRIVATE_SECRET_123";
    const serverCodeCanary = "SERVER_PRIVATE_SECRET_456";
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    let stateCount = 0;
    const policy = {
      ...fastRetryPolicy,
      transientDelaysMs: [30 * 60_000],
      cooldownThresholdMs: 30 * 60_000,
    } as const;
    const monitor = new ImapMonitor(
      makeAccount(),
      async () => {},
      {
        onState: () => {
          stateCount += 1;
        },
      },
      () => {
        const fake = new FakeImapClient();
        fake.connect = async () => {
          throw Object.assign(new Error(`Failed to establish connection: ${canary}`), {
            code: codeCanary,
            serverResponseCode: serverCodeCanary,
          });
        };
        return fake;
      },
      {},
      null,
      {
        retryPolicy: policy,
        now: () => 1_000,
        sleep: async (_ms, signal) => {
          await new Promise<void>((resolve) => {
            if (signal?.aborted) resolve();
            else signal?.addEventListener("abort", () => resolve(), { once: true });
          });
        },
      },
    );

    await monitor.start();
    await waitFor(() => stateCount === 1, 500);
    await monitor.stop();

    const transitionLogs = warn.mock.calls
      .map(([line]) => String(line))
      .filter((line) => line.includes("connection transition"));
    expect(transitionLogs).toHaveLength(1);
    expect(transitionLogs[0]).toContain("phase=cooldown");
    expect(transitionLogs[0]).toContain("failures=1");
    expect(transitionLogs[0]).toContain("budget=2");
    expect(transitionLogs[0]).toContain("delayMs=1800000");
    expect(transitionLogs[0]).toContain("nextRetryAt=1970-01-01T00:30:01.000Z");
    expect(transitionLogs[0]).toContain("code=OTHER");
    expect(transitionLogs[0]).toContain("serverCode=OTHER");
    expect(transitionLogs[0]).not.toContain(canary);
    expect(transitionLogs[0]).not.toContain("do-not-log");
    expect(transitionLogs[0]).not.toContain(codeCanary);
    expect(transitionLogs[0]).not.toContain(serverCodeCanary);
    warn.mockRestore();
  });

  it("stops during a retry delay without making another connection", async () => {
    let attempts = 0;
    let delayStarted = false;
    const monitor = new ImapMonitor(
      makeAccount(),
      async () => {},
      {},
      () => {
        attempts += 1;
        const fake = new FakeImapClient();
        fake.connect = async () => {
          throw Object.assign(new Error("timeout"), { code: "CONNECT_TIMEOUT" });
        };
        return fake;
      },
      {},
      null,
      {
        retryPolicy: fastRetryPolicy,
        sleep: async (_ms, signal) => {
          delayStarted = true;
          await new Promise<void>((resolve) => {
            if (signal?.aborted) resolve();
            else signal?.addEventListener("abort", () => resolve(), { once: true });
          });
        },
      },
    );

    await monitor.start();
    await waitFor(() => delayStarted, 500);
    await monitor.stop();
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(attempts).toBe(1);
  });

  it("clears durable failure state only after a stable connection", async () => {
    let attempts = 0;
    let cleared = 0;
    let releaseWatch: (() => void) | undefined;
    let state: { phase: string; failureCount: number } | null = null;
    const clients: FakeImapClient[] = [];
    const monitor = new ImapMonitor(
      makeAccount({
        mode: "imap",
        imap: { ...imapOf(makeAccount()), useIdle: true },
      }),
      async () => {},
      {
        onState: (next) => {
          state = { phase: next.phase, failureCount: next.failureCount };
        },
      },
      () => {
        attempts += 1;
        const fake = new FakeImapClient();
        if (attempts === 1) {
          fake.connect = async () => {
            throw Object.assign(new Error("timeout"), { code: "CONNECT_TIMEOUT" });
          };
        } else {
          fake.idle = async () => {
            await new Promise<void>((resolve) => {
              releaseWatch = resolve;
            });
          };
        }
        clients.push(fake);
        return fake;
      },
      {},
      {
        fingerprint: "same",
        clearFailureState: async () => {
          cleared += 1;
        },
      },
      {
        retryPolicy: { ...fastRetryPolicy, stableAfterMs: 5 },
      },
    );

    await monitor.start();
    await waitFor(() => state?.phase === "stable", 1000);
    expect(cleared).toBe(1);
    expect(state).toEqual({ phase: "stable", failureCount: 0 });
    releaseWatch?.();
    await monitor.stop();
  });

  it("clears persisted state when the connection fingerprint changes", async () => {
    let cleared = 0;
    let attempts = 0;
    const saved = {
      version: 1 as const,
      fingerprint: "old",
      failureKind: "authentication" as const,
      failureStage: "connect" as const,
      failureCount: 1,
      maxFailures: 1,
      retryPhase: null,
      nextRetryAt: null,
      failedAt: 900,
    };
    const monitor = new ImapMonitor(
      makeAccount(),
      async () => {},
      {},
      () => {
        attempts += 1;
        return new FakeImapClient();
      },
      {},
      {
        fingerprint: "new",
        getFailureState: async () => saved,
        clearFailureState: async () => {
          cleared += 1;
        },
      },
      { retryPolicy: fastRetryPolicy },
    );

    await monitor.start();
    await waitFor(() => attempts === 1, 500);
    await monitor.stop();
    expect(cleared).toBe(1);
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
      imap: { ...imapOf(account), processExisting: true, useIdle: false, pollIntervalMs: 10 },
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
      imap: { ...imapOf(account), processExisting: true, useIdle: false, pollIntervalMs: 10 },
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
    const handler = vi.fn(async (msg) => {
      delivered.push(msg.uid);
    });
    const acct = { ...account };
    acct.inbound = {
      mode: "imap",
      imap: { ...imapOf(account), processExisting: true, useIdle: false, pollIntervalMs: 10 },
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
      imap: { ...imapOf(account), processExisting: true, useIdle: false, pollIntervalMs: 10 },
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
      imap: { ...imapOf(account), processExisting: true, useIdle: false, pollIntervalMs: 10 },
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
    const handler = vi.fn(async (msg) => {
      delivered.push(msg.uid);
    });
    const acct = { ...account };
    acct.inbound = {
      mode: "imap",
      imap: { ...imapOf(account), processExisting: false, useIdle: false, pollIntervalMs: 10 },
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
      imap: { ...imapOf(account), processExisting: false, useIdle: false, pollIntervalMs: 10 },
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
        imap: { ...imapOf(account), useIdle: true, processExisting: false },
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
      {},
      null,
      { retryPolicy: fastRetryPolicy },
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

    const monitor = new ImapMonitor(acct, async () => {}, {}, factory, {}, null, {
      retryPolicy: fastRetryPolicy,
    });
    await monitor.start();
    await waitFor(() => clients.length >= 1 && clients[0].idleResolver !== null, 1000);

    clients[0].emit("close");

    await waitFor(() => clients.length >= 2, 5000);
    await monitor.stop();
    expect(clients.length).toBeGreaterThanOrEqual(2);
  });
});

describe("ImapMonitor (idle path — watch cycles, #673)", () => {
  function makeIdleAccount(imap: Record<string, unknown> = {}): ResolvedEmailAccount {
    const account = makeAccount();
    return {
      ...account,
      inbound: {
        mode: "imap",
        imap: { ...imapOf(account), useIdle: true, processExisting: false, ...imap },
      },
    } as ResolvedEmailAccount;
  }

  it("re-enters IDLE when it ends without the connection failing", async () => {
    // The keep-alive breaks IDLE on purpose, and so does any command run on
    // the connection. Before #673 either one ended watch() and tore down a
    // healthy connection.
    const clients: FakeImapClient[] = [];
    const factory: ImapClientFactory = () => {
      const c = new FakeImapClient();
      clients.push(c);
      return c;
    };
    const monitor = new ImapMonitor(makeIdleAccount(), async () => {}, {}, factory, {}, null, {
      retryPolicy: fastRetryPolicy,
    });
    await monitor.start();
    await waitFor(() => clients.length === 1 && clients[0].idleResolver !== null, 1000);

    // End IDLE the way a broken-and-restarted IDLE does: resolve, no close.
    clients[0].idleResolver?.();
    clients[0].idleResolver = null;

    // Same client, back in IDLE — no reconnect, no failure.
    await waitFor(() => clients[0].idleResolver !== null, 2000);
    await monitor.stop();
    expect(clients.length).toBe(1);
  });

  it("waits a jittered grace before the first reconnect after a session ends", async () => {
    // mai, 2026-09-11: Gmail ended a watched session and refused the immediate
    // reconnect at once, three times, which is what started the episode that
    // parked the account. A few seconds is enough and costs nothing -- mail
    // that lands in the gap is drained by the connect that follows.
    const clients: FakeImapClient[] = [];
    const sleeps: number[] = [];
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    const factory: ImapClientFactory = () => {
      const c = new FakeImapClient();
      clients.push(c);
      return c;
    };
    const monitor = new ImapMonitor(makeIdleAccount(), async () => {}, {}, factory, {}, null, {
      retryPolicy: {
        ...fastRetryPolicy,
        watchCycleFloorMs: 20,
        watchCycleGraceMs: 5_000,
        watchCycleGraceJitterMs: 5_000,
      },
      random: () => 0.5,
      sleep: async (ms) => {
        sleeps.push(ms);
      },
    });
    await monitor.start();
    await waitFor(() => clients.length === 1 && clients[0].idleResolver !== null, 1000);
    await new Promise((resolve) => setTimeout(resolve, 40));
    clients[0].emit("close");

    await waitFor(() => clients.length === 2, 1000);
    await monitor.stop();
    expect(sleeps).toContain(7_500);
    expect(info).toHaveBeenCalledWith(expect.stringContaining("reconnecting after graceMs=7500"));
    info.mockRestore();
  });

  it("reconnects after a watch cycle without growing the backoff", async () => {
    const clients: FakeImapClient[] = [];
    const states: string[] = [];
    const factory: ImapClientFactory = () => {
      const c = new FakeImapClient();
      clients.push(c);
      return c;
    };
    const monitor = new ImapMonitor(
      makeIdleAccount(),
      async () => {},
      { onState: (state) => states.push(state.phase) },
      factory,
      {},
      null,
      {
        // A five-second ladder, so any escalation would be plain to see.
        retryPolicy: { ...fastRetryPolicy, transientDelaysMs: [5000], watchCycleFloorMs: 20 },
      },
    );
    await monitor.start();
    await waitFor(() => clients.length === 1 && clients[0].idleResolver !== null, 1000);
    // Past the hot-loop floor, then the connection goes away.
    await new Promise((resolve) => setTimeout(resolve, 40));
    clients[0].emit("close");

    // Reconnected on the grace rather than on the five-second ladder: the
    // episode never started, so the backoff never grew.
    await waitFor(() => clients.length === 2, 1000);
    await monitor.stop();
    expect(states).not.toContain("reconnecting");
  });

  it("still escalates when the connection fails inside the hot-loop floor", async () => {
    const clients: FakeImapClient[] = [];
    const states: Array<{ phase: string; failureCount: number }> = [];
    const factory: ImapClientFactory = () => {
      const c = new FakeImapClient();
      clients.push(c);
      return c;
    };
    const monitor = new ImapMonitor(
      makeIdleAccount(),
      async () => {},
      { onState: (state) => states.push({ phase: state.phase, failureCount: state.failureCount }) },
      factory,
      {},
      null,
      { retryPolicy: { ...fastRetryPolicy, watchCycleFloorMs: 60_000 } },
    );
    await monitor.start();
    await waitFor(() => clients.length === 1 && clients[0].idleResolver !== null, 1000);
    clients[0].emit("close");

    await waitFor(() => states.some((s) => s.phase === "reconnecting"), 2000);
    await monitor.stop();
    expect(states[0]).toEqual({ phase: "reconnecting", failureCount: 1 });
  });

  it("caps the IDLE refresh at half the socket timeout", async () => {
    // A refresh at or above the socket timeout would let the client break
    // IDLE on its own schedule, which is the whole defect.
    const seen: Array<{ maxIdleTime?: number; socketTimeout?: number; disableAutoIdle?: boolean }> = [];
    const factory: ImapClientFactory = (opts) => {
      seen.push({
        maxIdleTime: opts.maxIdleTime,
        socketTimeout: opts.socketTimeout,
        disableAutoIdle: opts.disableAutoIdle,
      });
      return new FakeImapClient();
    };
    const monitor = new ImapMonitor(
      makeIdleAccount({ idleRefreshMs: 999_999 }),
      async () => {},
      {},
      factory,
      {},
      null,
      { retryPolicy: fastRetryPolicy, socketTimeoutMs: 1000 },
    );
    await monitor.start();
    await waitFor(() => seen.length === 1, 1000);
    await monitor.stop();
    expect(seen[0]).toEqual({ maxIdleTime: 500, socketTimeout: 1000, disableAutoIdle: true });
  });

  it("says on the diagnostic why a watch close was not a cycle", async () => {
    // Working out which clause a close failed took a source read and a guess
    // on 2026-09-03, because the transition line said only that a transport
    // failure had happened. The reason travels with the diagnostic now, and
    // onto the log line as cycle=no:<reason>.
    const clients: FakeImapClient[] = [];
    const reasons: Array<string | null> = [];
    const factory: ImapClientFactory = () => {
      const c = new FakeImapClient();
      clients.push(c);
      return c;
    };
    const monitor = new ImapMonitor(
      makeIdleAccount(),
      async () => {},
      { onDiagnostic: (diagnostic) => reasons.push(diagnostic.watchCycleReason) },
      factory,
      {},
      null,
      { retryPolicy: { ...fastRetryPolicy, watchCycleFloorMs: 60_000 } },
    );
    await monitor.start();
    await waitFor(() => clients.length === 1 && clients[0].idleResolver !== null, 1000);
    clients[0].emit("close");

    await waitFor(() => reasons.length >= 1, 2000);
    await monitor.stop();
    expect(reasons[0]).toBe("inside-floor");
  });
});

function waitFor(pred: () => boolean | Promise<boolean>, timeoutMs: number): Promise<void> {
  const start = Date.now();
  return new Promise((resolve, reject) => {
    const tick = async () => {
      try {
        if (await pred()) return resolve();
      } catch (err) {
        return reject(err as Error);
      }
      if (Date.now() - start > timeoutMs) return reject(new Error("waitFor timeout"));
      setTimeout(tick, 10);
    };
    tick();
  });
}

describe("ImapMonitor oauth2 sign-in (#723)", () => {
  function oauthAccount(): ResolvedEmailAccount {
    return {
      ...makeAccount(),
      auth: {
        mode: "oauth2",
        provider: "microsoft-365",
        connectionRef: { source: "connection", provider: "player-one", adapter: "microsoft-365", id: "itm_m365" },
      },
      resolvedSecrets: { inboundPass: "", outboundPass: "" },
    };
  }

  it("hands imapflow the user and a freshly fetched access token, and no password", async () => {
    const seen: unknown[] = [];
    let issued = 0;
    const monitor = new ImapMonitor(
      oauthAccount(),
      async () => {},
      {},
      (opts) => {
        seen.push(opts.auth);
        return new FakeImapClient();
      },
      {},
      null,
      {
        retryPolicy: fastRetryPolicy,
        accessToken: async () => ({ accessToken: `tok-${++issued}`, expiresAt: Date.now() + 3_600_000 }), // secret-scan-ok: fixture
      },
    );
    await monitor.start();
    await waitFor(() => seen.length >= 1, 5000);
    await monitor.stop();
    expect(seen[0]).toEqual({ user: "support@example.com", accessToken: "tok-1" });
    expect(seen[0]).not.toHaveProperty("pass");
  });

  it("parks an oauth2 account whose monitor has no token source, as a transient token failure that keeps retrying", async () => {
    // Misconfiguration in the host, not the mailbox: the account is oauth2 but
    // nothing supplies tokens. The classifier calls that a token failure, so
    // the account keeps retrying rather than parking on a provider it never reached.
    let attempts = 0;
    const kinds: string[] = [];
    const monitor = new ImapMonitor(
      oauthAccount(),
      async () => {},
      { onState: (state) => kinds.push(`${state.phase}:${state.failureKind}`) },
      () => {
        attempts += 1;
        return new FakeImapClient();
      },
      {},
      null,
      { retryPolicy: fastRetryPolicy },
    );
    await monitor.start();
    await waitFor(() => kinds.length >= 2, 5000);
    await monitor.stop();
    expect(attempts).toBe(0);
    expect(kinds[0]).toBe("reconnecting:transient");
  });
});
