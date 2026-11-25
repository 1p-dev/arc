import { describe, expect, it } from "vitest";
import {
  isSidebarSessionVisible,
  SIDEBAR_HIDDEN_AGENTS,
  SIDEBAR_HIDDEN_KEY_FRAGMENTS,
  sidebarRowVisibility,
} from "./sidebarSessions";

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

/**
 * Operator ruling, 24 Nov 2026: a detached helper keeps its `:subagent:` key
 * but is a top-level chat, so the All view shows it. The gateway decides by the
 * catalogue's depth; the client must not re-hide the row it returns, and reads
 * the same fact from the row's `chatKind`.
 */
describe("the All view hides a :subagent: key only below a lead", () => {
  const all = sidebarRowVisibility(undefined);
  const detached = "agent:main:subagent:0c3b7d2a-detached";

  it("shows a top-level :subagent: row", () => {
    expect(all(detached, "main", "chat")).toBe(true);
  });

  it("keeps a :subagent: row below a lead hidden, and one whose kind is unknown", () => {
    expect(all(detached, "main", "helper")).toBe(false);
    expect(all(detached, "main", undefined)).toBe(false);
    expect(all(detached, "main", null)).toBe(false);
    expect(all(detached, "main")).toBe(false);
  });

  it("leaves cron, flowdown and passthrough hidden by key whatever the row's kind", () => {
    for (const kind of ["chat", "scheduled", "flow", "api", undefined]) {
      expect(all("agent:main:cron:nightly", "main", kind)).toBe(false);
      expect(all("agent:main:flowdown:run-1", "main", kind)).toBe(false);
      expect(all("agent:passthrough:openai:summary", "passthrough", kind)).toBe(false);
    }
  });

  it("still sends the gateway every fragment, in the order Trash and its runtime parity copy expect", () => {
    expect(SIDEBAR_HIDDEN_KEY_FRAGMENTS).toEqual([":subagent:", ":flowdown:", ":cron:", "agent:passthrough:"]);
  });
});
