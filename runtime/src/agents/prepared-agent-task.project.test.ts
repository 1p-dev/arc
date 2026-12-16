/**
 * A file-summary task's hidden chat takes the project of the chat that asked for it, before its first turn.
 *
 * The task ran on `agent:passthrough:prepared-task:<id>`, a key nobody filed, so each chunk of a G1-project chat's
 * summary paid from the Default pool. Real project and routing stores; only the sub-agent door is a double, and it
 * reads the pool at the moment the run starts.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createProjectPoolFixture,
  DEFAULT_POOL_ACCOUNT,
  LOCAL_POOL_ACCOUNT,
} from "../../test/helpers/project-pools.js";
import type { PluginRuntime } from "../plugins/runtime/types.js";
import { hasSessionProjectAssignment, setSessionProjectId } from "../projects/store.js";
import { createPreparedAgentTaskRuntime } from "./prepared-agent-task.js";

const pools = createProjectPoolFixture();
beforeEach(() => pools.setUp());
afterEach(() => pools.tearDown());

/** The accounts the hidden chat's first turn would pay from, read when `subagent.run` is called. */
function runtimeRecordingFirstTurn() {
  const seen: { hiddenKey?: string; accounts?: string[]; filed?: boolean } = {};
  const subagent = {
    run: vi.fn(async (params: { sessionKey: string; agentId?: string }) => {
      seen.hiddenKey = params.sessionKey;
      seen.filed = hasSessionProjectAssignment(params.sessionKey);
      seen.accounts = pools.accountsFor(params.sessionKey, params.agentId ?? "passthrough");
      return { runId: "run-1" };
    }),
    waitForRun: vi.fn(async () => ({ status: "ok" as const })),
    getSessionMessages: vi.fn(async () => ({
      messages: [{ role: "assistant", content: [{ type: "text", text: "summary" }] }],
    })),
    deleteSession: vi.fn(async () => {}),
  };
  const sessionInput = {
    ensureTarget: vi.fn(),
    cancel: vi.fn(),
    deliveryStatus: vi.fn(),
    deliver: vi.fn(async () => ({ deliveryId: "d", status: "queued" as const })),
  };
  const runtime = createPreparedAgentTaskRuntime({
    subagent: subagent as unknown as PluginRuntime["subagent"],
    sessionInput: sessionInput as unknown as PluginRuntime["sessionInput"],
  });
  return { runtime, seen, subagent };
}

const base = {
  sourceTool: "summarise_file",
  idempotencyKey: "prepared:project",
  prompt: "Summarise.",
  suppressResultDelivery: true,
};

describe("prepared agent task project", () => {
  it("runs a G1-project chat's task on the Local pool, filed before the first turn", async () => {
    setSessionProjectId("agent:main:local-chat", pools.pooledProjectId);
    const { runtime, seen } = runtimeRecordingFirstTurn();

    const result = await runtime.run({ ...base, taskId: "t-local", targetSessionKey: "agent:main:local-chat" });

    expect(result.status).toBe("complete");
    expect(seen.filed).toBe(true);
    expect(seen.accounts).toContain(LOCAL_POOL_ACCOUNT);
    expect(seen.accounts).not.toContain(DEFAULT_POOL_ACCOUNT);
  });

  it("runs a Player One chat's task on Default", async () => {
    setSessionProjectId("agent:main:one-p-chat", pools.playerOneProjectId);
    const { runtime, seen } = runtimeRecordingFirstTurn();
    await runtime.run({ ...base, taskId: "t-one-p", targetSessionKey: "agent:main:one-p-chat" });
    expect(seen.accounts).toContain(DEFAULT_POOL_ACCOUNT);
    expect(seen.accounts).not.toContain(LOCAL_POOL_ACCOUNT);
  });

  it("keeps a task for a chat in no project on Default and files nothing", async () => {
    const { runtime, seen } = runtimeRecordingFirstTurn();
    await runtime.run({ ...base, taskId: "t-none", targetSessionKey: "agent:main:plain-chat" });
    expect(seen.filed).toBe(false);
    expect(seen.accounts).toContain(DEFAULT_POOL_ACCOUNT);
  });

  it("fails the task, without a model call, when the project cannot be read", async () => {
    setSessionProjectId("agent:main:local-chat", pools.pooledProjectId);
    const { runtime, subagent } = runtimeRecordingFirstTurn();
    const failing = createPreparedAgentTaskRuntime({
      subagent: subagent as unknown as PluginRuntime["subagent"],
      sessionInput: { deliver: vi.fn(async () => ({ deliveryId: "d", status: "queued" })) } as never,
      fileProject: () => {
        throw new Error("project store unavailable");
      },
    });
    const result = await failing.run({ ...base, taskId: "t-broken", targetSessionKey: "agent:main:local-chat" });
    expect(result.status).toBe("failed");
    expect(subagent.run).not.toHaveBeenCalled();
    void runtime;
  });
});
