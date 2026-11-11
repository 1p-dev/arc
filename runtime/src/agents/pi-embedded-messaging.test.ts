import { describe, expect, it } from "vitest";
import { isMessagingTool, isMessagingToolSendAction } from "./pi-embedded-messaging.js";

describe("agent chat messaging classification", () => {
  it("classifies only delivery actions as messaging sends", () => {
    expect(isMessagingTool("oc_agent_chat")).toBe(true);
    expect(isMessagingToolSendAction("oc_agent_chat", { action: "send" })).toBe(true);
    expect(isMessagingToolSendAction("oc_agent_chat", { action: "status" })).toBe(false);
    expect(isMessagingToolSendAction("oc_sessions_send", {})).toBe(true);
  });

  // `teammate_send` is the send-only form of `teammate`: every call is a
  // send, tracked as teammate's own send is, where teammate's wait is not.
  it("classifies every teammate_send call as the send teammate's action=send is", () => {
    expect(isMessagingTool("teammate")).toBe(true);
    expect(isMessagingToolSendAction("teammate", { action: "send" })).toBe(true);
    expect(isMessagingToolSendAction("teammate", { action: "wait" })).toBe(false);
    expect(isMessagingTool("teammate_send")).toBe(true);
    expect(isMessagingToolSendAction("teammate_send", { sessionKey: "agent:main:main", message: "Done." })).toBe(true);
  });
});
