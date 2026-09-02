import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { HealthSummary } from "../../commands/health.js";

// The refresh's synchronous phases are what a stall is made of, and the
// event-loop monitor cannot name them, so the refresh has to report its own
// timing. These tests pin both halves of that contract: silent when the work is
// cheap, and a line naming the slow phase when it is not.

const getHealthSnapshotMock = vi.fn<() => Promise<HealthSummary>>();
const warnMock = vi.fn();

vi.mock("../../commands/health.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../commands/health.js")>();
  return {
    ...actual,
    getHealthSnapshot: () => getHealthSnapshotMock(),
  };
});

vi.mock("../../logging/subsystem.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../logging/subsystem.js")>();
  return {
    ...actual,
    createSubsystemLogger: () => ({
      ...actual.createSubsystemLogger("test/health"),
      warn: warnMock,
    }),
  };
});

/**
 * Drive one refresh whose phases cost a known amount of wall clock. `probeMs` is
 * reported the way the snapshot reports it (awaited channel I/O, which yields the
 * loop and must not count against the budget); `prepareMs` is spent for real
 * before the snapshot resolves, standing in for the synchronous config, agent and
 * session-store work.
 */
async function refreshWithPhases(params: { prepareMs: number; probeMs: number }) {
  vi.resetModules();
  warnMock.mockClear();
  getHealthSnapshotMock.mockImplementation(async () => {
    const until = Date.now() + params.prepareMs;
    while (Date.now() < until) {
      // Busy-wait: the phase under test is synchronous, so it cannot be a sleep.
    }
    return {
      ok: true,
      ts: Date.now(),
      durationMs: params.probeMs,
      channels: {},
      channelOrder: [],
      channelLabels: {},
      heartbeatSeconds: 0,
      defaultAgentId: "main",
      agents: [],
      sessions: { path: "/tmp/sessions.json", count: 0, recent: [] },
    } as unknown as HealthSummary;
  });
  const { refreshGatewayHealthSnapshot } = await import("./health-state.js");
  await refreshGatewayHealthSnapshot({ probe: true });
}

describe("refreshGatewayHealthSnapshot timing", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.resetModules();
  });

  it("stays silent when the synchronous phases are cheap", async () => {
    await refreshWithPhases({ prepareMs: 0, probeMs: 0 });

    expect(warnMock).not.toHaveBeenCalled();
  });

  it("does not charge awaited channel probes against the budget", async () => {
    // A slow channel is a channel problem with its own surfaces. Counting probe
    // I/O here would fire on every healthy refresh, which is the flood that
    // makes an operator mute the line.
    await refreshWithPhases({ prepareMs: 0, probeMs: 5_000 });

    expect(warnMock).not.toHaveBeenCalled();
  });

  it("reports the blocking phase when preparation goes over budget", async () => {
    await refreshWithPhases({ prepareMs: 200, probeMs: 0 });

    expect(warnMock).toHaveBeenCalledTimes(1);
    const message = String(warnMock.mock.calls[0]?.[0] ?? "");
    expect(message).toContain("blocked the loop");
    expect(message).toContain("prepare");
    expect(message).toContain("probes 0ms awaited");
  });
});
