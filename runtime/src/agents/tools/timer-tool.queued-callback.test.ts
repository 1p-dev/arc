import { describe, expect, it, vi } from "vitest";
import type { PlayerOneConfig } from "../../config/config.js";
import { createTimerTool } from "./timer-tool.js";

/**
 * T-aadc9215833d. On 20 Nov 2026 a one-shot timer due at 11:18 was missing
 * from `timer list` at 11:30 and reached its chat at 11:36. A one-shot's cron
 * job is deleted the moment its callback is queued for the chat, and a chat in
 * a long turn takes it only when that turn ends: in between, `cron.list` has
 * no job for it and the timer looked gone. These pin that a fired callback
 * still waiting for its chat stays in the list, says it is waiting, and that a
 * load-governor deferral is shown too.
 */

const CONFIG = { agents: { list: [{ id: "main", default: true }] } } as PlayerOneConfig;
const SESSION_KEY = "agent:main:aa:project-chat";
const DUE = Date.parse("2026-11-20T10:18:00.000Z");
const NOW = DUE + 12 * 60_000;

function createHarness(params: { jobs?: unknown[]; callbacks?: unknown[] | Error }) {
  const callGatewayTool = vi.fn(async (method: string, _opts: unknown, args: Record<string, unknown>) => {
    if (method === "cron.list") {
      return { jobs: params.jobs ?? [], nextOffset: null };
    }
    if (method === "cron.callbacks") {
      if (params.callbacks instanceof Error) {
        throw params.callbacks;
      }
      return args.sessionKey === SESSION_KEY ? { callbacks: params.callbacks ?? [] } : { callbacks: [] };
    }
    if (method === "cron.remove") {
      return { removed: true };
    }
    return {};
  });
  const tool = createTimerTool(
    { agentSessionKey: SESSION_KEY, config: CONFIG },
    { callGatewayTool: callGatewayTool as never, nowMs: () => NOW },
  );
  return { tool, callGatewayTool };
}

const QUEUED = {
  timerId: "867bd982-d18d-47c8-846a-3f648f3f17bf",
  occurrence: 1,
  repeatCount: 1,
  uiMessage: "Checking the PR webhook again",
  scheduledAtMs: DUE,
  firedAtMs: DUE + 2_000,
  queuedAtMs: DUE + 2_000,
  taken: false,
};

describe("timer list: a fired callback still waiting for its chat", () => {
  it("lists a one-shot whose job is gone but whose callback has not reached the chat", async () => {
    const { tool, callGatewayTool } = createHarness({ callbacks: [QUEUED] });

    const result = await tool.execute("timer-call", { action: "list" });

    expect(callGatewayTool).toHaveBeenCalledWith("cron.callbacks", { timeoutMs: 30_000 }, { sessionKey: SESSION_KEY });
    expect(result.details).toEqual(
      expect.objectContaining({
        status: "ok",
        count: 1,
        timers: [
          expect.objectContaining({
            timerId: QUEUED.timerId,
            name: "Timer: Checking the PR webhook again",
            status: "waiting-for-chat",
            dueAt: "2026-11-20T10:18:00.000Z",
            firedAt: "2026-11-20T10:18:02.000Z",
            lateSeconds: 720,
            completedCallbacks: 0,
            repeatCount: 1,
          }),
        ],
      }),
    );
  });

  it("puts a repeating timer's queued callback on its pending entry, not beside it", async () => {
    const { tool } = createHarness({
      jobs: [
        {
          id: "rep-1",
          name: "Timer: poll",
          sessionKey: SESSION_KEY,
          schedule: { kind: "every", everyMs: 600_000 },
          payload: { kind: "sessionInput", maxRuns: 3 },
          state: { nextRunAtMs: DUE + 600_000, completedRuns: 1 },
        },
      ],
      callbacks: [{ ...QUEUED, timerId: "rep-1", repeatCount: 3 }],
    });

    const result = await tool.execute("timer-call", { action: "list" });
    const details = result.details as { count: number; timers: Array<Record<string, unknown>> };

    expect(details.count).toBe(1);
    expect(details.timers[0]).toEqual(
      expect.objectContaining({
        timerId: "rep-1",
        status: "pending",
        waitingCallback: expect.objectContaining({ status: "waiting-for-chat", dueAt: "2026-11-20T10:18:00.000Z" }),
      }),
    );
  });

  it("says when the load governor has deferred a timer, and until when", async () => {
    const { tool } = createHarness({
      jobs: [
        {
          id: "late-1",
          name: "Timer: later",
          sessionKey: SESSION_KEY,
          schedule: { kind: "at", at: new Date(DUE).toISOString() },
          payload: { kind: "sessionInput", maxRuns: 1 },
          state: {
            nextRunAtMs: NOW + 60_000,
            governorDeferredAtMs: DUE,
            governorDeferredReason: "memory-high",
          },
        },
      ],
    });

    const result = await tool.execute("timer-call", { action: "list" });
    const details = result.details as { timers: Array<Record<string, unknown>> };

    expect(details.timers[0]).toEqual(
      expect.objectContaining({
        timerId: "late-1",
        status: "deferred-by-load-governor",
        nextCallbackAt: new Date(NOW + 60_000).toISOString(),
        deferredReason: "memory-high",
      }),
    );
  });

  it("still lists the scheduled timers when the queue cannot be read, and says so", async () => {
    const { tool } = createHarness({
      jobs: [
        {
          id: "t-1",
          sessionKey: SESSION_KEY,
          schedule: { kind: "at" },
          payload: { kind: "sessionInput", maxRuns: 1 },
          state: { nextRunAtMs: NOW + 1 },
        },
      ],
      callbacks: new Error("gateway timeout"),
    });

    const result = await tool.execute("timer-call", { action: "list" });

    expect(result.details).toEqual(
      expect.objectContaining({
        count: 1,
        waitingCallbacksUnknown: true,
        timers: [expect.objectContaining({ timerId: "t-1" })],
      }),
    );
  });

  it("tells a cancel of a fired one-shot that its callback is already on its way", async () => {
    const { tool, callGatewayTool } = createHarness({ callbacks: [QUEUED] });

    await expect(tool.execute("timer-call", { action: "cancel", timer_id: QUEUED.timerId })).rejects.toThrow(
      /already fired/,
    );
    expect(callGatewayTool).not.toHaveBeenCalledWith("cron.remove", expect.anything(), expect.anything());
  });
});
