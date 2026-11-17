import { describe, expect, it, vi } from "vitest";
import { HARNESS_QUIET_MS } from "../acp/harness-heartbeat.js";
import { noticeSessionEnd, type SessionEndFacts, type SessionEndNotice } from "../agents/session-end-notice.js";
import type { SessionAcpMeta, SessionEntry } from "../config/sessions/types.js";
import {
  HARNESS_HEARTBEAT_JOB,
  harnessHeartbeatJob,
  runHarnessHeartbeat,
  type HarnessBeatSession,
  type HarnessHeartbeatDeps,
} from "./harness-heartbeat.js";

/**
 * The coding harness heartbeat, case by case: what it finds, what it sends,
 * who it tells, and above all what it leaves alone. The world is stood in
 * for; the rules are what is pinned.
 */

const LEAD = "agent:main:subagent:lead";
const HARNESS = "agent:claude:acp:h1";
const OTHER = "agent:codex:acp:h2";
const NOW = Date.UTC(2026, 10, 17, 12, 15);
const PROCESS_STARTED = Date.UTC(2026, 10, 17, 10, 0);
const TURN_BEGAN = Date.UTC(2026, 10, 17, 11, 0);
const HOUR = 3_600_000;

function session(
  sessionKey: string,
  acp: Partial<SessionAcpMeta>,
  row: Partial<SessionEntry> = {},
): HarnessBeatSession {
  const meta: SessionAcpMeta = {
    backend: "acpx",
    agent: "claude",
    runtimeSessionName: "r",
    mode: "persistent",
    state: "idle",
    lastActivityAt: TURN_BEGAN,
    ...acp,
  };
  const entry = {
    sessionId: `id-${sessionKey}`,
    updatedAt: 1,
    label: "coder",
    parentSessionKey: LEAD,
    startedAt: TURN_BEGAN,
    acp: meta,
    ...row,
  } as SessionEntry;
  return { sessionKey, row: entry, acp: meta };
}

type World = {
  sessions: HarnessBeatSession[];
  live: Set<string>;
  queued: Set<string>;
  signals: Map<string, number>;
  receipts: Set<string>;
  settled: Set<string>;
  delivered: Array<{ sessionKey: string; idempotencyKey: string; text: string; data?: Record<string, unknown> }>;
  told: SessionEndNotice[];
};

function world(sessions: HarnessBeatSession[]): World & { deps: HarnessHeartbeatDeps } {
  const state: World = {
    sessions,
    live: new Set(),
    queued: new Set(),
    signals: new Map(),
    receipts: new Set(),
    settled: new Set(),
    delivered: [],
    told: [],
  };
  const rows: Record<string, SessionEntry> = {
    [LEAD]: { sessionId: "lead", updatedAt: 1 } as SessionEntry,
    ...Object.fromEntries(sessions.map((s) => [s.sessionKey, s.row])),
  };
  const claimed = new Set<string>();
  const deps: HarnessHeartbeatDeps = {
    now: () => NOW,
    processStartedAt: PROCESS_STARTED,
    list: async () => state.sessions,
    hasLiveTurn: (key) => state.live.has(key),
    hasQueuedInput: (key) => state.queued.has(key),
    signalAt: ({ sessionKey }) => state.signals.get(sessionKey),
    errorSettled: (key, since) => state.settled.has(`${key}:${since}`),
    // The queue's receipt: a key delivered once is a duplicate after.
    resume: async (sessionKey, resume) => {
      if (state.receipts.has(resume.idempotencyKey)) {
        return "duplicate";
      }
      state.receipts.add(resume.idempotencyKey);
      state.delivered.push({
        sessionKey,
        idempotencyKey: resume.idempotencyKey,
        text: resume.input.text,
        data: resume.input.data,
      });
      return "queued";
    },
    // The end notice's own decision, with the stand-in rows and a queue that remembers keys.
    tell: async (facts: SessionEndFacts) => {
      state.settled.add(`${facts.sessionKey}:${facts.at}`);
      await noticeSessionEnd(facts, {
        readRow: (key) => rows[key],
        toldElsewhere: () => false,
        pendingWork: async () => [],
        claimOnce: (key) => !claimed.has(key) && !!claimed.add(key),
        releaseClaim: (key) => void claimed.delete(key),
        write: async (notice) => void state.told.push(notice),
        wake: async (notice) => void state.told.push(notice),
      });
    },
  };
  return Object.assign(state, { deps });
}

/** Let the beat's fire-and-forget tells land. */
const settle = () => new Promise<void>((resolve) => setImmediate(resolve));

