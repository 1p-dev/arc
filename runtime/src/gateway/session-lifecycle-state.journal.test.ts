import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Every run's lifecycle passes persistGatewaySessionLifecycleEvent, which is
 * where the journal's system-written task events are asked for
 * (journal/lifecycle-events.ts decides which sessions and runs write one).
 */

const mocks = vi.hoisted(() => ({
  load: vi.fn(),
  update: vi.fn(async () => undefined),
  write: vi.fn(async () => undefined),
  teammate: vi.fn(() => true),
  journals: vi.fn(() => true),
  harness: vi.fn(() => false),
  notice: vi.fn(
    async (_facts: { outcome: string; stoppedBy?: string; died?: string; detail?: string; cooldownUntil?: number }) =>
      undefined,
  ),
  openWaits: vi.fn(async () => ({ tell: [], escalate: [] })),
  workerOverload: vi.fn(async () => ({ nudged: false, reasons: [] })),
  harnessDoneReap: vi.fn(async () => ({ marked: false })),
}));

vi.mock("./session-utils.js", () => ({ loadSessionEntry: mocks.load }));
vi.mock("../config/sessions.js", () => ({ updateSessionStoreEntry: mocks.update }));
vi.mock("../journal/lifecycle-events.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../journal/lifecycle-events.js")>()),
  writeLifecycleTaskEvent: mocks.write,
}));
vi.mock("./session-end-notices.js", () => ({
  isTeammateSession: mocks.teammate,
  journalsItsRuns: mocks.journals,
  isHarnessSession: mocks.harness,
  noticeGatewaySessionEnd: mocks.notice,
}));

vi.mock("./open-wait-check.runtime.js", () => ({ checkOpenWaitsAtRunEnd: mocks.openWaits }));
vi.mock("./worker-overload-check.runtime.js", () => ({ checkWorkerOverloadAtRunEnd: mocks.workerOverload }));
vi.mock("./harness-done-reap.runtime.js", () => ({ maybeMarkHarnessDoneAtRunEnd: mocks.harnessDoneReap }));

import { CANCELLED_TURN_MESSAGE } from "../process/command-queue.js";
import {
  derivePersistedSessionLifecyclePatch,
  persistGatewaySessionLifecycleEvent,
} from "./session-lifecycle-state.js";

const ENTRY = { arcTeam: "team-build", role: "worker" };

beforeEach(() => {
  vi.clearAllMocks();
});

