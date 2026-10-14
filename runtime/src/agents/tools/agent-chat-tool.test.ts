import { afterEach, describe, expect, it } from "vitest";
import type { PlayerOneConfig } from "../../config/config.js";
import { __testing, createPlayerOneTools } from "../player-one-tools.js";

afterEach(() => {
  __testing.setDepsForTest();
});

describe("agent chat tool surface", () => {
  it("keeps the prefixed compatibility tool callable but marked deprecated", () => {
    const tool = createPlayerOneTools({ agentSessionKey: "agent:main:main" }).find(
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
    // Both configs register the target agent so the request clears the
    // registration gate; only the A2A allow list separates them. The injected
    // config forbids "researcher", the live loader would allow it.
    __testing.setDepsForTest({
      config: {
        agents: { list: [{ id: "main" }, { id: "researcher" }] },
        tools: {
          sessions: { visibility: "all" },
          agentToAgent: { enabled: true, allow: ["main"] },
        },
      } as PlayerOneConfig,
      loadConfig: () =>
        ({
          agents: { list: [{ id: "main" }, { id: "researcher" }] },
          tools: {
            sessions: { visibility: "all" },
            agentToAgent: { enabled: true, allow: ["*"] },
          },
        }) as PlayerOneConfig,
    });
    const tool = createPlayerOneTools({ agentSessionKey: "agent:main:main" }).find(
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
