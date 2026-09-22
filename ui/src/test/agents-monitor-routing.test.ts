import { describe, expect, it, vi } from "vitest";
import type { GatewayClient } from "@/gateway/client";
import { agentRunsLocally, isRemoteAgent } from "@/lib/agent-detail-policy";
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

/**
 * A health ping is not a roster.
 *
 * It carries session counts and heartbeats and nothing the roster owns, so the
 * row it builds for an id the last full fetch never described has no execution
 * kind, no identity and no tags. That row still appears -- an agent the runtime
 * is plainly running should not be missing from the page -- but it must never
 * pass for a local agent, and it must not be the last word: the roster is asked
 * once, and the authoritative row replaces it.
 *
 * `agents-monitor-routing.test.ts` already pinned the row's appearance on
 * purpose ("still adds an agent health knows about"), so that behaviour is kept
 * exactly and these cases pin what the row may MEAN.
 */
describe("AgentsMonitor health merge, on an agent the roster has not described", () => {
  const knownRoster = {
    defaultId: "alpha",
    mainKey: "agent:alpha:main",
    agents: [{ id: "alpha", name: "Alpha", isDefault: true, executionKind: "embedded", sessions: { count: 1 } }],
  } as unknown as Parameters<AgentsMonitor["applyEvent"]>[0];

  it("never hands the UI a row it would treat as local", () => {
    const next = new HealthAgentsMonitor().applyHealth(knownRoster, {
      agents: [{ agentId: "beta", sessions: { count: 0 } }],
    });
    const invented = next?.agents.find((agent) => agent.id === "beta");

    expect(invented).toBeDefined();
    expect(invented?.executionKind).toBeUndefined();
    // Both predicates say no. `isRemoteAgent` alone is not the test: its false
    // branch is what the local-only surfaces used to read as permission.
    expect(isRemoteAgent(invented)).toBe(false);
    expect(agentRunsLocally(invented)).toBe(false);
  });

  it("asks the roster for the real row, once per id and not on every ping", () => {
    vi.useFakeTimers();
    try {
      const monitor = new HealthAgentsMonitor();
      const refresh = vi.spyOn(monitor, "refresh").mockResolvedValue();

      monitor.applyHealth(knownRoster, { agents: [{ agentId: "beta", sessions: { count: 0 } }] });
      vi.advanceTimersByTime(300);
      expect(refresh).toHaveBeenCalledTimes(1);

      // Health repeats every few seconds. A refetch per ping for an id the
      // roster genuinely never lists would poll for ever.
      monitor.applyHealth(knownRoster, { agents: [{ agentId: "beta", sessions: { count: 1 } }] });
      vi.advanceTimersByTime(1000);
      expect(refresh).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("asks for nothing when every agent in the ping is one the roster described", () => {
    vi.useFakeTimers();
    try {
      const monitor = new HealthAgentsMonitor();
      const refresh = vi.spyOn(monitor, "refresh").mockResolvedValue();

      monitor.applyHealth(knownRoster, { agents: [{ agentId: "alpha", sessions: { count: 2 } }] });
      vi.advanceTimersByTime(1000);

      expect(refresh).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("asks for nothing before a fetch has ever answered", () => {
    vi.useFakeTimers();
    try {
      const monitor = new HealthAgentsMonitor();
      const refresh = vi.spyOn(monitor, "refresh").mockResolvedValue();

      // There is no "the last fetch did not know" yet: the first load is
      // already in flight, and a second one would race it for nothing.
      monitor.applyHealth(null, { agents: [{ agentId: "beta", sessions: { count: 0 } }] });
      vi.advanceTimersByTime(1000);

      expect(refresh).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("AgentsMonitor picture paths", () => {
  it("keeps the runtime's bare avatar path even when the gateway is on another origin", async () => {
    // The monitor used to join httpBaseUrl on at load time, so every surface
    // that checks for a same-origin PATH (the share card, a peer's author)
    // threw the picture away and drew the generated face (2026-09-23). The
    // one resolver, `resolveAvatarRef`, adds the address where it is drawn.
    const request = vi.fn(async (method: string) => {
      if (method === "agents.list") {
        return {
          ok: true,
          payload: {
            defaultId: "alpha",
            mainKey: "agent:alpha:main",
            agents: [{ id: "alpha", identity: { name: "Alpha", avatarUrl: "/__avatars__/alpha?v=k1" } }],
          },
        };
      }
      if (method === "agents.profiles") return { ok: true, payload: { profiles: [] } };
      if (method === "routing.get") return { ok: true, payload: { table: { rules: [], default: { models: [] } } } };
      if (method === "agent-tags.bulk") return { ok: true, payload: { agentTags: {} } };
      if (method === "agent.sandbox.list") return { ok: true, payload: { sandboxed: [] } };
      return { ok: false, error: { message: `Unexpected method: ${method}` } };
    });
    const gateway = { request, httpBaseUrl: "https://gateway.test", snapshot: undefined } as unknown as GatewayClient;
    const result = await new TestAgentsMonitor().fetch(gateway);
    expect(result.agents[0].identity?.avatarUrl).toBe("/__avatars__/alpha?v=k1");
  });
});
