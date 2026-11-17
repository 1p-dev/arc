import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setLockServiceDepsForTests } from "../../locks/service-state.js";
import { claimLock, lockStatus } from "../../locks/service.js";
import { startLockService, stopLockService } from "../../locks/sweeper.js";
import { readLockClaim } from "../../locks/validate.js";
import { setPlayerOneDbPathForTests } from "../../player-one-db/database.js";
import type { DeliverSessionInputParams } from "../session-input/types.js";
import type { PlannedLabelTakeover } from "./label-takeover.js";

/**
 * A replacement takes over what its position's last holder held, loudly
 * (Frank, 2026-11-17): the start's result counts it, and one system entry
 * tells the new session before its first message.
 */

const append = vi.fn();
const releaseLocks = vi.fn();
const takeOverWakes = vi.fn();
const repointReports = vi.fn();

const { settlePositionTakeOver } = await import("./position-takeover.js");
const { describePositionTakeOver } = await import("./position-takeover-entry.js");

const settle = (params: Omit<Parameters<typeof settlePositionTakeOver>[0], "deps">) =>
  settlePositionTakeOver({ ...params, deps: { appendEntry: append, releaseLocks, takeOverWakes, repointReports } });

const PLAN: PlannedLabelTakeover = {
  kind: "planned",
  mode: "take-over",
  label: "release-writer",
  holderKey: "agent:worker:subagent:a2a-old",
  agentId: "worker",
  movedTo: "release-writer~s-old",
  claimLabel: "release-writer~new-1234abcd",
  parentKey: "agent:main:subagent:manager",
  position: {},
  endedAs: "halted",
};

const NEW = "agent:worker:subagent:a2a-new";

beforeEach(() => {
  append.mockReset();
  append.mockResolvedValue({ ok: true });
  releaseLocks.mockReset();
  releaseLocks.mockResolvedValue({ released: [], left: [] });
  takeOverWakes.mockReset();
  takeOverWakes.mockResolvedValue({ set: [], rebound: [], passed: [], failed: [], stuck: [] });
  repointReports.mockReset();
  repointReports.mockResolvedValue({ moved: [], notMoved: [] });
});

describe("describePositionTakeOver: what the new session is told", () => {
  it("names the position, the old holder and how it ended, and what came", () => {
    const text = describePositionTakeOver({ plan: PLAN, todos: 2, pins: { carried: 3, notCarried: [] } });

    expect(text).toContain('You have taken over the position "release-writer"');
    expect(text).toContain("agent:worker:subagent:a2a-old, was halted");
    expect(text).toContain('labelled "release-writer~s-old" now, and its place in the tree is yours.');
    expect(text).toContain("From it you have 2 open todo items (todo action=view lists them) and 3 pins.");
    expect(text).toContain("its history stay with it, under its own key, agent:worker:subagent:a2a-old.");
  });

  it("names each pin that did not come, and why, with a long text cut short", () => {
    const text = describePositionTakeOver({
      plan: { ...PLAN, endedAs: "failed" },
      todos: 0,
      pins: {
        carried: 0,
        notCarried: [
          { kind: "file", value: "arc/OLD.md", reason: '"arc/OLD.md" is not in the session\'s workspace.' },
          { kind: "text", value: `Remember ${"x".repeat(200)}`, reason: "The pins would pass the limit." },
        ],
      },
    });

    expect(text).toContain(", failed;");
    expect(text).toContain("It had no open todo items to pass on.");
    expect(text).toContain("2 of its pins did not come with it: arc/OLD.md: ");
    expect(text).toContain('a text ("Remember xxx');
    expect(text).not.toContain("x".repeat(100));
  });

  it("says plainly when there was nothing to pass on", () => {
    const text = describePositionTakeOver({ plan: PLAN, todos: 0, pins: { carried: 0, notCarried: [] } });

    expect(text).toContain("It had no open todo items, pins or timers to pass on.");
  });

  it("says when the holder's pins could not be read", () => {
    const text = describePositionTakeOver({
      plan: PLAN,
      todos: 1,
      pins: { carried: 0, notCarried: [], unreadable: true },
    });

    expect(text).toContain("Its pins could not be read");
  });
});

