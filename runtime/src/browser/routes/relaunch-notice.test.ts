import { describe, expect, it, vi } from "vitest";
import type { BrowserRouteContext, ProfileRuntimeState } from "../server-context.js";
import type { BrowserRequest, BrowserResponse, BrowserRouteHandler, BrowserRouteRegistrar } from "./types.js";

vi.mock("./agent.js", () => ({ registerBrowserAgentRoutes: () => {} }));
vi.mock("./basic.js", () => ({ registerBrowserBasicRoutes: () => {} }));
vi.mock("./tabs.js", () => ({ registerBrowserTabRoutes: () => {} }));

const { __testing } = await import("./index.js");

function captureRoutes(ctx: BrowserRouteContext) {
  const handlers = new Map<string, BrowserRouteHandler>();
  const app: BrowserRouteRegistrar = {
    get: (path, handler) => handlers.set(`GET ${path}`, handler),
    post: (path, handler) => handlers.set(`POST ${path}`, handler),
    delete: (path, handler) => handlers.set(`DELETE ${path}`, handler),
  };
  return { app: __testing.withRelaunchNotice(app, ctx), handlers };
}

function makeCtx(runtime: Partial<ProfileRuntimeState>): BrowserRouteContext {
  return {
    state: () => ({
      resolved: {
        defaultProfile: "player-one",
        profiles: { "player-one": { cdpPort: 18800 } },
        cdpProtocol: "http",
        cdpHost: "127.0.0.1",
      },
      profiles: new Map([["player-one", runtime]]),
    }),
  } as unknown as BrowserRouteContext;
}

async function call(handler: BrowserRouteHandler, req: Partial<BrowserRequest> = {}): Promise<unknown> {
  let body: unknown;
  const res: BrowserResponse = {
    status: () => res,
    json: (value) => {
      body = value;
    },
  };
  await handler({ params: {}, query: {}, ...req }, res);
  return body;
}

describe("a route result names a relaunch the request performed for a settings change (#853)", () => {
  it("adds the note when this request relaunched the profile's browser", async () => {
    const runtime: Partial<ProfileRuntimeState> = {};
    const { app, handlers } = captureRoutes(makeCtx(runtime));
    app.post("/tabs/open", async (_req, res) => {
      // The ensure inside the handler relaunched the browser for the new config.
      runtime.lastReplacedRunning = {
        atMs: Date.now(),
        pid: 123,
        reason: "profile invariants changed: headless",
        cause: "settings-changed",
      };
      res.json({ targetId: "t1" });
    });

    const body = await call(handlers.get("POST /tabs/open")!);

    expect(body).toEqual({
      targetId: "t1",
      browserRelaunched: expect.stringContaining(
        'The browser for profile "player-one" was restarted before this call because its settings changed (profile invariants changed: headless)',
      ),
    });
  });

  it("stays quiet about a relaunch from before the request, or one the browser's silence caused", async () => {
    const runtime: Partial<ProfileRuntimeState> = {
      lastReplacedRunning: { atMs: Date.now() - 60_000, pid: 1, reason: "old", cause: "settings-changed" },
    };
    const { app, handlers } = captureRoutes(makeCtx(runtime));
    app.post("/navigate", async (_req, res) => {
      res.json({ ok: true });
    });
    app.post("/act", async (_req, res) => {
      runtime.lastReplacedRunning = { atMs: Date.now(), pid: 2, reason: "cdp-http-unreachable" };
      res.json({ ok: true });
    });

    await expect(call(handlers.get("POST /navigate")!)).resolves.toEqual({ ok: true });
    await expect(call(handlers.get("POST /act")!)).resolves.toEqual({ ok: true });
  });
});
