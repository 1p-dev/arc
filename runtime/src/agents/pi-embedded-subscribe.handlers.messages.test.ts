import { afterEach, describe, expect, it, vi } from "vitest";
import {
  markAgentRunWorkWatched,
  noteAgentRunRefusedBeforeWork,
  onAgentRunWorkStarted,
  readAgentRunRefusedBeforeWork,
  resetAgentRunWorkListenersForTest,
  type AgentRunWorkEvent,
} from "../infra/agent-run-work.js";
import {
  buildAssistantStreamData,
  consumePendingToolMediaIntoReply,
  consumePendingToolMediaReply,
  handleMessageEnd,
  handleMessageUpdate,
  hasAssistantVisibleReply,
  resolveSilentReplyFallbackText,
} from "./pi-embedded-subscribe.handlers.messages.js";
import type { EmbeddedPiSubscribeContext } from "./pi-embedded-subscribe.handlers.types.js";
import { __testingPendingSteers, registerPendingMidTurnSteer } from "./steering-pending.js";

afterEach(() => {
  __testingPendingSteers.reset();
});

describe("mid-turn custom message drain", () => {
  it("settles after message_end returns so AgentSession can persist first", async () => {
    const events: string[] = [];
    const message = {
      role: "custom" as const,
      customType: "player-one.mid_turn_message",
      content: "model content",
      display: false,
      details: { displayText: "clean text" },
      timestamp: Date.now(),
    };
    registerPendingMidTurnSteer({
      steerId: "steer-1",
      sessionId: "session-1",
      ref: message,
      onDrained: () => {
        events.push("drained");
      },
    });

    handleMessageEnd({} as never, { message } as never);
    events.push("handler-returned");
    expect(events).toEqual(["handler-returned"]);

    await Promise.resolve();
    expect(events).toEqual(["handler-returned", "drained"]);
  });

  it("settles a trailing typed team-chat guidance entry after persistence", async () => {
    const events: string[] = [];
    const message = {
      role: "user" as const,
      content: "[system] route through teammate",
      provenance: { kind: "internal_system" as const },
      playerOneSystem: {
        type: "team-chat-guidance" as const,
        severity: "info" as const,
        forwardToModel: true,
      },
      timestamp: Date.now(),
    };
    registerPendingMidTurnSteer({
      steerId: "steer-typed-1",
      sessionId: "session-1",
      ref: message,
      onDrained: () => {
        events.push("drained");
      },
    });

    handleMessageEnd({} as never, { message } as never);
    events.push("handler-returned");
    expect(events).toEqual(["handler-returned"]);

    await Promise.resolve();
    expect(events).toEqual(["handler-returned", "drained"]);
  });
});

describe("resolveSilentReplyFallbackText", () => {
  it("replaces NO_REPLY with latest messaging tool text when available", () => {
    expect(
      resolveSilentReplyFallbackText({
        text: "NO_REPLY",
        messagingToolSentTexts: ["first", "final delivered text"],
      }),
    ).toBe("final delivered text");
  });

  it("keeps original text when response is not NO_REPLY", () => {
    expect(
      resolveSilentReplyFallbackText({
        text: "normal assistant reply",
        messagingToolSentTexts: ["final delivered text"],
      }),
    ).toBe("normal assistant reply");
  });

  it("keeps NO_REPLY when there is no messaging tool text to mirror", () => {
    expect(
      resolveSilentReplyFallbackText({
        text: "NO_REPLY",
        messagingToolSentTexts: [],
      }),
    ).toBe("NO_REPLY");
  });
});

describe("hasAssistantVisibleReply", () => {
  it("treats audio-only payloads as visible", () => {
    expect(hasAssistantVisibleReply({ audioAsVoice: true })).toBe(true);
  });

  it("detects text or media visibility", () => {
    expect(hasAssistantVisibleReply({ text: "hello" })).toBe(true);
    expect(hasAssistantVisibleReply({ mediaUrls: ["https://example.com/a.png"] })).toBe(true);
    expect(hasAssistantVisibleReply({})).toBe(false);
  });
});

describe("buildAssistantStreamData", () => {
  it("normalizes media payloads for assistant stream events", () => {
    expect(
      buildAssistantStreamData({
        text: "hello",
        delta: "he",
        mediaUrl: "https://example.com/a.png",
      }),
    ).toEqual({
      text: "hello",
      delta: "he",
      mediaUrls: ["https://example.com/a.png"],
    });
  });
});

