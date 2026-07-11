import { describe, expect, it } from "vitest";
import { extractTeammateReplyFromToolResult } from "@/components/chat/TeamChatMessageCard";

const okResult = JSON.stringify({
  runId: "567ab395",
  status: "ok",
  reply: "Nice, dry and mild is perfect for it. Are they going solo?",
  sessionKey: "agent:general:subagent:2cca76ea-b64a-466d-ad23-cf0dc4b51bf9",
  delivery: { status: "pending", mode: "announce" },
});

describe("extractTeammateReplyFromToolResult", () => {
  it("extracts the reply and session key from a historical waited result", () => {
    const parsed = extractTeammateReplyFromToolResult("oc_sessions_send", okResult);
    expect(parsed).not.toBeNull();
    expect(parsed!.reply).toMatch(/dry and mild/);
    expect(parsed!.sessionKey).toBe("agent:general:subagent:2cca76ea-b64a-466d-ad23-cf0dc4b51bf9");
  });

  it("accepts the unprefixed tool name too", () => {
    expect(extractTeammateReplyFromToolResult("sessions_send", okResult)).not.toBeNull();
  });

  it("does not duplicate a reply already persisted as a typed team-chat card", () => {
    const persisted = JSON.stringify({
      ...JSON.parse(okResult),
      teamChatReplyPersisted: true,
    });
    expect(extractTeammateReplyFromToolResult("oc_sessions_send", persisted)).toBeNull();
  });

  it("ignores other tools even with a reply-shaped payload", () => {
    expect(extractTeammateReplyFromToolResult("oc_sessions_spawn", okResult)).toBeNull();
    expect(extractTeammateReplyFromToolResult("web_fetch", okResult)).toBeNull();
  });

  it("ignores current acceptance-only results with no reply", () => {
    const accepted = JSON.stringify({ runId: "x", status: "accepted", sessionKey: "agent:a:aa:1" });
    expect(extractTeammateReplyFromToolResult("oc_sessions_send", accepted)).toBeNull();
  });

  it("ignores error text and non-JSON results", () => {
    expect(extractTeammateReplyFromToolResult("oc_sessions_send", "boom")).toBeNull();
    expect(extractTeammateReplyFromToolResult("oc_sessions_send", undefined)).toBeNull();
  });
});
