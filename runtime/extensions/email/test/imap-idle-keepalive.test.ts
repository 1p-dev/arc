// #673: the IMAP watcher on a quiet mailbox cycled every five minutes.
//
// Both suites here run the REAL imapflow client against a socket, because
// the defect lived in the handover between imapflow's IDLE handling and the
// monitor's watch loop, and a stubbed client cannot see it. On mai the
// trigger was imapflow's own five-minute socket timer: with nothing crossing
// a quiet connection it breaks IDLE to send a NOOP, which resolves the
// `idle()` promise the watch loop was awaiting. The monitor read that as a
// dropped connection, tore down a perfectly healthy socket and backed off,
// so the account reported "reconnecting" almost permanently and mail waited
// for the next retry. A provider or a middlebox reaping the quiet connection
// produces the same cycle from the other end, so both are covered.

import { afterEach, describe, expect, it } from "vitest";
import { ImapMonitor, type ImapMonitorState } from "../src/inbound/imap-monitor.js";
import type { ResolvedEmailAccount } from "../src/types.js";
import { FakeImapServer } from "./fake-imap-server.js";

// The production ladder, so a mistaken "reconnect" costs the five seconds it
// costs in production rather than a test-only millisecond.
const PRODUCTION_LIKE_POLICY = {
  transientDelaysMs: [5_000, 30_000],
  unknownDelaysMs: [60_000],
  cooldownThresholdMs: 30 * 60_000,
  jitterRatio: 0,
  stableAfterMs: 5 * 60_000,
  watchCycleFloorMs: 60_000,
} as const;

