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

/**
 * Health pings arrive every few seconds over the WebSocket and rebuild every
 * agent entry. They carry no identity, so the rebuild has to keep what the
 * last full fetch learned -- and it used to do that by listing the fields to
 * copy, which meant `sandbox` was dropped and the golden locks vanished from
 * the agents page moments after it loaded.
 */
class HealthAgentsMonitor extends AgentsMonitor {
  applyHealth(current: Parameters<AgentsMonitor["applyEvent"]>[0], payload: unknown) {
    return this.applyEvent(current, "health", payload);
  }
}

describe("AgentsMonitor health merge", () => {
  const current = {
    defaultId: "alpha",
    mainKey: "agent:alpha:main",
    globalToolsConfig: undefined,
    agents: [
      {
        id: "alpha",
        name: "Alpha",
        isDefault: true,
        sandbox: true,
        tags: ["support"],
        sessions: { count: 1 },
        identity: { name: "Alpha", avatarUrl: "/avatars/alpha.png" },
        model: "claude",
      },
    ],
  } as unknown as Parameters<AgentsMonitor["applyEvent"]>[0];

  it("keeps the sandbox flag, so the lock survives a health ping", () => {
    const monitor = new HealthAgentsMonitor();
    const next = monitor.applyHealth(current, {
      agents: [{ agentId: "alpha", sessions: { count: 2 } }],
    });
    expect(next?.agents[0].sandbox).toBe(true);
    expect(next?.agents[0].sessions.count).toBe(2);
  });

  it("keeps everything else the fetch knew, not just the fields once listed", () => {
    const monitor = new HealthAgentsMonitor();
    const next = monitor.applyHealth(current, {
      agents: [{ agentId: "alpha", sessions: { count: 2 } }],
    });
    const agent = next?.agents[0];
    expect(agent?.identity?.avatarUrl).toBe("/avatars/alpha.png");
    expect(agent?.tags).toEqual(["support"]);
    expect(agent?.model).toBe("claude");
  });

  it("still adds an agent health knows about but the last fetch did not", () => {
    const monitor = new HealthAgentsMonitor();
    const next = monitor.applyHealth(current, {
      agents: [{ agentId: "beta", sessions: { count: 0 } }],
    });
    expect(next?.agents.map((a) => a.id)).toEqual(["beta"]);
    expect(next?.agents[0].sandbox).toBeUndefined();
  });
});
