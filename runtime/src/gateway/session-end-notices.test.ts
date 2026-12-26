import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * The gateway's side of a manager hearing that a session below it ended: how
 * the line is written and the wake delivered, what happens when either is
 * refused, the delete's mark, and which sessions are a teammate's. The
 * decision is session-end-notice.test.ts's; what the session still has going
 * is stood in for here.
 */

const LEAD = "agent:main:subagent:lead";
const WORKER = "agent:writer:subagent:a2a-worker";
const SPAWNED = "agent:main:subagent:spawned";

const mocks = vi.hoisted(() => ({
  rows: {} as Record<string, Record<string, unknown>>,
  deliver: vi.fn(async (_params: Record<string, unknown>) => ({ deliveryId: "d1", status: "queued" })),
  append: vi.fn(async (_params: Record<string, unknown>) => ({ ok: true }) as { ok: boolean; error?: string }),
  lifecycle: vi.fn(async () => {}),
  wakeSessionEnd: vi.fn(async (_params: Record<string, unknown>) => ({ matched: 0, woken: 0 })),
  trashed: new Set<string>(),
}));

vi.mock("./session-utils.js", () => ({
  loadSessionEntry: (key: string) => ({ storePath: "/s", canonicalKey: key, entry: mocks.rows[key] }),
}));
vi.mock("../agents/subagent-registry.js", () => ({
  getSubagentRunByChildSessionKey: (key: string) => (key === SPAWNED ? { childSessionKey: key } : null),
}));
vi.mock("../agents/session-input/system-delivery.runtime.js", () => ({ deliverSystemSessionInput: mocks.deliver }));
vi.mock("./system-entry.js", () => ({ appendSystemEntryInSessionLane: mocks.append }));
vi.mock("../journal/lifecycle-events.js", () => ({ writeLifecycleTaskEvent: mocks.lifecycle }));
vi.mock("./wait-wakes.runtime.js", () => ({ wakeSessionEndWaiters: mocks.wakeSessionEnd }));
vi.mock("../trash/store.js", () => ({
  isChatGenerationTrashed: (key: string) => mocks.trashed.has(key),
}));

import type { SessionEndRow } from "../agents/session-end-notice.js";
import { endSettledSince, managerToldSince, noteManagerTold, resetSessionToldForTest } from "../agents/session-told.js";
import type { SessionAcpMeta } from "../config/sessions/types.js";
import {
  gatewaySessionEndDeps,
  isTeammateSession,
  journalsItsRuns,
  noticeGatewaySessionEnd,
  noticeHaltedSessionStopped,
  noticeRecoveryGaveUp,
  noticeSessionsClosed,
} from "./session-end-notices.js";

const ROW = { parentSessionKey: LEAD, label: "w1", startedAt: 100 };

function deps() {
  return { ...gatewaySessionEndDeps(), pendingWork: async () => [] };
}

let run = 0;
const nextRun = () => `run-${(run += 1)}`;

beforeEach(() => {
  vi.clearAllMocks();
  resetSessionToldForTest();
  mocks.rows = { [LEAD]: {}, [WORKER]: ROW };
  mocks.append.mockResolvedValue({ ok: true });
  mocks.lifecycle.mockResolvedValue(undefined);
  mocks.trashed.clear();
});

