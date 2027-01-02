import { describe, expect, it, vi } from "vitest";
import { maskAriaNodesFallback, maskAriaNodesViaCdp } from "./cdp.aria-mask.js";
import { withPageScopedCdpClient } from "./pw-session.page-cdp.js";
import {
  ensureIsolatedSecretTrackerOnPage,
  ensureIsolatedWorldOnCurrentFrames,
  ensureStickySecretFieldTracker,
  evaluateLocatorInIsolatedWorld,
  getIsolatedWorldCdpTarget,
  getOrCreateIsolatedWorldController,
  isIsolatedPage,
  SECRET_TRACKER_WORLD_NAME,
} from "./secret-fields.isolated.js";
import { markPageCdpRelayStickyTracker, SECRET_FIELDS_MAX_REFS } from "./secret-fields.js";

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

  it("keeps isolated-world ownership on transient newCDPSession timeout, retries later, and preserves main-world fallback on refusal", async () => {
    const { session, evalResults } = createFakeCdpPage({ preExistingContext: true });
    let attempts = 0;
    const slowOncePage = {
      addInitScript: vi.fn(async () => {}),
      frames: vi.fn(() => []),
      on: vi.fn(),
      context: () => ({
        newCDPSession: vi.fn(async () => {
          attempts += 1;
          if (attempts === 1) {
            await new Promise((r) => setTimeout(r, 80));
          }
          return session;
        }),
      }),
    };

    const timedOut = await evaluateLocatorInIsolatedWorld({
      page: slowOncePage,
      locator: {
        elementHandle: vi.fn(async () => ({ dispatchEvent: vi.fn(async () => {}), dispose: vi.fn(async () => {}) })),
      },
      fn: () => ({ secret: false }),
      arg: null,
      timeoutMs: 20,
    });
    expect(timedOut).toEqual({ usedIsolatedWorld: true, ok: false });
    expect(isIsolatedPage(slowOncePage)).toBe(true);

    // Wait for the late first session to settle and detach, then verify the next call succeeds.
    await new Promise((r) => setTimeout(r, 90));
    evalResults.push(true, { fired: true, value: { secret: false } });
    const recovered = await evaluateLocatorInIsolatedWorld({
      page: slowOncePage,
      locator: {
        elementHandle: vi.fn(async () => ({ dispatchEvent: vi.fn(async () => {}), dispose: vi.fn(async () => {}) })),
      },
      fn: () => ({ secret: false }),
      arg: null,
      timeoutMs: 250,
    });
    expect(recovered).toEqual({ usedIsolatedWorld: true, ok: true, value: { secret: false } });
    expect(attempts).toBe(2);

    // Refused newCDPSession still falls back to main world as before.
    const refusedPage = {
      addInitScript: vi.fn(async () => {}),
      frames: vi.fn(() => []),
      on: vi.fn(),
      context: () => ({
        newCDPSession: vi.fn(async () => {
          throw new Error("Target.attachToTarget refused");
        }),
      }),
    };
    const refusedRes = await evaluateLocatorInIsolatedWorld({
      page: refusedPage,
      locator: { elementHandle: vi.fn(async () => null) },
      fn: () => ({ secret: false }),
      arg: null,
      timeoutMs: 200,
    });
    expect(refusedRes).toEqual({ usedIsolatedWorld: false });
    expect(isIsolatedPage(refusedPage)).toBe(false);
    await ensureStickySecretFieldTracker(refusedPage);
    expect(refusedPage.addInitScript).toHaveBeenCalledTimes(1);
  });

  it("detaches and skips caching when Page.enable or Runtime.enable times out", async () => {
    let runtimeAttempts = 0;
    const detach = vi.fn(async () => {});
    const session = {
      on: vi.fn(),
      send: vi.fn(async (method: string) => {
        if (method === "Runtime.enable") {
          runtimeAttempts += 1;
          if (runtimeAttempts === 1) {
            await new Promise((r) => setTimeout(r, 80));
          }
        }
        return {};
      }),
      detach,
    };
    const page = {
      frames: vi.fn(() => []),
      on: vi.fn(),
      context: () => ({ newCDPSession: vi.fn(async () => session) }),
    };

    expect(await getOrCreateIsolatedWorldController(page, 20)).toBeNull();
    expect(detach).toHaveBeenCalledTimes(1);
    expect(page.on).not.toHaveBeenCalled();
    expect(isIsolatedPage(page)).toBe(true);
    expect(await getOrCreateIsolatedWorldController(page, 250)).not.toBeNull();
    expect(page.on).toHaveBeenCalledTimes(4);
  });

  it("drops uninitialized contexts on install timeout and discards stale createIsolatedWorld replies across navigation", async () => {
    const listeners = new Map<string, Array<(...args: unknown[]) => void>>();
    const emit = (event: string, payload?: unknown) => {
      for (const fn of listeners.get(event) ?? []) {
        fn(payload);
      }
    };
    const createWorld: { hold: boolean; resolve: ((val: { executionContextId: number }) => void) | null } = {
      hold: false,
      resolve: null,
    };
    let delayEval = true;
    const session = {
      on: (event: string, fn: (...args: unknown[]) => void) => {
        const list = listeners.get(event) ?? [];
        list.push(fn);
        listeners.set(event, list);
      },
      send: vi.fn(async (method: string) => {
        if (method === "Page.getFrameTree") {
          return { frameTree: { frame: { id: "frame-main" }, childFrames: [] } };
        }
        if (method === "Page.createIsolatedWorld") {
          if (createWorld.hold) {
            return await new Promise<{ executionContextId: number }>((resolve) => {
              createWorld.resolve = resolve;
            });
          }
          return { executionContextId: 55 };
        }
        if (method === "Runtime.evaluate" && delayEval) {
          await new Promise((r) => setTimeout(r, 80));
          return { result: { value: undefined } };
        }
        return {};
      }),
      detach: vi.fn(async () => {}),
    };
    const page = {
      frames: vi.fn(() => []),
      on: vi.fn(),
      context: () => ({ newCDPSession: vi.fn(async () => session) }),
    };

    const ctrl = await getOrCreateIsolatedWorldController(page, 250);
    if (!ctrl) {
      throw new Error("expected isolated-world controller");
    }

    // Install timeout removes ctxId 55 from allContexts and returns empty.
    const ctxIds = await ensureIsolatedWorldOnCurrentFrames(ctrl, ["current-password"], 20);
    expect(ctxIds).toEqual([]);
    expect([...ctrl.allContexts]).toEqual([]);

    // Stale pre-navigation Page.createIsolatedWorld response is discarded after executionContextsCleared.
    delayEval = false;
    createWorld.hold = true;
    const pending = ensureIsolatedWorldOnCurrentFrames(ctrl, ["current-password"], 250);
    await new Promise((r) => setTimeout(r, 10));
    emit("Runtime.executionContextsCleared");
    if (!createWorld.resolve) {
      throw new Error("expected pending Page.createIsolatedWorld call");
    }
    createWorld.resolve({ executionContextId: 66 });
    expect(await pending).toEqual([]);
    expect([...ctrl.allContexts]).toEqual([]);
  });

  it("does not fall back to main-world tracker when addScriptToEvaluateOnNewDocument times out on an isolated-world page", async () => {
    const session = {
      on: vi.fn(),
      send: vi.fn(async (method: string) => {
        if (method === "Page.addScriptToEvaluateOnNewDocument") {
          await new Promise((r) => setTimeout(r, 80));
        }
        return {};
      }),
      detach: vi.fn(async () => {}),
    };
    const frameEval = vi.fn(async () => {});
    const page = {
      addInitScript: vi.fn(async () => {}),
      frames: vi.fn(() => [{ evaluate: frameEval }]),
      on: vi.fn(),
      context: () => ({ newCDPSession: vi.fn(async () => session) }),
    };

    await ensureStickySecretFieldTracker(page, { timeoutMs: 20 });
    expect(page.addInitScript).not.toHaveBeenCalled();
    expect(frameEval).not.toHaveBeenCalled();
  });

  it("bounds slow per-node CDP probes in maskAriaNodesViaCdp, masks values, keeps headings readable, and invokes onUnchecked", async () => {
    const opaqueValue = "amber-falcon-4321-passphrase"; // secret-scan-ok: synthetic test value
    const send = vi.fn(async (method: string, params?: Record<string, unknown>) => {
      if (method === "DOM.resolveNode" && params?.backendNodeId === 10) {
        return await new Promise(() => {});
      }
      if (method === "DOM.resolveNode" && params?.backendNodeId === 20) {
        return { object: { objectId: "obj-20" } };
      }
      if (method === "Runtime.callFunctionOn") {
        return { result: { value: { secret: false } } };
      }
      return {};
    });

    let uncheckedCount = 0;
    const start = Date.now();
    const masked = await maskAriaNodesViaCdp(
      send,
      [
        { ref: "ax1", role: "heading", name: "Account settings", depth: 0 },
        { ref: "ax2", role: "textbox", name: "Secret field", value: opaqueValue, backendDOMNodeId: 10, depth: 1 },
        {
          ref: "ax3",
          role: "textbox",
          name: "Display name",
          value: "ordinary-team-name",
          backendDOMNodeId: 20,
          depth: 1,
        },
      ],
      {
        executionContextIds: [7],
        timeoutMs: 25,
        onUnchecked: () => {
          uncheckedCount += 1;
        },
      },
    );

    expect(Date.now() - start).toBeLessThan(400);
    expect(uncheckedCount).toBe(1);
    expect(masked[0]?.name).toBe("Account settings");
    expect(masked[1]?.value).toBe("[masked]");
    expect(JSON.stringify(masked)).not.toContain(opaqueValue);
    expect(masked[2]?.value).toBe("ordinary-team-name");
  });

  it("never hangs evaluateLocatorInIsolatedWorld when finally cleanup stalls and cleans up late arm resolves", async () => {
    const harvestCalls: string[] = [];
    let phase = 0;
    const lateArm: { resolve: ((val: unknown) => void) | null } = { resolve: null };
    const listeners = new Map<string, Array<(...args: unknown[]) => void>>();
    const session = {
      on: (event: string, fn: (...args: unknown[]) => void) => {
        const list = listeners.get(event) ?? [];
        list.push(fn);
        listeners.set(event, list);
      },
      send: vi.fn(async (method: string, params?: Record<string, unknown>) => {
        if (method === "Runtime.enable") {
          for (const fn of listeners.get("Runtime.executionContextCreated") ?? []) {
            fn({
              context: {
                id: 71,
                name: SECRET_TRACKER_WORLD_NAME,
                auxData: { frameId: "f-main", isDefault: false, type: "isolated" },
              },
            });
          }
          return {};
        }
        if (method === "Runtime.evaluate") {
          const expr = typeof params?.expression === "string" ? params.expression : "";
          if (expr.includes("addEventListener")) {
            phase += 1;
            if (phase === 1) {
              return { result: { value: true } };
            }
            return await new Promise((resolve) => {
              lateArm.resolve = resolve;
            });
          }
          harvestCalls.push(expr);
          if (phase === 1) {
            return await new Promise(() => {});
          }
          return { result: { value: null } };
        }
        return {};
      }),
      detach: vi.fn(async () => {}),
    };
    const page = {
      frames: vi.fn(() => []),
      on: vi.fn(),
      context: () => ({ newCDPSession: vi.fn(async () => session) }),
    };

    // Case 1: arm succeeds, dispatch times out, and finally cleanup Runtime.evaluate hangs forever.
    const t0 = Date.now();
    const res1 = await evaluateLocatorInIsolatedWorld({
      page,
      locator: { elementHandle: vi.fn(async () => await new Promise<null>(() => {})) },
      fn: () => true,
      arg: null,
      timeoutMs: 25,
    });
    expect(res1).toEqual({ usedIsolatedWorld: true, ok: false });
    expect(Date.now() - t0).toBeLessThan(300);
    expect(harvestCalls).toHaveLength(1);

    // Case 2: arm times out and resolves late; late resolution triggers background bridge cleanup.
    const res2 = await evaluateLocatorInIsolatedWorld({
      page,
      locator: { elementHandle: vi.fn(async () => null) },
      fn: () => true,
      arg: null,
      timeoutMs: 25,
    });
    expect(res2).toEqual({ usedIsolatedWorld: true, ok: false });
    if (!lateArm.resolve) {
      throw new Error("expected pending late arm promise");
    }
    lateArm.resolve({ result: { value: true } });
    await new Promise((r) => setTimeout(r, 15));
    expect(harvestCalls).toHaveLength(2);
  });

  it("prevents timed-out createIsolatedWorld from poisoning allContexts and rejects destroyed subframe contexts without cancelling parallel frames", async () => {
    const listeners = new Map<string, Array<(...args: unknown[]) => void>>();
    const emit = (event: string, payload?: unknown) => {
      for (const fn of listeners.get(event) ?? []) {
        fn(payload);
      }
    };
    let mode: "timeout-create" | "recover" | "subframe-destroy" = "timeout-create";
    const subResolve: { fn: ((val: { executionContextId: number }) => void) | null } = { fn: null };
    const mainResolve: { fn: ((val: { executionContextId: number }) => void) | null } = { fn: null };
    const session = {
      on: (event: string, fn: (...args: unknown[]) => void) => {
        const list = listeners.get(event) ?? [];
        list.push(fn);
        listeners.set(event, list);
      },
      send: vi.fn(async (method: string, params?: Record<string, unknown>) => {
        if (method === "Page.getFrameTree") {
          if (mode === "subframe-destroy") {
            return {
              frameTree: {
                frame: { id: "frame-main" },
                childFrames: [{ frame: { id: "frame-sub" }, childFrames: [] }],
              },
            };
          }
          return { frameTree: { frame: { id: "frame-main" }, childFrames: [] } };
        }
        if (method === "Page.createIsolatedWorld") {
          if (mode === "timeout-create") {
            await new Promise((r) => setTimeout(r, 80));
            emit("Runtime.executionContextCreated", {
              context: {
                id: 77,
                name: SECRET_TRACKER_WORLD_NAME,
                auxData: { frameId: "frame-main", isDefault: false, type: "isolated" },
              },
            });
            return { executionContextId: 77 };
          }
          if (mode === "subframe-destroy") {
            if (params?.frameId === "frame-sub") {
              return await new Promise<{ executionContextId: number }>((resolve) => {
                subResolve.fn = resolve;
              });
            }
            return await new Promise<{ executionContextId: number }>((resolve) => {
              mainResolve.fn = resolve;
            });
          }
          return { executionContextId: 78 };
        }
        return { result: { value: undefined } };
      }),
      detach: vi.fn(async () => {}),
    };
    const page = {
      frames: vi.fn(() => []),
      on: vi.fn(),
      context: () => ({ newCDPSession: vi.fn(async () => session) }),
    };

    const ctrl = await getOrCreateIsolatedWorldController(page, 250);
    if (!ctrl) {
      throw new Error("expected controller");
    }

    // 1. Page.createIsolatedWorld times out; late executionContextCreated must not poison allContexts.
    expect(await ensureIsolatedWorldOnCurrentFrames(ctrl, ["current-password"], 20)).toEqual([]);
    await new Promise((r) => setTimeout(r, 95));
    expect([...ctrl.allContexts]).toEqual([]);
    expect(ctrl.contextsByFrame.size).toBe(0);

    // 2. Subsequent successful install registers ctxId 78 cleanly.
    mode = "recover";
    expect(await ensureIsolatedWorldOnCurrentFrames(ctrl, ["current-password"], 250)).toEqual([78]);
    expect([...ctrl.allContexts]).toEqual([78]);

    // 3. Subframe context destruction rejects that subframe's ctxId without cancelling frame-main.
    emit("Runtime.executionContextsCleared");
    mode = "subframe-destroy";
    const parallel = ensureIsolatedWorldOnCurrentFrames(ctrl, ["current-password"], 250);
    await new Promise((r) => setTimeout(r, 15));
    emit("Runtime.executionContextDestroyed", { executionContextId: 91 });
    if (!subResolve.fn || !mainResolve.fn) {
      throw new Error("expected pending createIsolatedWorld calls");
    }
    subResolve.fn({ executionContextId: 91 });
    mainResolve.fn({ executionContextId: 92 });
    expect(await parallel).toEqual([92]);
    expect([...ctrl.allContexts]).toEqual([92]);
  });

  it("masks value-less StaticText descendants in fallback, flags descendant/beyond-cap unchecked nodes, bounds withPageScopedCdpClient, and rejects OOPIF enable timeout", async () => {
    const descSecret = "onyx-descendant-2233-passphrase"; // secret-scan-ok: synthetic test value
    const fallbackNodes = maskAriaNodesFallback([
      { ref: "ax1", role: "heading", name: "Profile", depth: 0 },
      { ref: "ax2", role: "textbox", name: "Contenteditable secret", depth: 1 },
      { ref: "ax3", role: "StaticText", name: descSecret, depth: 2 },
    ]);
    expect(fallbackNodes[0]?.name).toBe("Profile");
    expect(fallbackNodes[2]?.name).toBe("[masked]");
    expect(JSON.stringify(fallbackNodes)).not.toContain(descSecret);

    // onUnchecked fires for timed-out descendant-only textbox and for filled nodes beyond SECRET_FIELDS_MAX_REFS.
    let unchecked = 0;
    const manyNodes = [
      { ref: "ax0", role: "textbox", name: "Editable", backendDOMNodeId: 1, depth: 1 },
      { ref: "ax0t", role: "StaticText", name: descSecret, depth: 2 },
      ...Array.from({ length: SECRET_FIELDS_MAX_REFS }, (_, i) => ({
        ref: `ax${i + 1}`,
        role: "textbox",
        name: `Field ${i}`,
        value: `val-${i}`,
        backendDOMNodeId: i + 2,
        depth: 1,
      })),
    ];
    const maskedMany = await maskAriaNodesViaCdp(
      vi.fn(async (method: string, params?: Record<string, unknown>) => {
        if (method === "DOM.resolveNode" && params?.backendNodeId === 1) {
          return await new Promise(() => {});
        }
        if (method === "DOM.resolveNode") {
          return { object: { objectId: `obj-${String(params?.backendNodeId)}` } };
        }
        if (method === "Runtime.callFunctionOn") {
          return { result: { value: { secret: false } } };
        }
        return {};
      }),
      manyNodes,
      {
        executionContextIds: [7],
        timeoutMs: 15,
        onUnchecked: () => {
          unchecked += 1;
        },
      },
    );
    expect(JSON.stringify(maskedMany)).not.toContain(descSecret);
    expect(maskedMany[maskedMany.length - 1]?.value).toBe("[masked]");
    expect(unchecked).toBe(2);

    // withPageScopedCdpClient bounds hung newCDPSession and detaches the late session.
    const lateDetach = vi.fn(async () => {});
    const lateSession: { resolve: ((val: unknown) => void) | null } = { resolve: null };
    const hungPage = {
      context: () => ({
        newCDPSession: vi.fn(
          async () =>
            await new Promise((resolve) => {
              lateSession.resolve = resolve;
            }),
        ),
      }),
    };
    await expect(
      withPageScopedCdpClient({
        cdpUrl: "http://127.0.0.1:1",
        page: hungPage as never,
        timeoutMs: 20,
        fn: async () => "ok",
      }),
    ).rejects.toThrow(/timed out/i);
    if (!lateSession.resolve) {
      throw new Error("expected pending newCDPSession");
    }
    lateSession.resolve({ send: vi.fn(), detach: lateDetach });
    await new Promise((r) => setTimeout(r, 15));
    expect(lateDetach).toHaveBeenCalledTimes(1);

    // OOPIF child controller is detached and not cached when child Runtime.enable times out.
    const childDetach = vi.fn(async () => {});
    const childSession = {
      on: vi.fn(),
      send: vi.fn(async (method: string) => {
        if (method === "Runtime.enable") {
          await new Promise((r) => setTimeout(r, 80));
        }
        return {};
      }),
      detach: childDetach,
    };
    const rootFake = createFakeCdpPage({ preExistingContext: true });
    const mainFrame = { url: () => "https://main.example", isDetached: () => false };
    const childFrame = { url: () => "https://child.example", isDetached: () => false };
    const pageWithChild = {
      frames: () => [mainFrame, childFrame],
      mainFrame: () => mainFrame,
      on: vi.fn(),
      context: () => ({
        newCDPSession: vi.fn(async (target: unknown) => (target === childFrame ? childSession : rootFake.session)),
      }),
    };
    await ensureIsolatedSecretTrackerOnPage(pageWithChild, { timeoutMs: 25 });
    const rootCtrl = await getOrCreateIsolatedWorldController(pageWithChild, 250);
    if (!rootCtrl) {
      throw new Error("expected root controller");
    }
    expect(rootCtrl.childControllers.size).toBe(0);
    expect(childDetach).toHaveBeenCalledTimes(1);
  });
});
