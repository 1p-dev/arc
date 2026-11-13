import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Every run's lifecycle passes persistGatewaySessionLifecycleEvent, which is
 * where the journal's system-written task events are asked for
 * (journal/lifecycle-events.ts decides which sessions and runs write one).
 */

const mocks = vi.hoisted(() => ({
  load: vi.fn(),
  update: vi.fn(async () => undefined),
  write: vi.fn(async () => undefined),
}));

vi.mock("./session-utils.js", () => ({ loadSessionEntry: mocks.load }));
vi.mock("../config/sessions.js", () => ({ updateSessionStoreEntry: mocks.update }));
vi.mock("../journal/lifecycle-events.js", () => ({ writeLifecycleTaskEvent: mocks.write }));

import { persistGatewaySessionLifecycleEvent } from "./session-lifecycle-state.js";

const ENTRY = { arcTeam: "team-build", role: "worker" };

beforeEach(() => {
  vi.clearAllMocks();
});

describe("persisting a run's lifecycle", () => {
  it("asks for the task event of the session's own row, under its canonical key, after the row is updated", async () => {
    mocks.load.mockReturnValue({ storePath: "/s", canonicalKey: "agent:main:subagent:w1", entry: ENTRY });
    const event = { ts: 1, data: { phase: "end" } };

    await persistGatewaySessionLifecycleEvent({ sessionKey: "AGENT:main:subagent:w1", event });

    expect(mocks.update).toHaveBeenCalledTimes(1);
    expect(mocks.write).toHaveBeenCalledWith({ sessionKey: "agent:main:subagent:w1", entry: ENTRY, event });
    expect(mocks.update.mock.invocationCallOrder[0]).toBeLessThan(mocks.write.mock.invocationCallOrder[0]);
  });

  it("asks for nothing for a session the store does not hold, or a phase that is not a start, end or error", async () => {
    mocks.load.mockReturnValue({ storePath: "/s", canonicalKey: "agent:main:subagent:w1", entry: undefined });
    await persistGatewaySessionLifecycleEvent({
      sessionKey: "agent:main:subagent:w1",
      event: { ts: 1, data: { phase: "end" } },
    });
    mocks.load.mockReturnValue({ storePath: "/s", canonicalKey: "agent:main:subagent:w1", entry: ENTRY });
    await persistGatewaySessionLifecycleEvent({
      sessionKey: "agent:main:subagent:w1",
      event: { ts: 1, data: { phase: "fallback" } },
    });
    expect(mocks.write).not.toHaveBeenCalled();
  });
});