describe("a running harness with nothing running for it", () => {
  it("is resumed once with the brief, and its manager is told", async () => {
    const w = world([session(HARNESS, { state: "running" })]);

    const summary = await runHarnessHeartbeat(w.deps);
    await settle();

    expect(summary).toEqual({ checked: 1, resumed: 1, errorsTold: 0, failed: 0 });
    expect(w.delivered).toHaveLength(1);
    expect(w.delivered[0]).toMatchObject({
      sessionKey: HARNESS,
      idempotencyKey: `harness-heartbeat:orphan:${HARNESS}:${TURN_BEGAN}`,
      data: { resumedBy: "orphan" },
    });
    expect(w.delivered[0]?.text).toContain("was cut off by a restart or a crash, and nothing resumed it");
    expect(w.told).toHaveLength(1);
    expect(w.told[0]).toMatchObject({ leadKey: LEAD, wake: false, data: { outcome: "resumed", resumed: "orphan" } });
  });

  it("is never resumed twice for one orphaning: not on the next beat, nor after a restart that forgot everything but the queue", async () => {
    const w = world([session(HARNESS, { state: "running" })]);

    await runHarnessHeartbeat(w.deps);
    await runHarnessHeartbeat(w.deps);
    // A restart: a new process, the same session-input queue and the same row.
    const afterRestart = { ...w.deps, processStartedAt: NOW - 1_000 };
    await runHarnessHeartbeat(afterRestart);
    await settle();

    expect(w.delivered).toHaveLength(1);
    expect(w.told).toHaveLength(1);
  });

  it("is resumed again when it is orphaned again later: that is another orphaning", async () => {
    const w = world([session(HARNESS, { state: "running" })]);
    await runHarnessHeartbeat(w.deps);

    w.sessions = [session(HARNESS, { state: "running", lastActivityAt: NOW - 2 * HOUR })];
    await runHarnessHeartbeat(w.deps);
    await settle();

    expect(w.delivered.map((d) => d.idempotencyKey)).toEqual([
      `harness-heartbeat:orphan:${HARNESS}:${TURN_BEGAN}`,
      `harness-heartbeat:orphan:${HARNESS}:${NOW - 2 * HOUR}`,
    ]);
  });

  it("tells nobody and sends nothing when the queue says an earlier send was dropped", async () => {
    const w = world([session(HARNESS, { state: "running" })]);
    w.deps.resume = async () => "dropped";

    await runHarnessHeartbeat(w.deps);
    await settle();

    expect(w.told).toEqual([]);
  });
});

describe("a harness that is quiet but has a live turn", () => {
  it("is never resumed or told, however long it has been quiet", async () => {
    const w = world([session(HARNESS, { state: "running", lastActivityAt: NOW - 48 * HOUR })]);
    w.live.add(HARNESS);

    const summary = await runHarnessHeartbeat(w.deps);
    await settle();

    expect(summary).toEqual({ checked: 1, resumed: 0, errorsTold: 0, failed: 0 });
    expect(w.delivered).toEqual([]);
    expect(w.told).toEqual([]);
  });

  it("is never touched in any state, nor at the reset it waited for", async () => {
    const w = world([
      session(HARNESS, {
        state: "error",
        waiting: { until: NOW - 1_000, since: NOW - HOUR, reason: "all-accounts-resting" },
      }),
      session(OTHER, { state: "error" }),
    ]);
    w.live.add(HARNESS).add(OTHER);

    await runHarnessHeartbeat(w.deps);
    await settle();

    expect(w.delivered).toEqual([]);
    expect(w.told).toEqual([]);
  });
});

describe("the harness's own signs of life", () => {
  it.each([
    ["its journal", HARNESS_QUIET_MS - 1_000],
    ["its report to its manager", 60_000],
    ["its last request through the endpoint", 5_000],
  ])("keep it from being read as an orphan: %s", async (_sign, ago) => {
    const w = world([session(HARNESS, { state: "running" })]);
    w.signals.set(HARNESS, NOW - ago);

    await runHarnessHeartbeat(w.deps);
    await settle();

    expect(w.delivered).toEqual([]);
  });

  it("are the only thing between a quiet harness and its resume: once they go quiet it is resumed", async () => {
    const w = world([session(HARNESS, { state: "running" })]);
    w.signals.set(HARNESS, NOW - HARNESS_QUIET_MS - 1);

    await runHarnessHeartbeat(w.deps);

    expect(w.delivered).toHaveLength(1);
  });

  it("are left to the session itself: input already queued for it starts a turn of its own", async () => {
    const w = world([session(HARNESS, { state: "running" })]);
    w.queued.add(HARNESS);

    await runHarnessHeartbeat(w.deps);

    expect(w.delivered).toEqual([]);
  });
});

