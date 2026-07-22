import { describe, expect, it } from "vitest";

import {
  isSidebarSessionKeyVisible,
  isSidebarSessionVisible,
  SIDEBAR_ALLOWED_HIDDEN_KEY_FRAGMENTS,
  SIDEBAR_HIDDEN_AGENTS,
  SIDEBAR_HIDDEN_KEY_FRAGMENTS,
  isEngramTerminalSessionChange,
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

  it("shows Engram sleep runs while keeping passthrough sessions hidden", () => {
    expect(SIDEBAR_HIDDEN_AGENTS).not.toContain("engram");
    expect(SIDEBAR_HIDDEN_AGENTS).toContain("passthrough");
    expect(isSidebarSessionVisible("agent:engram:sleep:run-1", "engram")).toBe(true);
    expect(isSidebarSessionVisible("agent:engram:sleep:run-2", null)).toBe(true);
    expect(isSidebarSessionVisible("agent:passthrough:aa:title-1", "passthrough")).toBe(false);
    expect(isSidebarSessionVisible("agent:main:aa:chat-1", "main")).toBe(true);
  });

  it("keeps the client guard aligned with the session-index query exceptions", () => {
    expect(SIDEBAR_HIDDEN_KEY_FRAGMENTS).toContain(":subagent:");
    expect(SIDEBAR_ALLOWED_HIDDEN_KEY_FRAGMENTS).toEqual([":subagent:a2a-", ":subagent:job-"]);
  });
});

describe("Engram sidebar refresh events", () => {
  it("accepts only terminal Engram lifecycle changes", () => {
    expect(
      isEngramTerminalSessionChange({
        sessionKey: "agent:engram:sleep:legal-memory:run-1",
        phase: "end",
      }),
    ).toBe(true);
    expect(
      isEngramTerminalSessionChange({
        sessionKey: "agent:engram:sleep:legal-memory:run-1",
        phase: "error",
      }),
    ).toBe(true);
    expect(
      isEngramTerminalSessionChange({
        sessionKey: "agent:engram:sleep:legal-memory:run-1",
        phase: "start",
      }),
    ).toBe(false);
    expect(
      isEngramTerminalSessionChange({ sessionKey: "agent:main:chat-1", phase: "end" }),
    ).toBe(false);
    expect(
      isEngramTerminalSessionChange({ sessionKey: "agent:engram:other:run-1", phase: "end" }),
    ).toBe(false);
    expect(
      isEngramTerminalSessionChange({ sessionKey: "agent:engram:sleep:", phase: "end" }),
    ).toBe(false);
  });
});