describe("telling the manager", () => {
  it("wakes it through the session-input queue with a session-end input, one line per session in its context", async () => {
    await noticeGatewaySessionEnd(
      { sessionKey: WORKER, outcome: "ended", at: 200, runId: nextRun(), row: ROW },
      deps(),
    );

    expect(mocks.deliver).toHaveBeenCalledTimes(1);
    expect(mocks.deliver.mock.calls[0]?.[0]).toMatchObject({
      sessionKey: LEAD,
      input: { kind: "system", type: "session-end", rollupKey: `session-end:${WORKER}`, modelContextLimit: 1 },
    });
    expect(mocks.append).not.toHaveBeenCalled();
  });

  it("still writes the line when the queue refuses the wake", async () => {
    mocks.deliver.mockRejectedValueOnce(new Error("session system input type is invalid"));

    await noticeGatewaySessionEnd({ sessionKey: WORKER, outcome: "died", at: 200, runId: nextRun(), row: ROW }, deps());

    expect(mocks.append).toHaveBeenCalledWith(
      expect.objectContaining({ sessionKey: LEAD, type: "session-end", rollupKey: `session-end:${WORKER}` }),
    );
  });

  it("writes a stop as a line that starts no turn", async () => {
    await noticeGatewaySessionEnd(
      { sessionKey: WORKER, outcome: "stopped", stoppedBy: "operator", at: 200, runId: nextRun(), row: ROW },
      deps(),
    );

    expect(mocks.deliver).not.toHaveBeenCalled();
    expect(mocks.append).toHaveBeenCalledTimes(1);
  });

  it("never throws, and tells the same end again once a line that failed can be written", async () => {
    const facts = { sessionKey: WORKER, outcome: "stopped" as const, at: 200, runId: nextRun(), row: ROW };
    mocks.append.mockResolvedValueOnce({ ok: false, error: "transcript unavailable" });

    await expect(noticeGatewaySessionEnd(facts, deps())).resolves.toBeUndefined();
    await noticeGatewaySessionEnd(facts, deps());

    expect(mocks.append).toHaveBeenCalledTimes(2);
  });

  it("tells one end of a run once, however often it arrives", async () => {
    const facts = { sessionKey: WORKER, outcome: "ended" as const, at: 200, runId: nextRun(), row: ROW };

    await noticeGatewaySessionEnd(facts, deps());
    await noticeGatewaySessionEnd(facts, deps());

    expect(mocks.deliver).toHaveBeenCalledTimes(1);
  });

  // The lead sent the message whose run failed, and `session-input/sender-notice.ts` told it first, under the same key.
  it("wakes sessions waiting on a death whose line the lead's queue already holds", async () => {
    mocks.deliver.mockResolvedValueOnce({ deliveryId: "d1", status: "duplicate" });

    await noticeGatewaySessionEnd(
      { sessionKey: WORKER, outcome: "died", died: "run-failed", at: 205, runId: nextRun(), row: ROW },
      deps(),
    );

    expect(mocks.deliver).toHaveBeenCalledTimes(1);
    expect(mocks.append).not.toHaveBeenCalled();
    expect(mocks.wakeSessionEnd).toHaveBeenCalledTimes(1);
    expect(managerToldSince(WORKER, 0)).toBe(true);
  });
});

describe("chats moved to the Trash", () => {
  it("tell each moved session's manager that stays outside the Trash, and no manager moved with it", async () => {
    const BELOW = "agent:writer:subagent:a2a-below";
    mocks.rows = { [LEAD]: {}, [WORKER]: ROW, [BELOW]: { parentSessionKey: WORKER, label: "below" } };

    const told = noticeSessionsClosed([WORKER, BELOW]);
    // The move frees the label next; the line keeps the one its manager knew.
    mocks.rows[WORKER] = { ...ROW, label: "w1~9e20741a" };
    await told;

    expect(mocks.append.mock.calls.map(([params]) => params.sessionKey)).toEqual([LEAD]);
    expect(mocks.append.mock.calls[0]?.[0]?.text).toContain('"w1" (');
    expect(mocks.append.mock.calls[0]?.[0]).toMatchObject({ type: "session-end", data: { outcome: "closed" } });
    expect(mocks.deliver).not.toHaveBeenCalled();
  });
});

describe("a teammate's session", () => {
  it("is one below a lead with no announce or relay of its own, placed or not", () => {
    expect(isTeammateSession(WORKER, ROW)).toBe(true);
    expect(isTeammateSession(WORKER, { parentSessionKey: LEAD, arcTeam: "build", role: "worker" } as never)).toBe(true);
  });

  it("is not a sessions_spawn child, a harness, a scheduled run or a chat with no lead", () => {
    expect(isTeammateSession(SPAWNED, { spawnedBy: LEAD })).toBe(false);
    expect(isTeammateSession("agent:codex:acp:h1", { spawnedBy: LEAD })).toBe(false);
    expect(isTeammateSession(WORKER, { parentSessionKey: LEAD, acp: { agent: "codex" } as never })).toBe(false);
    expect(isTeammateSession("agent:main:cron:nightly", { spawnedBy: LEAD })).toBe(false);
    expect(isTeammateSession("agent:main:main", {})).toBe(false);
    expect(isTeammateSession(WORKER, undefined)).toBe(false);
  });
});

