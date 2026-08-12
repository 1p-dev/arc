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

    await withBrowserAgentCall("easy", "http://127.0.0.1:18800", async () => {
      during = getBrowserAgentActivity("easy");
    });

    expect(during).toEqual({ connectionCount: 0, activeCalls: 0 });
    expect(getBrowserAgentActivity("easy")).toEqual({ connectionCount: 0, activeCalls: 0 });
  });

  it("counts only currently executing agent browser calls", async () => {
    let release: (() => void) | undefined;
    const pendingWork = new Promise<void>((resolve) => {
      release = resolve;
    });

    const call = withAgentBrowserExecution("agent:main:session", async () =>
      withBrowserAgentCall("easy", "http://127.0.0.1:18800", async () => {
        expect(getBrowserAgentActivity("easy")).toEqual({
          connectionCount: 0,
          activeCalls: 1,
        });
        await pendingWork;
      }),
    );

    await Promise.resolve();
    expect(getBrowserAgentActivity("easy").activeCalls).toBe(1);
    release?.();
    await call;
    expect(getBrowserAgentActivity("easy")).toEqual({ connectionCount: 0, activeCalls: 0 });
  });

  it("tracks one persistent automation transport until it detaches", async () => {
    await withAgentBrowserExecution("agent:main:session", async () => {
      await withBrowserAgentCall("easy", "http://127.0.0.1:18800", async () => {
        markBrowserAgentConnectionAttached("easy", "http://127.0.0.1:18800/");
        markBrowserAgentConnectionAttached("easy", "http://127.0.0.1:18800");
        expect(getBrowserAgentActivity("easy")).toEqual({
          connectionCount: 1,
          activeCalls: 1,
        });
      });
    });

    expect(getBrowserAgentActivity("easy")).toEqual({ connectionCount: 1, activeCalls: 0 });

    markBrowserAgentConnectionDetached("http://127.0.0.1:18800/");
    expect(getBrowserAgentActivity("easy")).toEqual({ connectionCount: 0, activeCalls: 0 });
  });

  it("does not attach a profile probe outside a tracked browser route", async () => {
    await withAgentBrowserExecution("agent:main:session", async () => {
      markBrowserAgentConnectionAttached("easy", "http://127.0.0.1:18800");
    });

    expect(getBrowserAgentActivity("easy")).toEqual({ connectionCount: 0, activeCalls: 0 });
  });
});