describe("a harness waiting for an account to reset", () => {
  const waiting = (until: number, since = until - 5 * HOUR): Partial<SessionAcpMeta> => ({
    state: "error",
    lastActivityAt: since,
    waiting: { until, since, reason: "all-accounts-resting" },
  });

  it("is left until the reset", async () => {
    const w = world([session(HARNESS, waiting(NOW + 60_000))]);

    await runHarnessHeartbeat(w.deps);
    await settle();

    expect(w.delivered).toEqual([]);
    expect(w.told).toEqual([]);
  });

  it("is sent its continue turn at the reset, with the brief, and its manager is told", async () => {
    const until = NOW - 60_000;
    const w = world([session(HARNESS, waiting(until))]);

    const summary = await runHarnessHeartbeat(w.deps);
    await settle();

    expect(summary.resumed).toBe(1);
    expect(w.delivered[0]).toMatchObject({
      sessionKey: HARNESS,
      idempotencyKey: `harness-heartbeat:reset:${HARNESS}:${until}:${until - 5 * HOUR}`,
      data: { resumedBy: "reset" },
    });
    expect(w.delivered[0]?.text).toContain("because every account you may use had reached its limit");
    expect(w.delivered[0]?.text).toContain("The limit has now reset.");
    expect(w.told).toHaveLength(1);
    expect(w.told[0]?.text).toContain("waited for an account limit to reset until");
    expect(w.told[0]?.text).toContain("Player One sent it a continue turn");
  });

  it("is sent on each time it waits, with no cap: every wait ends in a reset of its own", async () => {
    const w = world([]);
    for (let wait = 1; wait <= 5; wait += 1) {
      w.sessions = [session(HARNESS, waiting(NOW - wait * 60_000, NOW - wait * HOUR))];
      await runHarnessHeartbeat(w.deps);
    }
    await settle();

    expect(w.delivered).toHaveLength(5);
    expect(new Set(w.delivered.map((d) => d.idempotencyKey)).size).toBe(5);
  });

  it("is sent on once for one wait, however many beats find the reset past", async () => {
    const w = world([session(HARNESS, waiting(NOW - 60_000))]);

    await runHarnessHeartbeat(w.deps);
    await runHarnessHeartbeat(w.deps);
    await runHarnessHeartbeat(w.deps);

    expect(w.delivered).toHaveLength(1);
  });
});

describe("a harness in error", () => {
  const failed = (since: number) => session(HARNESS, { state: "error", lastActivityAt: since, lastError: "boom" });

  it("has its manager told once, in the end notice's words", async () => {
    const w = world([failed(NOW - 20 * 60_000)]);

    const first = await runHarnessHeartbeat(w.deps);
    await settle();
    await runHarnessHeartbeat(w.deps);
    await settle();

    expect(first.errorsTold).toBe(1);
    expect(w.delivered).toEqual([]);
    expect(w.told).toHaveLength(1);
    expect(w.told[0]?.text).toContain(`The session "coder" (${HARNESS}), below you, died at`);
    expect(w.told[0]?.text).toContain("its run failed");
  });

  it("is left as the end notice decided when it already settled this failure", async () => {
    const since = NOW - 20 * 60_000;
    const w = world([failed(since)]);
    w.settled.add(`${HARNESS}:${since}`);

    await runHarnessHeartbeat(w.deps);
    await settle();

    expect(w.told).toEqual([]);
  });

  it("is not told again at every restart: a failure from before this process was its last one's to tell", async () => {
    const w = world([failed(PROCESS_STARTED - HOUR)]);

    await runHarnessHeartbeat(w.deps);
    await settle();

    expect(w.told).toEqual([]);
  });
});

describe("a harness between turns", () => {
  it("is silence, and is not even looked at", async () => {
    const w = world([session(HARNESS, { state: "idle", lastActivityAt: NOW - 30 * 24 * HOUR })]);

    const summary = await runHarnessHeartbeat(w.deps);

    expect(summary).toEqual({ checked: 1, resumed: 0, errorsTold: 0, failed: 0 });
    expect(w.delivered).toEqual([]);
    expect(w.told).toEqual([]);
  });
});

describe("a beat", () => {
  it("goes on to the other sessions when one cannot be checked, and then fails, so Background Tasks shows it", async () => {
    const w = world([session(HARNESS, { state: "running" }), session(OTHER, { state: "running" })]);
    const resume = w.deps.resume;
    w.deps.resume = vi.fn(async (key, input) => {
      if (key === HARNESS) {
        throw new Error("queue unavailable");
      }
      return await resume(key, input);
    });

    await expect(runHarnessHeartbeat(w.deps)).rejects.toThrow("could not check 1 of 2 coding harness sessions");

    expect(w.delivered.map((d) => d.sessionKey)).toEqual([OTHER]);
  });

  it("is a job on the maintenance scheduler, every 15 minutes, whose first run is a full interval after boot", () => {
    const job = harnessHeartbeatJob(world([]).deps);

    expect(job.name).toBe(HARNESS_HEARTBEAT_JOB);
    expect(job.name).toBe("harness-heartbeat");
    expect(job.intervalMs).toBe(15 * 60_000);
    // Boot recovery resumes first: no initial delay of 0.
    expect(job.initialDelayMs).toBeUndefined();
    expect(job.label).toMatch(/^[A-Z][a-z]/);
    expect(job.description).toMatch(/^[A-Z].*\.$/);
    expect(job.description).toContain("A turn that is running is never touched.");
  });
});
