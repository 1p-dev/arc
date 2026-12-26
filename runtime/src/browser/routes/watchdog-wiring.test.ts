import { beforeEach, describe, expect, it, vi } from "vitest";
import { noteBrowserActionTab } from "../action-steps.js";
import { withAgentBrowserExecution } from "../agent-activity.js";
import { browserStopKey, trackBrowserStop } from "../browser-stops.js";
import { BrowserTabNotFoundError } from "../errors.js";
import { findRecoveryClosedTarget } from "../recovery-closed-tabs.js";
import type { BrowserRouteContext } from "../server-context.js";
import type { BrowserRequest, BrowserResponse, BrowserRouteRegistrar } from "./types.js";

/**
 * The watchdog as the browser tool meets it: through the real
 * registerBrowserRoutes and the real in-process dispatcher, with only the route
 * modules and the process reading replaced (#675).
 */

type Behaviour = "hang" | "ok";

const behaviour: Record<string, Behaviour> = { "/act": "hang", "/snapshot": "ok", "/tabs": "hang" };
const pending = new Set<string>();
const warnings: string[] = [];
/** The tab the fake /act resolves to, as the real routes record it when the call starts. */
let resolvedTab: ((req: BrowserRequest) => string | undefined) | undefined;
let privateBytes: number | null = 10 * 1024 * 1024;

function handler(path: string) {
  return async (req: BrowserRequest, res: BrowserResponse) => {
    noteBrowserActionTab(resolvedTab?.(req));
    if (behaviour[path] === "hang") {
      pending.add(path);
      await new Promise<void>(() => {});
      return;
    }
    res.json({ ok: path, targetId: (req.body as { targetId?: string } | undefined)?.targetId ?? null });
  };
}

vi.mock("../../logging/subsystem.js", () => ({
  createSubsystemLogger: () => ({
    child: () => ({
      warn: (line: string) => warnings.push(line),
      info: () => {},
      error: () => {},
      debug: () => {},
    }),
  }),
}));

vi.mock("../resource-diagnostics.js", () => ({
  readBrowserResourceDiagnostics: () => ({ payload: { processes: { privateBytes } } }),
}));

vi.mock("./agent.js", () => ({
  registerBrowserAgentRoutes: (app: BrowserRouteRegistrar) => {
    app.post("/act", handler("/act"));
    app.get("/snapshot", handler("/snapshot"));
  },
}));
vi.mock("./basic.js", () => ({ registerBrowserBasicRoutes: () => {} }));
vi.mock("./tabs.js", () => ({
  registerBrowserTabRoutes: (app: BrowserRouteRegistrar) => {
    app.get("/tabs", handler("/tabs"));
  },
}));

const { createBrowserRouteDispatcher } = await import("./dispatcher.js");

const closeTab = vi.fn(async (_targetId: string) => {});
const isReachable = vi.fn(async (_timeoutMs?: number) => true);
const stopRunningBrowser = vi.fn(async () => ({ stopped: true }));

function makeCtx(watchdog: unknown): BrowserRouteContext {
  return {
    state: () => ({ resolved: { watchdog } }),
    forProfile: (name?: string) => ({
      profile: { name: name ?? "player-one", cdpUrl: "http://127.0.0.1:18800", driver: "player-one" },
      closeTab,
      isReachable,
      stopRunningBrowser,
    }),
  } as unknown as BrowserRouteContext;
}

const WATCHDOG = { enabled: true, actionBudgetMs: 1_000, memoryCapBytes: 2048 * 1024 * 1024 };

beforeEach(() => {
  behaviour["/act"] = "hang";
  behaviour["/snapshot"] = "ok";
  behaviour["/tabs"] = "hang";
  pending.clear();
  warnings.length = 0;
  privateBytes = 10 * 1024 * 1024;
  resolvedTab = undefined;
  closeTab.mockReset().mockResolvedValue(undefined);
  isReachable.mockReset().mockResolvedValue(true);
  stopRunningBrowser.mockClear();
});

