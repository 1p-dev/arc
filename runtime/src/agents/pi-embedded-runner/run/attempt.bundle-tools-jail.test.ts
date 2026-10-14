/**
 * A sandboxed run builds NEITHER bundle tool runtime.
 *
 * A plugin bundle's MCP and LSP servers are processes on the HOST, started by
 * the gateway as the gateway's user: outside every jail by definition. The
 * attempt appended their tools AFTER the per-turn allow-list and built its
 * dispatch set from the combined list, so the jail floor, the open allow-list
 * and the no-tools sentinel never saw them, and nothing on the runner's path
 * asks the jail's reachability gate (`isToolReachableBySandboxAgent` is called
 * by the HTTP tools-invoke route and a checker tool, never by the runner). On
 * an instance whose operator installed such a bundle, a jailed agent, a
 * stranger's on a public link included, was handed a host process to call.
 * Found by the independent review of the public link endpoint (`{08r2}`, P1).
 *
 * The run is stopped at `beforeSessionAccess`, which sits after the tools are
 * assembled and before anything is opened, so the case runs the REAL attempt
 * up to the decision and no further.
 */

import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createPiToolsSandboxContext } from "../../test-helpers/pi-tools-sandbox-context.js";
import {
  cleanupTempPaths,
  getHoisted,
  loadRunEmbeddedAttempt,
  resetEmbeddedAttemptHarness,
  testModel,
} from "./attempt.spawn-workspace.test-support.js";

const hoisted = getHoisted();
const STOP = "stopped after the tools were assembled";

describe("runEmbeddedAttempt and a plugin bundle's host-side tool servers", () => {
  const tempPaths: string[] = [];

  beforeEach(() => {
    resetEmbeddedAttemptHarness();
  });

  afterEach(async () => {
    await cleanupTempPaths(tempPaths);
  });

  async function runUntilTheToolsAreAssembled(sessionKey: string): Promise<void> {
    const workspaceDir = await fs.mkdtemp(path.join(os.tmpdir(), "player-one-bundle-jail-workspace-"));
    const agentDir = await fs.mkdtemp(path.join(os.tmpdir(), "player-one-bundle-jail-agent-"));
    tempPaths.push(workspaceDir, agentDir);
    const runEmbeddedAttempt = await loadRunEmbeddedAttempt();
    await expect(
      runEmbeddedAttempt({
        sessionId: "bundle-jail",
        sessionKey,
        sessionFile: path.join(workspaceDir, "bundle-jail.jsonl"),
        workspaceDir,
        agentDir,
        config: {},
        prompt: "hello",
        timeoutMs: 10_000,
        runId: "run-bundle-jail",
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

  it("builds both for a run that is not sandboxed (the control)", async () => {
    hoisted.resolveSandboxContextMock.mockResolvedValue(null);
    await runUntilTheToolsAreAssembled("agent:main:main");
    expect(hoisted.createBundleMcpToolRuntimeMock).toHaveBeenCalledTimes(1);
    expect(hoisted.createBundleLspToolRuntimeMock).toHaveBeenCalledTimes(1);
  });

  it("builds neither for a sandboxed run, so no host process is offered to a jailed agent or spawned for one", async () => {
    const workspaceDir = await fs.mkdtemp(path.join(os.tmpdir(), "player-one-bundle-jail-sandbox-"));
    tempPaths.push(workspaceDir);
    hoisted.resolveSandboxContextMock.mockResolvedValue(
      createPiToolsSandboxContext({
        workspaceDir,
        agentWorkspaceDir: workspaceDir,
        workspaceAccess: "rw",
        tools: { allow: ["read"], deny: [] },
        sessionKey: "agent:shopbot:a2a:0123456789abcdef",
      }),
    );
    await runUntilTheToolsAreAssembled("agent:shopbot:a2a:0123456789abcdef");
    expect(hoisted.createBundleMcpToolRuntimeMock).not.toHaveBeenCalled();
    expect(hoisted.createBundleLspToolRuntimeMock).not.toHaveBeenCalled();
  });
});