describe("consumePendingToolMediaIntoReply", () => {
  it("attaches queued tool media to the next assistant reply", () => {
    const state = {
      pendingToolMediaUrls: ["/tmp/a.png", "/tmp/b.png"],
      pendingToolAudioAsVoice: false,
    };

    expect(
      consumePendingToolMediaIntoReply(state, {
        text: "done",
      }),
    ).toEqual({
      text: "done",
      mediaUrls: ["/tmp/a.png", "/tmp/b.png"],
      audioAsVoice: undefined,
    });
    expect(state.pendingToolMediaUrls).toEqual([]);
  });

  it("preserves reasoning replies without consuming queued media", () => {
    const state = {
      pendingToolMediaUrls: ["/tmp/a.png"],
      pendingToolAudioAsVoice: true,
    };

    expect(
      consumePendingToolMediaIntoReply(state, {
        text: "thinking",
        isReasoning: true,
      }),
    ).toEqual({
      text: "thinking",
      isReasoning: true,
    });
    expect(state.pendingToolMediaUrls).toEqual(["/tmp/a.png"]);
    expect(state.pendingToolAudioAsVoice).toBe(true);
  });
});

describe("consumePendingToolMediaReply", () => {
  it("builds a media-only reply for orphaned tool media", () => {
    const state = {
      pendingToolMediaUrls: ["/tmp/reply.opus"],
      pendingToolAudioAsVoice: true,
    };

    expect(consumePendingToolMediaReply(state)).toEqual({
      mediaUrls: ["/tmp/reply.opus"],
      audioAsVoice: true,
    });
    expect(state.pendingToolMediaUrls).toEqual([]);
    expect(state.pendingToolAudioAsVoice).toBe(false);
  });
});

function createStreamingTestCtx() {
  const agentEvents: Array<{ stream: string; data: Record<string, unknown> }> = [];
  const partialReplies: Array<{ text?: string; mediaUrls?: string[] }> = [];
  const state = {
    deltaBuffer: "",
    blockBuffer: "",
    streamReasoning: false,
    includeReasoning: false,
    blockState: { thinking: false, final: false, inlineCode: { inCode: false, backticks: 0 } },
    partialBlockState: { thinking: false, final: false, inlineCode: { inCode: false, backticks: 0 } },
    reasoningStreamOpen: false,
    lastStreamedAssistant: undefined as string | undefined,
    lastStreamedAssistantCleaned: undefined as string | undefined,
    emittedAssistantUpdate: false,
    shouldEmitPartialReplies: true,
    blockReplyBreak: "message_end" as const,
    assistantTexts: [] as string[],
    assistantTextBaseline: 0,
    messagingToolSentTexts: [] as string[],
    deterministicApprovalPromptSent: false,
  };
  const ctx = {
    params: {
      runId: "run-silent-test",
      session: { id: "session-silent-test" },
      sessionKey: "agent:main:aa:test-silent",
      onAgentEvent: (evt: { stream: string; data: Record<string, unknown> }) => {
        agentEvents.push(evt);
      },
      onPartialReply: (payload: { text?: string; mediaUrls?: string[] }) => {
        partialReplies.push(payload);
      },
    },
    state,
    log: { debug: vi.fn(), warn: vi.fn() },
    stripBlockTags: (text: string) => text.replace(/<think>[\s\S]*?<\/think>/g, ""),
    consumePartialReplyDirectives: () => null,
    emitReasoningStream: vi.fn(),
    emitBlockChunk: vi.fn(),
    flushBlockReplyBuffer: vi.fn(),
    noteLastAssistant: vi.fn(),
    recordAssistantUsage: vi.fn(),
    finalizeAssistantTexts: vi.fn(),
  } as unknown as EmbeddedPiSubscribeContext;
  return { ctx, agentEvents, partialReplies };
}