describe("browser action watchdog wiring", () => {
  it("returns the named error to the caller while the action is still hung, then serves the next call", async () => {
    const dispatcher = createBrowserRouteDispatcher(makeCtx(WATCHDOG));
    const startedAt = Date.now();

    const timedOut = await dispatcher.dispatch({
      method: "POST",
      path: "/act",
      body: { kind: "click", targetId: "TAB-1", profile: "ghl" },
      transportTimeoutMs: 3_500,
    });

    // The caller is back well inside its own 3.5s transport window, and the
    // handler it was waiting on has still not finished.
    expect(Date.now() - startedAt).toBeLessThan(3_000);
    expect(pending.has("/act")).toBe(true);
    expect(timedOut.status).toBe(504);
    expect(String((timedOut.body as { error: string }).error)).toContain('browser action timed out: "act:click"');
    expect(String((timedOut.body as { error: string }).error)).toContain('on profile "ghl"');
    expect(String((timedOut.body as { error: string }).error)).toContain("its tab was closed because the call hung");
    expect(closeTab).toHaveBeenCalledWith("TAB-1");
    expect(warnings.join("\n")).toContain('browser watchdog: "act:click"');
    expect(warnings.join("\n")).toContain("targetId=TAB-1");

    // The gateway is not wedged: the very next action goes through the same
    // dispatcher and answers normally.
    behaviour["/act"] = "ok";
    const after = await dispatcher.dispatch({
      method: "POST",
      path: "/act",
      body: { kind: "click", targetId: "TAB-2", profile: "ghl" },
      transportTimeoutMs: 3_500,
    });
    expect(after).toEqual({ status: 200, body: { ok: "/act", targetId: "TAB-2" } });
  });

  it("closes only the tab the hung call was using when it named none, and leaves the browser running", async () => {
    resolvedTab = () => "TAB-USED";
    const dispatcher = createBrowserRouteDispatcher(makeCtx(WATCHDOG));
    const result = await dispatcher.dispatch({ method: "POST", path: "/act", body: { kind: "evaluate" } });

    expect(result.status).toBe(504);
    expect(closeTab.mock.calls).toEqual([["TAB-USED"]]);
    expect(stopRunningBrowser).not.toHaveBeenCalled();
    const message = String((result.body as { error: string }).error);
    expect(message).toContain("its tab was closed because the call hung");
    expect(message).toContain("its other tabs are still open");
    const line = warnings.join("\n");
    expect(line).toContain("recovery=tab-closed targetId=TAB-USED (resolved; the caller named none)");
    expect(line).not.toContain("restartReason");
  });

  it("closes each call's own tab when two chats hang at once", async () => {
    resolvedTab = (req) => `TAB-${(req.body as { kind: string }).kind}`;
    const dispatcher = createBrowserRouteDispatcher(makeCtx(WATCHDOG));
    await Promise.all([
      dispatcher.dispatch({ method: "POST", path: "/act", body: { kind: "one" } }),
      dispatcher.dispatch({ method: "POST", path: "/act", body: { kind: "two" } }),
    ]);

    expect(closeTab.mock.calls.map(([id]) => id).toSorted()).toEqual(["TAB-one", "TAB-two"]);
    expect(stopRunningBrowser).not.toHaveBeenCalled();
  });

  it("restarts the browser when it still does not answer once the tab is closed", async () => {
    resolvedTab = () => "TAB-USED";
    isReachable.mockResolvedValue(false);
    const dispatcher = createBrowserRouteDispatcher(makeCtx(WATCHDOG));
    const result = await dispatcher.dispatch({ method: "POST", path: "/act", body: { kind: "evaluate" } });

    expect(closeTab).toHaveBeenCalledWith("TAB-USED");
    expect(stopRunningBrowser).toHaveBeenCalledTimes(1);
    expect(String((result.body as { error: string }).error)).toContain("the browser was stopped");
    expect(warnings.join("\n")).toContain("recovery=browser-restarted restartReason=silent-after-tab-close");
  });

  it("closes and stops nothing while the browser is already being stopped", async () => {
    let finish!: () => void;
    const stopping = trackBrowserStop(
      browserStopKey({ name: "player-one", cdpUrl: "http://127.0.0.1:18800" }),
      () =>
        new Promise<void>((resolve) => {
          finish = resolve;
        }),
    );
    const dispatcher = createBrowserRouteDispatcher(makeCtx(WATCHDOG));
    const result = await dispatcher.dispatch({ method: "POST", path: "/act", body: { kind: "click", targetId: "T1" } });
    finish();
    await stopping;

    expect(result.status).toBe(504);
    expect(closeTab).not.toHaveBeenCalled();
    expect(stopRunningBrowser).not.toHaveBeenCalled();
    const message = String((result.body as { error: string }).error);
    expect(message).toContain("already being stopped or restarted, so nothing was closed for this call");
    expect(message).toContain("Try the same call again");
    expect(warnings.join("\n")).toContain("recovery=already-stopping");
  });

  it("restarts the browser when the tab will not close", async () => {
    closeTab.mockRejectedValue(new Error("fetch failed"));
    const dispatcher = createBrowserRouteDispatcher(makeCtx(WATCHDOG));
    await dispatcher.dispatch({ method: "POST", path: "/act", body: { kind: "click", targetId: "TAB-1" } });

    expect(stopRunningBrowser).toHaveBeenCalledTimes(1);
    expect(warnings.join("\n")).toContain("recovery=browser-restarted restartReason=tab-close-failed");
  });

  it("does not restart a browser that answers when the hung tab is already gone", async () => {
    closeTab.mockRejectedValue(new BrowserTabNotFoundError("tab not found"));
    const dispatcher = createBrowserRouteDispatcher(makeCtx(WATCHDOG));
    await dispatcher.dispatch({ method: "POST", path: "/act", body: { kind: "click", targetId: "TAB-1" } });

    expect(stopRunningBrowser).not.toHaveBeenCalled();
    expect(warnings.join("\n")).toContain("recovery=tab-closed");
  });

  it("records the closed tab, and which chat its own error already told", async () => {
    resolvedTab = () => "TAB-RECORDED";
    const dispatcher = createBrowserRouteDispatcher(makeCtx(WATCHDOG));
    await withAgentBrowserExecution("agent:main:chat-a", () =>
      dispatcher.dispatch({ method: "POST", path: "/act", body: { kind: "evaluate" } }),
    );

    expect(findRecoveryClosedTarget("http://127.0.0.1:18800", "TAB-RECORDED")).toMatchObject({
      targetId: "TAB-RECORDED",
      toldSessionKey: "agent:main:chat-a",
    });
  });

  it("stops the browser when the tab the hung action was using is not known", async () => {
    const dispatcher = createBrowserRouteDispatcher(makeCtx(WATCHDOG));
    const result = await dispatcher.dispatch({ method: "POST", path: "/act", body: { kind: "resize" } });

    expect(result.status).toBe(504);
    expect(closeTab).not.toHaveBeenCalled();
    expect(stopRunningBrowser).toHaveBeenCalledTimes(1);
    expect(String((result.body as { error: string }).error)).toContain("the browser was stopped");
    expect(warnings.join("\n")).toContain("recovery=browser-restarted restartReason=tab-unknown");
  });

  it("refuses a watched action over the memory cap and never runs it", async () => {
    privateBytes = 3_000 * 1024 * 1024;
    behaviour["/snapshot"] = "hang";
    const dispatcher = createBrowserRouteDispatcher(makeCtx(WATCHDOG));

    const result = await dispatcher.dispatch({
      method: "GET",
      path: "/snapshot",
      query: { profile: "ghl", targetId: "TAB-1" },
    });

    expect(result.status).toBe(507);
    // The cap is about the browser, not a tab: it stops the browser as before.
    expect(closeTab).not.toHaveBeenCalled();
    expect(warnings.join("\n")).not.toContain("restartReason");
    expect(pending.has("/snapshot")).toBe(false);
    expect(String((result.body as { error: string }).error)).toContain("above the 2048 MiB cap");
    expect(stopRunningBrowser).toHaveBeenCalledTimes(1);
  });

  it("leaves an unwatched route exactly as it was", async () => {
    const dispatcher = createBrowserRouteDispatcher(makeCtx(WATCHDOG));
    let settled = false;
    const inFlight = dispatcher.dispatch({ method: "GET", path: "/tabs" }).finally(() => {
      settled = true;
    });
    inFlight.catch(() => {});

    await new Promise((resolve) => setTimeout(resolve, 1_400));
    expect(pending.has("/tabs")).toBe(true);
    expect(settled).toBe(false);
    expect(closeTab).not.toHaveBeenCalled();
    expect(stopRunningBrowser).not.toHaveBeenCalled();
  });

  it("is a no-op when the operator turns it off", async () => {
    const dispatcher = createBrowserRouteDispatcher(makeCtx({ ...WATCHDOG, enabled: false }));
    let settled = false;
    const inFlight = dispatcher.dispatch({ method: "POST", path: "/act", body: { kind: "click" } }).finally(() => {
      settled = true;
    });
    inFlight.catch(() => {});

    await new Promise((resolve) => setTimeout(resolve, 1_400));
    expect(settled).toBe(false);
    expect(stopRunningBrowser).not.toHaveBeenCalled();
  });
});
