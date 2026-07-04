import { describe, expect, it } from "vitest";
import type { OpenClawConfig } from "../../config/config.js";
import { createSessionsHistoryTool } from "./sessions-history-tool.js";

function parseResult(result: { content: Array<{ type: string; text?: string }> }) {
  const text = result.content.find((block) => block.type === "text")?.text ?? "{}";
  return JSON.parse(text) as Record<string, unknown>;
}

function historyTool(params: { found: boolean; messages?: unknown[] }) {
  return createSessionsHistoryTool({
    agentSessionKey: "agent:ops:subagent:abc",
    config: {} as OpenClawConfig,
    callGateway: (async () => ({
      messages: params.messages ?? [],
      found: params.found,
    })) as never,
  });
}

describe("sessions_history found flag", () => {
  it("treats the requester's never-materialized main as an empty transcript, not an error", async () => {
    const tool = historyTool({ found: false });
    const result = await tool.execute("call-1", { sessionKey: "main" });
    const payload = parseResult(result as never);
    expect(payload.status).toBeUndefined();
    expect(payload.sessionKey).toBe("main");
    expect(payload.messages).toEqual([]);
  });

  it("errors on found=false for a non-main key (typo'd or stale)", async () => {
    const tool = historyTool({ found: false });
    const result = await tool.execute("call-2", { sessionKey: "agent:ops:subagent:gone" });
    const payload = parseResult(result as never);
    expect(payload.status).toBe("error");
    expect(payload.error).toContain("Session not found: agent:ops:subagent:gone");
  });

  it("returns history normally when the session exists", async () => {
    const tool = historyTool({
      found: true,
      messages: [{ role: "assistant", content: "hello" }],
    });
    const result = await tool.execute("call-3", { sessionKey: "main" });
    const payload = parseResult(result as never);
    expect(payload.status).toBeUndefined();
    expect(payload.messages).toEqual([{ role: "assistant", content: "hello" }]);
  });

  it("keeps legacy behavior when the gateway does not report found", async () => {
    const tool = createSessionsHistoryTool({
      agentSessionKey: "agent:ops:subagent:abc",
      config: {} as OpenClawConfig,
      callGateway: (async () => ({ messages: [] })) as never,
    });
    const result = await tool.execute("call-4", { sessionKey: "agent:ops:subagent:gone" });
    const payload = parseResult(result as never);
    expect(payload.status).toBeUndefined();
    expect(payload.messages).toEqual([]);
  });
});
