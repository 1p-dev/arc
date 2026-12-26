import { describe, expect, it, vi } from "vitest";
import { maskAriaNodesViaCdp } from "./cdp.aria-mask.js";
import {
  ensureIsolatedSecretTrackerOnPage,
  ensureStickySecretFieldTracker,
  evaluateLocatorInIsolatedWorld,
  getIsolatedWorldCdpTarget,
  SECRET_TRACKER_WORLD_NAME,
} from "./secret-fields.isolated.js";
import { markPageCdpRelayStickyTracker } from "./secret-fields.js";

function createFakeCdpPage(opts?: { preExistingContext?: boolean; createWorldId?: number }) {
  const listeners = new Map<string, Array<(...args: unknown[]) => void>>();
  const sent: Array<{ method: string; params?: Record<string, unknown> }> = [];
  let nextWorldId = opts?.createWorldId ?? 42;
  const evalResults: Array<unknown> = [];

  const emit = (event: string, payload?: unknown) => {
    for (const fn of listeners.get(event) ?? []) {
      fn(payload);
    }
  };

  const session = {
    on: (event: string, fn: (...args: unknown[]) => void) => {
      const list = listeners.get(event) ?? [];
      list.push(fn);
      listeners.set(event, list);
    },
    send: vi.fn(async (method: string, params?: Record<string, unknown>) => {
      sent.push({ method, params });
      if (method === "Runtime.enable" && opts?.preExistingContext) {
        emit("Runtime.executionContextCreated", {
          context: {
            id: 77,
            name: SECRET_TRACKER_WORLD_NAME,
            auxData: { frameId: "frame-main", isDefault: false, type: "isolated" },
          },
        });
        return {};
      }
      if (method === "Page.getFrameTree") {
        return { frameTree: { frame: { id: "frame-main" }, childFrames: [] } };
      }
      if (method === "Page.createIsolatedWorld") {
        const executionContextId = nextWorldId++;
        emit("Runtime.executionContextCreated", {
          context: {
            id: executionContextId,
            name: SECRET_TRACKER_WORLD_NAME,
            auxData: { frameId: params?.frameId, isDefault: false, type: "isolated" },
          },
        });
        return { executionContextId };
      }
      if (method === "Runtime.evaluate") {
        if (evalResults.length > 0) {
          return { result: { value: evalResults.shift() } };
        }
        return { result: { value: true } };
      }
      return {};
    }),
    detach: vi.fn(async () => {}),
  };

  const page = {
    addInitScript: vi.fn(async () => {}),
    frames: vi.fn(() => [{ evaluate: vi.fn(async () => {}) }]),
    on: vi.fn(),
    context: () => ({
      newCDPSession: vi.fn(async () => session),
    }),
  };

  return { page, session, sent, emit, evalResults };
}

