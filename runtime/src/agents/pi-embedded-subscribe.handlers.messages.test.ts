import { afterEach, describe, expect, it } from "vitest";
import {
  buildAssistantStreamData,
  consumePendingToolMediaIntoReply,
  consumePendingToolMediaReply,
  hasAssistantVisibleReply,
  handleMessageEnd,
  resolveSilentReplyFallbackText,
} from "./pi-embedded-subscribe.handlers.messages.js";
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
