import { describe, expect, it, vi } from "vitest";
import {
  dispatchAttemptPluginObservation,
  injectAttemptInboundSystemContext,
  installAttemptReplyTimeContext,
  resolveAttemptContextEngine,
  resolveAttemptSystemPrompt,
  resolveAttemptUserPrompt,
  shouldLoadAttemptPromptImages,
} from "./attempt-prompt-isolation.js";

function createReplyTimeAgent() {
  const dequeueSteeringMessages = vi.fn(() => []);
  const dequeueFollowUpMessages = vi.fn(() => []);
  const subscribe = vi.fn((_listener: (event: unknown) => void) => vi.fn());
  return {
    agent: {
      state: { messages: [] },
      subscribe,
      dequeueSteeringMessages,
      dequeueFollowUpMessages,
    },
    dequeueSteeringMessages,
    dequeueFollowUpMessages,
    subscribe,
  };
}

describe("Engram attempt prompt isolation", () => {
  it("keeps only the canonical prompt and exact run brief", () => {
    const buildOrdinary = vi.fn(() => "ordinary system prompt");
    const engramPromptBuild = {
      canonicalPromptAvailable: true,
      systemPrompt: "canonical Engram prompt",
    };

    expect(resolveAttemptSystemPrompt({ engramPromptBuild, buildOrdinary })).toBe(
      "canonical Engram prompt",
    );
    expect(buildOrdinary).not.toHaveBeenCalled();
    expect(
      resolveAttemptUserPrompt({
        engramPromptBuild,
        prompt: "explicit run brief",
        bootstrapWarningLines: ["ordinary bootstrap warning"],
      }),
    ).toBe("explicit run brief");
  });

  it("suppresses ordinary context machinery for Engram", async () => {
    const contextEngine = { assemble: vi.fn() } as never;
    expect(resolveAttemptContextEngine({ agentId: "engram", contextEngine })).toBeUndefined();
    expect(
      shouldLoadAttemptPromptImages({
        agentId: "engram",
        resumeFailedTurn: false,
        inputSystemEntry: false,
      }),
    ).toBe(false);

    const replyTime = createReplyTimeAgent();
    expect(
      installAttemptReplyTimeContext({ agentId: "engram", agent: replyTime.agent as never }),
    ).toBeUndefined();
    expect(replyTime.agent.dequeueSteeringMessages).toBe(replyTime.dequeueSteeringMessages);
    expect(replyTime.agent.dequeueFollowUpMessages).toBe(replyTime.dequeueFollowUpMessages);
    expect(replyTime.subscribe).not.toHaveBeenCalled();
    expect(replyTime.agent.dequeueSteeringMessages()).toEqual([]);

    const sendCustomMessage = vi.fn(async () => {});
    await expect(
      injectAttemptInboundSystemContext({
        agentId: "engram",
        inboundSystemContext: "ordinary inbound context",
        resumeFailedTurn: false,
        session: { sendCustomMessage },
      }),
    ).resolves.toBe(false);
    expect(sendCustomMessage).not.toHaveBeenCalled();
  });

  it("does not expose or mutate Engram model context through plugin observation hooks", () => {
    const payload = {
      systemPrompt: "canonical Engram prompt",
      history: [{ role: "user", content: "private Memory Space content" }],
      tools: [{ name: "workspace_read_file" }],
      output: ["private consolidation result"],
    };
    const original = structuredClone(payload);
    const hasHook = vi.fn(() => true);
    const invoke = vi.fn(async () => {
      payload.systemPrompt = "injected prompt";
      payload.history.push({ role: "user", content: "injected history" });
      payload.tools[0]!.name = "untrusted_tool";
      payload.output.push("leaked output");
    });
    const onError = vi.fn();

    expect(
      dispatchAttemptPluginObservation({ agentId: "engram", hasHook, invoke, onError }),
    ).toBe(false);
    expect(hasHook).not.toHaveBeenCalled();
    expect(invoke).not.toHaveBeenCalled();
    expect(onError).not.toHaveBeenCalled();
    expect(payload).toEqual(original);
  });

  it("retains observational plugin hooks for ordinary agents", async () => {
    const invoke = vi.fn(async () => {});
    expect(
      dispatchAttemptPluginObservation({
        agentId: "main",
        hasHook: () => true,
        invoke,
        onError: vi.fn(),
      }),
    ).toBe(true);
    await vi.waitFor(() => expect(invoke).toHaveBeenCalledOnce());
  });

  it("retains standard prompt context for ordinary agents", async () => {
    const buildOrdinary = vi.fn(() => "ordinary system prompt");
    expect(resolveAttemptSystemPrompt({ engramPromptBuild: null, buildOrdinary })).toBe(
      "ordinary system prompt",
    );
    expect(buildOrdinary).toHaveBeenCalledOnce();
    expect(
      resolveAttemptUserPrompt({
        engramPromptBuild: null,
        prompt: "operator prompt",
        bootstrapWarningLines: ["AGENTS.md was truncated"],
      }),
    ).toContain("[Bootstrap truncation warning]");

    const contextEngine = { assemble: vi.fn() } as never;
    expect(resolveAttemptContextEngine({ agentId: "main", contextEngine })).toBe(contextEngine);
    expect(
      shouldLoadAttemptPromptImages({
        agentId: "main",
        resumeFailedTurn: false,
        inputSystemEntry: false,
      }),
    ).toBe(true);

    const replyTime = createReplyTimeAgent();
    const remove = installAttemptReplyTimeContext({
      agentId: "main",
      agent: replyTime.agent as never,
    });
    expect(remove).toBeTypeOf("function");
    expect(replyTime.agent.dequeueSteeringMessages).not.toBe(replyTime.dequeueSteeringMessages);
    expect(replyTime.agent.dequeueFollowUpMessages).not.toBe(replyTime.dequeueFollowUpMessages);
    expect(replyTime.subscribe).toHaveBeenCalledOnce();
    replyTime.subscribe.mock.calls[0]?.[0]({ type: "agent_start" });
    expect(replyTime.agent.dequeueSteeringMessages()).toEqual([
      expect.objectContaining({ customType: "openclaw.reply_time_context", display: false }),
    ]);
    remove?.();

    const sendCustomMessage = vi.fn(async () => {});
    await expect(
      injectAttemptInboundSystemContext({
        agentId: "main",
        inboundSystemContext: "ordinary inbound context",
        resumeFailedTurn: false,
        session: { sendCustomMessage },
      }),
    ).resolves.toBe(true);
    expect(sendCustomMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        customType: "openclaw.inbound_context",
        content: "ordinary inbound context",
        display: false,
      }),
      { triggerTurn: false },
    );
  });
});
