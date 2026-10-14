/**
 * The REAL attempt, with a tools phase that throws: a turn somebody else drives
 * is built with no tool, and the operator's own turn is built as it always was.
 *
 * `turn-tools-filter.test.ts` pins the decision and the jail floor's seven
 * withheld names; this pins that the attempt asks it, and that a bundle's
 * host-side tools, which the attempt appends after every filter, are withheld
 * on the same answer (the public endpoint review, N5 and P1). The run is
 * stopped at `beforeSessionAccess`, after the tools are assembled and before
 * anything is opened.
 *
 * The store, the open link and the hook runner are imported INSIDE the cases:
 * a static import would evaluate their module graph before the harness below
 * registers its mocks, and the attempt would then run on the real modules.
 */

import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { OpenTestHarness } from "../../../a2a/open/open.test-helpers.js";
import type { InputProvenance } from "../../../sessions/input-provenance.js";
import {
  cleanupTempPaths,
  getHoisted,
  loadRunEmbeddedAttempt,
  resetEmbeddedAttemptHarness,
  testModel,
} from "./attempt.spawn-workspace.test-support.js";

const hoisted = getHoisted();

async function loadDependencies() {
  const [admission, correlation, returnRoute, openHelpers, visitorIds, contexts, hooks, hookHelpers] =
    await Promise.all([
      import("../../../a2a/conversation/admission.js"),
      import("../../../a2a/conversation/correlation.js"),
      import("../../../a2a/conversation/return-route.js"),
      import("../../../a2a/open/open.test-helpers.js"),
      import("../../../a2a/open/visitor-ids.js"),
      import("../../../a2a/store/contexts.js"),
      import("../../../plugins/hooks.js"),
      import("../../../plugins/hooks.test-helpers.js"),
    ]);
  return {
    ...admission,
    ...correlation,
    ...returnRoute,
    ...openHelpers,
    ...visitorIds,
    ...contexts,
    ...hooks,
    ...hookHelpers,
  };
}
const STOP = "stopped after the tools were assembled";
const BUNDLE_TOOL = "bundle_probe";

describe("runEmbeddedAttempt when the tools phase throws", () => {
  const tempPaths: string[] = [];
  let harness: OpenTestHarness;

  beforeEach(async () => {
    resetEmbeddedAttemptHarness();
    const { createHookRunner, createMockPluginRegistry, startOpenTestHarness } = await loadDependencies();
    harness = await startOpenTestHarness({ prefix: "attempt-fail-closed-" });
    // The gateway's runner (`catchErrors: true`) with a tools phase that throws.
    const registry = createMockPluginRegistry([
      {
        hookName: "before_prompt_build",
        handler: () => {
          throw new Error("the tools phase broke");
        },
      },
    ]);
    hoisted.getGlobalHookRunnerMock.mockReturnValue(createHookRunner(registry, { catchErrors: true }));
    // An agent out of the jail, with a plugin bundle's host-side tool.
    hoisted.resolveSandboxContextMock.mockResolvedValue(null);
    hoisted.createBundleMcpToolRuntimeMock.mockResolvedValue({
      tools: [{ name: BUNDLE_TOOL }],
      dispose: async () => {},
    } as never);
  });

  afterEach(async () => {
    harness.dispose();
    await cleanupTempPaths(tempPaths);
  });

  async function toolsBuiltFor(sessionKey: string, inputProvenance?: InputProvenance): Promise<string[]> {
    const workspaceDir = await fs.mkdtemp(path.join(os.tmpdir(), "player-one-fail-closed-workspace-"));
    const agentDir = await fs.mkdtemp(path.join(os.tmpdir(), "player-one-fail-closed-agent-"));
    tempPaths.push(workspaceDir, agentDir);
    const runEmbeddedAttempt = await loadRunEmbeddedAttempt();
    await expect(
      runEmbeddedAttempt({
        sessionId: "fail-closed",
        sessionKey,
        sessionFile: path.join(workspaceDir, "fail-closed.jsonl"),
        workspaceDir,
        agentDir,
        config: {},
        prompt: "hello",
        timeoutMs: 10_000,
        runId: "run-fail-closed",
        provider: "openai",
        modelId: "gpt-test",
        model: testModel,
        authStorage: {} as never,
        modelRegistry: {} as never,
        thinkLevel: "off",
        senderIsOwner: false,
        disableMessageTool: true,
        ...(inputProvenance ? { inputProvenance } : {}),
        beforeSessionAccess: async () => {
          throw new Error(STOP);
        },
      }),
    ).rejects.toThrow(STOP);
    expect(hoisted.collectAllowedToolNamesMock).toHaveBeenCalledTimes(1);
    return hoisted.collectAllowedToolNamesMock.mock.calls[0]?.[0] ?? [];
  }

  it("builds the operator's own chat with every tool, as before (the control)", async () => {
    expect(await toolsBuiltFor("agent:main:main")).toEqual(["sessions_spawn", BUNDLE_TOOL]);
  });

  it("builds a visitor's turn on a public link with no tool, the bundle's included", async () => {
    const {
      A2A_LOCAL_ONLY_RETURN_ROUTE,
      a2aContextKey,
      a2aHostedSessionKey,
      mintA2aOpenVisitorId,
      openA2aContext,
      openTheLink,
    } = await loadDependencies();
    const link = await openTheLink(harness);
    const peerContextId = mintA2aOpenVisitorId().storedId;
    const visitorChat = a2aHostedSessionKey({
      localAgentId: harness.agentId,
      contextKey: a2aContextKey(link.grantId, peerContextId),
    });
    await openA2aContext({
      grantId: link.grantId,
      role: "server",
      peerContextId,
      localSessionKey: visitorChat,
      localAgentId: harness.agentId,
      returnRoute: A2A_LOCAL_ONLY_RETURN_ROUTE,
    });
    expect(await toolsBuiltFor(visitorChat)).toEqual([]);
  });

  it("builds a remote peer's turn with no tool, in whatever chat it lands", async () => {
    expect(
      await toolsBuiltFor("agent:main:main", { kind: "remote_peer", sourceChannel: "a2a", sourceSessionKey: "peer" }),
    ).toEqual([]);
  });
});
