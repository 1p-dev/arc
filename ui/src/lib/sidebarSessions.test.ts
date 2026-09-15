import { describe, expect, it } from "vitest";
import { isSidebarSessionVisible, SIDEBAR_HIDDEN_AGENTS, sidebarRowVisibility } from "./sidebarSessions";

/**
 * The gateway lifts the standing key hiding for an explicit kinds ask; the
 * client used to put it back on every fetched page, so Scheduled runs and
 * Flow runs were empty on every install (mai, 2026-09-15).
 */
describe("sidebarRowVisibility", () => {
  const cron = "agent:main:cron:d51b7ff4-c12f-44af-877a-c78301d7b495";
  const flow = "agent:main:flowdown:run-1";
  const helper = "agent:general:subagent:a2a-271bc320";
  const chat = "agent:main:aa:3c11027e";

  it("hides the structural keys when no kinds are asked, as the default view always did", () => {
    const visible = sidebarRowVisibility(undefined);
    expect(visible).toBe(isSidebarSessionVisible);
    expect(visible(cron, "main")).toBe(false);
    expect(visible(flow, "main")).toBe(false);
    expect(visible(chat, "main")).toBe(true);
    expect(sidebarRowVisibility([])(cron, "main")).toBe(false);
  });

  it("keeps every row the server returned for a kinds ask, hidden agents excepted", () => {
    const scheduled = sidebarRowVisibility(["scheduled"]);
    expect(scheduled(cron, "main")).toBe(true);
    expect(sidebarRowVisibility(["flow"])(flow, "main")).toBe(true);
    expect(sidebarRowVisibility(["helper"])(helper, "general")).toBe(true);
    // The hidden-agent rule is about who owns the chat, not what kind it is;
    // the list is empty today, so the test names an agent for the duration.
    SIDEBAR_HIDDEN_AGENTS.push("hidden-bot");
    try {
      expect(scheduled("agent:hidden-bot:cron:sleep", "hidden-bot")).toBe(false);
      expect(scheduled("agent:hidden-bot:cron:sleep", undefined)).toBe(false);
    } finally {
      SIDEBAR_HIDDEN_AGENTS.pop();
    }
  });
});
