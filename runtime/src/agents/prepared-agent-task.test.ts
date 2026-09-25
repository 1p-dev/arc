import { describe, expect, it, vi } from "vitest";
import type { PluginRuntime } from "../plugins/runtime/types.js";
import {
  buildPreparedAgentTaskEntries,
  createPreparedAgentTaskRuntime,
  PREPARED_AGENT_TASK_MAX_INPUT_BYTES,
} from "./prepared-agent-task.js";

function dependencies() {
  const subagent = {
    run: vi.fn(async () => ({ runId: "run-1" })),
    waitForRun: vi.fn<PluginRuntime["subagent"]["waitForRun"]>(async () => ({ status: "ok" })),
    getSessionMessages: vi.fn(async () => ({
      messages: [{ role: "assistant", content: [{ type: "text", text: "worker result" }] }],
    })),
    deleteSession: vi.fn(async () => {}),
  };
  const sessionInput = {
    ensureTarget: vi.fn(async ({ sessionKey }: { sessionKey: string }) => ({
      sessionKey,
      sessionId: "session-1",
    })),
    cancel: vi.fn(async () => ({ cancelled: false, reason: "missing" as const })),
    deliveryStatus: vi.fn(async () => ({ status: "missing" as const })),
    deliver: vi.fn(async () => ({ deliveryId: "delivery-1", status: "queued" as const })),
  };
  return {
    subagent: subagent as unknown as Pick<
      PluginRuntime["subagent"],
      "run" | "waitForRun" | "getSessionMessages" | "deleteSession"
    >,
    sessionInput: sessionInput as PluginRuntime["sessionInput"],
    mocks: { subagent, sessionInput },
  };
}

