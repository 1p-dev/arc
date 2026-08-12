import { beforeEach, describe, expect, it, vi } from "vitest";
import type { BrowserRouteContext } from "../server-context.js";

let createBrowserRouteDispatcher: typeof import("./dispatcher.js").createBrowserRouteDispatcher;
let withAgentBrowserExecution: typeof import("../agent-activity.js").withAgentBrowserExecution;

describe("browser route dispatcher (abort)", () => {
  beforeEach(async () => {
    vi.resetModules();
    vi.doMock("./index.js", () => {
      return {
        registerBrowserRoutes(app: {
          get: (path: string, handler: unknown) => void;
          post: (path: string, handler: unknown) => void;
        }) {
          app.get(
            "/slow",
            async (req: { signal?: AbortSignal }, res: { json: (body: unknown) => void }) => {
              const signal = req.signal;
              await new Promise<void>((resolve, reject) => {
                if (signal?.aborted) {
                  reject(signal.reason ?? new Error("aborted"));
                  return;
                }
                const onAbort = () => reject(signal?.reason ?? new Error("aborted"));
                signal?.addEventListener("abort", onAbort, { once: true });
                queueMicrotask(() => {
                  signal?.removeEventListener("abort", onAbort);
                  resolve();
                });
              });
              res.json({ ok: true });
            },
          );
          app.get(
            "/echo/:id",
            async (
              req: { params?: Record<string, string> },
              res: { json: (body: unknown) => void },
            ) => {
              res.json({ id: req.params?.id ?? null });
            },
          );
          app.post("/tracked", async (_req: unknown, res: { json: (body: unknown) => void }) => {
            res.json({ handled: true });
          });
        },
      };
    });
    ({ createBrowserRouteDispatcher } = await import("./dispatcher.js"));
    ({ withAgentBrowserExecution } = await import("../agent-activity.js"));
  });

  it("propagates AbortSignal and lets handlers observe abort", async () => {
    const dispatcher = createBrowserRouteDispatcher({} as BrowserRouteContext);

    const ctrl = new AbortController();
    const promise = dispatcher.dispatch({
      method: "GET",
      path: "/slow",
      signal: ctrl.signal,
    });

    ctrl.abort(new Error("timed out"));

    await expect(promise).resolves.toMatchObject({
      status: 500,
      body: { error: expect.stringContaining("timed out") },
    });
  });

  it("returns 400 for malformed percent-encoding in route params", async () => {
    const dispatcher = createBrowserRouteDispatcher({} as BrowserRouteContext);

    await expect(
      dispatcher.dispatch({
        method: "GET",
        path: "/echo/%E0%A4%A",
      }),
    ).resolves.toMatchObject({
      status: 400,
      body: { error: expect.stringContaining("invalid path parameter encoding") },
    });
  });

  it("uses a body profile for activity resolution without changing handler errors", async () => {
    const forProfile = vi.fn((profileName?: string) => {
      if (profileName === "missing") {
        throw new Error("profile not found");
      }
      return {
        profile: {
          name: profileName ?? "easy",
          cdpUrl: "http://127.0.0.1:18800",
          driver: "openclaw",
        },
      };
    });
    const dispatcher = createBrowserRouteDispatcher({
      forProfile,
    } as unknown as BrowserRouteContext);

    const bodyProfile = await withAgentBrowserExecution("agent:main:session", async () =>
      dispatcher.dispatch({
        method: "POST",
        path: "/tracked",
        body: { profile: "body-profile" },
      }),
    );
    expect(bodyProfile).toEqual({ status: 200, body: { handled: true } });
    expect(forProfile).toHaveBeenCalledWith("body-profile");

    const unknownProfile = await withAgentBrowserExecution("agent:main:session", async () =>
      dispatcher.dispatch({
        method: "POST",
        path: "/tracked",
        body: { profile: "missing" },
      }),
    );
    expect(unknownProfile).toEqual({ status: 200, body: { handled: true } });
  });
});