describe("CDP isolated-world sticky secret tracker", () => {
  it("installs into a dedicated worldName via Page.addScriptToEvaluateOnNewDocument and skips main-world addInitScript", async () => {
    const { page, sent } = createFakeCdpPage();
    await ensureStickySecretFieldTracker(page);

    expect(page.addInitScript).not.toHaveBeenCalled();
    const initCall = sent.find((c) => c.method === "Page.addScriptToEvaluateOnNewDocument");
    expect(initCall?.params?.worldName).toBe(SECRET_TRACKER_WORLD_NAME);

    const createCall = sent.find((c) => c.method === "Page.createIsolatedWorld");
    expect(createCall?.params).toEqual({
      frameId: "frame-main",
      worldName: SECRET_TRACKER_WORLD_NAME,
    });

    const evalCall = sent.find((c) => c.method === "Runtime.evaluate");
    expect(evalCall?.params?.contextId).toBe(42);
    expect(evalCall?.params?.executionContextId).toBeUndefined();
  });

  it("reuses an existing isolated executionContextId from Runtime.executionContextCreated without creating a second world", async () => {
    const { page, sent } = createFakeCdpPage({ preExistingContext: true });
    await ensureIsolatedSecretTrackerOnPage(page);

    expect(sent.filter((c) => c.method === "Page.createIsolatedWorld")).toHaveLength(0);
    const target = await getIsolatedWorldCdpTarget(page);
    expect(target?.executionContextIds).toEqual([77]);
  });

  it("falls back to main-world tracker for Sidekick CDP relay pages without calling newCDPSession", async () => {
    const { page } = createFakeCdpPage();
    const newCdpSpy = vi.fn();
    page.context = () => ({ newCDPSession: newCdpSpy });
    markPageCdpRelayStickyTracker(page);

    await ensureStickySecretFieldTracker(page);
    expect(newCdpSpy).not.toHaveBeenCalled();
    expect(page.addInitScript).toHaveBeenCalledTimes(1);
  });

  it("evaluates locators via elementHandle one-shot composed dispatchEvent in the isolated world and fails closed on timeout", async () => {
    const { page, evalResults } = createFakeCdpPage({ preExistingContext: true });
    await ensureIsolatedSecretTrackerOnPage(page);

    // Arm returns true, harvest returns { fired: true, value: { secret: true } }.
    evalResults.push(true, { fired: true, value: { secret: true } });
    const handleDispatch = vi.fn(async () => {});
    const handleDispose = vi.fn(async () => {});
    const elementHandle = vi.fn(async () => ({ dispatchEvent: handleDispatch, dispose: handleDispose }));
    const okRes = await evaluateLocatorInIsolatedWorld({
      page,
      locator: { elementHandle },
      fn: () => ({ secret: true }),
      arg: null,
      timeoutMs: 250,
    });
    expect(okRes).toEqual({ usedIsolatedWorld: true, ok: true, value: { secret: true } });
    expect(elementHandle).toHaveBeenCalledWith({ timeout: 250 });
    expect(handleDispatch).toHaveBeenCalledWith(expect.stringMatching(/^__arc_sf_[0-9a-f]{32}$/), {
      bubbles: true,
      composed: true,
    });
    expect(handleDispose).toHaveBeenCalledTimes(1);

    // Timeout during elementHandle fails closed (ok: false, still usedIsolatedWorld: true).
    evalResults.push(true);
    const timeoutRes = await evaluateLocatorInIsolatedWorld({
      page,
      locator: { elementHandle: () => new Promise<null>(() => {}) },
      fn: () => ({ secret: false }),
      arg: null,
      timeoutMs: 25,
    });
    expect(timeoutRes).toEqual({ usedIsolatedWorld: true, ok: false });
  });

  it("resolves DOM.resolveNode into provided isolated executionContextIds in maskAriaNodesViaCdp", async () => {
    const calls: Array<{ method: string; params?: Record<string, unknown> }> = [];
    const send = vi.fn(async (method: string, params?: Record<string, unknown>) => {
      calls.push({ method, params });
      if (method === "DOM.resolveNode") {
        if (params?.executionContextId === 10) {
          throw new Error("Node does not belong to context 10");
        }
        return { object: { objectId: "iso-obj-1" } };
      }
      if (method === "Runtime.callFunctionOn") {
        return { result: { value: { secret: true } } };
      }
      return {};
    });

    const masked = await maskAriaNodesViaCdp(
      send,
      [{ ref: "ax1", role: "textbox", name: "API key", value: "top-secret-val", backendDOMNodeId: 99, depth: 1 }],
      { executionContextIds: [10, 20] },
    );

    expect(masked[0]?.value).toBe("[masked]");
    const resolveCalls = calls.filter((c) => c.method === "DOM.resolveNode");
    expect(resolveCalls.map((c) => c.params)).toEqual([
      { backendNodeId: 99, executionContextId: 10 },
      { backendNodeId: 99, executionContextId: 20 },
    ]);
  });

  it("fails closed and never falls back to main-world DOM.resolveNode when every isolated context fails", async () => {
    const calls: Array<{ method: string; params?: Record<string, unknown> }> = [];
    const send = vi.fn(async (method: string, params?: Record<string, unknown>) => {
      calls.push({ method, params });
      if (method === "DOM.resolveNode") {
        throw new Error("Node not in isolated context");
      }
      return {};
    });

    const masked = await maskAriaNodesViaCdp(
      send,
      [{ ref: "ax1", role: "textbox", name: "Note", value: "could-be-secret", backendDOMNodeId: 99, depth: 1 }],
      { executionContextIds: [10, 20] },
    );

    expect(masked[0]?.value).toBe("[masked]");
    const resolveCalls = calls.filter((c) => c.method === "DOM.resolveNode");
    expect(resolveCalls.map((c) => c.params)).toEqual([
      { backendNodeId: 99, executionContextId: 10 },
      { backendNodeId: 99, executionContextId: 20 },
    ]);
    expect(resolveCalls.every((c) => typeof c.params?.executionContextId === "number")).toBe(true);
    expect(calls.some((c) => c.method === "Runtime.callFunctionOn")).toBe(false);
  });

  it("attaches isolated-world CDP sessions to out-of-process child iframes and evaluates locators inside them", async () => {
    const pageListeners = new Map<string, Array<(...args: unknown[]) => void>>();
    const emitPage = (event: string, payload?: unknown) => {
      for (const fn of pageListeners.get(event) ?? []) {
        fn(payload);
      }
    };

    const makeSession = (frameId: string, worldId: number, evalQueue: unknown[]) => {
      const listeners = new Map<string, Array<(...args: unknown[]) => void>>();
      const sent: Array<{ method: string; params?: Record<string, unknown> }> = [];
      const emit = (event: string, payload?: unknown) => {
        for (const fn of listeners.get(event) ?? []) {
          fn(payload);
        }
      };
      const session = {
        on: (event: string, fn: (...args: unknown[]) => void) => {
          const list = listeners.get(event) ?? [];
          list.push(fn);
          listeners.set(event, list);
        },
        send: vi.fn(async (method: string, params?: Record<string, unknown>) => {
          sent.push({ method, params });
          if (method === "Page.getFrameTree") {
            return { frameTree: { frame: { id: frameId }, childFrames: [] } };
          }
          if (method === "Page.createIsolatedWorld") {
            emit("Runtime.executionContextCreated", {
              context: {
                id: worldId,
                name: SECRET_TRACKER_WORLD_NAME,
                auxData: { frameId: params?.frameId, isDefault: false, type: "isolated" },
              },
            });
            return { executionContextId: worldId };
          }
          if (method === "Runtime.evaluate") {
            if (evalQueue.length > 0) {
              return { result: { value: evalQueue.shift() } };
            }
            return { result: { value: true } };
          }
          return {};
        }),
        detach: vi.fn(async () => {}),
      };
      return { session, sent, emit };
    };

    const rootEvalQueue: unknown[] = [];
    const oopifEvalQueue: unknown[] = [];
    const root = makeSession("frame-main", 101, rootEvalQueue);
    const oopif = makeSession("frame-oopif", 202, oopifEvalQueue);

    const mainFrame = { url: () => "http://127.0.0.1:4000/", isDetached: () => false };
    let sameOriginUrl = "http://127.0.0.1:4000/child";
    const sameOriginFrame = { url: () => sameOriginUrl, isDetached: () => false };
    let oopifDetached = false;
    const oopifFrame = { url: () => "http://localhost:4001/child", isDetached: () => oopifDetached };

    const newCDPSession = vi.fn(async (target: unknown) => {
      if (target === page) {
        return root.session;
      }
      if (target === oopifFrame) {
        return oopif.session;
      }
      throw new Error("This frame does not have a separate CDP session, it is a part of the parent frame's session");
    });

    const page = {
      addInitScript: vi.fn(async () => {}),
      mainFrame: () => mainFrame,
      frames: () => [mainFrame, sameOriginFrame, oopifFrame],
      on: (event: string, fn: (...args: unknown[]) => void) => {
        const list = pageListeners.get(event) ?? [];
        list.push(fn);
        pageListeners.set(event, list);
      },
      context: () => ({ newCDPSession }),
    };

    await ensureIsolatedSecretTrackerOnPage(page);

    // Root and OOPIF both received init script + isolated world install; same-process child was skipped cleanly.
    expect(oopif.sent.some((c) => c.method === "Page.addScriptToEvaluateOnNewDocument")).toBe(true);
    expect(oopif.sent.some((c) => c.method === "Page.createIsolatedWorld" && c.params?.frameId === "frame-oopif")).toBe(
      true,
    );
    const initialSameOriginAttempts = newCDPSession.mock.calls.filter(([arg]) => arg === sameOriginFrame).length;
    expect(initialSameOriginAttempts).toBe(1);

    // Probe an ordinary field inside the OOPIF: root does not fire, OOPIF fires with { secret: false }.
    rootEvalQueue.push(true, { fired: false });
    oopifEvalQueue.push(true, { fired: true, value: { secret: false } });
    const elementHandle = vi.fn(async () => ({
      dispatchEvent: vi.fn(async () => {}),
      dispose: vi.fn(async () => {}),
    }));
    const ordinaryRes = await evaluateLocatorInIsolatedWorld({
      page,
      locator: { elementHandle },
      fn: () => ({ secret: false }),
      arg: null,
      timeoutMs: 250,
    });
    expect(ordinaryRes).toEqual({ usedIsolatedWorld: true, ok: true, value: { secret: false } });

    // Same-origin child frame was cached at its unchanged URL and not re-queried on the probe.
    expect(newCDPSession.mock.calls.filter(([arg]) => arg === sameOriginFrame)).toHaveLength(1);

    // Navigating the same-origin frame to a new URL clears its cache and retries newCDPSession.
    sameOriginUrl = "http://localhost:4002/swapped";
    emitPage("framenavigated", sameOriginFrame);
    await Promise.resolve();
    expect(newCDPSession.mock.calls.filter(([arg]) => arg === sameOriginFrame).length).toBeGreaterThanOrEqual(2);

    // Detaching the OOPIF frame detaches its child CDP session cleanly.
    oopifDetached = true;
    emitPage("framedetached", oopifFrame);
    expect(oopif.session.detach).toHaveBeenCalledTimes(1);
  });
});