// Live on instance.example.com, 22 Nov 2026: a Claude Code session main started wrote no journal entry of its own, so arc-live's
// picker never listed its tree. A harness another session started has its runs on the journal's record, as a
// teammate's are, though its end is still told its own way (`isTeammateSession` stays false for it).
describe("whose runs the runtime journals", () => {
  it("is a teammate's session and a harness another session started", () => {
    expect(journalsItsRuns(WORKER, ROW)).toBe(true);
    expect(journalsItsRuns("agent:claude:acp:h1", { spawnedBy: LEAD })).toBe(true);
    expect(journalsItsRuns(WORKER, { parentSessionKey: LEAD, acp: { agent: "codex" } as never })).toBe(true);
    expect(isTeammateSession("agent:claude:acp:h1", { spawnedBy: LEAD })).toBe(false);
  });

  it("is not a harness chat the operator opened, a sessions_spawn child, a scheduled run or the main chat", () => {
    expect(journalsItsRuns("agent:claude:acp:h1", {})).toBe(false);
    expect(journalsItsRuns(SPAWNED, { spawnedBy: LEAD })).toBe(false);
    expect(journalsItsRuns("agent:main:cron:nightly", { spawnedBy: LEAD })).toBe(false);
    expect(journalsItsRuns("agent:main:main", {})).toBe(false);
    expect(journalsItsRuns("agent:claude:acp:h1", undefined)).toBe(false);
  });
});

