import { describe, expect, it } from "vitest";
import {
  CHANNEL_RESTART_EXHAUSTED_HEALTH_STATE,
  describeChannelFailureKind,
  describeTerminalChannelRecovery,
  evaluateChannelHealth,
  isOperatorActionableChannelFailure,
  isTerminalChannelHealthState,
  resolveChannelRestartReason,
} from "./channel-health-policy.js";

function evaluateDiscordHealth(account: Record<string, unknown>, now = 100_000, channelId = "discord") {
  return evaluateChannelHealth(account, {
    channelId,
    now,
    channelConnectGraceMs: 10_000,
    staleEventThresholdMs: 30_000,
  });
}

describe("evaluateChannelHealth", () => {
  it("treats disabled accounts as healthy unmanaged", () => {
    const evaluation = evaluateChannelHealth(
      {
        running: false,
        enabled: false,
        configured: true,
      },
      {
        channelId: "discord",
        now: 100_000,
        channelConnectGraceMs: 10_000,
        staleEventThresholdMs: 30_000,
      },
    );
    expect(evaluation).toEqual({ healthy: true, reason: "unmanaged" });
  });

  it("treats unconfigured accounts as healthy unmanaged", () => {
    const evaluation = evaluateDiscordHealth({
      running: false,
      enabled: true,
      configured: false,
    });
    expect(evaluation).toEqual({ healthy: true, reason: "unmanaged" });
  });

  it("uses channel connect grace before flagging disconnected", () => {
    const evaluation = evaluateChannelHealth(
      {
        running: true,
        connected: false,
        enabled: true,
        configured: true,
        lastStartAt: 95_000,
      },
      {
        channelId: "discord",
        now: 100_000,
        channelConnectGraceMs: 10_000,
        staleEventThresholdMs: 30_000,
      },
    );
    expect(evaluation).toEqual({ healthy: true, reason: "startup-connect-grace" });
  });

  it("treats active runs as busy even when disconnected", () => {
    const now = 100_000;
    const evaluation = evaluateChannelHealth(
      {
        running: true,
        connected: false,
        enabled: true,
        configured: true,
        activeRuns: 1,
        lastRunActivityAt: now - 30_000,
      },
      {
        channelId: "discord",
        now,
        channelConnectGraceMs: 10_000,
        staleEventThresholdMs: 30_000,
      },
    );
    expect(evaluation).toEqual({ healthy: true, reason: "busy" });
  });

  it("flags stale busy channels as stuck when run activity is too old", () => {
    const now = 100_000;
    const evaluation = evaluateChannelHealth(
      {
        running: true,
        connected: false,
        enabled: true,
        configured: true,
        activeRuns: 1,
        lastRunActivityAt: now - 26 * 60_000,
      },
      {
        channelId: "discord",
        now,
        channelConnectGraceMs: 10_000,
        staleEventThresholdMs: 30_000,
      },
    );
    expect(evaluation).toEqual({ healthy: false, reason: "stuck" });
  });

  it("ignores inherited busy flags until current lifecycle reports run activity", () => {
    const now = 100_000;
    const evaluation = evaluateChannelHealth(
      {
        running: true,
        connected: false,
        enabled: true,
        configured: true,
        lastStartAt: now - 30_000,
        busy: true,
        activeRuns: 1,
        lastRunActivityAt: now - 31_000,
      },
      {
        channelId: "discord",
        now,
        channelConnectGraceMs: 10_000,
        staleEventThresholdMs: 30_000,
      },
    );
    expect(evaluation).toEqual({ healthy: false, reason: "disconnected" });
  });

  it("flags stale sockets when transport activity ages beyond threshold", () => {
    const evaluation = evaluateChannelHealth(
      {
        running: true,
        connected: true,
        enabled: true,
        configured: true,
        lastStartAt: 0,
        lastTransportActivityAt: 0,
      },
      {
        channelId: "discord",
        now: 100_000,
        channelConnectGraceMs: 10_000,
        staleEventThresholdMs: 30_000,
      },
    );
    expect(evaluation).toEqual({ healthy: false, reason: "stale-socket" });
  });

  it("ignores stale app events without transport activity", () => {
    const evaluation = evaluateChannelHealth(
      {
        running: true,
        connected: true,
        enabled: true,
        configured: true,
        lastStartAt: 0,
        lastEventAt: 0,
      },
      {
        channelId: "discord",
        now: 100_000,
        channelConnectGraceMs: 10_000,
        staleEventThresholdMs: 30_000,
      },
    );
    expect(evaluation).toEqual({ healthy: true, reason: "healthy" });
  });

  it("flags telegram polling channels with stale transport activity", () => {
    const evaluation = evaluateChannelHealth(
      {
        running: true,
        connected: true,
        enabled: true,
        configured: true,
        lastStartAt: 0,
        lastTransportActivityAt: 0,
        mode: "polling",
      },
      {
        channelId: "telegram",
        now: 100_000,
        channelConnectGraceMs: 10_000,
        staleEventThresholdMs: 30_000,
      },
    );
    expect(evaluation).toEqual({ healthy: false, reason: "stale-socket" });
  });

  it("trusts explicit transport activity instead of webhook mode heuristics", () => {
    const evaluation = evaluateDiscordHealth({
      running: true,
      connected: true,
      enabled: true,
      configured: true,
      lastStartAt: 0,
      lastTransportActivityAt: 0,
      mode: "webhook",
    });
    expect(evaluation).toEqual({ healthy: false, reason: "stale-socket" });
  });

  it("does not flag stale sockets for channels without transport tracking", () => {
    const evaluation = evaluateDiscordHealth({
      running: true,
      connected: true,
      enabled: true,
      configured: true,
      lastStartAt: 0,
      lastTransportActivityAt: null,
    });
    expect(evaluation).toEqual({ healthy: true, reason: "healthy" });
  });

  it("does not flag stale sockets without an active connected socket", () => {
    const evaluation = evaluateDiscordHealth(
      {
        running: true,
        enabled: true,
        configured: true,
        lastStartAt: 0,
        lastTransportActivityAt: 0,
      },
      75_000,
      "discord",
    );
    expect(evaluation).toEqual({ healthy: true, reason: "healthy" });
  });

  it("ignores inherited transport timestamps from a previous lifecycle", () => {
    const evaluation = evaluateDiscordHealth(
      {
        running: true,
        connected: true,
        enabled: true,
        configured: true,
        lastStartAt: 50_000,
        lastTransportActivityAt: 10_000,
      },
      75_000,
      "discord",
    );
    expect(evaluation).toEqual({ healthy: true, reason: "healthy" });
  });

  it("flags inherited transport timestamps after the lifecycle exceeds the stale threshold", () => {
    const evaluation = evaluateChannelHealth(
      {
        running: true,
        connected: true,
        enabled: true,
        configured: true,
        lastStartAt: 50_000,
        lastTransportActivityAt: 10_000,
      },
      {
        channelId: "discord",
        now: 140_000,
        channelConnectGraceMs: 10_000,
        staleEventThresholdMs: 30_000,
      },
    );
    expect(evaluation).toEqual({ healthy: false, reason: "stale-socket" });
  });

  it("does not treat quiet Slack app activity as stale socket health", () => {
    const evaluation = evaluateChannelHealth(
      {
        running: true,
        connected: true,
        enabled: true,
        configured: true,
        lastStartAt: 0,
        lastEventAt: 0,
      },
      {
        channelId: "slack",
        now: 35 * 60_000,
        channelConnectGraceMs: 10_000,
        staleEventThresholdMs: 30 * 60_000,
      },
    );
    expect(evaluation).toEqual({ healthy: true, reason: "healthy" });
  });
});