describe("prepared agent tasks", () => {
  it("declares the run scope its caller names, so the router's need table and an operator rule find it", async () => {
    const deps = dependencies();
    const runtime = createPreparedAgentTaskRuntime(deps);
    const base = {
      taskId: "task-scope",
      targetSessionKey: "agent:main:chat",
      sourceTool: "summarise_file",
      idempotencyKey: "prepared:task-scope",
      prompt: "Summarise.",
      suppressResultDelivery: true,
    };
    await runtime.run({ ...base, routingScope: "summarise-file" });
    expect(deps.mocks.subagent.run).toHaveBeenLastCalledWith(
      expect.objectContaining({ routeRole: "passthrough", routingScope: "summarise-file" }),
    );
    await runtime.run({ ...base, taskId: "task-plain", idempotencyKey: "prepared:task-plain" });
    expect(deps.mocks.subagent.run).toHaveBeenLastCalledWith(
      expect.not.objectContaining({ routingScope: expect.anything() }),
    );
  });

  it("carries the calling chat's account, so a task by need stays on it", async () => {
    const deps = dependencies();
    const runtime = createPreparedAgentTaskRuntime(deps);
    await runtime.run({
      taskId: "task-account",
      targetSessionKey: "agent:main:chat",
      sourceTool: "summarise_file",
      idempotencyKey: "prepared:task-account",
      prompt: "Summarise.",
      suppressResultDelivery: true,
      routingScope: "summarise-file",
      routingAccount: { provider: "anthropic", model: "claude-turn" },
    });
    expect(deps.mocks.subagent.run).toHaveBeenLastCalledWith(
      expect.objectContaining({ routingAccount: { provider: "anthropic", model: "claude-turn" } }),
    );
  });

  it("loads attachments separately and puts trusted task instructions last", async () => {
    const order: string[] = [];
    const entries = await buildPreparedAgentTaskEntries({
      targetSessionKey: "agent:main:chat",
      sourceTool: "test",
      idempotencyKey: "prepared:test",
      prompt: "Review the supplied files.",
      attachments: [
        { name: "one.txt", loadText: async () => (order.push("one"), "first") },
        { name: "two.txt", loadText: async () => (order.push("two"), "second") },
      ],
    });

    expect(order).toEqual(["one", "two"]);
    expect(entries.map((entry) => entry.type)).toEqual([
      "prepared-agent-attachment",
      "prepared-agent-attachment",
      "prepared-agent-task",
    ]);
    expect(entries[0]?.text).toContain("first");
    expect(entries[1]?.text).toContain("second");
    expect(entries[2]?.text).toContain("Review the supplied files.");
  });

  it("rejects an oversized aggregate before starting a model turn", async () => {
    await expect(
      buildPreparedAgentTaskEntries({
        targetSessionKey: "agent:main:chat",
        sourceTool: "test",
        idempotencyKey: "prepared:large",
        prompt: "Review.",
        attachments: [{ name: "large.txt", text: "x".repeat(PREPARED_AGENT_TASK_MAX_INPUT_BYTES) }],
      }),
    ).rejects.toThrow("prepared_agent_task_input_too_large");
  });

  it("runs one batch turn, returns a typed result, and removes the hidden session", async () => {
    const deps = dependencies();
    const runtime = createPreparedAgentTaskRuntime(deps);

    const result = await runtime.run({
      taskId: "task-1",
      targetSessionKey: "agent:main:chat",
      sourceTool: "semantic_lint",
      idempotencyKey: "prepared:task-1",
      prompt: "Review.",
      attachments: [{ name: "FLOW.md", text: "FLOW source" }],
      prepareResult: ({ text }) => ({ text: `Checked: ${text}`, data: { verdict: "pass" } }),
    });

    expect(result).toMatchObject({
      taskId: "task-1",
      hiddenSessionKey: "agent:passthrough:prepared-task:task-1",
      status: "complete",
    });
    expect(deps.mocks.subagent.run).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionKey: "agent:passthrough:prepared-task:task-1",
        agentId: "passthrough",
        routeRole: "passthrough",
        inputSystemEntries: expect.arrayContaining([
          expect.objectContaining({ type: "prepared-agent-attachment" }),
          expect.objectContaining({ type: "prepared-agent-task" }),
        ]),
      }),
    );
    expect(deps.mocks.sessionInput.deliver).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionKey: "agent:main:chat",
        input: expect.objectContaining({
          kind: "system",
          type: "prepared-agent-result",
          text: "Checked: worker result",
          data: expect.objectContaining({ verdict: "pass" }),
        }),
      }),
    );
    expect(deps.mocks.subagent.deleteSession).toHaveBeenCalledWith({
      sessionKey: "agent:passthrough:prepared-task:task-1",
      deleteTranscript: true,
    });
  });

  it("can collect a prepared result without waking the target session", async () => {
    const deps = dependencies();
    const prepareResult = vi.fn(({ text }: { text: string }) => ({ text }));

    const result = await createPreparedAgentTaskRuntime(deps).run({
      taskId: "task-collected",
      targetSessionKey: "agent:main:chat",
      sourceTool: "semantic_lint",
      idempotencyKey: "prepared:task-collected",
      prompt: "Review independently.",
      suppressResultDelivery: true,
      prepareResult,
    });

    expect(result.status).toBe("complete");
    expect(prepareResult).toHaveBeenCalledWith({
      taskId: "task-collected",
      text: "worker result",
    });
    expect(deps.mocks.sessionInput.deliver).not.toHaveBeenCalled();
    expect(deps.mocks.subagent.deleteSession).toHaveBeenCalledOnce();
  });

  it("returns the hidden session key immediately for progress inspection", async () => {
    const deps = dependencies();
    const runtime = createPreparedAgentTaskRuntime(deps);

    const started = runtime.start({
      taskId: "task-progress",
      targetSessionKey: "agent:main:chat",
      sourceTool: "semantic_lint",
      idempotencyKey: "prepared:task-progress",
      prompt: "Review.",
    });

    expect(started).toEqual({
      taskId: "task-progress",
      hiddenSessionKey: "agent:passthrough:prepared-task:task-progress",
    });
    await vi.waitFor(() => expect(deps.mocks.subagent.deleteSession).toHaveBeenCalledOnce());
  });

  it("retries only when an agent.wait slice expires without a terminal result", async () => {
    const deps = dependencies();
    deps.mocks.subagent.waitForRun
      .mockResolvedValueOnce({ status: "timeout", waitExpired: true })
      .mockResolvedValueOnce({ status: "ok", waitExpired: false });

    const result = await createPreparedAgentTaskRuntime(deps).run({
      taskId: "task-wait-expired",
      targetSessionKey: "agent:main:chat",
      sourceTool: "semantic_lint",
      idempotencyKey: "prepared:task-wait-expired",
      prompt: "Review.",
    });

    expect(result.status).toBe("complete");
    expect(deps.mocks.subagent.waitForRun).toHaveBeenCalledTimes(2);
    expect(deps.mocks.subagent.getSessionMessages).toHaveBeenCalledOnce();
  });

  it("treats a terminal agent.wait timeout as failure without polling again", async () => {
    const deps = dependencies();
    deps.mocks.subagent.waitForRun.mockResolvedValue({
      status: "timeout",
      waitExpired: false,
      error: "run aborted",
    });

    const result = await createPreparedAgentTaskRuntime(deps).run({
      taskId: "task-aborted",
      targetSessionKey: "agent:main:chat",
      sourceTool: "semantic_lint",
      idempotencyKey: "prepared:task-aborted",
      prompt: "Review.",
    });

    expect(result.status).toBe("failed");
    expect(deps.mocks.subagent.waitForRun).toHaveBeenCalledOnce();
    expect(deps.mocks.subagent.getSessionMessages).not.toHaveBeenCalled();
    expect(deps.mocks.sessionInput.deliver).toHaveBeenCalledWith(
      expect.objectContaining({
        input: expect.objectContaining({
          text: "Prepared background task failed: run aborted",
          data: expect.objectContaining({ status: "failed" }),
        }),
      }),
    );
    expect(deps.mocks.subagent.deleteSession).toHaveBeenCalledOnce();
  });
});
