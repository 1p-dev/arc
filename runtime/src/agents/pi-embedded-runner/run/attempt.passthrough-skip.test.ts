import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resolveOrdinaryAgentPromptResources } from "../prompt-resource-policy.js";
import {
  cleanupTempPaths,
  getHoisted,
  loadRunEmbeddedAttempt,
  resetEmbeddedAttemptHarness,
  testModel,
} from "./attempt.spawn-workspace.test-support.js";

const hoisted = getHoisted();
const STOP = "stopped after tool and prompt setup";

describe("Step 2 passthrough embedded run skips unused tool and prompt resource assembly", () => {
  const tempPaths: string[] = [];

  beforeEach(() => {
    resetEmbeddedAttemptHarness();
  });

  afterEach(async () => {
    await cleanupTempPaths(tempPaths);
  });

  it("skips skill and bootstrap resolution for passthrough while preserving ordinary agents", async () => {
    const resolveSkills = vi.fn(() => "skills");
    const resolveBootstrap = vi.fn(async () => ({ bootstrapFiles: [], contextFiles: [] }));

    await expect(
      resolveOrdinaryAgentPromptResources({
        agentId: "passthrough",
        resolveSkills,
        resolveBootstrap,
      }),
    ).resolves.toBeNull();
    expect(resolveSkills).not.toHaveBeenCalled();
    expect(resolveBootstrap).not.toHaveBeenCalled();

    const ordinary = await resolveOrdinaryAgentPromptResources({
      agentId: "main",
      resolveSkills,
      resolveBootstrap,
    });
    expect(ordinary).not.toBeNull();
    expect(resolveSkills).toHaveBeenCalledTimes(1);
    expect(resolveBootstrap).toHaveBeenCalledTimes(1);
  });

  async function runUntilSetupComplete(sessionKey: string): Promise<void> {
    const workspaceDir = await fs.mkdtemp(path.join(os.tmpdir(), "player-one-passthrough-skip-ws-"));
    const agentDir = await fs.mkdtemp(path.join(os.tmpdir(), "player-one-passthrough-skip-agent-"));
    tempPaths.push(workspaceDir, agentDir);
    const runEmbeddedAttempt = await loadRunEmbeddedAttempt();
    // The origin the run holds from its start, as `runEmbeddedPiAgent` holds it before every attempt
    // (`run.ts`, `holdRunTurnOrigin`): the operator's own turn. A run with no held origin is outside.
    const { holdRunTurnOrigin, resetRunTurnOriginsForTest } = await import("../../turn-origin.js");
    resetRunTurnOriginsForTest();
    holdRunTurnOrigin("run-passthrough-skip", { origin: "operator", passedOn: false }, sessionKey);
    await expect(
      runEmbeddedAttempt({
        sessionId: "passthrough-skip",
        sessionKey,
        sessionFile: path.join(workspaceDir, "passthrough-skip.jsonl"),
        workspaceDir,
        agentDir,
        config: {},
        prompt: "summarize",
        timeoutMs: 10_000,
        runId: "run-passthrough-skip",
        provider: "openai",
        modelId: "gpt-test",
        model: testModel,
        authStorage: {} as never,
        modelRegistry: {} as never,
        thinkLevel: "off",
        senderIsOwner: false,
        disableMessageTool: true,
        beforeSessionAccess: async () => {
          throw new Error(STOP);
        },
      }),
    ).rejects.toThrow(STOP);
  }

  it("skips coding tools, bundle MCP/LSP runtimes, and bootstrap reads on agent:passthrough runs", async () => {
    hoisted.resolveSandboxContextMock.mockResolvedValue(null);
    await runUntilSetupComplete("agent:passthrough:openai:smart-fold-test");

    expect(hoisted.resolveBootstrapContextForRunMock).not.toHaveBeenCalled();
    expect(hoisted.createBundleMcpToolRuntimeMock).not.toHaveBeenCalled();
    expect(hoisted.createBundleLspToolRuntimeMock).not.toHaveBeenCalled();
    expect(hoisted.collectAllowedToolNamesMock).toHaveBeenCalledWith([]);
  });

  it("keeps full tool, bundle, and bootstrap setup on ordinary agent:main runs", async () => {
    hoisted.resolveSandboxContextMock.mockResolvedValue(null);
    await runUntilSetupComplete("agent:main:main");

    expect(hoisted.resolveBootstrapContextForRunMock).toHaveBeenCalledTimes(1);
    expect(hoisted.createBundleMcpToolRuntimeMock).toHaveBeenCalledTimes(1);
    expect(hoisted.createBundleLspToolRuntimeMock).toHaveBeenCalledTimes(1);
    expect(hoisted.collectAllowedToolNamesMock).toHaveBeenCalledWith(["sessions_spawn"]);
  });
});
