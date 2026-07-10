// Webchat suppression of A2A protocol plumbing: bare control-token replies
// ("NO_REPLY" / "REPLY_SKIP") and the announce-step nudge must never render;
// messages that merely CONTAIN a token must always render.

import { describe, expect, it } from "vitest";
import {
  A2A_ANNOUNCE_STEP_TEXT,
  isA2AAnnounceStepText,
  isA2AControlMessage,
  isA2AControlToken,
} from "@/components/assistant-ui/thread/a2a-control";

describe("isA2AControlToken", () => {
  it("matches the bare tokens, with surrounding whitespace tolerated", () => {
    expect(isA2AControlToken("NO_REPLY")).toBe(true);
    expect(isA2AControlToken("REPLY_SKIP")).toBe(true);
    expect(isA2AControlToken("  NO_REPLY\n")).toBe(true);
  });

  it("never matches text that merely contains a token", () => {
    expect(isA2AControlToken("NO_REPLY needed here, all done")).toBe(false);
    expect(isA2AControlToken("I decided to reply REPLY_SKIP")).toBe(false);
    expect(isA2AControlToken("no_reply")).toBe(false);
    expect(isA2AControlToken("")).toBe(false);
  });
});

describe("isA2AControlMessage", () => {
  it("suppresses a single bare token text part", () => {
    expect(isA2AControlMessage([{ type: "text", text: "NO_REPLY" }])).toBe(true);
    expect(isA2AControlMessage([{ type: "text", text: " REPLY_SKIP " }])).toBe(true);
  });

  it("suppresses a token accompanied by a thinking block (reasoning permitted)", () => {
    expect(
      isA2AControlMessage([
        { type: "reasoning", text: "The exchange is complete, nothing to add." },
        { type: "text", text: "NO_REPLY" },
      ]),
    ).toBe(true);
  });

  it("never suppresses when tool-call or media parts are present", () => {
    expect(
      isA2AControlMessage([
        { type: "tool-call", toolName: "sessions_send", toolCallId: "t1" },
        { type: "text", text: "NO_REPLY" },
      ]),
    ).toBe(false);
    expect(
      isA2AControlMessage([
        { type: "image", image: "data:image/png;base64,x" },
        { type: "text", text: "REPLY_SKIP" },
      ]),
    ).toBe(false);
  });

  it("never suppresses messages that merely contain a token", () => {
    expect(
      isA2AControlMessage([{ type: "text", text: "Replying NO_REPLY to end this." }]),
    ).toBe(false);
  });

  it("requires exactly one text part", () => {
    expect(
      isA2AControlMessage([
        { type: "text", text: "NO_REPLY" },
        { type: "text", text: "and more" },
      ]),
    ).toBe(false);
    expect(isA2AControlMessage([{ type: "reasoning", text: "thinking only" }])).toBe(false);
    expect(isA2AControlMessage([])).toBe(false);
    expect(isA2AControlMessage("NO_REPLY")).toBe(false);
  });
});

describe("isA2AAnnounceStepText", () => {
  it("matches the literal announce-step nudge only", () => {
    expect(isA2AAnnounceStepText(A2A_ANNOUNCE_STEP_TEXT)).toBe(true);
    expect(isA2AAnnounceStepText("  Agent-to-agent announce step.\n")).toBe(true);
    expect(isA2AAnnounceStepText("Agent-to-agent announce step")).toBe(false);
    expect(isA2AAnnounceStepText("Agent-to-agent announce step. Please reply.")).toBe(false);
  });
});
