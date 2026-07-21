import { describe, expect, it } from "vitest";

import {
  isSidebarSessionKeyVisible,
  isSidebarSessionVisible,
  SIDEBAR_ALLOWED_HIDDEN_KEY_FRAGMENTS,
  SIDEBAR_HIDDEN_AGENTS,
  SIDEBAR_HIDDEN_KEY_FRAGMENTS,
} from "@/lib/sidebarSessions";

describe("sidebar session visibility", () => {
  it("keeps pair-thread and job-worker chats in the owning agent's list", () => {
    expect(isSidebarSessionKeyVisible("agent:general:subagent:a2a-thread-1")).toBe(true);
    expect(isSidebarSessionKeyVisible("agent:coder:subagent:job-job-1-run-1")).toBe(true);
  });

  it("still hides ordinary subagents and background session types", () => {
    expect(isSidebarSessionKeyVisible("agent:general:subagent:ordinary-child")).toBe(false);
    expect(isSidebarSessionKeyVisible("agent:main:flowdown:run-1")).toBe(false);
    expect(isSidebarSessionKeyVisible("agent:main:cron:job-1")).toBe(false);
    expect(isSidebarSessionKeyVisible("agent:main:aa:chat-1")).toBe(true);
  });

  it("keeps Engram sleep runs out of ordinary chat lists", () => {
    expect(SIDEBAR_HIDDEN_AGENTS).toContain("engram");
    expect(isSidebarSessionVisible("agent:engram:sleep:run-1", "engram")).toBe(false);
    expect(isSidebarSessionVisible("agent:engram:sleep:run-2", null)).toBe(false);
    expect(isSidebarSessionVisible("agent:main:aa:chat-1", "main")).toBe(true);
  });

  it("keeps the client guard aligned with the session-index query exceptions", () => {
    expect(SIDEBAR_HIDDEN_KEY_FRAGMENTS).toContain(":subagent:");
    expect(SIDEBAR_ALLOWED_HIDDEN_KEY_FRAGMENTS).toEqual([":subagent:a2a-", ":subagent:job-"]);
  });
});
