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
//
// Real sockets, but no wall-clock margins. The monitor's clock is injected,
// so a session's LENGTH is stated rather than slept, and the fake server ends
// a session on command rather than on a timer. What is left waiting on real
// time is only liveness -- did the reconnect happen, did the message arrive --
// with ceilings far above the work. A busy box makes this suite slower, never
// redder. (It flaked once in the release battery on 2026-09-03 under a load
// average of ~4, when it still leaned on compressed timings.)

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
  // The real grace, so a session ending costs these suites what it costs in
  // production. Jitter is off: the clock here is fake and exact.
  watchCycleGraceMs: 5_000,
  watchCycleGraceJitterMs: 0,
  resumeWithinMs: 60_000,
} as const;

function accountFor(server: { host: string; port: number }, imap: { idleRefreshMs: number }): ResolvedEmailAccount {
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

type Clock = { now: () => number; advance: (ms: number) => void };

/**
 * The monitor's own clock. Every judgement it makes about how long a session
 * watched goes through this, so a test can hand it a session length instead
 * of sleeping and hoping. Nothing here waits on the clock -- retries and the
 * stability timer still use real timers -- so advancing it is instant.
 */
function makeClock(): Clock {
  let ms = 1_772_000_000_000;
  return {
    now: () => ms,
    advance: (delta) => {
      ms += delta;
    },
  };
}

/**
 * A hold on the message handler. Dispatching an accepted message is the slow
 * part of a drain in production -- it runs the pipeline and hands the message
 * to an agent -- so this is how a test says "a drain is in flight" without
 * racing anything: the handler simply does not return until it is opened.
 */
type Gate = { entered: number; open: () => void; hold: () => Promise<void> };

function makeGate(held: boolean): Gate {
  let release: () => void = () => {};
  const opened = new Promise<void>((resolve) => {
    release = resolve;
  });
  const gate: Gate = {
    entered: 0,
    open: () => release(),
    hold: async () => {
      gate.entered += 1;
      if (held) await opened;
    },
  };
  return gate;
}

type Harness = {
  server: FakeImapServer;
  monitor: ImapMonitor;
  clock: Clock;
  gate: Gate;
  delivered: number[];
  states: ImapMonitorState[];
};

let live: Harness | null = null;

afterEach(async () => {
  const harness = live;
  live = null;
  if (!harness) return;
  harness.gate.open();
  await harness.monitor.stop();
  await harness.server.close();
});

async function startWatching(opts: {
  idleCloseAfterMs: number;
  idleRefreshMs: number;
  socketTimeoutMs?: number;
  watchCycleFloorMs?: number;
  holdHandler?: boolean;
}): Promise<Harness> {
  const server = new FakeImapServer({
    user: "u",
    pass: "p",
    idleCloseAfterMs: opts.idleCloseAfterMs,
  });
  const address = await server.listen();
  const delivered: number[] = [];
  const states: ImapMonitorState[] = [];
  const clock = makeClock();
  const gate = makeGate(opts.holdHandler === true);
  const monitor = new ImapMonitor(
    accountFor(address, { idleRefreshMs: opts.idleRefreshMs }),
    async (msg) => {
      await gate.hold();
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
      now: clock.now,
      ...(opts.socketTimeoutMs === undefined ? {} : { socketTimeoutMs: opts.socketTimeoutMs }),
    },
  );
  const harness: Harness = { server, monitor, clock, gate, delivered, states };
  live = harness;
  await monitor.start();
  await waitFor(() => server.idleCommands >= 1, "the first IDLE");
  return harness;
}

// The keep-alive suite is the one place that genuinely needs a window to be
// exceeded, so it cannot be driven by the clock alone. It waits for keep-alive
// round trips instead of sleeping: N of them are at least (N-1) refreshes
// apart, which is a LOWER bound on elapsed time, so a busy box only ever
// overshoots the window. The window sits ten refreshes away, not three, so
// nothing short of a multi-second stall can close it early.
const REFRESH_MS = 100;
const WINDOW_MS = 10 * REFRESH_MS;
const REFRESHES_PAST_WINDOW = 15;

describe("ImapMonitor IDLE keep-alive (real imapflow over a socket)", () => {
  it("keeps watching across the client's own socket timeout and ingests mail that arrives after it", async () => {
    // Reproduces mai: the server never closes anything, but the client's
    // socket timer breaks IDLE on a quiet connection. Pre-fix the monitor
    // treated that as a lost connection, dropped the socket and backed off.
    const { server, delivered, states } = await startWatching({
      idleCloseAfterMs: 0,
      idleRefreshMs: REFRESH_MS,
      socketTimeoutMs: WINDOW_MS,
    });

    await waitFor(
      () => server.idleCommands >= REFRESHES_PAST_WINDOW,
      "enough keep-alives to outlast the socket timeout",
    );
    server.append("Subject: after the timeout\r\nMessage-ID: <a@example.com>\r\n\r\nhello");

    await waitFor(() => delivered.length === 1, "the message to be ingested");
    expect(server.connectionsAccepted).toBe(1);
    expect(states.map((s) => s.phase)).not.toContain("reconnecting");
  });

  it("keeps watching when the server reaps connections that go quiet", async () => {
    // The other end of the same cycle: a provider or middlebox drops a
    // connection that has sent nothing for a while. Re-issuing IDLE inside
    // that window is what keeps it alive, and every re-issue resets the
    // server's reaper.
    const { server, delivered, states } = await startWatching({
      idleCloseAfterMs: WINDOW_MS,
      idleRefreshMs: REFRESH_MS,
    });

    await waitFor(() => server.idleCommands >= REFRESHES_PAST_WINDOW, "enough keep-alives to outlast the reap window");
    server.append("Subject: after the reap window\r\nMessage-ID: <b@example.com>\r\n\r\nhello");

    await waitFor(() => delivered.length === 1, "the message to be ingested");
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
    await waitFor(() => delivered.length === 1, "the first message");
    server.append("Subject: two\r\nMessage-ID: <c2@example.com>\r\n\r\nsecond");
    await waitFor(() => delivered.length === 2, "the second message");

    expect(server.connectionsAccepted).toBe(1);
    expect(states.map((s) => s.phase)).not.toContain("reconnecting");
  });
});

describe("ImapMonitor session closes (real imapflow over a socket)", () => {
  it("treats a session the server ends on its own schedule as a cycle, not a failure", async () => {
    // Gmail closes a watched session at about thirty minutes whatever the
    // client is sending, and it closed a second one 91 seconds later on the
    // same account. Neither is a fault and neither is preventable from this
    // side, so both reconnect without touching the retry ladder.
    //
    // The session length is the monitor's clock, not the wall clock, and the
    // server ends the session when this test says so. Nothing about the
    // classification depends on how busy the machine is.
    const { server, clock, delivered, states } = await startWatching({
      idleCloseAfterMs: 0,
      idleRefreshMs: 5_000,
      watchCycleFloorMs: 15_000,
    });

    for (const sessionLengthMs of [30 * 60_000, 91_000, 15_001]) {
      const watched = server.connectionsAccepted;
      clock.advance(sessionLengthMs);
      expect(server.endSelectedSessions()).toBe(1);
      await waitFor(
        () => server.connectionsAccepted === watched + 1,
        `the reconnect after a ${sessionLengthMs}ms session`,
      );
      await waitFor(() => server.idleCommands >= watched + 1, "the new session to be watching");
    }

    server.append("Subject: after several sessions\r\nMessage-ID: <d@example.com>\r\n\r\nhello");
    await waitFor(() => delivered.length === 1, "the message to be ingested");

    expect(server.sessionClosures).toBe(3);
    expect(server.connectionsAccepted).toBe(4);
    expect(states.map((s) => s.phase)).not.toContain("reconnecting");
    expect(states.map((s) => s.phase)).not.toContain("cooldown");
  });

  it("cycles a session the server ends while a message is still being dispatched", async () => {
    // mai, 06:52:24 on 2026-09-03: an 83-minute session was closed by Gmail
    // and logged as a transport failure with a 5s backoff, while a 60-second
    // session a minute later cycled correctly. Uptime was not the
    // discriminator -- a drain happened to be in flight, and "no pending
    // work" demoted a perfectly ordinary session close to a fault.
    //
    // Whether the flag is still set when the close surfaces is a matter of
    // microtask ordering, which is why it hit one session in fifty. Here the
    // handler is held open, so the drain is unambiguously in flight.
    const { server, clock, gate, delivered, states } = await startWatching({
      idleCloseAfterMs: 0,
      idleRefreshMs: 5_000,
      watchCycleFloorMs: 15_000,
      holdHandler: true,
    });

    server.append("Subject: mid-dispatch\r\nMessage-ID: <e@example.com>\r\n\r\nhello");
    await waitFor(() => gate.entered === 1, "the drain to reach the handler");

    clock.advance(83 * 60_000);
    expect(server.endSelectedSessions()).toBe(1);
    await waitFor(() => server.connectionsAccepted === 2, "the reconnect");

    expect(states.map((s) => s.phase)).not.toContain("reconnecting");
    expect(states.map((s) => s.phase)).not.toContain("cooldown");

    // And the message the close interrupted is still delivered, exactly once.
    gate.open();
    await waitFor(() => delivered.length >= 1, "the held message");
    expect(delivered).toEqual([1]);
  });

  it("still escalates when the server ends a session inside the floor", async () => {
    // The safety valve: a server that accepts the login and then drops the
    // connection at once is not cycling, it is broken, and it must still
    // reach the bounded ladder rather than reconnecting for ever. The clock
    // never moves, so the session measures as instantaneous.
    const { server, states } = await startWatching({
      idleCloseAfterMs: 0,
      idleRefreshMs: 5_000,
      watchCycleFloorMs: 15_000,
    });

    expect(server.endSelectedSessions()).toBe(1);

    await waitFor(() => states.some((s) => s.phase === "reconnecting"), "the escalation");
    expect(states[0]).toMatchObject({ phase: "reconnecting", failureCount: 1 });
  });
});

describe("ImapMonitor shutdown (real imapflow over a socket)", () => {
  it("leaves nothing unowned when it is stopped while a handshake is in flight", async () => {
    // The release battery for v0.3.196 went red on this file with every test
    // passing and one unhandled rejection: "Connection not available",
    // code NoConnection, thrown inside imapflow's COMPRESS step.
    //
    // imapflow does not hand its session handshake to anyone. beginSession()
    // fires startSession() and only attaches .then/.catch, and once the
    // connect promise has settled that catch has nowhere to send a failure,
    // so it re-routes it into emit("error"). Closing the client is what makes
    // the handshake fail, and it fails some microtasks LATER -- so a client we
    // have already closed and dropped can still emit, and an "error" with no
    // listener is process-fatal in Node. The monitor used to take its guards
    // off during teardown, which left exactly that window open.
    //
    // Stopping a reconnecting monitor is not a test-only move: the gateway
    // does it on shutdown, and on any save that reconfigures or disables the
    // account. So this is asserted on the process, the way the battery saw it.
    //
    // Nothing here is timed. The server simply never answers the handshake's
    // NAMESPACE fallback, so the client is parked mid-handshake for as long as
    // the test wants, and stop() lands inside that window every time.
    const server = new FakeImapServer({ user: "u", pass: "p", stallOnCommand: "LIST" });
    const address = await server.listen();
    const monitor = new ImapMonitor(
      accountFor(address, { idleRefreshMs: 5_000 }),
      async () => {},
      {},
      undefined,
      {},
      null,
      {
        retryPolicy: PRODUCTION_LIKE_POLICY,
      },
    );

    const unowned: unknown[] = [];
    const record = (err: unknown) => unowned.push(err);
    process.on("unhandledRejection", record);
    try {
      await monitor.start();
      await waitFor(() => server.commandLog.includes("LIST"), "the handshake to reach the stalled command");
      await monitor.stop();
      // Node reports an unowned rejection a turn after it is made, so wait for
      // one rather than sleeping a guessed margin: it returns the moment a
      // rejection lands, and only a clean run pays the whole ceiling. A busy
      // box therefore makes this slower, never falsely green.
      await waitForRejection(unowned);
    } finally {
      process.off("unhandledRejection", record);
      await monitor.stop();
      await server.close();
    }

    expect(unowned).toEqual([]);
    // And the stop was a real stop, not a monitor that kept reconnecting.
    expect(server.connectionsAccepted).toBe(1);
  });
});

/** Resolve as soon as an unowned rejection is recorded, or after the ceiling. */
function waitForRejection(seen: unknown[], ceilingMs = 2_000): Promise<void> {
  const start = Date.now();
  return new Promise((resolve) => {
    const tick = () => {
      if (seen.length > 0 || Date.now() - start > ceilingMs) return resolve();
      setTimeout(tick, 10);
    };
    tick();
  });
}

/**
 * Wait for something the run makes true. Every ceiling here is a liveness
 * bound rather than a timing assertion -- a slow box takes longer and still
 * passes -- so they are deliberately far larger than the work needs.
 */
function waitFor(pred: () => boolean, what: string, timeoutMs = 20_000): Promise<void> {
  const start = Date.now();
  return new Promise((resolve, reject) => {
    const tick = () => {
      if (pred()) return resolve();
      if (Date.now() - start > timeoutMs) {
        return reject(new Error(`timed out after ${Date.now() - start}ms waiting for ${what}`));
      }
      setTimeout(tick, 10);
    };
    tick();
  });
}
