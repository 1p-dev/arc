/**
 * The REAL attempt tells the prompt build what kind of input its run answers.
 *
 * A relay hands a helper's run the sender's channel, so the channel alone
 * would read a teammate's or a job's turn as the web chat it was started
 * from; the prompt build tells a person's turn from a relayed one by this
 * kind instead (`routing/turn-surface.ts`), and gives the relayed one no
 * channel skill and no Cards section. The run is stopped at
 * `beforeSessionAccess`, after the tools phase has called the hook.
 *
 * The hook runner is imported INSIDE the cases: a static import would evaluate
 * its module graph before the harness registers its mocks.
 */

import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { PluginHookAgentContext } from "../../../plugins/types.js";
import type { InputProvenance } from "../../../sessions/input-provenance.js";
import {
  cleanupTempPaths,
  getHoisted,
  loadRunEmbeddedAttempt,
  resetEmbeddedAttemptHarness,
  testModel,
} from "./attempt.spawn-workspace.test-support.js";

const hoisted = getHoisted();
const STOP = "stopped after the tools phase";
const HELPER = "agent:main:subagent:a2a-0f2b6c1d-8e4a-4f7b-9c3d-5a6e7b8c9d0e";

describe("runEmbeddedAttempt and the input kind the prompt build reads", () => {
  const tempPaths: string[] = [];

  beforeEach(() => {
    resetEmbeddedAttemptHarness();
    hoisted.resolveSandboxContextMock.mockResolvedValue(null);
  });

  afterEach(async () => {
    await cleanupTempPaths(tempPaths);
  });

  async function hookContextFor(inputProvenance?: InputProvenance): Promise<PluginHookAgentContext> {
    const [{ createHookRunner }, { createMockPluginRegistry }] = await Promise.all([
      import("../../../plugins/hooks.js"),
      import("../../../plugins/hooks.test-helpers.js"),
    ]);
    const seen: PluginHookAgentContext[] = [];
    hoisted.getGlobalHookRunnerMock.mockReturnValue(
      createHookRunner(
        createMockPluginRegistry([
          {
            hookName: "before_prompt_build",
            handler: (_event, ctx) => {
              seen.push(ctx as PluginHookAgentContext);
              return undefined;
            },
          },
        ]),
        { catchErrors: true },
      ),
    );
    const workspaceDir = await fs.mkdtemp(path.join(os.tmpdir(), "player-one-hook-provenance-workspace-"));
    const agentDir = await fs.mkdtemp(path.join(os.tmpdir(), "player-one-hook-provenance-agent-"));
    tempPaths.push(workspaceDir, agentDir);
    const runEmbeddedAttempt = await loadRunEmbeddedAttempt();
    await expect(
      runEmbeddedAttempt({
        sessionId: "hook-provenance",
        sessionKey: HELPER,
        sessionFile: path.join(workspaceDir, "hook-provenance.jsonl"),
        workspaceDir,
        agentDir,
        config: {},
        prompt: "hello",
        timeoutMs: 10_000,
        runId: "run-hook-provenance",
        provider: "openai",
        modelId: "gpt-test",
        model: testModel,
        authStorage: {} as never,
        modelRegistry: {} as never,
        thinkLevel: "off",
        disableMessageTool: true,
        ...(inputProvenance ? { inputProvenance } : {}),
        beforeSessionAccess: async () => {
          throw new Error(STOP);
        },
      }),
    ).rejects.toThrow(STOP);
    expect(seen.length).toBeGreaterThan(0);
    return seen[0];
  }

  it("hands over a relayed turn's kind", async () => {
    const ctx = await hookContextFor({ kind: "inter_session", sourceTool: "teammate" });
    expect(ctx.inputProvenanceKind).toBe("inter_session");
  });

  it("hands over a person's kind when somebody types into the helper's chat", async () => {
    expect((await hookContextFor({ kind: "external_user" })).inputProvenanceKind).toBe("external_user");
  });

  it("names no kind for a run that carries no provenance", async () => {
    expect(await hookContextFor()).not.toHaveProperty("inputProvenanceKind");
  });
});
