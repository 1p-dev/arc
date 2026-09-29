import { describe, expect, it } from "vitest";
import { OTHER_SPEAKERS } from "../test-helpers/typed-entry-transcript.js";
import { isOperatorMessage, OPERATOR_SPEAKER_LABEL, userSpeakerLabel } from "./message-speaker.js";
import { buildSystemEntryMessage } from "./system-entry.js";

describe("userSpeakerLabel and isOperatorMessage", () => {
  it("call the operator's own words User, typed or from the dashboard", () => {
    for (const message of [
      { role: "user", content: "hi" },
      { role: "user", content: "hi", provenance: { kind: "external_user", sourceChannel: "webchat" } },
    ]) {
      expect(userSpeakerLabel(message)).toBe(OPERATOR_SPEAKER_LABEL);
      expect(isOperatorMessage(message)).toBe(true);
    }
  });

  it("name every other speaker of a user row, and never call one the operator", () => {
    for (const speaker of OTHER_SPEAKERS) {
      expect(userSpeakerLabel(speaker.message), speaker.text).toBe(speaker.label);
      expect(isOperatorMessage(speaker.message), speaker.text).toBe(false);
    }
  });

  it("name a send to the other side of a chat another instance started without guessing whom", () => {
    const send = {
      role: "user",
      content: "On it.",
      teamChat: {
        threadId: "thread-shared",
        fromAgentId: "main",
        fromSessionKey: "agent:main:a2a:shared",
        toAgentId: "main",
        toSessionKey: "agent:main:a2a:shared",
        deliveryMode: "wake",
        direction: "outgoing",
      },
      provenance: { kind: "inter_session", sourceTool: "teammate" },
    };
    expect(userSpeakerLabel(send)).toBe("Agent, sent to the other side");
  });

  it("never call a typed system entry or an agent's reply the operator's", () => {
    expect(isOperatorMessage(buildSystemEntryMessage({ type: "mode-change", text: "Speak back is on." }))).toBe(false);
    expect(isOperatorMessage({ role: "assistant", content: "hello" })).toBe(false);
  });
});
