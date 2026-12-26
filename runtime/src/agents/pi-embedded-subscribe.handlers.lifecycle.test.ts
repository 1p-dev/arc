import type { AgentEvent } from "@earendil-works/pi-agent-core";
import { describe, expect, it, vi } from "vitest";
import { createInlineCodeState } from "../markdown/code-spans.js";
import { makeAbortReason } from "./abort-reason.js";
import { handleAgentEnd, handleAgentStart } from "./pi-embedded-subscribe.handlers.lifecycle.js";
import type { EmbeddedPiSubscribeContext } from "./pi-embedded-subscribe.handlers.types.js";

vi.mock("../infra/agent-events.js", () => ({
  QUEUED_LIFECYCLE_PHASE: "queued",
  emitAgentEvent: vi.fn(),
}));

type AgentEndEvent = Extract<AgentEvent, { type: "agent_end" }>;

function createContext(
  lastAssistant: unknown,
  overrides?: { onAgentEvent?: (event: unknown) => void },
): EmbeddedPiSubscribeContext {
  const onBlockReply = vi.fn();
  return {
    params: {
      runId: "run-1",
      config: {},
      sessionKey: "agent:main:main",
      onAgentEvent: overrides?.onAgentEvent,
      onBlockReply,
    },
    state: {
      lastAssistant: lastAssistant as EmbeddedPiSubscribeContext["state"]["lastAssistant"],
      pendingCompactionRetry: 0,
      pendingToolMediaUrls: [],
      pendingToolAudioAsVoice: false,
      blockState: {
        thinking: true,
        final: true,
        inlineCode: createInlineCodeState(),
      },
    },
    log: {
      debug: vi.fn(),
      warn: vi.fn(),
    },
    flushBlockReplyBuffer: vi.fn(),
    emitBlockReply: onBlockReply,
    resolveCompactionRetry: vi.fn(),
    maybeResolveCompactionWait: vi.fn(),
  } as unknown as EmbeddedPiSubscribeContext;
}

function endContext(ctx: EmbeddedPiSubscribeContext, earlierMessages: unknown[] = []) {
  const messages = [...earlierMessages];
  if (ctx.state.lastAssistant !== undefined) {
    messages.push(ctx.state.lastAssistant);
  }
  handleAgentEnd(ctx, { type: "agent_end", messages } as AgentEndEvent);
}