describe("persisting a run's lifecycle", () => {
  it("asks for the task event of the session's own row, under its canonical key, after the row is updated", async () => {
    mocks.load.mockReturnValue({ storePath: "/s", canonicalKey: "agent:main:subagent:w1", entry: ENTRY });
    const event = { ts: 1, data: { phase: "end" } };

    await persistGatewaySessionLifecycleEvent({ sessionKey: "AGENT:main:subagent:w1", event });

    expect(mocks.update).toHaveBeenCalledTimes(1);
    expect(mocks.write).toHaveBeenCalledWith({
      sessionKey: "agent:main:subagent:w1",
      entry: ENTRY,
      event,
      teammate: true,
    });
    expect(mocks.update.mock.invocationCallOrder[0]).toBeLessThan(mocks.write.mock.invocationCallOrder[0]);
  });

  // A harness another session started is journaled as a teammate is, and its end is still told its own way.
  it("asks for a started harness's task event, and leaves its end to the harness's own telling", async () => {
    mocks.teammate.mockReturnValueOnce(false);
    mocks.harness.mockReturnValueOnce(true);
    const row = { spawnedBy: "agent:main:main" };
    mocks.load.mockReturnValue({ storePath: "/s", canonicalKey: "agent:claude:acp:h1", entry: row });
    const event = { ts: 1, runId: "run-1", data: { phase: "start" } };

    await persistGatewaySessionLifecycleEvent({ sessionKey: "agent:claude:acp:h1", event });

    expect(mocks.write).toHaveBeenCalledWith({ sessionKey: "agent:claude:acp:h1", entry: row, event, teammate: true });
    expect(mocks.notice).not.toHaveBeenCalled();
  });

  it("asks for nothing for a session the store does not hold, or a phase that is not a start, end or error", async () => {
    mocks.load.mockReturnValue({ storePath: "/s", canonicalKey: "agent:main:subagent:w1", entry: undefined });
    await persistGatewaySessionLifecycleEvent({
      sessionKey: "agent:main:subagent:w1",
      event: { ts: 1, data: { phase: "end" } },
    });
    mocks.load.mockReturnValue({ storePath: "/s", canonicalKey: "agent:main:subagent:w1", entry: ENTRY });
    await persistGatewaySessionLifecycleEvent({
      sessionKey: "agent:main:subagent:w1",
      event: { ts: 1, data: { phase: "fallback" } },
    });
    expect(mocks.write).not.toHaveBeenCalled();
  });

  it("tells a teammate's manager how its run ended, from the row as it was and the run that ended", async () => {
    const row = { ...ENTRY, parentSessionKey: "agent:main:subagent:m1", startedAt: 5 };
    mocks.load.mockReturnValue({ storePath: "/s", canonicalKey: "agent:main:subagent:w1", entry: row });

    await persistGatewaySessionLifecycleEvent({
      sessionKey: "agent:main:subagent:w1",
      event: { ts: 9, runId: "run-1", data: { phase: "end", endedAt: 8 } },
      startedBy: { sessionKey: "agent:main:subagent:m1" },
    });

    expect(mocks.notice).toHaveBeenCalledWith({
      sessionKey: "agent:main:subagent:w1",
      outcome: "ended",
      at: 8,
      runId: "run-1",
      startedBy: { sessionKey: "agent:main:subagent:m1" },
      row,
    });
  });

  it("dates the run from its own start, when its end is persisted before the start reached the row", async () => {
    // The row still holds the previous run's start.
    const row = { ...ENTRY, parentSessionKey: "agent:main:subagent:m1", startedAt: 5 };
    mocks.load.mockReturnValue({ storePath: "/s", canonicalKey: "agent:main:subagent:w1", entry: row });

    await persistGatewaySessionLifecycleEvent({
      sessionKey: "agent:main:subagent:w1",
      event: { ts: 9, runId: "run-2", data: { phase: "error", startedAt: 7, endedAt: 8 } },
    });

    expect(mocks.notice).toHaveBeenCalledWith(expect.objectContaining({ row: { ...row, startedAt: 7 } }));
  });

  it("leaves a manager's stop to its halt, which knows who stopped it, and tells nothing for a start or a hand-off", async () => {
    mocks.load.mockReturnValue({ storePath: "/s", canonicalKey: "agent:main:subagent:w1", entry: ENTRY });
    for (const data of [
      { phase: "end", aborted: true, abortReason: "manager_stop" },
      { phase: "start" },
      { phase: "end", aborted: true, abortReason: "sessions_yield" },
      { phase: "end", aborted: true, abortReason: "superseded" },
    ]) {
      await persistGatewaySessionLifecycleEvent({ sessionKey: "agent:main:subagent:w1", event: { ts: 1, data } });
    }
    expect(mocks.notice).not.toHaveBeenCalled();
  });

  // The same notice wakes every session waiting on this one (`noticeGatewaySessionEnd`).
  it("tells nobody that a session died when a newer message replaced a turn still waiting to start", async () => {
    mocks.load.mockReturnValue({ storePath: "/s", canonicalKey: "agent:main:subagent:w1", entry: ENTRY });
    const fail = (error: string) => {
      const data: Record<string, unknown> = { phase: "error", error, endedAt: 1 };
      return persistGatewaySessionLifecycleEvent({
        sessionKey: "agent:main:subagent:w1",
        event: { ts: 1, runId: "run-1", data },
      });
    };

    await fail(CANCELLED_TURN_MESSAGE);
    expect(mocks.notice).not.toHaveBeenCalled();

    await fail("the provider refused the request");
    expect(mocks.notice).toHaveBeenCalledWith(expect.objectContaining({ outcome: "died", died: "run-failed" }));
  });

  it("tells the operator's Stop as a stop by the operator, and a failure or a timeout as a death", async () => {
    mocks.load.mockReturnValue({ storePath: "/s", canonicalKey: "agent:main:subagent:w1", entry: ENTRY });
    const end = (data: Record<string, unknown>) =>
      persistGatewaySessionLifecycleEvent({ sessionKey: "agent:main:subagent:w1", event: { ts: 1, data } });

    await end({ phase: "end", aborted: true, abortReason: "user_stop" });
    await end({ phase: "error" });
    await end({ phase: "end", aborted: true, abortReason: "request_timeout" });

    expect(mocks.notice.mock.calls.map(([facts]) => [facts.outcome, facts.stoppedBy, facts.died])).toEqual([
      ["stopped", "operator", undefined],
      ["died", undefined, "run-failed"],
      ["died", undefined, "timed-out"],
    ]);
  });

  it("asks to tell a coding harness's manager of its run too: a harness is not a teammate, and its death is news", async () => {
    mocks.teammate.mockReturnValue(false);
    mocks.harness.mockReturnValue(true);
    const row = { parentSessionKey: "agent:main:subagent:m1", startedAt: 5, acp: { agent: "claude" } };
    mocks.load.mockReturnValue({ storePath: "/s", canonicalKey: "agent:claude:acp:h1", entry: row });

    await persistGatewaySessionLifecycleEvent({
      sessionKey: "agent:claude:acp:h1",
      event: { ts: 9, runId: "run-h", data: { phase: "error", endedAt: 8 } },
    });

    expect(mocks.notice).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionKey: "agent:claude:acp:h1",
        outcome: "died",
        died: "run-failed",
        runId: "run-h",
      }),
    );
    mocks.teammate.mockReturnValue(true);
    mocks.harness.mockReturnValue(false);
  });

  it("tells nothing for a session that is not a teammate's, and still journals what its row allows", async () => {
    mocks.teammate.mockReturnValue(false);
    mocks.journals.mockReturnValue(false);
    mocks.load.mockReturnValue({ storePath: "/s", canonicalKey: "agent:main:main", entry: ENTRY });

    await persistGatewaySessionLifecycleEvent({
      sessionKey: "agent:main:main",
      event: { ts: 1, data: { phase: "end" } },
    });

    expect(mocks.notice).not.toHaveBeenCalled();
    expect(mocks.write).toHaveBeenCalledWith(expect.objectContaining({ teammate: false }));
    mocks.teammate.mockReturnValue(true);
    mocks.journals.mockReturnValue(true);
  });
});