// Frank, 2026-11-17: the replacement cannot know the state of the work under
// the old holder's locks, so they are released, and named.
describe("settlePositionTakeOver: the old holder's locks", () => {
  it("releases what the old holder held and leaves its queues, naming each apart, in the result and to the new session", async () => {
    releaseLocks.mockResolvedValue({ released: ["deploy-mai", "test-runner"], left: ["release-train"] });
    const report = await settle({ plan: PLAN, newSessionKey: NEW, todos: 0, pins: { carried: 0, notCarried: [] } });

    expect(releaseLocks).toHaveBeenCalledWith(PLAN.holderKey);
    expect(report).toEqual({
      tookOver: { todos: 0, pins: 0, timers: 0, reports: 0 },
      locksReleased: ["deploy-mai", "test-runner"],
      lockWaitsLeft: ["release-train"],
    });
    const entry = append.mock.calls[0]?.[0];
    expect(String(entry?.text)).toContain(
      "Its locks were released, since you cannot know how far the work under them got: deploy-mai, test-runner. Claim again what you need.",
    );
    expect(String(entry?.text)).toContain("It was queued for release-train, and those queues were left.");
    expect(entry?.data).toMatchObject({
      locksReleased: ["deploy-mai", "test-runner"],
      lockWaitsLeft: ["release-train"],
    });
  });

  it("names a long list of locks only in part", async () => {
    const many = Array.from({ length: 10 }, (_, index) => `lock-${index}`);
    releaseLocks.mockResolvedValue({ released: many, left: [] });
    await settle({ plan: PLAN, newSessionKey: NEW, todos: 0, pins: { carried: 0, notCarried: [] } });

    expect(String(append.mock.calls[0]?.[0]?.text)).toContain("lock-7 and 2 more.");
  });

  it("says nothing of locks when it held none", async () => {
    const report = await settle({ plan: PLAN, newSessionKey: NEW, todos: 0, pins: { carried: 0, notCarried: [] } });

    expect(report).not.toHaveProperty("locksReleased");
    expect(report).not.toHaveProperty("lockWaitsLeft");
    expect(String(append.mock.calls[0]?.[0]?.text)).not.toMatch(/locks were released|queued for/);
  });

  it("says so loudly when the lock store could not release them, and still writes the entry", async () => {
    releaseLocks.mockRejectedValue(new Error("database is locked"));
    const report = await settle({ plan: PLAN, newSessionKey: NEW, todos: 1, pins: { carried: 0, notCarried: [] } });

    expect(report).toEqual({ tookOver: { todos: 1, pins: 0, timers: 0, reports: 0 }, locksReleased: "failed" });
    expect(String(append.mock.calls[0]?.[0]?.text)).toContain("Its locks could not all be released");
  });

  // The default wiring, on a real lock store, as a chat moved to the Trash is tested.
  describe("on the lock store", () => {
    let scratch = "";
    let delivered: DeliverSessionInputParams[] = [];
    const holder = (sessionKey: string) => ({ sessionKey, agentId: "worker" });
    const claim = (resource: string) => {
      const input = readLockClaim({ resource, reason: "the release notes", ttl_minutes: 20 });
      if ("error" in input) {
        throw new Error(input.error);
      }
      return input;
    };

    beforeEach(async () => {
      scratch = fs.mkdtempSync(path.join(os.tmpdir(), "takeover-locks-"));
      setPlayerOneDbPathForTests(path.join(scratch, "1p.db"));
      delivered = [];
      setLockServiceDepsForTests({
        deliver: async (params) => {
          delivered.push(params);
          return { deliveryId: `d${delivered.length}`, status: "queued" };
        },
      });
      await startLockService();
    });

    afterEach(() => {
      stopLockService();
      setLockServiceDepsForTests(null);
      setPlayerOneDbPathForTests(null);
      fs.rmSync(scratch, { recursive: true, force: true });
    });

    it("gives up the old holder's claims, whatever the case of its key, and the next waiter is granted, never the old holder", async () => {
      const other = "agent:main:subagent:other";
      await claimLock(holder(PLAN.holderKey), claim("lc-release"), { queue: false });
      await claimLock(holder(other), claim("lc-release"), { queue: true });
      await claimLock(holder(other), claim("deploy-mai"), { queue: false });
      await claimLock(holder(PLAN.holderKey), claim("deploy-mai"), { queue: true });

      const report = await settlePositionTakeOver({
        plan: { ...PLAN, holderKey: PLAN.holderKey.toUpperCase() },
        newSessionKey: NEW,
        todos: 0,
        pins: { carried: 0, notCarried: [] },
        deps: { appendEntry: append, repointReports },
      });

      expect(report).toMatchObject({ locksReleased: ["lc-release"], lockWaitsLeft: ["deploy-mai"] });
      const board = (await lockStatus()).map((entry) => [entry.resource, entry.sessionKey, entry.state].join(" "));
      expect(board.toSorted()).toEqual([`deploy-mai ${other} held`, `lc-release ${other} held`]);
      expect(delivered.map((params) => params.sessionKey)).toEqual([other]);
    });
  });
});

