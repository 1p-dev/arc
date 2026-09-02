import { describe, expect, it } from "vitest";
import { isMessagingTool, isMessagingToolSendAction } from "./pi-embedded-messaging.js";

describe("agent chat messaging classification", () => {
  it("classifies only delivery actions as messaging sends", () => {
    expect(isMessagingTool("oc_agent_chat")).toBe(true);
    expect(isMessagingToolSendAction("oc_agent_chat", { action: "send" })).toBe(true);
    expect(isMessagingToolSendAction("oc_agent_chat", { action: "status" })).toBe(false);
    expect(isMessagingToolSendAction("oc_sessions_send", {})).toBe(true);
  });
});