describe("silent reply NO_REPLY streaming suppression", () => {
  it("holds NO_RE lead fragments so a chunked NO_REPLY emits nothing at all", () => {
    const { ctx, agentEvents, partialReplies } = createStreamingTestCtx();

    handleMessageUpdate(ctx, {
      message: { role: "assistant", content: [] },
      assistantMessageEvent: { type: "text_delta", delta: "NO_RE" },
    } as never);
    handleMessageUpdate(ctx, {
      message: { role: "assistant", content: [] },
      assistantMessageEvent: { type: "text_delta", delta: "PLY" },
    } as never);
    handleMessageEnd(ctx, {
      message: {
        role: "assistant",
        content: [{ type: "text", text: "NO_REPLY" }],
        timestamp: Date.now(),
      },
    } as never);

    expect(agentEvents).toEqual([]);
    expect(partialReplies).toEqual([]);
  });

  it("holds single-letter N prefix when NO_REPLY streams letter by letter", () => {
    const { ctx, agentEvents, partialReplies } = createStreamingTestCtx();

    for (const delta of ["N", "O", "_", "R", "E", "PLY"]) {
      handleMessageUpdate(ctx, {
        message: { role: "assistant", content: [] },
        assistantMessageEvent: { type: "text_delta", delta },
      } as never);
    }
    handleMessageEnd(ctx, {
      message: {
        role: "assistant",
        content: [{ type: "text", text: "NO_REPLY" }],
        timestamp: Date.now(),
      },
    } as never);

    expect(agentEvents).toEqual([]);
    expect(partialReplies).toEqual([]);
  });

  it("emits the complete text once a held NO prefix diverges into real words", () => {
    const { ctx, agentEvents } = createStreamingTestCtx();

    handleMessageUpdate(ctx, {
      message: { role: "assistant", content: [] },
      assistantMessageEvent: { type: "text_delta", delta: "NO" },
    } as never);
    expect(agentEvents).toEqual([]);

    handleMessageUpdate(ctx, {
      message: { role: "assistant", content: [] },
      assistantMessageEvent: { type: "text_delta", delta: " problem!" },
    } as never);
    expect(agentEvents).toEqual([
      {
        stream: "assistant",
        data: { text: "NO problem!", delta: "NO problem!" },
      },
    ]);
  });

  it("still emits a genuine standalone NO reply at message end", () => {
    const { ctx, agentEvents } = createStreamingTestCtx();

    handleMessageUpdate(ctx, {
      message: { role: "assistant", content: [] },
      assistantMessageEvent: { type: "text_delta", delta: "NO" },
    } as never);
    expect(agentEvents).toEqual([]);

    handleMessageEnd(ctx, {
      message: {
        role: "assistant",
        content: [{ type: "text", text: "NO" }],
        timestamp: Date.now(),
      },
    } as never);
    expect(agentEvents).toEqual([
      {
        stream: "assistant",
        data: { text: "NO", delta: "NO" },
      },
    ]);
  });

  it("does not fall back to raw thinking text when a thinking-tagged turn ends with NO_REPLY", () => {
    const { ctx, agentEvents } = createStreamingTestCtx();

    handleMessageEnd(ctx, {
      message: {
        role: "assistant",
        content: [{ type: "text", text: "<think>nothing to say</think>NO_REPLY" }],
        timestamp: Date.now(),
      },
    } as never);

    expect(agentEvents).toEqual([]);
  });

  it("marks work started only on visible reply chunks, not on <think> blocks or NO_REPLY prefixes", () => {
    const seen: AgentRunWorkEvent[] = [];
    const unsubscribe = onAgentRunWorkStarted((event) => {
      if (event.runId === "run-silent-test") {
        seen.push(event);
      }
    });
    try {
      const { ctx } = createStreamingTestCtx();
      ctx.params.suppressAssistantDisplay = true;

      handleMessageUpdate(ctx, {
        message: { role: "assistant", content: [] },
        assistantMessageEvent: { type: "text_delta", delta: "<think>private reasoning</think>" },
      } as never);
      handleMessageUpdate(ctx, {
        message: { role: "assistant", content: [] },
        assistantMessageEvent: { type: "text_delta", delta: "NO_RE" },
      } as never);
      handleMessageUpdate(ctx, {
        message: { role: "assistant", content: [] },
        assistantMessageEvent: { type: "text_delta", delta: "PLY" },
      } as never);
      expect(seen).toEqual([]);

      // Visible text marks work started even when suppressAssistantDisplay is true.
      const { ctx: visibleCtx } = createStreamingTestCtx();
      visibleCtx.params.suppressAssistantDisplay = true;
      handleMessageUpdate(visibleCtx, {
        message: { role: "assistant", content: [] },
        assistantMessageEvent: { type: "text_delta", delta: "Visible answer text" },
      } as never);
      expect(seen).toEqual([{ runId: "run-silent-test", kind: "answer" }]);
    } finally {
      unsubscribe();
    }
  });

  it("poisons outage refusal hold on thinking_start and thinking_delta without marking work started", () => {
    const seen: AgentRunWorkEvent[] = [];
    const unsubscribe = onAgentRunWorkStarted((event) => {
      if (event.runId === "run-silent-test") {
        seen.push(event);
      }
    });
    try {
      for (const assistantMessageEvent of [
        { type: "thinking_start" },
        { type: "thinking_delta", delta: "weighing options" },
      ]) {
        const release = markAgentRunWorkWatched("run-silent-test");
        noteAgentRunRefusedBeforeWork("run-silent-test", "overloaded");
        expect(readAgentRunRefusedBeforeWork("run-silent-test")?.reason).toBe("overloaded");

        const { ctx } = createStreamingTestCtx();
        handleMessageUpdate(ctx, {
          message: { role: "assistant", content: [] },
          assistantMessageEvent,
        } as never);

        expect(seen).toEqual([]);
        expect(readAgentRunRefusedBeforeWork("run-silent-test")).toBeUndefined();
        release();
      }
    } finally {
      unsubscribe();
      resetAgentRunWorkListenersForTest();
    }
  });
});