// Frank, 2026-11-17: in test 3 a halt removed the wake a manager had set for
// its deadline, and nothing told its replacement a deadline existed.
describe("settlePositionTakeOver: the old holder's wakes", () => {
  const wake = (name: string, dueAtMs: number, text: string) => ({
    dueAtMs,
    job: {
      name,
      enabled: true,
      schedule: { kind: "at" as const, at: new Date(dueAtMs).toISOString() },
      sessionTarget: `session:${PLAN.holderKey}` as const,
      wakeMode: "now" as const,
      payload: { kind: "sessionInput" as const, systemMessage: text, uiMessage: name, maxRuns: 1 },
    },
  });
  const DUE = Date.UTC(2026, 11, 1, 9, 0, 0);
  const deadline = wake("Timer: the deadline", DUE, "The release notes are due: report to the lead.");
  const missed = wake("Timer: the stand-up", DUE - 86_400_000, "Write the stand-up note.");
  const lost = wake("Timer: the review", DUE + 3_600_000, "Check the review.");
  const live = wake("Timer: the follow-up", DUE + 7_200_000, "Follow the worker up.");
  const stuck = wake("Timer: the reminder", DUE + 10_800_000, "Remind the lead.");

  it("hands the halt's wakes on, counts those set and moved, lists those passed, and names those that could not be set", async () => {
    takeOverWakes.mockResolvedValue({
      set: [deadline],
      rebound: [live],
      passed: [missed],
      failed: [lost],
      stuck: [stuck],
    });
    const report = await settle({
      plan: PLAN,
      newSessionKey: NEW,
      todos: 0,
      pins: { carried: 0, notCarried: [] },
      wakes: [deadline, missed, lost],
    });

    expect(takeOverWakes).toHaveBeenCalledWith({
      fromKey: PLAN.holderKey,
      toKey: NEW,
      halted: [deadline, missed, lost],
    });
    expect(report).toEqual({
      tookOver: { todos: 0, pins: 0, timers: 2, reports: 0 },
      notMoved: { timers: 2 },
      timersPassed: [{ name: "Timer: the stand-up", dueAt: new Date(DUE - 86_400_000).toISOString() }],
    });
    const text = String(append.mock.calls[0]?.[0]?.text);
    expect(text).toContain("From it you have 2 timers it had set, now set for you.");
    expect(text).toContain(
      `1 of its timers came due while the position was empty and did not fire: due ${new Date(DUE - 86_400_000).toISOString()}: "Write the stand-up note."`,
    );
    expect(text).toContain(
      `1 of its timers could not be set for you; set them again yourself (timer, or oc_cron for a task): due ${new Date(DUE + 3_600_000).toISOString()}: "Check the review."`,
    );
    expect(text).toContain(
      `1 of its timers could not be moved and are still set for it, so they wake it, not you: due ${new Date(DUE + 10_800_000).toISOString()}: "Remind the lead."`,
    );
    // The wakes not set are the only copy left: kept whole in the entry's data.
    expect(append.mock.calls[0]?.[0]?.data).toMatchObject({ timersNotSet: [lost] });
  });

  it("tells a repeating timer's cadence and the callbacks it had left", async () => {
    const polling = {
      ...deadline,
      job: {
        ...deadline.job,
        schedule: { kind: "every" as const, everyMs: 300_000 },
        payload: { ...deadline.job.payload, maxRuns: 4 },
      },
    };
    takeOverWakes.mockResolvedValue({ set: [], rebound: [], passed: [], failed: [polling], stuck: [] });
    await settle({ plan: PLAN, newSessionKey: NEW, todos: 0, pins: { carried: 0, notCarried: [] }, wakes: [polling] });

    expect(String(append.mock.calls[0]?.[0]?.text)).toContain(", every 300 s, 4 callbacks left: ");
  });

  it("names every wake the halt removed when the scheduler cannot be reached, for the new session to set itself", async () => {
    takeOverWakes.mockRejectedValue(new Error("cron store is locked"));
    const report = await settle({
      plan: PLAN,
      newSessionKey: NEW,
      todos: 0,
      pins: { carried: 0, notCarried: [] },
      wakes: [deadline],
    });

    expect(report).toEqual({ tookOver: { todos: 0, pins: 0, timers: 0, reports: 0 }, notMoved: { timers: 1 } });
    const text = String(append.mock.calls[0]?.[0]?.text);
    expect(text).toContain("The release notes are due: report to the lead.");
    expect(text).toContain("Its own timers could not be read");
  });
});