describe("a coding harness's run that ends without a resume", () => {
  const HARNESS = "agent:claude:acp:h1";
  const ACP: SessionAcpMeta = {
    backend: "acpx",
    agent: "claude",
    runtimeSessionName: "r",
    mode: "persistent",
    state: "error",
    lastActivityAt: 150,
  };
  const HARNESS_ROW: SessionEndRow = { parentSessionKey: LEAD, label: "coder", startedAt: 100, acp: ACP };

  beforeEach(() => {
    mocks.rows = { [LEAD]: {}, [HARNESS]: HARNESS_ROW };
  });

  it.each([
    ["crashes, is killed or fails in acpx: the run's own failure", { died: "run-failed" as const }],
    ["is cut short by a gateway restart that nothing resumed after", { died: "restart" as const }],
  ])("tells its manager when it %s", async (_case, death) => {
    await noticeGatewaySessionEnd(
      { sessionKey: HARNESS, outcome: "died", at: 200, runId: nextRun(), row: HARNESS_ROW, ...death },
      deps(),
    );

    expect(mocks.deliver).toHaveBeenCalledTimes(1);
    expect(mocks.deliver.mock.calls[0]?.[0]).toMatchObject({
      sessionKey: LEAD,
      input: { type: "session-end", data: { sessionKey: HARNESS, outcome: "died" } },
    });
  });

  it("tells it in the words every session's end is told in", async () => {
    await noticeGatewaySessionEnd(
      { sessionKey: HARNESS, outcome: "died", died: "run-failed", at: 200, runId: nextRun(), row: HARNESS_ROW },
      deps(),
    );

    const text = (mocks.deliver.mock.calls[0]?.[0] as { input: { text: string } } | undefined)?.input.text;
    expect(text).toBe(
      `The session "coder" (${HARNESS}), below you, died at ${new Date(200).toISOString()}: its run failed. It sent you no message in that run.`,
    );
  });

  it("tells it nothing when a turn merely ends: a harness is idle between turns and speaks for itself", async () => {
    await noticeGatewaySessionEnd(
      { sessionKey: HARNESS, outcome: "ended", at: 200, runId: nextRun(), row: HARNESS_ROW },
      deps(),
    );

    expect(mocks.deliver).not.toHaveBeenCalled();
    expect(mocks.append).not.toHaveBeenCalled();
  });

  it("tells it a halt, as a line that starts no turn", async () => {
    await noticeHaltedSessionStopped({ sessionKey: HARNESS, stoppedAtMs: 300 });

    expect(mocks.deliver).not.toHaveBeenCalled();
    expect(mocks.append).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionKey: LEAD,
        type: "session-end",
        data: expect.objectContaining({ outcome: "stopped" }),
      }),
    );
  });

  describe("whose task someone else cut short", () => {
    // The relay says nothing of a cut turn; the end notice tells it, and the
    // wait before it is the Trash's (`settleCut`), stood in for here.
    const cutDeps = () => ({ ...deps(), settleCut: async () => {} });
    const ROW_WITH_ID: SessionEndRow = { ...HARNESS_ROW, sessionId: "s1" };
    const cut = (runId: string, why: "stop" | "new-message") => ({
      sessionKey: HARNESS,
      outcome: "stopped" as const,
      stoppedBy: "operator",
      cut: why,
      at: 200,
      runId,
      startedBy: { sessionKey: LEAD },
      row: ROW_WITH_ID,
    });

    it.each([
      ["the operator's Stop", "stop" as const],
      ["the operator's new message", "new-message" as const],
    ])("wakes the manager once, past its queue, for %s", async (_case, why) => {
      const runId = nextRun();
      await noticeGatewaySessionEnd(cut(runId, why), cutDeps());
      await noticeGatewaySessionEnd(cut(runId, why), cutDeps());

      expect(mocks.append).not.toHaveBeenCalled();
      expect(mocks.deliver).toHaveBeenCalledTimes(1);
      expect(mocks.deliver.mock.calls[0]?.[0]).toMatchObject({
        sessionKey: LEAD,
        steerMode: "interrupt",
        input: {
          kind: "system",
          type: "session-end",
          rollupKey: `session-end:${HARNESS}`,
          data: { sessionKey: HARNESS, outcome: "stopped", stoppedBy: "operator", cut: why },
        },
      });
    });

    it("settles the end as of the cut and marks nobody told, so the turn after it is still told if it dies", async () => {
      const before = Date.now();
      await noticeGatewaySessionEnd(cut(nextRun(), "new-message"), {
        ...deps(),
        // The wait before the line: the newer message's turn starts meanwhile.
        settleCut: async () => {
          await new Promise((resolve) => setTimeout(resolve, 20));
        },
      });
      const replacementStartedAt = Date.now();
      mocks.deliver.mockClear();

      expect(endSettledSince(HARNESS, before)).toBe(true);
      expect(endSettledSince(HARNESS, replacementStartedAt)).toBe(false);
      expect(managerToldSince(HARNESS, 0)).toBe(false);
      await noticeGatewaySessionEnd(
        {
          sessionKey: HARNESS,
          outcome: "died",
          died: "run-failed",
          at: replacementStartedAt + 1,
          runId: nextRun(),
          row: { ...HARNESS_ROW, startedAt: replacementStartedAt },
        },
        deps(),
      );
      expect(mocks.deliver).toHaveBeenCalledTimes(1);
      expect(mocks.deliver.mock.calls[0]?.[0]).toMatchObject({ input: { data: { outcome: "died" } } });
    });

    it("says nothing once its chat is in the Trash: the Trash stops it first, and its closed line tells it", async () => {
      mocks.trashed.add(HARNESS);

      await noticeGatewaySessionEnd(cut(nextRun(), "stop"), cutDeps());

      expect(mocks.deliver).not.toHaveBeenCalled();
      expect(mocks.append).not.toHaveBeenCalled();
      expect(endSettledSince(HARNESS, 0)).toBe(true);
    });

    it("says nothing when the Trash moved it after its Stop, though a purge took its Trash row since", async () => {
      await noticeSessionsClosed([HARNESS]);
      mocks.append.mockClear();

      await noticeGatewaySessionEnd({ ...cut(nextRun(), "stop"), at: Date.now() }, cutDeps());

      expect(mocks.deliver).not.toHaveBeenCalled();
      expect(mocks.append).not.toHaveBeenCalled();
    });
  });

  it("does not tell it again when the spawn's relay already told this failure", async () => {
    noteManagerTold(HARNESS, 180);

    await noticeGatewaySessionEnd(
      { sessionKey: HARNESS, outcome: "died", died: "run-failed", at: 200, runId: nextRun(), row: HARNESS_ROW },
      deps(),
    );

    expect(mocks.deliver).not.toHaveBeenCalled();
    expect(mocks.append).not.toHaveBeenCalled();
  });

  it("tells a failure the relay told about an earlier run", async () => {
    noteManagerTold(HARNESS, 50);

    await noticeGatewaySessionEnd(
      { sessionKey: HARNESS, outcome: "died", died: "run-failed", at: 200, runId: nextRun(), row: HARNESS_ROW },
      deps(),
    );

    expect(mocks.deliver).toHaveBeenCalledTimes(1);
  });

  it("tells it nothing while the harness waits for an account to reset: it has not died", async () => {
    const waiting: SessionEndRow = {
      ...HARNESS_ROW,
      acp: { ...ACP, waiting: { until: 9_000, since: 190, reason: "all-accounts-resting" } },
    };
    mocks.rows[HARNESS] = waiting;

    await noticeGatewaySessionEnd(
      { sessionKey: HARNESS, outcome: "died", died: "run-failed", at: 200, runId: nextRun(), row: waiting },
      deps(),
    );

    expect(mocks.deliver).not.toHaveBeenCalled();
  });

  it("is told as died after the heartbeat resumed it: a resume is no end, and marks nothing told or settled", async () => {
    await noticeGatewaySessionEnd(
      { sessionKey: HARNESS, outcome: "resumed", resumed: "orphan", at: 150, row: HARNESS_ROW },
      deps(),
    );
    expect(mocks.append).toHaveBeenCalledTimes(1);
    expect(managerToldSince(HARNESS, 0)).toBe(false);
    expect(endSettledSince(HARNESS, 0)).toBe(false);

    // The resumed turn fails. The row's `startedAt` is older than the resume's line.
    await noticeGatewaySessionEnd(
      { sessionKey: HARNESS, outcome: "died", died: "run-failed", at: 200, runId: nextRun(), row: HARNESS_ROW },
      deps(),
    );

    expect(mocks.deliver).toHaveBeenCalledTimes(1);
    expect(mocks.deliver.mock.calls[0]?.[0]).toMatchObject({
      sessionKey: LEAD,
      input: { type: "session-end", data: { sessionKey: HARNESS, outcome: "died" } },
    });
    expect(endSettledSince(HARNESS, 0)).toBe(true);
  });

  it("has its end settled when boot recovery gives it up, before the line lands: the heartbeat must not resume it meanwhile", async () => {
    mocks.rows[HARNESS] = { ...HARNESS_ROW, acp: { ...ACP, state: "running" } };
    // Nothing after the decision comes back yet: the record, then the line behind the manager's own turn.
    mocks.lifecycle.mockReturnValue(new Promise<void>(() => {}));

    void noticeRecoveryGaveUp({ sessionKey: HARNESS, runId: nextRun(), interruptedAt: 150 });
    await new Promise<void>((resolve) => setImmediate(resolve));

    expect(mocks.deliver).not.toHaveBeenCalled();
    expect(mocks.append).not.toHaveBeenCalled();
    expect(endSettledSince(HARNESS, 150)).toBe(true);
  });

  it("tells it nothing when it has no manager: the operator's own chat shows its failure", async () => {
    const lone: SessionEndRow = { label: "mine", startedAt: 100, acp: ACP };
    mocks.rows[HARNESS] = lone;

    await noticeGatewaySessionEnd(
      { sessionKey: HARNESS, outcome: "died", died: "run-failed", at: 200, runId: nextRun(), row: lone },
      deps(),
    );

    expect(mocks.deliver).not.toHaveBeenCalled();
  });
});

