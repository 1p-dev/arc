import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { onArcChanged, type ArcChangedPayload } from "../../arc-live/events.js";
import { closeOrchestrationDb, setOrchestrationDbPathForTests } from "../../player-one-db/orchestration-store.js";
import { createDeadlineTimer } from "./deadline-timer.js";
import {
  askOperator,
  getOperatorRequest,
  listOperatorRequests,
  operatorDeadlineTimerFiresAtForTests,
  respondToOperatorRequest,
  startOperatorDeadlineTimer,
  stopOperatorDeadlineTimer,
} from "./registry.js";

/**
 * A question the operator was asked stops waiting at its deadline (25 Nov
 * 2026: Frank answered one on Now, was told it was not waiting any more, and
 * it was still there 30 s later). It leaves every read of what still waits at
 * once, an answer to it is refused and times it out on the spot, and the
 * deadline timer times it out within a moment of its deadline, so the asking
 * chat's pages hear it (`arc.changed`) without waiting for the minute's sweep.
 * On the real registry over an in-memory database.
 */

const CHAT = "agent:main:subagent:w1";

let heard: ArcChangedPayload[] = [];
let off: () => void = () => undefined;
const questionChanges = () => heard.filter((change) => change.what === "session" && change.reason === "question");

beforeEach(() => {
  setOrchestrationDbPathForTests(":memory:");
  heard = [];
  off = onArcChanged((change) => heard.push(change));
});

afterEach(() => {
  stopOperatorDeadlineTimer();
  off();
  closeOrchestrationDb();
  setOrchestrationDbPathForTests(null);
});

async function askExpired() {
  return askOperator({
    question: "Ship it?",
    source: { kind: "agent", agentId: "main", sessionKey: CHAT },
    timeoutMs: -1_000,
  });
}

describe("a question past its deadline is not waiting, though no sweep has run", () => {
  it("is left out of what still waits (the bell, Now, arc.needs)", async () => {
    const { requestId: expired } = await askExpired();
    const { requestId: open } = await askOperator({
      question: "Deploy?",
      source: { kind: "agent", agentId: "main", sessionKey: CHAT },
      timeoutMs: 60_000,
    });
    const waiting = listOperatorRequests({ status: "pending" }).map((request) => request.id);
    expect(waiting).toContain(open);
    expect(waiting).not.toContain(expired);
    const cursor = listOperatorRequests({
      status: "pending",
      after: { createdAt: "1970-01-01T00:00:00.000Z", id: "" },
    });
    expect(cursor.map((request) => request.id)).not.toContain(expired);
  });

  it("refuses an answer as timed out, times the question out then, and tells the asking chat's pages", async () => {
    const { requestId } = await askExpired();
    heard = [];
    const result = await respondToOperatorRequest({ requestId, answer: "yes", via: "in-app" });
    expect(result).toMatchObject({ ok: false, error: "already_timed_out" });
    expect(getOperatorRequest(requestId)?.status).toBe("timed_out");
    expect(questionChanges()).toHaveLength(1);
  });

  it("does not hold its dedupe key against a new ask", async () => {
    const first = await askOperator({
      question: "Ship it?",
      source: { kind: "agent", agentId: "main", sessionKey: CHAT },
      timeoutMs: -1_000,
      dedupeKey: "ship",
    });
    const second = await askOperator({
      question: "Ship it?",
      source: { kind: "agent", agentId: "main", sessionKey: CHAT },
      timeoutMs: 60_000,
      dedupeKey: "ship",
    });
    expect(second.requestId).not.toBe(first.requestId);
    expect(second).not.toHaveProperty("deduplicated", true);
    expect(getOperatorRequest(first.requestId)?.status).toBe("timed_out");
  });
});

describe("the deadline timer times a question out at its deadline, not at the next sweep", () => {
  it("expires it within a moment, and the asking chat's pages hear it", async () => {
    startOperatorDeadlineTimer();
    const { requestId } = await askOperator({
      question: "Ship it?",
      source: { kind: "agent", agentId: "main", sessionKey: CHAT },
      timeoutMs: 40,
    });
    expect(operatorDeadlineTimerFiresAtForTests()).not.toBeNull();
    heard = [];
    await vi.waitFor(() => expect(getOperatorRequest(requestId)?.status).toBe("timed_out"), {
      timeout: 2_000,
      interval: 20,
    });
    expect(questionChanges()).toHaveLength(1);
  });

  it("does nothing until the gateway starts it", async () => {
    await askOperator({
      question: "Ship it?",
      source: { kind: "agent", agentId: "main", sessionKey: CHAT },
      timeoutMs: 40,
    });
    expect(operatorDeadlineTimerFiresAtForTests()).toBeNull();
  });
});

describe("createDeadlineTimer", () => {
  function harness(deadlines: Array<string | null>) {
    let now = Date.parse("2026-11-25T14:00:00.000Z");
    const timers: Array<{ run: () => void; at: number; cleared: boolean }> = [];
    const expire = vi.fn(async () => {
      deadlines.shift();
    });
    const timer = createDeadlineTimer({
      nextDeadline: () => deadlines[0] ?? null,
      expire,
      now: () => now,
      setTimer: (run, ms) => {
        const entry = { run, at: now + ms, cleared: false };
        timers.push(entry);
        return entry as unknown as ReturnType<typeof setTimeout>;
      },
      clearTimer: (handle) => {
        (handle as unknown as { cleared: boolean }).cleared = true;
      },
    });
    const live = () => timers.filter((entry) => !entry.cleared);
    return { timer, expire, live, advance: (ms: number) => (now += ms) };
  }

  it("waits for the earliest deadline, fires just after it, expires, and moves to the next", async () => {
    const { timer, expire, live, advance } = harness(["2026-11-25T14:00:10.000Z", "2026-11-25T14:05:00.000Z"]);
    timer.start();
    expect(live()).toHaveLength(1);
    expect(live()[0].at).toBe(Date.parse("2026-11-25T14:00:10.050Z"));
    advance(10_050);
    const first = live()[0];
    first.cleared = true;
    first.run();
    await vi.waitFor(() => expect(expire).toHaveBeenCalledTimes(1));
    await vi.waitFor(() => expect(live().at(-1)?.at).toBe(Date.parse("2026-11-25T14:05:00.050Z")));
  });

  it("keeps an earlier firing when a later deadline arrives, and moves to an earlier one", () => {
    const deadlines = ["2026-11-25T14:01:00.000Z"];
    const { timer, live } = harness(deadlines);
    timer.start();
    const before = live()[0].at;
    timer.arm();
    expect(live()).toHaveLength(1);
    deadlines.unshift("2026-11-25T14:00:05.000Z");
    timer.arm();
    expect(live()).toHaveLength(1);
    expect(live()[0].at).toBeLessThan(before);
  });

  it("waits at most six hours at a time, and sets nothing with no deadline or before start", () => {
    const far = harness(["2026-12-25T00:00:00.000Z"]);
    far.timer.arm();
    expect(far.live()).toHaveLength(0);
    far.timer.start();
    expect(far.live()[0].at).toBe(Date.parse("2026-11-25T20:00:00.000Z"));
    const none = harness([null]);
    none.timer.start();
    expect(none.live()).toHaveLength(0);
  });
});