// Frank, 2026-11-17: the sessions that reported to the old holder come under
// the new one, so it sees its workers below it and can message them.
describe("settlePositionTakeOver: the old holder's reports", () => {
  it("re-points them to the new session, counts them, and names them to it", async () => {
    repointReports.mockResolvedValue({
      moved: [{ sessionKey: "agent:main:subagent:w1", label: "notes-w1" }, { sessionKey: "agent:main:subagent:w2" }],
      notMoved: [{ sessionKey: "agent:main:subagent:w3" }],
    });
    const report = await settle({ plan: PLAN, newSessionKey: NEW, todos: 0, pins: { carried: 0, notCarried: [] } });

    expect(repointReports).toHaveBeenCalledWith({
      fromKey: PLAN.holderKey,
      toKey: NEW,
      idempotencyKey: `position-taken-over:${NEW}`,
    });
    expect(report).toEqual({ tookOver: { todos: 0, pins: 0, timers: 0, reports: 2 }, notMoved: { reports: 1 } });
    const text = String(append.mock.calls[0]?.[0]?.text);
    expect(text).toContain(
      '2 sessions that reported to it report to you now, and each is told so: "notes-w1" (agent:main:subagent:w1), agent:main:subagent:w2.',
    );
    expect(text).toContain("1 session that reported to it could not be moved under you: agent:main:subagent:w3.");
  });

  it("still settles the rest when the reports could not be moved at all", async () => {
    repointReports.mockRejectedValue(new Error("store is locked"));
    const report = await settle({ plan: PLAN, newSessionKey: NEW, todos: 1, pins: { carried: 0, notCarried: [] } });

    expect(report).toEqual({ tookOver: { todos: 1, pins: 0, timers: 0, reports: 0 } });
    expect(append).toHaveBeenCalledTimes(1);
  });
});

describe("settlePositionTakeOver: the result's counts, and the entry", () => {
  it("counts what came and what did not, and writes one entry for the new session", async () => {
    const report = await settle({
      plan: PLAN,
      newSessionKey: NEW,
      todos: 2,
      pins: { carried: 1, notCarried: [{ kind: "skill", value: "gone", reason: "No skill named gone." }] },
    });

    expect(report).toEqual({ tookOver: { todos: 2, pins: 1, timers: 0, reports: 0 }, notMoved: { pins: 1 } });
    expect(append).toHaveBeenCalledTimes(1);
    expect(append.mock.calls[0]?.[0]).toMatchObject({
      sessionKey: NEW,
      type: "position-taken-over",
      idempotencyKey: `position-taken-over:${NEW}`,
      data: { label: "release-writer", holder: PLAN.holderKey, movedTo: PLAN.movedTo },
    });
  });

  it("says loudly when the holder's pins could not be read at all", async () => {
    const report = await settle({
      plan: PLAN,
      newSessionKey: NEW,
      todos: 1,
      pins: { carried: 0, notCarried: [], unreadable: true },
    });

    expect(report).toEqual({
      tookOver: { todos: 1, pins: 0, timers: 0, reports: 0 },
      notMoved: { pins: "unreadable" },
    });
  });

  it("passes on the 64 KB warning when the copies took the pins past it", () => {
    const text = describePositionTakeOver({
      plan: PLAN,
      todos: 0,
      pins: { carried: 2, notCarried: [], warning: "The pins are now 70 KB." },
    });

    expect(text).toContain("The pins are now 70 KB.");
  });

  it("leaves notMoved out when everything came", async () => {
    const report = await settle({
      plan: PLAN,
      newSessionKey: NEW,
      todos: 0,
      pins: { carried: 0, notCarried: [] },
    });

    expect(report).toEqual({ tookOver: { todos: 0, pins: 0, timers: 0, reports: 0 } });
  });

  // The label has passed by then: a start undone now would leave the position empty.
  it.each([
    ["refuses", () => append.mockResolvedValue({ ok: false, error: "transcript file not found" })],
    ["throws", () => append.mockRejectedValue(new Error("disk full"))],
  ])("still reports when the entry write %s, and never throws", async (_case, arrange) => {
    arrange();
    await expect(
      settle({ plan: PLAN, newSessionKey: NEW, todos: 1, pins: { carried: 0, notCarried: [] } }),
    ).resolves.toEqual({ tookOver: { todos: 1, pins: 0, timers: 0, reports: 0 } });
  });
});
