import { describe, expect, it, vi } from "vitest";
import type { GatewayClient } from "@/gateway/client";
import { AgentsMonitor } from "@/monitors/agents";

class TestAgentsMonitor extends AgentsMonitor {
  fetch(gateway: GatewayClient) {
    return this.fetchData(gateway);
  }
}

describe("AgentsMonitor model display", () => {
  it("uses the routing table without loading the server config", async () => {
    const request = vi.fn(async (method: string) => {
      if (method === "agents.list") {
        return {
          ok: true,
          payload: {
            defaultId: "alpha",
            mainKey: "agent:alpha:main",
            agents: [{ id: "alpha" }, { id: "beta" }],
          },
        };
      }
      if (method === "agents.profiles") {
        return { ok: true, payload: { profiles: [] } };
      }
      if (method === "routing.get") {
        return {
          ok: true,
          payload: {
            table: {
              rules: [
                {
                  id: "agent-alpha",
                  when: [{ provider: "agent", value: "alpha" }],
                  use: { models: ["openai/gpt-alpha"] },
                },
              ],
              default: { models: ["anthropic/claude-default"] },
            },
          },
        };
      }
      if (method === "agent-tags.bulk") {
        return { ok: true, payload: { agentTags: {} } };
      }
      if (method === "agent.sandbox.list") {
        return { ok: true, payload: { sandboxed: [] } };
      }
      return { ok: false, error: { message: `Unexpected method: ${method}` } };
    });
    const gateway = {
      request,
      httpBaseUrl: "",
      snapshot: undefined,
    } as unknown as GatewayClient;

    const result = await new TestAgentsMonitor().fetch(gateway);

    expect(result.agents.map((agent) => [agent.id, agent.model])).toEqual([
      ["alpha", "openai/gpt-alpha"],
      ["beta", "anthropic/claude-default"],
    ]);
    expect(request).toHaveBeenCalledWith("routing.get", {});
    expect(request).not.toHaveBeenCalledWith("config.get", {});
  });
});
