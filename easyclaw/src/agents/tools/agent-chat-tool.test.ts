import { afterEach, describe, expect, it } from "vitest";
import type { OpenClawConfig } from "../../config/config.js";
import { __testing, createOpenClawTools } from "../openclaw-tools.js";

afterEach(() => {
  __testing.setDepsForTest();
});

describe("agent chat tool surface", () => {
  it("keeps the prefixed compatibility tool callable but marked deprecated", () => {
    const tool = createOpenClawTools({ agentSessionKey: "agent:main:main" }).find(
      (candidate) => candidate.name === "oc_agent_chat",
    );
    expect(tool).toBeDefined();
    const schema = tool?.parameters as {
      properties?: Record<string, unknown> & {
        action?: { anyOf?: Array<{ const?: string }> };
      };
    };
    const actions = schema.properties?.action?.anyOf?.map((entry) => entry.const);
    expect(actions).toEqual(["send", "post", "wait", "open", "status", "set-label"]);
    expect(schema.properties).not.toHaveProperty("turnBudget");
    expect(tool?.description).toContain("DEPRECATED");
  });

  it("honours an injected static config over the production live loader", async () => {
    __testing.setDepsForTest({
      config: {
        tools: {
          sessions: { visibility: "all" },
          agentToAgent: { enabled: true, allow: ["main"] },
        },
      } as OpenClawConfig,
      loadConfig: () =>
        ({
          tools: {
            sessions: { visibility: "all" },
            agentToAgent: { enabled: true, allow: ["*"] },
          },
        }) as OpenClawConfig,
    });
    const tool = createOpenClawTools({ agentSessionKey: "agent:main:main" }).find(
      (candidate) => candidate.name === "oc_agent_chat",
    );
    expect(tool).toBeDefined();

    const result = await tool?.execute("call-policy", {
      action: "open",
      agentId: "researcher",
    });
    expect(result?.details).toMatchObject({
      status: "forbidden",
      deprecationWarning: expect.stringContaining("teammate(action=start|send)"),
    });
  });
});