describe("handleAgentEnd", () => {
  it("logs the resolved error message when an attempt ends with assistant error", () => {
    const onAgentEvent = vi.fn();
    const ctx = createContext(
      {
        role: "assistant",
        stopReason: "error",
        errorMessage: "connection refused",
        content: [{ type: "text", text: "" }],
      },
      { onAgentEvent },
    );

    endContext(ctx);

    const warn = vi.mocked(ctx.log.warn);
    const expectedLogMessage =
      "embedded agent attempt failed: runId=run-1 outcome=failed stopReason=error provider=unknown/unknown turns=1 tools=0 error=LLM request failed: connection refused by the provider endpoint. rawError=connection refused";
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0]?.[0]).toBe(expectedLogMessage);
    expect(warn.mock.calls[0]?.[1]).toMatchObject({
      event: "embedded_agent_attempt_failed",
      runId: "run-1",
      outcome: "failed",
      stopReason: "error",
      assistantTurns: 1,
      toolResults: 0,
      error: "LLM request failed: connection refused by the provider endpoint.",
      rawErrorPreview: "connection refused",
      consoleMessage: expectedLogMessage,
    });
    expect(onAgentEvent).toHaveBeenCalledWith({
      stream: "lifecycle",
      data: {
        phase: "attempt_error",
        error: "LLM request failed: connection refused by the provider endpoint.",
      },
    });
  });

  it("attaches raw provider error metadata and includes model/provider in console output", () => {
    const ctx = createContext({
      role: "assistant",
      stopReason: "error",
      provider: "anthropic",
      model: "claude-test",
      errorMessage: '{"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}',
      content: [{ type: "text", text: "" }],
    });

    endContext(ctx);

    const warn = vi.mocked(ctx.log.warn);
    const expectedLogMessage =
      'embedded agent attempt failed: runId=run-1 outcome=failed stopReason=error provider=anthropic/claude-test turns=1 tools=0 error=The AI service is temporarily overloaded. Please try again in a moment. rawError={"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}';
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0]?.[0]).toBe(expectedLogMessage);
    expect(warn.mock.calls[0]?.[1]).toMatchObject({
      event: "embedded_agent_attempt_failed",
      runId: "run-1",
      outcome: "failed",
      stopReason: "error",
      error: "The AI service is temporarily overloaded. Please try again in a moment.",
      failoverReason: "overloaded",
      providerErrorType: "overloaded_error",
      consoleMessage: expectedLogMessage,
    });
  });

  it("sanitizes model and provider before writing consoleMessage", () => {
    const ctx = createContext({
      role: "assistant",
      stopReason: "error",
      provider: "anthropic\u001b]8;;https://evil.test\u0007",
      model: "claude\tsonnet\n4",
      errorMessage: "connection refused",
      content: [{ type: "text", text: "" }],
    });

    endContext(ctx);

    const warn = vi.mocked(ctx.log.warn);
    const meta = warn.mock.calls[0]?.[1];
    expect(meta).toMatchObject({
      consoleMessage:
        "embedded agent attempt failed: runId=run-1 outcome=failed stopReason=error provider=anthropic]8;;https://evil.test/claude sonnet 4 turns=1 tools=0 error=LLM request failed: connection refused by the provider endpoint. rawError=connection refused",
    });
    expect(warn.mock.calls[0]?.[0]).toBe(meta?.consoleMessage);
    expect(meta?.consoleMessage).not.toContain("\n");
    expect(meta?.consoleMessage).not.toContain("\r");
    expect(meta?.consoleMessage).not.toContain("\t");
    expect(meta?.consoleMessage).not.toContain("\u001b");
  });

  it("redacts logged error text before emitting lifecycle events", () => {
    const onAgentEvent = vi.fn();
    const ctx = createContext(
      {
        role: "assistant",
        stopReason: "error",
        errorMessage: "x-api-key: sk-abcdefghijklmnopqrstuvwxyz123456",
        content: [{ type: "text", text: "" }],
      },
      { onAgentEvent },
    );

    endContext(ctx);

    // Since c703613cd the mask keeps the token's ends (one idempotent
    // dictionary for every surface), so the pin is "the secret is gone and
    // the masked shape is there", not a literal.
    const masked = "x-api-key: sk-abc…3456";
    const warn = vi.mocked(ctx.log.warn);
    expect(warn.mock.calls[0]?.[1]).toMatchObject({
      event: "embedded_agent_attempt_failed",
      error: masked,
      rawErrorPreview: masked,
    });
    expect(JSON.stringify(warn.mock.calls[0]?.[1])).not.toContain("abcdefghijklmnopqrstuvwxyz123456");
    expect(onAgentEvent).toHaveBeenCalledWith({
      stream: "lifecycle",
      data: {
        phase: "attempt_error",
        error: masked,
      },
    });
  });

  it("logs a useful non-error attempt summary on debug only", () => {
    const ctx = createContext({
      role: "assistant",
      stopReason: "stop",
      provider: "anthropic",
      model: "claude-test",
      content: [{ type: "text", text: "done" }],
    });
    const expectedLogMessage =
      "embedded agent attempt finished: runId=run-1 outcome=completed stopReason=stop provider=anthropic/claude-test turns=2 tools=1 durationMs=250";

    vi.useFakeTimers();
    try {
      vi.setSystemTime(1_000);
      handleAgentStart(ctx);
      vi.setSystemTime(1_250);
      endContext(ctx, [
        {
          role: "assistant",
          stopReason: "toolUse",
          provider: "anthropic",
          model: "claude-test",
          content: [{ type: "toolCall", id: "tool-1", name: "read", arguments: {} }],
        },
        {
          role: "toolResult",
          toolCallId: "tool-1",
          toolName: "read",
          content: [{ type: "text", text: "ok" }],
          isError: false,
        },
      ]);

      expect(ctx.log.warn).not.toHaveBeenCalled();
      expect(ctx.log.debug).toHaveBeenLastCalledWith(
        expectedLogMessage,
        expect.objectContaining({
          event: "embedded_agent_attempt_finished",
          outcome: "completed",
          stopReason: "stop",
          assistantTurns: 2,
          toolResults: 1,
          durationMs: 250,
          consoleMessage: expectedLogMessage,
        }),
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it("summarizes the current agent_end messages instead of stale subscriber state", () => {
    const ctx = createContext({
      role: "assistant",
      stopReason: "error",
      provider: "stale-provider",
      model: "stale-model",
      errorMessage: "stale error",
      content: [{ type: "text", text: "" }],
    });

    handleAgentEnd(ctx, {
      type: "agent_end",
      messages: [
        {
          role: "assistant",
          stopReason: "stop",
          provider: "anthropic",
          model: "claude-test",
          content: [{ type: "text", text: "done" }],
        },
      ],
    } as AgentEndEvent);

    expect(ctx.log.warn).not.toHaveBeenCalled();
    expect(ctx.log.debug).toHaveBeenCalledWith(
      expect.stringContaining("embedded agent attempt finished: "),
      expect.objectContaining({
        outcome: "completed",
        stopReason: "stop",
        provider: "anthropic",
        model: "claude-test",
      }),
    );
  });

  it("keeps a no-fallback Pi retry non-terminal until a later successful agent end", () => {
    const onAgentEvent = vi.fn();
    const ctx = createContext(
      {
        role: "assistant",
        stopReason: "error",
        provider: "anthropic",
        model: "claude-test",
        errorMessage: "429 rate limit reached",
        content: [{ type: "text", text: "" }],
      },
      { onAgentEvent },
    );

    endContext(ctx);
    ctx.state.lastAssistant = {
      role: "assistant",
      stopReason: "stop",
      content: [{ type: "text", text: "ok" }],
    } as EmbeddedPiSubscribeContext["state"]["lastAssistant"];
    endContext(ctx);

    expect(onAgentEvent.mock.calls.map(([event]) => event)).toEqual([
      {
        stream: "lifecycle",
        data: {
          phase: "attempt_error",
          error: "⚠️ API rate limit reached. Please try again later.",
        },
      },
      { stream: "lifecycle", data: { phase: "end" } },
    ]);
  });

  // #87: a call that thought through its whole output allowance is a failed
  // attempt; ended as a finish, the chat took the run as done and a teammate's
  // manager was told it ended while the runner went on.
  it("ends a call cut off with thinking only as a failed attempt, not the run's end", () => {
    const onAgentEvent = vi.fn();
    const ctx = createContext(
      {
        role: "assistant",
        stopReason: "length",
        provider: "anthropic",
        model: "claude-opus-5-5",
        content: [{ type: "thinking", thinking: "still weighing it" }],
      },
      { onAgentEvent },
    );

    endContext(ctx);

    const phases = onAgentEvent.mock.calls.map(([event]) => (event as { data: { phase: string } }).data.phase);
    expect(phases).toEqual(["attempt_error"]);
    expect(vi.mocked(ctx.log.warn).mock.calls[0]?.[1]).toMatchObject({
      event: "embedded_agent_attempt_output_spent_on_thinking",
    });
  });

  it("still ends the run for a call cut off with a reply in it", () => {
    const onAgentEvent = vi.fn();
    const ctx = createContext(
      { role: "assistant", stopReason: "length", content: [{ type: "text", text: "A long answer that was" }] },
      { onAgentEvent },
    );

    endContext(ctx);

    expect(onAgentEvent.mock.calls.map(([event]) => event)).toEqual([{ stream: "lifecycle", data: { phase: "end" } }]);
  });

  it("defers a structured request timeout to the run-level lifecycle owner", () => {
    const onAgentEvent = vi.fn();
    const controller = new AbortController();
    controller.abort(makeAbortReason("request_timeout"));
    const ctx = createContext(undefined, { onAgentEvent });
    ctx.params.runAbortSignal = controller.signal;
    ctx.params.deferAttemptTimeoutLifecycle = true;

    endContext(ctx);

    expect(ctx.log.debug).toHaveBeenCalledWith(
      "embedded agent attempt timed out: runId=run-1 outcome=timeout stopReason=unknown provider=unknown/unknown turns=0 tools=0 abortReason=request_timeout terminal=false",
      expect.objectContaining({
        outcome: "timeout",
        abortReason: "request_timeout",
        terminal: false,
      }),
    );

    expect(onAgentEvent).toHaveBeenCalledWith({
      stream: "lifecycle",
      data: {
        phase: "attempt_timeout",
        aborted: true,
        stopReason: "timeout",
        abortReason: "request_timeout",
      },
    });
  });

  it("does not classify sessions_yield as a timeout", () => {
    const onAgentEvent = vi.fn();
    const controller = new AbortController();
    controller.abort(makeAbortReason("sessions_yield"));
    const ctx = createContext(undefined, { onAgentEvent });
    ctx.params.runAbortSignal = controller.signal;
    ctx.params.deferAttemptTimeoutLifecycle = true;

    endContext(ctx);

    expect(onAgentEvent).toHaveBeenCalledWith({
      stream: "lifecycle",
      data: { phase: "end" },
    });
  });

  it("flushes orphaned tool media as a media-only block reply", () => {
    const ctx = createContext(undefined);
    ctx.state.pendingToolMediaUrls = ["/tmp/reply.opus"];
    ctx.state.pendingToolAudioAsVoice = true;

    endContext(ctx);

    expect(ctx.emitBlockReply).toHaveBeenCalledWith({
      mediaUrls: ["/tmp/reply.opus"],
      audioAsVoice: true,
    });
    expect(ctx.state.pendingToolMediaUrls).toEqual([]);
    expect(ctx.state.pendingToolAudioAsVoice).toBe(false);
  });
});
