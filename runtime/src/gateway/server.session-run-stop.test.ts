import { describe, expect, it } from "vitest";
import { __testing as sessionRunStop, quietGatewaySession, takeOverGatewaySessionWakes } from "./session-run-stop.js";
import { getFreePort, installGatewayTestHooks, startGatewayServer } from "./test-helpers.js";

installGatewayTestHooks();

// A manager stopping a session below it goes through the stop the gateway
// registers when it starts (session-run-stop.ts). Unregistered, the stop does
// nothing and the old behaviour comes back unseen: the stopped run written up
// as "LLM request failed" and its chat reading as running (arc lane E review,
// 2026-11-10: removing the registration left every other test green).
describe("the gateway's stop for a session's runs", () => {
  it("is registered while the gateway runs and released when it closes", async () => {
    expect(sessionRunStop.isRegistered()).toBe(false);
    const server = await startGatewayServer(await getFreePort());
    try {
      expect(sessionRunStop.isRegistered()).toBe(true);
      // The halt quiets a session through the gateway's own scheduler and queue (arc lane F).
      await expect(quietGatewaySession("agent:main:subagent:nothing-scheduled", Date.now())).resolves.toEqual({
        wakes: [],
        removed: [],
        queuedInputs: 0,
      });
      // A take-over gives the halt's wakes back through the same scheduler: with
      // nothing to pass on, nothing is unread or left behind.
      await expect(
        takeOverGatewaySessionWakes({
          fromKey: "agent:main:subagent:nothing-scheduled",
          toKey: "agent:main:subagent:its-replacement",
          halted: [],
        }),
      ).resolves.toEqual({ set: [], rebound: [], passed: [], failed: [], stuck: [] });
    } finally {
      await server.close({ reason: "session run stop test complete" });
    }
    expect(sessionRunStop.isRegistered()).toBe(false);
  });
});