describe("a run's end and the session's open waits", () => {
  it("checks a started harness's open waits when its turn ends, though its manager is told nothing of the end", async () => {
    mocks.teammate.mockReturnValueOnce(false);
    mocks.harness.mockReturnValue(true);
    const row = { spawnedBy: "agent:arc-manager:main", startedAt: 5 };
    mocks.load.mockReturnValue({ storePath: "/s", canonicalKey: "agent:arc-coder:acp:h1", entry: row });

    await persistGatewaySessionLifecycleEvent({
      sessionKey: "agent:arc-coder:acp:h1",
      event: { ts: 9, runId: "run-1", data: { phase: "end", startedAt: 7, endedAt: 8 } },
    });
    mocks.harness.mockReturnValue(false);

    expect(mocks.openWaits).toHaveBeenCalledWith({
      sessionKey: "agent:arc-coder:acp:h1",
      row,
      runStartedAt: 7,
      runId: "run-1",
    });
    expect(mocks.workerOverload).toHaveBeenCalledWith({ sessionKey: "agent:arc-coder:acp:h1", row });
    expect(mocks.harnessDoneReap).toHaveBeenCalledWith({ sessionKey: "agent:arc-coder:acp:h1", row });
  });

  it("checks a teammate's open waits after its manager is told the run ended", async () => {
    const row = { ...ENTRY, parentSessionKey: "agent:main:subagent:m1", startedAt: 5 };
    mocks.load.mockReturnValue({ storePath: "/s", canonicalKey: "agent:main:subagent:w1", entry: row });

    await persistGatewaySessionLifecycleEvent({
      sessionKey: "agent:main:subagent:w1",
      event: { ts: 9, runId: "run-1", data: { phase: "end", endedAt: 8 } },
    });

    expect(mocks.openWaits).toHaveBeenCalledWith({
      sessionKey: "agent:main:subagent:w1",
      row,
      runStartedAt: 5,
      runId: "run-1",
    });
    expect(mocks.workerOverload).toHaveBeenCalledWith({ sessionKey: "agent:main:subagent:w1", row });
    expect(mocks.harnessDoneReap).not.toHaveBeenCalled();
    expect(mocks.notice.mock.invocationCallOrder[0]).toBeLessThan(mocks.openWaits.mock.invocationCallOrder[0]);
  });

  it("checks nothing for a start, a stop, a failure, or a session whose runs the journal does not record", async () => {
    mocks.load.mockReturnValue({ storePath: "/s", canonicalKey: "agent:main:subagent:w1", entry: ENTRY });
    for (const data of [
      { phase: "start" },
      { phase: "end", aborted: true, abortReason: "user_stop" },
      { phase: "error" },
    ]) {
      await persistGatewaySessionLifecycleEvent({ sessionKey: "agent:main:subagent:w1", event: { ts: 1, data } });
    }
    mocks.journals.mockReturnValue(false);
    await persistGatewaySessionLifecycleEvent({
      sessionKey: "agent:main:subagent:w1",
      event: { ts: 1, data: { phase: "end" } },
    });
    mocks.journals.mockReturnValue(true);

    expect(mocks.openWaits).not.toHaveBeenCalled();
    expect(mocks.workerOverload).not.toHaveBeenCalled();
    expect(mocks.harnessDoneReap).not.toHaveBeenCalled();
  });

  it("preserves cooldown reset detail when a cooling error is downgraded from waiting to died", async () => {
    const resetAt = Date.parse("2026-12-15T19:30:00.000Z");
    const row = { ...ENTRY, startedAt: resetAt - 60_000 };
    // Non-lead session (`agent:main:main`, no reportsTo/spawnedBy) does not enter `waiting`;
    // `mocks.teammate` stays true so the downgraded `died` notice is emitted to verify it keeps the reset detail.
    mocks.load.mockReturnValue({ storePath: "/s", canonicalKey: "agent:main:main", entry: row });

    await persistGatewaySessionLifecycleEvent({
      sessionKey: "agent:main:main",
      event: {
        ts: resetAt - 10_000,
        runId: "run-downgraded-cooldown",
        data: { phase: "error", endedAt: resetAt - 10_000, cooldownResetAt: resetAt },
      },
    });

    expect(mocks.notice).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionKey: "agent:main:main",
        outcome: "died",
        died: "run-failed",
        cooldownUntil: resetAt,
        detail: "every eligible account is cooling until 2026-12-15T19:30:00.000Z",
      }),
    );
  });

  it("sets status done without cooldownResetAt (waiting with cooldownResetAt) and never tells the lead the worker died on a held outage refusal", async () => {
    const row = { ...ENTRY, spawnedBy: "agent:lead:main", startedAt: 1_000 };
    const noResetEvent = {
      ts: 2_000,
      runId: "run-held-outage",
      data: { phase: "error" as const, endedAt: 2_000 },
    };
    mocks.load.mockReturnValue({ storePath: "/s", canonicalKey: "agent:main:subagent:w1", entry: row });

    const patchNoReset = derivePersistedSessionLifecyclePatch({
      entry: row,
      sessionKey: "agent:main:subagent:w1",
      event: noResetEvent,
      heldOutage: true,
    });
    expect(patchNoReset.status).toBe("done");

    const patchWithReset = derivePersistedSessionLifecyclePatch({
      entry: row,
      sessionKey: "agent:main:subagent:w1",
      event: {
        ts: 2_000,
        runId: "run-held-outage-reset",
        data: { phase: "error", endedAt: 2_000, cooldownResetAt: 60_000 },
      },
      heldOutage: true,
    });
    expect(patchWithReset.status).toBe("waiting");

    await persistGatewaySessionLifecycleEvent({
      sessionKey: "agent:main:subagent:w1",
      event: noResetEvent,
      heldOutage: true,
    });

    expect(mocks.write).not.toHaveBeenCalled();
    expect(mocks.notice).not.toHaveBeenCalled();
  });
});
