import { afterEach, describe, expect, it } from "vitest";
import { isTeamChatSubagentSessionKey } from "../sessions/session-key-utils.js";
import { deleteSession, resetProcessRegistryForTests } from "./bash-process-registry.js";
import { claimExecWakeSlot, resetExecWakeBudgetsForTests } from "./bash-tools.exec-wake.js";
import { createExecTool } from "./bash-tools.exec.js";

function textOf(result: { content: Array<{ type: string; text?: string }> }): string {
  const first = result.content[0];
  return first?.type === "text" ? (first.text ?? "") : "";
}

describe("team-chat subagent exec completion wake", () => {
  afterEach(() => {
    resetProcessRegistryForTests();
    resetExecWakeBudgetsForTests();
  });

  it("matches only internal team-chat helper keys (agent:<id>:subagent:a2a-<id>)", () => {
    expect(isTeamChatSubagentSessionKey("agent:main:subagent:a2a-83c06e1d")).toBe(true);
    expect(isTeamChatSubagentSessionKey("agent:arc-manager:subagent:a2a-c43eb3df-9336-42fe-a2a1-3f20d7cf560e")).toBe(
      true,
    );
    expect(isTeamChatSubagentSessionKey("agent:worker:subagent:job-abc-run1-uuid")).toBe(false);
    expect(isTeamChatSubagentSessionKey("agent:coordinator:subagent:job-abc-init")).toBe(false);
    expect(isTeamChatSubagentSessionKey("agent:main:subagent:11111111-2222-3333-4444-555555555555")).toBe(false);
    expect(isTeamChatSubagentSessionKey("agent:main:cron:daily-check")).toBe(false);
    expect(isTeamChatSubagentSessionKey("agent:main:a2a:hosted-digest")).toBe(false);
    expect(isTeamChatSubagentSessionKey("agent:main:subagent:a2a-")).toBe(false);
    expect(isTeamChatSubagentSessionKey("agent:main:main")).toBe(false);
    expect(isTeamChatSubagentSessionKey(undefined)).toBe(false);
  });

  it("registers the completion callback for an a2a team-chat helper", async () => {
    const tool = createExecTool({
      host: "gateway",
      security: "full",
      ask: "off",
      sessionKey: "agent:main:subagent:a2a-83c06e1d",
      notifyOnExit: true,
    });

    const result = await tool.execute("call-a2a", {
      command: "sleep 1",
      background: true,
    });
    const sessionId = (result.details as { sessionId?: string })?.sessionId;
    if (sessionId) {
      deleteSession(sessionId);
    }

    const text = textOf(result);
    expect(text).toContain("Completion is registered and will arrive automatically in this chat.");
    expect(text).not.toContain("scheduled or orchestrated run");
  });

  it("says the end may come late in a summary once the chat has no wake left this hour", async () => {
    const sessionKey = "agent:main:subagent:a2a-83c06e1d";
    for (let i = 0; i < 6; i += 1) {
      expect(claimExecWakeSlot(sessionKey)).toBe(true);
    }
    const tool = createExecTool({ host: "gateway", security: "full", ask: "off", sessionKey, notifyOnExit: true });

    const result = await tool.execute("call-late", { command: "sleep 1", background: true });
    const sessionId = (result.details as { sessionId?: string })?.sessionId;
    if (sessionId) {
      deleteSession(sessionId);
    }

    const text = textOf(result);
    expect(text).toContain("the end may come in a summary up to 5 minutes late");
    expect(text).not.toContain("will arrive automatically");
    expect(text).not.toContain("Do not poll for completion");
  });

  it.each([
    ["job worker", "agent:worker:subagent:job-j1-r1-u1"],
    ["generic subagent", "agent:main:subagent:11111111-2222-3333-4444-555555555555"],
    ["cron run", "agent:main:cron:daily-check"],
  ])("keeps %s orchestrated with no completion callback registered", async (_label, sessionKey) => {
    const tool = createExecTool({
      host: "gateway",
      security: "full",
      ask: "off",
      sessionKey,
      notifyOnExit: true,
    });

    const result = await tool.execute("call-orch", {
      command: "sleep 1",
      background: true,
    });
    const sessionId = (result.details as { sessionId?: string })?.sessionId;
    if (sessionId) {
      deleteSession(sessionId);
    }

    expect(textOf(result)).toContain("This is a scheduled or orchestrated run, and by design no completion callback");
  });
});
