import { describe, expect, it, vi } from "vitest";
import type { OpenClawConfig } from "../../config/config.js";
import { createTimerTool } from "./timer-tool.js";

const CONFIG = {
  agents: { list: [{ id: "main", default: true }] },
} as OpenClawConfig;
const SESSION_KEY = "agent:main:aa:project-chat";
const NOW = Date.parse("2026-07-23T12:00:00.000Z");

function createHarness() {
  const callGatewayTool = vi.fn().mockResolvedValue({
    id: "timer-1",
    state: { nextRunAtMs: NOW + 60_000 },
  });
  const tool = createTimerTool(
    { agentSessionKey: SESSION_KEY, config: CONFIG },
    { callGatewayTool, nowMs: () => NOW },
  );
  return { tool, callGatewayTool };
}

describe("timer tool", () => {
  it("reserves polling for conditions without an event-driven wake path", () => {
    const { tool } = createHarness();

    expect(tool.description).toContain(
      "a background command, process or external condition that will not emit its own completion event",
    );
    expect(tool.description).toContain(
      "Never poll jobs, tasks, workers, delegated agents or Flowdown builds",
    );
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
        sessionTarget: `session:${SESSION_KEY}`,
        schedule: { kind: "at", at: "2026-07-23T12:01:00.000Z" },
        deleteAfterRun: true,
        payload: {
          kind: "sessionInput",
          systemMessage: "Check whether the server started, then report the current result.",
          uiMessage: "Checking the server again now",
          maxRuns: 1,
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

  it("uses a bounded interval and auto-cleanup count for polling", async () => {
    const { tool, callGatewayTool } = createHarness();

    expect(tool.description).toContain("For stop-on-condition polling, use a one-shot callback");
    expect(tool.description).toContain("repeating callbacks cannot be cancelled from chat");
    expect(
      (tool.parameters as { properties?: { repeat_count?: { description?: string } } }).properties
        ?.repeat_count?.description,
    ).toContain(
      "schedule another one-shot callback only after confirming the condition is still pending",
    );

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
});
