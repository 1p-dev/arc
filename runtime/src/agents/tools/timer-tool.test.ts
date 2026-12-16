import { describe, expect, it, vi } from "vitest";
import type { PlayerOneConfig } from "../../config/config.js";
import { createTimerTool } from "./timer-tool.js";

const CONFIG = {
  agents: { list: [{ id: "main", default: true }] },
} as PlayerOneConfig;
const SESSION_KEY = "agent:main:aa:project-chat";
const NOW = Date.parse("2026-07-23T12:00:00.000Z");

type GatewayResponses = {
  listPages?: Array<{ jobs: unknown[]; nextOffset: number | null }>;
};

function createHarness(responses?: GatewayResponses) {
  const listPages = [...(responses?.listPages ?? [{ jobs: [], nextOffset: null }])];
  const callGatewayTool = vi.fn(async (method: string) => {
    if (method === "cron.add") {
      return { id: "timer-1", state: { nextRunAtMs: NOW + 60_000 } };
    }
    if (method === "cron.list") {
      return listPages.length > 1 ? listPages.shift() : listPages[0];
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

function ownTimerJob(overrides?: Record<string, unknown>) {
  return {
    id: "timer-1",
    name: "Timer: check the deploy",
    sessionKey: SESSION_KEY,
    schedule: { kind: "every", everyMs: 30_000 },
    payload: { kind: "sessionInput", maxRuns: 5 },
    state: { nextRunAtMs: NOW + 30_000, completedRuns: 2 },
    ...overrides,
  };
}

describe("timer tool", () => {
  it("reserves polling for conditions without an event-driven wake path", () => {
    const { tool } = createHarness();

    expect(tool.description).toContain(
      "a background command, process or external condition that will not emit its own completion event",
    );
    expect(tool.description).toContain("Never poll jobs, tasks, workers, delegated agents or Flowdown builds");
  });

  it("schedules a one-shot callback into only the originating chat", async () => {
    const { tool, callGatewayTool } = createHarness();

    const result = await tool.execute("timer-call", {
      system_message: "Check whether the server started, then report the current result.",
      ui_message: "Checking the server again now",
      delay_seconds: 60,
    });

    expect(callGatewayTool).toHaveBeenCalledWith(
      "cron.add",
      { timeoutMs: 30_000 },
      expect.objectContaining({
        agentId: "main",
        sessionKey: SESSION_KEY,
        // The chat setting it made it (`agents/harness-permissions/job-maker.ts`).
        makerSessionKey: SESSION_KEY,
        sessionTarget: `session:${SESSION_KEY}`,
        schedule: { kind: "at", at: "2026-07-23T12:01:00.000Z" },
        deleteAfterRun: true,
        payload: {
          kind: "sessionInput",
          systemMessage: "Check whether the server started, then report the current result.",
          uiMessage: "Checking the server again now",
          maxRuns: 1,
          setBy: "agent",
        },
      }),
    );
    expect(result.details).toEqual(
      expect.objectContaining({
        status: "scheduled",
        timerId: "timer-1",
        recipient: "this chat",
        repeatCount: 1,
        survivesRestart: true,
      }),
    );
  });

  // The review of lane G (eddd3a0a5b), G2: a timer a scheduled turn sets is that turn's work too.
  it("stamps the jobs the turn setting it descends from as parentJobs", async () => {
    const callGatewayTool = vi.fn(async (method: string) =>
      method === "cron.add" ? { id: "timer-3", state: { nextRunAtMs: NOW + 60_000 } } : {},
    );
    const tool = createTimerTool(
      {
        agentSessionKey: SESSION_KEY,
        config: CONFIG,
        operatorDeviceTurn: {
          sessionKey: SESSION_KEY,
          origin: { origin: "operator", passedOn: false, scheduledJobs: ["job-w"] },
        },
      },
      { callGatewayTool: callGatewayTool as never, nowMs: () => NOW },
    );
    await tool.execute("timer-call", { system_message: "Check again.", ui_message: "Checking", delay_seconds: 60 });
    expect(callGatewayTool).toHaveBeenCalledWith(
      "cron.add",
      expect.anything(),
      expect.objectContaining({ makerSessionKey: SESSION_KEY, parentJobs: ["job-w"] }),
    );
  });

  // An unknown turn never becomes inside one hop on (T-inside-rule): a timer set in a turn the inside rule refuses for
  // its marks records no origin, so its callback is outside; an unmarked operator turn's timer records the operator.
  for (const [mark, recorded] of [
    ["doorDefault", undefined],
    ["unreadable", undefined],
    ["none", "operator"],
  ] as const) {
    it(`a timer set in an operator turn marked ${mark} records ${recorded ?? "no"} origin`, async () => {
      const callGatewayTool = vi.fn(async (method: string) =>
        method === "cron.add" ? { id: "timer-4", state: { nextRunAtMs: NOW + 60_000 } } : {},
      );
      const tool = createTimerTool(
        {
          agentSessionKey: SESSION_KEY,
          config: CONFIG,
          operatorDeviceTurn: {
            sessionKey: SESSION_KEY,
            origin: { origin: "operator", passedOn: false, ...(mark === "none" ? {} : { [mark]: true as const }) },
          },
        },
        { callGatewayTool: callGatewayTool as never, nowMs: () => NOW },
      );
      await tool.execute("timer-call", { system_message: "Check again.", ui_message: "Checking", delay_seconds: 60 });
      const add = callGatewayTool.mock.calls.find(([method]) => method === "cron.add") as unknown as [
        string,
        unknown,
        { payload?: { origin?: unknown } },
      ];
      expect(add[2].payload?.origin).toBe(recorded);
    });
  }

  it("records the channel route it was set from, so the callback answers there too", async () => {
    const callGatewayTool = vi.fn(async (method: string) =>
      method === "cron.add" ? { id: "timer-2", state: { nextRunAtMs: NOW + 60_000 } } : {},
    );
    const tool = createTimerTool(
      {
        agentSessionKey: SESSION_KEY,
        config: CONFIG,
        agentChannel: "telegram",
        agentAccountId: "default",
        agentTo: "telegram:123456",
        agentThreadId: 7,
      },
      { callGatewayTool: callGatewayTool as never, nowMs: () => NOW },
    );

    const result = await tool.execute("timer-call", {
      system_message: "Report on the process.",
      ui_message: "Checking the process",
      delay_seconds: 60,
    });

    expect(callGatewayTool).toHaveBeenCalledWith(
      "cron.add",
      { timeoutMs: 30_000 },
      expect.objectContaining({
        payload: {
          kind: "sessionInput",
          systemMessage: "Report on the process.",
          uiMessage: "Checking the process",
          maxRuns: 1,
          setBy: "agent",
          route: { channel: "telegram", to: "telegram:123456", accountId: "default", threadId: 7 },
        },
      }),
    );
    expect(result.details).toEqual(expect.objectContaining({ recipient: "this chat and telegram" }));
  });

  it("records no route for a turn with no external channel", async () => {
    const { tool, callGatewayTool } = createHarness();
    await tool.execute("timer-call", {
      system_message: "Report on the process.",
      ui_message: "Checking the process",
      delay_seconds: 60,
    });
    const calls = callGatewayTool.mock.calls as unknown as Array<
      [string, unknown, { payload: Record<string, unknown> }]
    >;
    const request = calls.find(([method]) => method === "cron.add");
    expect(request?.[2].payload).not.toHaveProperty("route");
  });

  it("uses a bounded interval and auto-cleanup count for polling", async () => {
    const { tool, callGatewayTool } = createHarness();

    expect(tool.description).toContain("For stop-on-condition polling, use a one-shot callback");
    expect(tool.description).toContain('"cancel" removes one by timer_id');
    expect(
      (tool.parameters as { properties?: { repeat_count?: { description?: string } } }).properties?.repeat_count
        ?.description,
    ).toContain("schedule another one-shot callback only after confirming the condition is still pending");

    await tool.execute("timer-call", {
      system_message: "Check the deployment status again.",
      ui_message: "Checking deployment status",
      delay_seconds: 30,
      repeat_count: 10,
    });

    expect(callGatewayTool).toHaveBeenCalledWith(
      "cron.add",
      { timeoutMs: 30_000 },
      expect.objectContaining({
        deleteAfterRun: undefined,
        schedule: { kind: "every", everyMs: 30_000, anchorMs: NOW },
        payload: expect.objectContaining({ maxRuns: 10 }),
      }),
    );
  });

  it("accepts far-future delays without an application-level upper bound", async () => {
    const { tool, callGatewayTool } = createHarness();

    await tool.execute("timer-call", {
      system_message: "Review this chat again.",
      ui_message: "Returning to this chat",
      delay_seconds: 365 * 24 * 60 * 60,
    });

    expect(callGatewayTool).toHaveBeenCalledOnce();
  });

  it("rejects unsafe delay and repeat bounds", async () => {
    const { tool, callGatewayTool } = createHarness();

    await expect(
      tool.execute("timer-call", {
        system_message: "Too soon",
        ui_message: "Too soon",
        delay_seconds: 1,
      }),
    ).rejects.toThrow("delay_seconds must be at least 2");
    await expect(
      tool.execute("timer-call", {
        system_message: "Too many",
        ui_message: "Too many",
        delay_seconds: 2,
        repeat_count: 11,
      }),
    ).rejects.toThrow("repeat_count must be an integer from 1 to 10");
    expect(callGatewayTool).not.toHaveBeenCalled();
  });

  it("cancels a pending timer belonging to this chat", async () => {
    const { tool, callGatewayTool } = createHarness({
      listPages: [{ jobs: [ownTimerJob()], nextOffset: null }],
    });

    const result = await tool.execute("timer-call", {
      action: "cancel",
      timer_id: "timer-1",
    });

    expect(callGatewayTool).toHaveBeenCalledWith("cron.remove", { timeoutMs: 30_000 }, { id: "timer-1" });
    expect(result.details).toEqual(
      expect.objectContaining({
        status: "canceled",
        isError: false,
        timerId: "timer-1",
        name: "Timer: check the deploy",
      }),
    );
    // The field is in the text the model reads, not only in `details`: the
    // shakedown's Spine lane reads it from the tool result as returned.
    const text = (result.content as Array<{ type: string; text?: string }>).find((b) => b.type === "text")?.text;
    expect(JSON.parse(text ?? "{}")).toMatchObject({ status: "canceled", isError: false, timerId: "timer-1" });
  });

  it("refuses to cancel jobs that are not this chat's timers", async () => {
    const { tool, callGatewayTool } = createHarness({
      listPages: [
        {
          jobs: [
            ownTimerJob({ id: "foreign-1", sessionKey: "agent:main:aa:other-chat" }),
            ownTimerJob({ id: "job-2", payload: { kind: "agentTurn" } }),
          ],
          nextOffset: null,
        },
      ],
    });

    await expect(tool.execute("timer-call", { action: "cancel", timer_id: "foreign-1" })).rejects.toThrow(
      "not found among this chat's pending timers",
    );
    await expect(tool.execute("timer-call", { action: "cancel", timer_id: "job-2" })).rejects.toThrow(
      "not found among this chat's pending timers",
    );
    expect(callGatewayTool).not.toHaveBeenCalledWith("cron.remove", expect.anything(), expect.anything());
  });

  it("requires timer_id for cancel", async () => {
    const { tool, callGatewayTool } = createHarness();

    await expect(tool.execute("timer-call", { action: "cancel" })).rejects.toThrow(/timer_id/);
    expect(callGatewayTool).not.toHaveBeenCalled();
  });

  it("lists only this chat's timers", async () => {
    const { tool } = createHarness({
      listPages: [
        {
          jobs: [
            ownTimerJob(),
            ownTimerJob({ id: "foreign-1", sessionKey: "agent:main:aa:other-chat" }),
            ownTimerJob({ id: "job-2", payload: { kind: "agentTurn" } }),
          ],
          nextOffset: null,
        },
      ],
    });

    const result = await tool.execute("timer-call", { action: "list" });

    expect(result.details).toEqual(
      expect.objectContaining({
        status: "ok",
        count: 1,
        timers: [
          expect.objectContaining({
            timerId: "timer-1",
            name: "Timer: check the deploy",
            nextCallbackAt: "2026-07-23T12:00:30.000Z",
            completedCallbacks: 2,
            repeatCount: 5,
            intervalSeconds: 30,
          }),
        ],
      }),
    );
  });

  it("follows cron.list pagination when scanning for this chat's timers", async () => {
    const { tool, callGatewayTool } = createHarness({
      listPages: [
        {
          jobs: [ownTimerJob({ id: "foreign-1", sessionKey: "agent:main:aa:other-chat" })],
          nextOffset: 200,
        },
        { jobs: [ownTimerJob()], nextOffset: null },
      ],
    });

    const result = await tool.execute("timer-call", {
      action: "cancel",
      timer_id: "timer-1",
    });

    expect(callGatewayTool).toHaveBeenCalledWith(
      "cron.list",
      { timeoutMs: 30_000 },
      expect.objectContaining({ offset: 0 }),
    );
    expect(callGatewayTool).toHaveBeenCalledWith(
      "cron.list",
      { timeoutMs: 30_000 },
      expect.objectContaining({ offset: 200 }),
    );
    expect(result.details).toEqual(expect.objectContaining({ status: "canceled", isError: false, timerId: "timer-1" }));
  });

  it("rejects unknown actions", async () => {
    const { tool, callGatewayTool } = createHarness();

    await expect(tool.execute("timer-call", { action: "pause" })).rejects.toThrow("Unknown action: pause");
    expect(callGatewayTool).not.toHaveBeenCalled();
  });

  describe("set_by", () => {
    it("documents set_by defaulting to agent and passing person when the person asked", () => {
      const { tool } = createHarness();
      const setBySchema = (tool.parameters as { properties?: { set_by?: { description?: string; enum?: string[] } } })
        .properties?.set_by;

      expect(tool.description).toContain('set_by defaults to "agent"');
      expect(tool.description).toContain('pass set_by:"person" only when the person asked');
      expect(setBySchema?.enum).toEqual(["agent", "person"]);
      expect(setBySchema?.description).toContain('"person"');
    });

    it("defaults setBy to agent when set_by is omitted", async () => {
      const { tool, callGatewayTool } = createHarness();

      const result = await tool.execute("timer-call", {
        system_message: "Check coder progress.",
        ui_message: "Coder check: repo search and seats",
        delay_seconds: 60,
      });

      expect(callGatewayTool).toHaveBeenCalledWith(
        "cron.add",
        { timeoutMs: 30_000 },
        expect.objectContaining({
          payload: expect.objectContaining({
            kind: "sessionInput",
            setBy: "agent",
          }),
        }),
      );
      expect(result.details).toEqual(expect.objectContaining({ setBy: "agent" }));
    });

    it("records setBy as person when the person asked for the reminder", async () => {
      const { tool, callGatewayTool } = createHarness();

      const result = await tool.execute("timer-call", {
        system_message: "Remind the user to check the oven.",
        ui_message: "Reminder: check the oven",
        delay_seconds: 300,
        set_by: "person",
      });

      expect(callGatewayTool).toHaveBeenCalledWith(
        "cron.add",
        { timeoutMs: 30_000 },
        expect.objectContaining({
          payload: expect.objectContaining({
            kind: "sessionInput",
            setBy: "person",
          }),
        }),
      );
      expect(result.details).toEqual(expect.objectContaining({ setBy: "person" }));
    });

    it("rejects unknown set_by values without calling cron.add", async () => {
      const { tool, callGatewayTool } = createHarness();

      await expect(
        tool.execute("timer-call", {
          system_message: "Check again.",
          ui_message: "Checking",
          delay_seconds: 60,
          set_by: "human",
        }),
      ).rejects.toThrow(/set_by/);
      expect(callGatewayTool).not.toHaveBeenCalled();
    });

    it("reports setBy on list, reading older jobs without it as agent", async () => {
      const { tool } = createHarness({
        listPages: [
          {
            jobs: [
              ownTimerJob({ id: "timer-legacy", payload: { kind: "sessionInput", maxRuns: 1 } }),
              ownTimerJob({ id: "timer-person", payload: { kind: "sessionInput", maxRuns: 1, setBy: "person" } }),
            ],
            nextOffset: null,
          },
        ],
      });

      const result = await tool.execute("timer-call", { action: "list" });

      expect(result.details).toEqual(
        expect.objectContaining({
          timers: [
            expect.objectContaining({ timerId: "timer-legacy", setBy: "agent" }),
            expect.objectContaining({ timerId: "timer-person", setBy: "person" }),
          ],
        }),
      );
    });
  });
});
