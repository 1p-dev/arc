import { describe, expect, it } from "vitest";
import { toSlimHealth, type HealthSummary } from "./health.js";

// A representative FULL health snapshot: a default agent with an enabled
// heartbeat + sessions, a second disabled agent, a probed channel, and the
// duplicated/CLI-only regions (channelOrder/labels, heartbeatSeconds,
// durationMs, top-level sessions). toSlimHealth must keep only what the UI
// agent roster reads and drop the rest.
function makeFullHealth(): HealthSummary {
  const recent = [
    { key: "foo", updatedAt: 2000, age: 100 },
    { key: "bar", updatedAt: 1000, age: 200 },
  ];
  const longPrompt =
    "Read HEARTBEAT.md if it exists (workspace context). Follow it strictly. " +
    "Do not infer or repeat old tasks from prior chats.";
  return {
    ok: true,
    ts: 1_700_000_000_000,
    durationMs: 42,
    channels: {
      telegram: {
        accountId: "main",
        configured: true,
        probe: { ok: true, bot: { username: "bot" }, webhook: { url: "https://x/h" } },
        lastProbeAt: 1_700_000_000_000,
        accounts: {
          main: {
            accountId: "main",
            configured: true,
            probe: { ok: true, bot: { username: "bot" } },
          },
        },
      },
    },
    channelOrder: ["telegram"],
    channelLabels: { telegram: "Telegram" },
    heartbeatSeconds: 1800,
    defaultAgentId: "main",
    agents: [
      {
        agentId: "main",
        name: "Main",
        isDefault: true,
        heartbeat: {
          enabled: true,
          every: "30m",
          everyMs: 1_800_000,
          prompt: longPrompt,
          target: "last",
          model: "claude-opus-4-8",
          ackMaxChars: 280,
        },
        sessions: {
          path: "/home/user/.local/state/player-one/agents/main/sessions.json",
          count: 7,
          recent,
        },
      },
      {
        agentId: "ops",
        isDefault: false,
        heartbeat: {
          enabled: false,
          every: "disabled",
          everyMs: null,
          prompt: longPrompt,
          target: "none",
          ackMaxChars: 280,
        },
        sessions: {
          path: "/home/user/.local/state/player-one/agents/ops/sessions.json",
          count: 0,
          recent: [],
        },
      },
    ],
    sessions: {
      path: "/home/user/.local/state/player-one/agents/main/sessions.json",
      count: 7,
      recent,
    },
    degraded: { active: false, entries: [] },
  };
}

describe("toSlimHealth", () => {
  it("keeps the agent-roster fields the UI reads", () => {
    const slim = toSlimHealth(makeFullHealth());
    expect(slim.ok).toBe(true);
    expect(slim.ts).toBe(1_700_000_000_000);
    expect(slim.defaultAgentId).toBe("main");
    expect(slim.agents).toHaveLength(2);

    const main = slim.agents[0];
    expect(main.agentId).toBe("main");
    expect(main.name).toBe("Main");
    expect(main.isDefault).toBe(true);
    expect(main.heartbeat).toEqual({ enabled: true, every: "30m", model: "claude-opus-4-8" });
    expect(main.sessions).toEqual({ count: 7 });
  });

  it("drops channels and every CLI-only / duplicated region", () => {
    const slim = toSlimHealth(makeFullHealth());
    const top = slim as unknown as Record<string, unknown>;
    expect(top.channels).toBeUndefined();
    expect(top.channelOrder).toBeUndefined();
    expect(top.channelLabels).toBeUndefined();
    expect(top.heartbeatSeconds).toBeUndefined();
    expect(top.durationMs).toBeUndefined();
    // top-level sessions is a duplicate of agents[default].sessions
    expect(top.sessions).toBeUndefined();

    const heartbeat = slim.agents[0].heartbeat as unknown as Record<string, unknown>;
    expect(heartbeat.prompt).toBeUndefined();
    expect(heartbeat.everyMs).toBeUndefined();
    expect(heartbeat.target).toBeUndefined();
    expect(heartbeat.ackMaxChars).toBeUndefined();

    const sessions = slim.agents[0].sessions as unknown as Record<string, unknown>;
    expect(sessions.path).toBeUndefined();
    expect(sessions.recent).toBeUndefined();
  });

  it("omits optional name and heartbeat.model when absent on the source", () => {
    const slim = toSlimHealth(makeFullHealth());
    const ops = slim.agents[1] as unknown as Record<string, unknown>;
    expect("name" in ops).toBe(false);
    expect(slim.agents[1].heartbeat).toEqual({ enabled: false, every: "disabled" });
    expect("model" in slim.agents[1].heartbeat).toBe(false);
    expect(slim.agents[1].sessions).toEqual({ count: 0 });
  });
});
