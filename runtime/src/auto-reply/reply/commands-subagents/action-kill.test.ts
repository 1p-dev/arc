import { beforeEach, describe, expect, it, vi } from "vitest";
import type { SubagentRunRecord } from "../../../agents/subagent-registry.js";
import type { PlayerOneConfig } from "../../../config/config.js";
import { handleSubagentsKillAction } from "./action-kill.js";
import type { SubagentsCommandContext } from "./shared.js";

const hoisted = vi.hoisted(() => ({
  killAllControlledSubagentRuns: vi.fn(),
  killControlledSubagentRun: vi.fn(),
}));

vi.mock("../../../agents/subagent-control.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../agents/subagent-control.js")>();
  return {
    ...actual,
    killAllControlledSubagentRuns: hoisted.killAllControlledSubagentRuns,
    killControlledSubagentRun: hoisted.killControlledSubagentRun,
  };
});

function makeRun(overrides?: Partial<SubagentRunRecord>): SubagentRunRecord {
  return {
    runId: "run-1",
    childSessionKey: "agent:worker:subagent:helper-1",
    requesterSessionKey: "agent:main:main",
    requesterDisplayKey: "main",
    controllerSessionKey: "agent:main:main",
    task: "check status",
    label: "helper",
    cleanup: "keep",
    createdAt: 1,
    startedAt: 1,
    ...overrides,
  };
}

function makeCtx(restTokens: string[], runs: SubagentRunRecord[] = [makeRun()]): SubagentsCommandContext {
  return {
    params: {
      cfg: {} as PlayerOneConfig,
      sessionKey: "agent:main:main",
      command: {
        senderIsOwner: true,
        channel: "webchat",
      },
      ctx: {
        SessionKey: "agent:main:main",
      },
    } as SubagentsCommandContext["params"],
    handledPrefix: "/subagents",
    requesterKey: "agent:main:main",
    runs,
    restTokens,
  };
}

describe("handleSubagentsKillAction", () => {
  beforeEach(() => {
    hoisted.killAllControlledSubagentRuns.mockReset();
    hoisted.killControlledSubagentRun.mockReset();
  });

  it("stays silent on /subagents kill all when every stop completes cleanly", async () => {
    hoisted.killAllControlledSubagentRuns.mockResolvedValue({
      status: "ok",
      killed: 1,
      labels: ["helper"],
    });

    const result = await handleSubagentsKillAction(makeCtx(["all"]));

    expect(result).toEqual({ shouldContinue: false });
  });

  it("reports sessions with a turn still starting on /subagents kill all", async () => {
    hoisted.killAllControlledSubagentRuns.mockResolvedValue({
      status: "ok",
      killed: 0,
      labels: [],
      stillStarting: ["helper"],
    });

    const result = await handleSubagentsKillAction(makeCtx(["all"]));

    expect(result.shouldContinue).toBe(false);
    expect(result.reply?.text).toContain('A turn of "helper" is still starting and could not be cut');
    expect(result.reply?.text).toContain("stop it again in a moment");
  });

  it("reports failed stops and still-starting turns together on /subagents kill all", async () => {
    hoisted.killAllControlledSubagentRuns.mockResolvedValue({
      status: "ok",
      killed: 1,
      labels: ["worker-a"],
      failed: ["worker-b"],
      stillStarting: ["worker-c"],
    });

    const result = await handleSubagentsKillAction(makeCtx(["all"]));

    expect(result.shouldContinue).toBe(false);
    expect(result.reply?.text).toContain("Could not stop 1 session below (worker-b)");
    expect(result.reply?.text).toContain('A turn of "worker-c" is still starting and could not be cut');
  });

  it("reports still-starting descendants on a targeted /subagents kill when the target itself was stopped", async () => {
    hoisted.killControlledSubagentRun.mockResolvedValue({
      status: "ok",
      runId: "run-1",
      sessionKey: "agent:worker:subagent:helper-1",
      label: "helper",
      stillStarting: ["nested-worker"],
      text: "killed helper.",
    });

    const result = await handleSubagentsKillAction(makeCtx(["1"]));

    expect(result.shouldContinue).toBe(false);
    expect(result.reply?.text).toContain('A turn of "nested-worker" is still starting and could not be cut');
  });

  it("stays silent on a targeted /subagents kill when no stop gaps remain", async () => {
    hoisted.killControlledSubagentRun.mockResolvedValue({
      status: "ok",
      runId: "run-1",
      sessionKey: "agent:worker:subagent:helper-1",
      label: "helper",
      text: "killed helper.",
    });

    const result = await handleSubagentsKillAction(makeCtx(["1"]));

    expect(result).toEqual({ shouldContinue: false });
  });
});