describe("resolveChannelRestartReason", () => {
  it("maps not-running + high reconnect attempts to gave-up", () => {
    const reason = resolveChannelRestartReason(
      {
        running: false,
        reconnectAttempts: 10,
      },
      { healthy: false, reason: "not-running" },
    );
    expect(reason).toBe("gave-up");
  });

  it("maps disconnected to disconnected instead of stuck", () => {
    const reason = resolveChannelRestartReason(
      {
        running: true,
        connected: false,
        enabled: true,
        configured: true,
      },
      { healthy: false, reason: "disconnected" },
    );
    expect(reason).toBe("disconnected");
  });
});

describe("terminal channel health", () => {
  it("treats restart exhaustion as terminal with explicit recovery guidance", () => {
    expect(isTerminalChannelHealthState(CHANNEL_RESTART_EXHAUSTED_HEALTH_STATE)).toBe(true);
    expect(describeTerminalChannelRecovery(CHANNEL_RESTART_EXHAUSTED_HEALTH_STATE)).toContain("explicit start");
  });
});

describe("isOperatorActionableChannelFailure", () => {
  it("parks an authentication failure", () => {
    expect(isOperatorActionableChannelFailure({ failureKind: "authentication" })).toBe(true);
  });

  it("parks a configuration failure", () => {
    expect(isOperatorActionableChannelFailure({ failureKind: "configuration" })).toBe(true);
  });

  it("keeps retrying a transient failure", () => {
    expect(isOperatorActionableChannelFailure({ failureKind: "transient" })).toBe(false);
  });

  it("keeps retrying a failure nobody could classify", () => {
    expect(isOperatorActionableChannelFailure({ failureKind: "unknown" })).toBe(false);
  });

  it("keeps retrying when the channel says it has no classified failure", () => {
    expect(isOperatorActionableChannelFailure({ failureKind: null })).toBe(false);
  });

  it("keeps today's behaviour for a channel that publishes no classification", () => {
    expect(isOperatorActionableChannelFailure({ running: true, connected: false })).toBe(true);
  });

  it("ignores case and surrounding space, so a provider's spelling cannot dodge the park", () => {
    expect(isOperatorActionableChannelFailure({ failureKind: " Authentication " })).toBe(true);
  });

  it("treats an empty string as no classified failure rather than an unknown word", () => {
    expect(isOperatorActionableChannelFailure({ failureKind: "   " })).toBe(false);
  });
});

describe("describeChannelFailureKind", () => {
  it("names the kind for a log line", () => {
    expect(describeChannelFailureKind({ failureKind: "Transient" })).toBe("transient");
  });

  it("distinguishes a classified non-failure from an unclassified one", () => {
    expect(describeChannelFailureKind({ failureKind: null })).toBe("none");
    expect(describeChannelFailureKind({})).toBe("unclassified");
  });
});