describe("waking sessions waiting on a session (S3)", () => {
  it("calls wakeSessionEndWaiters for died and closed, and not for a non-harness ended, stopped or resumed", async () => {
    await noticeGatewaySessionEnd(
      { sessionKey: WORKER, outcome: "ended", at: 200, runId: nextRun(), row: ROW },
      deps(),
    );
    await noticeGatewaySessionEnd(
      { sessionKey: WORKER, outcome: "stopped", stoppedBy: "operator", at: 201, runId: nextRun(), row: ROW },
      deps(),
    );
    await noticeGatewaySessionEnd(
      { sessionKey: WORKER, outcome: "resumed", resumed: "orphan", at: 202, runId: nextRun(), row: ROW },
      deps(),
    );
    expect(mocks.wakeSessionEnd).not.toHaveBeenCalled();

    await noticeGatewaySessionEnd(
      { sessionKey: WORKER, outcome: "died", died: "run-failed", at: 203, runId: nextRun(), row: ROW },
      deps(),
    );
    expect(mocks.wakeSessionEnd).toHaveBeenCalledTimes(1);
    expect(mocks.wakeSessionEnd).toHaveBeenLastCalledWith({
      sessionKey: WORKER,
      outcome: "died",
      label: "w1",
      died: "run-failed",
    });

    await noticeGatewaySessionEnd({ sessionKey: WORKER, outcome: "closed", at: 204, row: ROW }, deps());
    expect(mocks.wakeSessionEnd).toHaveBeenCalledTimes(2);
    expect(mocks.wakeSessionEnd).toHaveBeenLastCalledWith({
      sessionKey: WORKER,
      outcome: "closed",
      label: "w1",
    });
  });

  it("wakes waiters when a coding harness's turn ends cleanly, by its key or its row, and not when it is stopped", async () => {
    const HARNESS_KEY = "agent:claude:acp:h-wait";
    const harnessRow = { spawnedBy: LEAD, label: "coder" };
    mocks.rows = { [LEAD]: {}, [HARNESS_KEY]: harnessRow };

    await noticeGatewaySessionEnd(
      { sessionKey: HARNESS_KEY, outcome: "ended", at: 300, runId: nextRun(), row: harnessRow },
      deps(),
    );
    expect(mocks.wakeSessionEnd).toHaveBeenCalledTimes(1);
    expect(mocks.wakeSessionEnd).toHaveBeenLastCalledWith({
      sessionKey: HARNESS_KEY,
      outcome: "ended",
      label: "coder",
    });

    // A harness known by its row's acp meta under a non-acp key counts the same.
    const rowHarness = { ...ROW, acp: { agent: "codex" } as never };
    await noticeGatewaySessionEnd(
      { sessionKey: WORKER, outcome: "ended", at: 301, runId: nextRun(), row: rowHarness },
      deps(),
    );
    expect(mocks.wakeSessionEnd).toHaveBeenCalledTimes(2);
    expect(mocks.wakeSessionEnd).toHaveBeenLastCalledWith({ sessionKey: WORKER, outcome: "ended", label: "w1" });

    await noticeGatewaySessionEnd(
      {
        sessionKey: HARNESS_KEY,
        outcome: "stopped",
        stoppedBy: "operator",
        at: 302,
        runId: nextRun(),
        row: harnessRow,
      },
      deps(),
    );
    await noticeGatewaySessionEnd(
      { sessionKey: HARNESS_KEY, outcome: "resumed", resumed: "orphan", at: 303, runId: nextRun(), row: harnessRow },
      deps(),
    );
    expect(mocks.wakeSessionEnd).toHaveBeenCalledTimes(2);
  });

  it("wakes waiters for every session moved to the Trash, including ones moved alongside their lead", async () => {
    const BELOW = "agent:writer:subagent:a2a-below";
    mocks.rows = { [LEAD]: {}, [WORKER]: ROW, [BELOW]: { parentSessionKey: WORKER, label: "below" } };

    await noticeSessionsClosed([WORKER, BELOW]);

    expect(mocks.wakeSessionEnd).toHaveBeenCalledTimes(2);
    expect(mocks.wakeSessionEnd).toHaveBeenNthCalledWith(1, {
      sessionKey: WORKER,
      outcome: "closed",
      label: "w1",
    });
    expect(mocks.wakeSessionEnd).toHaveBeenNthCalledWith(2, {
      sessionKey: BELOW,
      outcome: "closed",
      label: "below",
    });
  });
});
