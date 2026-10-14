import { describe, expect, it } from "vitest";
import type { PlayerOneConfig } from "../../config/config.js";
import { createSessionsSendTool } from "./sessions-send-tool.js";

describe("sessions_send compatibility alias", () => {
  it("emits a durable deprecation warning even when the legacy call is invalid", async () => {
    const tool = createSessionsSendTool({
      agentSessionKey: "agent:main:main",
      config: { tools: { sessions: { visibility: "all" } } } as PlayerOneConfig,
    });

    const result = await tool.execute("call-1", {});

    expect(tool.description).toContain("DEPRECATED");
    expect(result.details).toMatchObject({
      status: "error",
      deprecationWarning: expect.stringContaining("teammate(action=start|send)"),
    });
    expect(result.content[0]).toMatchObject({
      type: "text",
      text: expect.stringContaining("DEPRECATED"),
    });
  });
});
