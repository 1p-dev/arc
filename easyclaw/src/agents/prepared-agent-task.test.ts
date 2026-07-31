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
    waitForRun: vi.fn(async () => ({ status: "ok" as const })),
    getSessionMessages: vi.fn(async () => ({
      messages: [{ role: "assistant", content: [{ type: "text", text: "worker result" }] }],
    })),
    deleteSession: vi.fn(async () => {}),
  };
  const sessionInput = {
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
});
