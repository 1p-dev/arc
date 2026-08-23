import { Agent, type AgentTool, type StreamFn } from "@earendil-works/pi-agent-core";
import {
  createAssistantMessageEventStream,
  type AssistantMessage,
  type Model,
} from "@earendil-works/pi-ai";
import { Type } from "@sinclair/typebox";
import { describe, expect, it, vi } from "vitest";
import { toToolDefinitions } from "./pi-tool-definition-adapter.js";
import { installToolResultErrorAlignment, isToolResultError } from "./pi-tool-result-error.js";

function toolContext(status: string, isError = false) {
  return {
    toolCall: { type: "toolCall" as const, id: "call-1", name: "edit", arguments: {} },
    args: {},
    result: {
      content: [{ type: "text" as const, text: status }],
      details: { status },
    },
    isError,
    assistantMessage: {} as never,
    context: {} as never,
  };
}

const usage = {
  input: 1,
  output: 1,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 2,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

const model: Model<"openai-completions"> = {
  id: "tool-error-test",
  name: "Tool error test",
  api: "openai-completions",
  provider: "test",
  baseUrl: "https://example.invalid",
  reasoning: false,
  input: ["text"],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 16_000,
  maxTokens: 2_048,
};

function completedStream(message: AssistantMessage) {
  const stream = createAssistantMessageEventStream();
  stream.push({
    type: "done",
    reason: message.stopReason as "stop" | "length" | "toolUse",
    message,
  });
  stream.end();
  return stream;
}

describe("tool result error alignment", () => {
  it.each(["error", "failed", "timeout", "permission-denied", "not_found"])(
    "recognizes %s as an error status",
    (status) => {
      expect(isToolResultError({ details: { status } })).toBe(true);
    },
  );

  it.each(["ok", "success", "completed", "running"])(
    "does not treat %s as an error status",
    (status) => {
      expect(isToolResultError({ details: { status } })).toBe(false);
    },
  );

  // A tool that declines to run reports `status: "skip"`. It must not read as a
  // failure: oc_acp_test returns one for a harness with no ACP mode (claw), and
  // classifying it as an error wraps it in a "the tool call below failed"
  // notice -- re-creating the very looks-broken symptom the skip removes.
  it("does not treat a skip as an error", () => {
    expect(isToolResultError({ details: { status: "skip" } })).toBe(false);
    expect(
      isToolResultError({
        details: {
          status: "skip",
          reason: "not-an-acp-agent",
          agent: "claw",
          route: "cli_mirror",
        },
      }),
    ).toBe(false);
  });

  // The trap that made the first cut of that skip still read as a failure: an
  // `ok: false` alongside the skip status flips it straight back to an error.
  // Live on ai.host.example.com at v0.3.169 (2026-08-23T17:26:42Z): a successful timer
  // cancel reached the agent under "the tool call below failed", because
  // "canceled" matches the failure regex. The agent re-set the timer, twice.
  it("does not treat a cancellation the tool was asked to perform as an error", () => {
    // The exact details object from that session, verbatim.
    expect(
      isToolResultError({
        details: {
          status: "canceled",
          timerId: "8c7ed3cb-c49a-4cc0-9731-560d07053639",
          name: "Timer: Checking whether v0.3.170 has been tagged",
        },
      }),
    ).toBe(false);
    expect(isToolResultError({ details: { status: "cancelled" } })).toBe(false);
  });

  it("keeps the cancellation exemption to the exact word", () => {
    // A cancellation that is a FAILURE for the caller reads differently, and
    // must keep failing. The exemption is not a licence for anything cancel-ish.
    expect(isToolResultError({ details: { status: "cancelled_by_user" } })).toBe(true);
    expect(isToolResultError({ details: { status: "cancel_failed" } })).toBe(true);
    expect(isToolResultError({ details: { status: "cancellation_error" } })).toBe(true);
  });

  it("still treats an explicit ok:false as an error, cancelled status notwithstanding", () => {
    // The way a tool says a cancellation was a failure for it: say so, rather
    // than rely on the heuristic reading its status word.
    expect(isToolResultError({ details: { status: "canceled", ok: false } })).toBe(true);
    expect(isToolResultError({ details: { status: "canceled" }, isError: true })).toBe(true);
    expect(isToolResultError({ details: { status: "cancelled", error: "broker refused" } })).toBe(
      true,
    );
  });

  it("still treats an explicit ok:false as an error, skip status notwithstanding", () => {
    expect(isToolResultError({ details: { status: "skip", ok: false } })).toBe(true);
  });

  it("sets isError after preserving an existing result hook", async () => {
    const previousAfterToolCall = vi.fn(async () => ({
      content: [{ type: "text" as const, text: "adjusted" }],
      details: { status: "failed" },
    }));
    const agent = { afterToolCall: previousAfterToolCall } as Pick<Agent, "afterToolCall">;
    installToolResultErrorAlignment(agent);

    const context = toolContext("completed");
    const signal = new AbortController().signal;
    const result = await agent.afterToolCall?.(context, signal);

    expect(previousAfterToolCall).toHaveBeenCalledOnce();
    expect(previousAfterToolCall).toHaveBeenCalledWith(context, signal);
    expect(previousAfterToolCall.mock.contexts[0]).toBe(agent);
    expect(result).toEqual({
      content: [{ type: "text", text: "adjusted" }],
      details: { status: "failed" },
      isError: true,
    });
  });

  it("leaves successful results unchanged when no hook overrides them", async () => {
    const agent = {} as Pick<Agent, "afterToolCall">;
    installToolResultErrorAlignment(agent);

    await expect(
      agent.afterToolCall?.(toolContext("completed"), undefined),
    ).resolves.toBeUndefined();
  });

  it("does not classify arbitrary JSON tool content as a failure", () => {
    expect(
      isToolResultError({
        content: [{ type: "text", text: JSON.stringify({ ok: false, error: "not found" }) }],
      }),
    ).toBe(false);
  });

  it("passes an aligned error flag to the existing hook", async () => {
    const previousAfterToolCall = vi.fn<NonNullable<Agent["afterToolCall"]>>(async () => undefined);
    const agent = { afterToolCall: previousAfterToolCall } as Pick<Agent, "afterToolCall">;
    installToolResultErrorAlignment(agent);

    await expect(agent.afterToolCall?.(toolContext("failed"), undefined)).resolves.toEqual({
      isError: true,
    });
    expect(previousAfterToolCall.mock.calls[0]?.[0]).toMatchObject({ isError: true });
  });

  it("honors an existing hook's explicit error override", async () => {
    const agent = {
      afterToolCall: vi.fn(async () => ({ isError: false })),
    } as Pick<Agent, "afterToolCall">;
    installToolResultErrorAlignment(agent);

    await expect(agent.afterToolCall?.(toolContext("completed", true), undefined)).resolves.toEqual(
      {
        isError: false,
      },
    );
  });

  it("restores only its own wrapper", () => {
    const original = vi.fn();
    const agent = { afterToolCall: original } as Pick<Agent, "afterToolCall">;
    const cleanup = installToolResultErrorAlignment(agent);
    const laterWrapper = vi.fn();
    agent.afterToolCall = laterWrapper;

    cleanup();

    expect(agent.afterToolCall).toBe(laterWrapper);
  });

  it("marks adapter failures in Pi events and persisted tool results", async () => {
    const failingTool = {
      name: "failing_tool",
      label: "Failing tool",
      description: "Throws a deterministic error",
      parameters: Type.Object({}),
      execute: async () => {
        throw new Error("deterministic failure");
      },
    } satisfies AgentTool;
    const [definition] = toToolDefinitions([failingTool]);
    if (!definition) {
      throw new Error("missing tool definition");
    }
    let callCount = 0;
    const streamFn = vi.fn<StreamFn>(() => {
      callCount += 1;
      const message: AssistantMessage =
        callCount === 1
          ? {
              role: "assistant",
              content: [
                { type: "toolCall", id: "failure-call", name: "failing_tool", arguments: {} },
              ],
              stopReason: "toolUse",
              api: model.api,
              provider: model.provider,
              model: model.id,
              usage,
              timestamp: 1,
            }
          : {
              role: "assistant",
              content: [{ type: "text", text: "done" }],
              stopReason: "stop",
              api: model.api,
              provider: model.provider,
              model: model.id,
              usage,
              timestamp: 2,
            };
      return completedStream(message);
    });
    const agent = new Agent({
      initialState: { model, tools: [definition as unknown as AgentTool], messages: [] },
      streamFn,
    });
    installToolResultErrorAlignment(agent);
    const toolEndFlags: boolean[] = [];
    agent.subscribe((event) => {
      if (event.type === "tool_execution_end") {
        toolEndFlags.push(event.isError);
      }
    });

    await agent.prompt("run the tool");

    expect(toolEndFlags).toEqual([true]);
    const toolResult = agent.state.messages.find((message) => message.role === "toolResult");
    expect(toolResult).toMatchObject({ role: "toolResult", isError: true });
  });
});
