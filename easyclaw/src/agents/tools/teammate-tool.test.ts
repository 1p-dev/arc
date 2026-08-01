import { describe, expect, it } from "vitest";
import type { OpenClawConfig } from "../../config/config.js";
import { TEAM_CHAT_MAX_CAUSAL_HOPS } from "../../sessions/team-chat.js";
import { createTeammateTool } from "./teammate-tool.js";

const config = {
  tools: {
    sessions: { visibility: "all" },
    agentToAgent: { enabled: true, allow: ["main"] },
  },
} as OpenClawConfig;

describe("teammate tool", () => {
  it("exposes only start and send", () => {
    const tool = createTeammateTool({ agentSessionKey: "agent:main:main", config });
    const schema = tool.parameters as {
      properties?: {
        action?: { anyOf?: Array<{ const?: string }> };
        message?: { description?: string };
        replyTo?: unknown;
      };
    };

    expect(tool.name).toBe("teammate");
    expect(schema.properties?.action?.anyOf?.map((entry) => entry.const)).toEqual([
      "start",
      "send",
    ]);
    expect(schema.properties).toHaveProperty("replyTo");
    expect(tool.description).not.toContain("never copy a callback or return sessionKey");
    expect(tool.description).toContain("active target is interrupted or steered");
    expect(tool.description).toContain("idle target starts a turn");
    expect(tool.description).toContain("hopsRemaining");
    expect(tool.description).toContain("do not narrate, repeat, or announce");
    expect(tool.description).not.toContain("NO_REPLY");
    expect(tool.description).not.toContain("acknowledge");
    expect(tool.description).not.toContain("Job-tagged");
    expect(schema.properties?.message?.description).toContain(
      "gateway attaches the authoritative sender route separately",
    );
    expect(schema.properties?.message?.description).toContain(
      "do not put a callback or return sessionKey",
    );
    expect(schema.properties?.message?.description).not.toContain("acknowledgement");
  });

  it("requires agentId for start and a sessionKey or label for send", async () => {
    const tool = createTeammateTool({ agentSessionKey: "agent:main:main", config });

    await expect(
      tool.execute("start-1", { action: "start", message: "Hello" }),
    ).resolves.toMatchObject({
      details: { status: "error", error: "agentId is required for start." },
    });
    await expect(
      tool.execute("start-2", {
        action: "start",
        agentId: "researcher",
        label: "some-label",
        message: "Hello",
      }),
    ).resolves.toMatchObject({
      details: { status: "error", error: "start does not accept label." },
    });
    await expect(
      tool.execute("send-1", { action: "send", message: "Hello" }),
    ).resolves.toMatchObject({
      details: { status: "error", error: "sessionKey or label is required for send." },
    });
    await expect(
      tool.execute("send-2", {
        action: "send",
        agentId: "researcher",
        sessionKey: "agent:researcher:main",
        message: "Hello",
      }),
    ).resolves.toMatchObject({
      details: { status: "error", error: "send does not accept agentId." },
    });
  });

  it("advertises label targeting for send", () => {
    const tool = createTeammateTool({ agentSessionKey: "agent:main:main", config });
    const schema = tool.parameters as {
      properties?: { label?: { description?: string } };
    };
    expect(schema.properties).toHaveProperty("label");
    expect(schema.properties?.label?.description).toContain("label");
    expect(tool.description).toContain("label");
  });

  it("returns remaining causal hops to the caller", async () => {
    const tool = createTeammateTool({
      agentSessionKey: "agent:main:main",
      config,
      teamChatChain: { id: "chain-1", hop: TEAM_CHAT_MAX_CAUSAL_HOPS },
    });

    const result = await tool.execute("send-at-limit", {
      action: "send",
      sessionKey: "agent:researcher:subagent:chain-limit",
      message: "This would exceed the chain limit",
    });

    expect(result.details).toMatchObject({ status: "error", hopsRemaining: 0 });
    expect(result.content).toContainEqual(
      expect.objectContaining({ text: expect.stringContaining('"hopsRemaining": 0') }),
    );
  });
});