function accountFor(
  server: { host: string; port: number },
  imap: { idleRefreshMs: number },
): ResolvedEmailAccount {
  return {
    accountId: "watched",
    address: "watched@example.com",
    displayName: "",
    inbound: {
      mode: "imap",
      imap: {
        host: server.host,
        port: server.port,
        secure: false,
        user: "u",
        pass: "p",
        pollIntervalMs: 20_000,
        useIdle: true,
        idleRefreshMs: imap.idleRefreshMs,
        folder: "INBOX",
        processExisting: false,
      },
    },
    outbound: {
      smtp: { host: "smtp.example.com", port: 465, secure: true, user: "u", pass: "p" },
      replyToMode: "thread",
      from: "Watched <watched@example.com>",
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
    resolvedSecrets: { inboundPass: "p", outboundPass: "p" },
  };
}

type Harness = {
  server: FakeImapServer;
  monitor: ImapMonitor;
  delivered: number[];
  states: ImapMonitorState[];
};

let live: Harness | null = null;

afterEach(async () => {
  const harness = live;
  live = null;
  if (!harness) return;
  await harness.monitor.stop();
  await harness.server.close();
});

async function startWatching(opts: {
  idleCloseAfterMs: number;
  idleRefreshMs: number;
  socketTimeoutMs?: number;
  closeAfterSelectedMs?: number;
  watchCycleFloorMs?: number;
}): Promise<Harness> {
  const server = new FakeImapServer({
    user: "u",
    pass: "p",
    idleCloseAfterMs: opts.idleCloseAfterMs,
    ...(opts.closeAfterSelectedMs === undefined
      ? {}
      : { closeAfterSelectedMs: opts.closeAfterSelectedMs }),
  });
  const address = await server.listen();
  const delivered: number[] = [];
  const states: ImapMonitorState[] = [];
  const monitor = new ImapMonitor(
    accountFor(address, { idleRefreshMs: opts.idleRefreshMs }),
    async (msg) => {
      delivered.push(msg.uid);
    },
    { onState: (state) => states.push({ ...state }) },
    undefined,
    {},
    null,
    {
      retryPolicy:
        opts.watchCycleFloorMs === undefined
          ? PRODUCTION_LIKE_POLICY
          : { ...PRODUCTION_LIKE_POLICY, watchCycleFloorMs: opts.watchCycleFloorMs },
      ...(opts.socketTimeoutMs === undefined ? {} : { socketTimeoutMs: opts.socketTimeoutMs }),
    },
  );
  const harness: Harness = { server, monitor, delivered, states };
  live = harness;
  await monitor.start();
  await waitFor(() => server.commandLog.includes("IDLE"), 5_000);
  return harness;
}

describe("ImapMonitor IDLE keep-alive (real imapflow over a socket)", () => {
  it("keeps watching across the client's own socket timeout and ingests mail that arrives after it", async () => {
    // Reproduces mai: the server never closes anything, but the client's
    // socket timer breaks IDLE on a quiet connection. Pre-fix the monitor
    // treated that as a lost connection, dropped the socket and backed off.
    const { server, delivered, states } = await startWatching({
      idleCloseAfterMs: 0,
      idleRefreshMs: 200,
      socketTimeoutMs: 700,
    });

    // Sit quiet for longer than the socket timeout, then deliver.
    await sleep(1_600);
    server.append("Subject: after the timeout\r\nMessage-ID: <a@example.com>\r\n\r\nhello");

    await waitFor(() => delivered.length === 1, 3_000);
    expect(server.connectionsAccepted).toBe(1);
    expect(states.map((s) => s.phase)).not.toContain("reconnecting");
  });

  it("keeps watching when the server reaps connections that go quiet", async () => {
    // The other end of the same cycle: a provider or middlebox drops a
    // connection that has sent nothing for a while. Re-issuing IDLE inside
    // that window is what keeps it alive.
    const { server, delivered, states } = await startWatching({
      idleCloseAfterMs: 700,
      idleRefreshMs: 200,
    });

    await sleep(1_600);
    server.append("Subject: after the reap window\r\nMessage-ID: <b@example.com>\r\n\r\nhello");

    await waitFor(() => delivered.length === 1, 3_000);
    expect(server.idleClosures).toBe(0);
    expect(server.connectionsAccepted).toBe(1);
    expect(states.map((s) => s.phase)).not.toContain("reconnecting");
  });

  it("delivers mail that arrives during IDLE without cycling the connection", async () => {
    // A drain breaks IDLE the same way the keep-alive does. Before the fix
    // every arriving message therefore cost a full reconnect with backoff.
    const { server, delivered, states } = await startWatching({
      idleCloseAfterMs: 0,
      idleRefreshMs: 5_000,
    });

    server.append("Subject: one\r\nMessage-ID: <c1@example.com>\r\n\r\nfirst");
    await waitFor(() => delivered.length === 1, 3_000);
    server.append("Subject: two\r\nMessage-ID: <c2@example.com>\r\n\r\nsecond");
    await waitFor(() => delivered.length === 2, 3_000);

    expect(server.connectionsAccepted).toBe(1);
    expect(states.map((s) => s.phase)).not.toContain("reconnecting");
  });
});

describe("ImapMonitor session closes (real imapflow over a socket)", () => {
  it("treats a session the server ends on its own schedule as a cycle, not a failure", async () => {
    // Gmail closes a watched session at about thirty minutes whatever the
    // client is sending, and it closed a second one 91 seconds later on the
    // same account. Neither is a fault, and neither is preventable from this
    // side, so both have to reconnect without touching the retry ladder.
    // Time-compressed: the server ends the session at four times the floor.
    const { server, delivered, states } = await startWatching({
      idleCloseAfterMs: 0,
      idleRefreshMs: 5_000,
      closeAfterSelectedMs: 400,
      watchCycleFloorMs: 100,
    });

    await waitFor(() => server.sessionClosures >= 3, 4_000);
    server.append("Subject: after several sessions\r\nMessage-ID: <d@example.com>\r\n\r\nhello");

    await waitFor(() => delivered.length === 1, 3_000);
    expect(states.map((s) => s.phase)).not.toContain("reconnecting");
    expect(states.map((s) => s.phase)).not.toContain("cooldown");
  });

  it("still escalates when the server closes faster than the floor", async () => {
    // The safety valve: a server that accepts the login and then drops the
    // connection at once is not cycling, it is broken, and it must still
    // reach the bounded ladder rather than reconnecting forever.
    const { states } = await startWatching({
      idleCloseAfterMs: 0,
      idleRefreshMs: 5_000,
      closeAfterSelectedMs: 60,
      watchCycleFloorMs: 5_000,
    });

    await waitFor(() => states.some((s) => s.phase === "reconnecting"), 4_000);
    expect(states[0]?.failureCount).toBe(1);
  });
});

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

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
