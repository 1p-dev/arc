import { beforeEach, describe, expect, it, vi } from "vitest";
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
let privateBytes: number | null = 10 * 1024 * 1024;

function handler(path: string) {
  return async (req: BrowserRequest, res: BrowserResponse) => {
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
const stopRunningBrowser = vi.fn(async () => ({ stopped: true }));

function makeCtx(watchdog: unknown): BrowserRouteContext {
  return {
    state: () => ({ resolved: { watchdog } }),
    forProfile: (name?: string) => ({
      profile: { name: name ?? "player-one", cdpUrl: "http://127.0.0.1:18800", driver: "player-one" },
      closeTab,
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
  closeTab.mockClear();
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
    expect(String((timedOut.body as { error: string }).error)).toContain("the tab was closed");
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

  it("stops the browser when the hung action named no tab", async () => {
    const dispatcher = createBrowserRouteDispatcher(makeCtx(WATCHDOG));
    const result = await dispatcher.dispatch({ method: "POST", path: "/act", body: { kind: "resize" } });

    expect(result.status).toBe(504);
    expect(closeTab).not.toHaveBeenCalled();
    expect(stopRunningBrowser).toHaveBeenCalledTimes(1);
    expect(String((result.body as { error: string }).error)).toContain("the browser was stopped");
  });

  it("refuses a watched action over the memory cap and never runs it", async () => {
    privateBytes = 3_000 * 1024 * 1024;
    behaviour["/snapshot"] = "hang";
    const dispatcher = createBrowserRouteDispatcher(makeCtx(WATCHDOG));

    const result = await dispatcher.dispatch({ method: "GET", path: "/snapshot", query: { profile: "ghl" } });

    expect(result.status).toBe(507);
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
