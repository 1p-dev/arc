import { afterEach, describe, expect, it } from "vitest";
import {
  __testing,
  getBrowserAgentActivity,
  markBrowserAgentConnectionAttached,
  markBrowserAgentConnectionDetached,
  withAgentBrowserExecution,
  withBrowserAgentCall,
} from "./agent-activity.js";

afterEach(() => {
  __testing.reset();
});

describe("browser agent activity", () => {
  it("ignores operator calls outside an agent tool execution", async () => {
    let during: ReturnType<typeof getBrowserAgentActivity> | undefined;

    await withBrowserAgentCall("player-one", "http://127.0.0.1:18800", async () => {
      during = getBrowserAgentActivity("player-one");
    });

    expect(during).toEqual({ connectionCount: 0, activeCalls: 0 });
    expect(getBrowserAgentActivity("player-one")).toEqual({ connectionCount: 0, activeCalls: 0 });
  });

  it("counts only currently executing agent browser calls", async () => {
    let release: (() => void) | undefined;
    const pendingWork = new Promise<void>((resolve) => {
      release = resolve;
    });

    const call = withAgentBrowserExecution("agent:main:session", async () =>
      withBrowserAgentCall("player-one", "http://127.0.0.1:18800", async () => {
        expect(getBrowserAgentActivity("player-one")).toEqual({
          connectionCount: 0,
          activeCalls: 1,
        });
        await pendingWork;
      }),
    );

    await Promise.resolve();
    expect(getBrowserAgentActivity("player-one").activeCalls).toBe(1);
    release?.();
    await call;
    expect(getBrowserAgentActivity("player-one")).toEqual({ connectionCount: 0, activeCalls: 0 });
  });

  it("tracks one persistent automation transport until it detaches", async () => {
    await withAgentBrowserExecution("agent:main:session", async () => {
      await withBrowserAgentCall("player-one", "http://127.0.0.1:18800", async () => {
        markBrowserAgentConnectionAttached("player-one", "http://127.0.0.1:18800/");
        markBrowserAgentConnectionAttached("player-one", "http://127.0.0.1:18800");
        expect(getBrowserAgentActivity("player-one")).toEqual({
          connectionCount: 1,
          activeCalls: 1,
        });
      });
    });

    expect(getBrowserAgentActivity("player-one")).toEqual({ connectionCount: 1, activeCalls: 0 });

    markBrowserAgentConnectionDetached("http://127.0.0.1:18800/");
    expect(getBrowserAgentActivity("player-one")).toEqual({ connectionCount: 0, activeCalls: 0 });
  });

  it("does not attach a profile probe outside a tracked browser route", async () => {
    await withAgentBrowserExecution("agent:main:session", async () => {
      markBrowserAgentConnectionAttached("player-one", "http://127.0.0.1:18800");
    });

    expect(getBrowserAgentActivity("player-one")).toEqual({ connectionCount: 0, activeCalls: 0 });
  });
});
