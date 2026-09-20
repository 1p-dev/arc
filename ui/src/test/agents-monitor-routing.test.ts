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

/**
 * The roster row as the gateway actually sends it.
 *
 * `listAgentsForGateway` (`runtime/src/gateway/session-utils.ts`) emits exactly
 * four fields per agent -- `id`, `name`, `identity`, `executionKind` -- and
 * everything else the page reads (tags, sandbox, sessions, profile) is added by
 * this monitor from other calls. A fixture written from the AgentEntry shape
 * instead of that one proves nothing about the wire, which is how a roster test
 * can be green while the running page shows the wrong thing.
 *
 * `executionKind` is the field with a consequence: it decides the "Shared with
 * you" badge on the gallery and the picker, the controls the detail page hides,
 * and the composer's external-audience line. All four read it from here.
 */
describe("AgentsMonitor execution kind, from the wire shape", () => {
  const wireGateway = (agents: Array<Record<string, unknown>>) => {
    const request = vi.fn(async (method: string) => {
      if (method === "agents.list") {
        return {
          ok: true,
          payload: { defaultId: "general", mainKey: "agent:general:main", scope: "per-sender", agents },
        };
      }
      if (method === "agents.profiles") return { ok: true, payload: { profiles: [] } };
      return { ok: false, error: { message: `unstubbed: ${method}` } };
    });
    return { request, httpBaseUrl: "", snapshot: undefined } as unknown as GatewayClient;
  };

  it("carries an imported agent's kind through to the entry the page reads", async () => {
    const result = await new TestAgentsMonitor().fetch(
      wireGateway([
        { id: "general", name: "General", executionKind: "embedded" },
        // What a completed pairing adds: `registerImportedAgent` writes a
        // config entry with `runtime: { type: "a2a" }`, and the gateway turns
        // that into this row.
        { id: "nordvik-planner", name: "Planner", executionKind: "a2a" },
      ]),
    );

    expect(result.agents.find((agent) => agent.id === "nordvik-planner")?.executionKind).toBe("a2a");
    expect(result.agents.find((agent) => agent.id === "general")?.executionKind).toBe("embedded");
  });

  it("refuses a kind this build does not know rather than calling it local", async () => {
    // The permissive answer is the dangerous one here: a kind we cannot reason
    // about must not be shown as an agent that runs on this instance.
    const result = await new TestAgentsMonitor().fetch(
      wireGateway([{ id: "future", name: "Future", executionKind: "quantum" }]),
    );
    expect(result.agents[0].executionKind).toBeUndefined();
  });
});
