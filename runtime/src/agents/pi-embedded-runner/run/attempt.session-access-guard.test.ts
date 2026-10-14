import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  cleanupTempPaths,
  getHoisted,
  loadRunEmbeddedAttempt,
  resetEmbeddedAttemptHarness,
  testModel,
} from "./attempt.spawn-workspace.test-support.js";

const hoisted = getHoisted();

describe("runEmbeddedAttempt session access guard", () => {
  const tempPaths: string[] = [];

  beforeEach(() => {
    resetEmbeddedAttemptHarness();
  });

  afterEach(async () => {
    await cleanupTempPaths(tempPaths);
  });

  it("rechecks authority after the transcript lock and before repair or open", async () => {
    const workspaceDir = await fs.mkdtemp(path.join(os.tmpdir(), "player-one-guard-workspace-"));
    const agentDir = await fs.mkdtemp(path.join(os.tmpdir(), "player-one-guard-agent-"));
    tempPaths.push(workspaceDir, agentDir);
    const order: string[] = [];
    hoisted.acquireSessionWriteLockMock.mockImplementationOnce(async () => {
      order.push("lock");
      return { release: async () => {} };
    });
    hoisted.repairSessionFileIfNeededMock.mockImplementationOnce(async () => {
      order.push("repair");
    });
    const beforeSessionAccess = vi.fn(async () => {
      order.push("guard");
      throw new Error("session generation changed while queued");
    });
    const runEmbeddedAttempt = await loadRunEmbeddedAttempt();

    await expect(
      runEmbeddedAttempt({
        sessionId: "queued-generation",
        sessionKey: "agent:passthrough:openai:queued-reset",
        sessionFile: path.join(workspaceDir, "queued-generation.jsonl"),
        workspaceDir,
        agentDir,
        config: {},
        prompt: "hello",
        timeoutMs: 10_000,
        runId: "run-queued-generation",
        provider: "openai",
        modelId: "gpt-test",
        model: testModel,
        authStorage: {} as never,
        modelRegistry: {} as never,
        thinkLevel: "off",
        senderIsOwner: true,
        disableMessageTool: true,
        beforeSessionAccess,
      }),
    ).rejects.toThrow("session generation changed while queued");

    expect(order.at(-1)).toBe("guard");
    expect(hoisted.repairSessionFileIfNeededMock).not.toHaveBeenCalled();
    expect(hoisted.sessionManagerOpenMock).not.toHaveBeenCalled();
  });
});
