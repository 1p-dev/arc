import { describe, expect, it } from "vitest";
import type { OpenClawConfig } from "../../config/config.js";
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
    expect(tool.description).toContain("never copy a callback or return sessionKey");
    expect(tool.description).toContain("final assistant text stays in the current session");
    expect(tool.description).toContain("necessary question, action request, correction");
    expect(tool.description).toContain("Never use send merely to acknowledge");
    expect(tool.description).toContain("end the local turn with NO_REPLY");
    expect(tool.description).toContain("Job-tagged tasks and events use their task lifecycle");
    expect(schema.properties?.message?.description).toContain(
      "gateway attaches the authoritative sender route separately",
    );
    expect(schema.properties?.message?.description).toContain(
      "Never send a mere acknowledgement, bare agreement, thanks",
    );
  });

  it("requires agentId for start and an exact sessionKey for send", async () => {
    const tool = createTeammateTool({ agentSessionKey: "agent:main:main", config });

    await expect(
      tool.execute("start-1", { action: "start", message: "Hello" }),
    ).resolves.toMatchObject({
      details: { status: "error", error: "agentId is required for start." },
    });
    await expect(
      tool.execute("send-1", { action: "send", message: "Hello" }),
    ).resolves.toMatchObject({
      details: { status: "error", error: "sessionKey is required for send." },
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
});
