import { randomBytes } from "node:crypto";
import { withTimeout } from "../infra/timeout.js";
import {
  ensureStickySecretFieldTrackerOnPage,
  installStickySecretFieldTrackerInPage,
  isPageCdpRelayStickyTracker,
  SECRET_AUTOCOMPLETE_TOKENS,
  type EnsureStickySecretFieldTrackerOptions,
} from "./secret-fields.js";

/** Dedicated CDP isolated world name for sticky secret-field tracking and probing. */
export const SECRET_TRACKER_WORLD_NAME = "__arc_secret_tracker__";

const ISOLATED_STEP_TIMEOUT_MS = 1500;
const ISOLATED_BRIDGE_KEY = "__arcIsolatedBridge__";

export type IsolatedCdpSendFn = (method: string, params?: Record<string, unknown>) => Promise<unknown>;

type MinimalCdpSession = {
  send: (method: string, params?: Record<string, unknown>) => Promise<unknown>;
  on?: (event: string, listener: (...args: unknown[]) => void) => unknown;
  detach?: () => Promise<unknown>;
};

type MinimalPlaywrightPage = {
  frames?: () => unknown[];
  context?: () => {
    newCDPSession?: (page: unknown) => Promise<MinimalCdpSession>;
  };
  on?: (event: string, listener: (...args: unknown[]) => void) => unknown;
};

type MinimalElementHandle = {
  dispatchEvent?: (type: string, eventInit?: Record<string, unknown>) => Promise<void>;
  dispose?: () => Promise<void>;
};

type MinimalDispatchLocator = {
  elementHandle?: (options?: { timeout?: number }) => Promise<MinimalElementHandle | null>;
  dispatchEvent?: (type: string, eventInit?: Record<string, unknown>, options?: { timeout?: number }) => Promise<void>;
};

type ExecutionContextCreatedEvent = {
  context?: {
    id?: number;
    name?: string;
    auxData?: {
      frameId?: string;
      isDefault?: boolean;
      type?: string;
    };
  };
};

type ExecutionContextDestroyedEvent = {
  executionContextId?: number;
};

type FrameTreeNode = {
  frame?: { id?: string };
  childFrames?: FrameTreeNode[];
};

export type IsolatedWorldController = {
  readonly session: MinimalCdpSession;
  readonly send: IsolatedCdpSendFn;
  readonly contextsByFrame: Map<string, number>;
  readonly allContexts: Set<number>;
  readonly creatingFrameWorld: Map<string, Promise<number | null>>;
  initScriptRegistered: boolean;
  initScriptInFlight: Promise<boolean> | null;
  closed: boolean;
};

const controllersByPage = new WeakMap<object, IsolatedWorldController | null>();
const openingByPage = new WeakMap<object, Promise<IsolatedWorldController | null>>();

function collectFrameIds(node: FrameTreeNode | undefined, out: string[]): void {
  if (!node) {
    return;
  }
  const id = node.frame?.id;
  if (typeof id === "string" && id.length > 0) {
    out.push(id);
  }
  if (Array.isArray(node.childFrames)) {
    for (const child of node.childFrames) {
      collectFrameIds(child, out);
    }
  }
}

function buildInstallExpression(tokens: readonly string[]): string {
  return `(${installStickySecretFieldTrackerInPage.toString()})(${JSON.stringify(tokens)});`;
}

async function boundedStep<T>(promise: Promise<T>, timeoutMs: number, label: string): Promise<T | null> {
  try {
    return await withTimeout(() => promise, { timeoutMs, label });
  } catch {
    return null;
  }
}

function canOpenCdpSession(page: unknown): page is MinimalPlaywrightPage {
  if (!page || typeof page !== "object") {
    return false;
  }
  const candidate = page as MinimalPlaywrightPage;
  // Every real Playwright Page exposes `.frames()`; minimal target-lookup stubs
  // (e.g. wedged-page CDP probe tests) only mock `context().newCDPSession` and
  // should not open a second CDP session for isolated-world setup.
  if (typeof candidate.frames !== "function" || typeof candidate.context !== "function") {
    return false;
  }
  const ctx = candidate.context();
  return Boolean(ctx && typeof ctx.newCDPSession === "function");
}

function attachControllerListeners(page: MinimalPlaywrightPage, controller: IsolatedWorldController): void {
  const { session } = controller;
  const markClosed = () => {
    if (controller.closed) {
      return;
    }
    controller.closed = true;
    controller.allContexts.clear();
    controller.contextsByFrame.clear();
    controller.creatingFrameWorld.clear();
    controllersByPage.delete(page as object);
  };

  session.on?.("Runtime.executionContextCreated", (raw: unknown) => {
    const event = raw as ExecutionContextCreatedEvent | undefined;
    const ctx = event?.context;
    if (!ctx || typeof ctx.id !== "number") {
      return;
    }
    if (ctx.name === SECRET_TRACKER_WORLD_NAME && ctx.auxData?.isDefault !== true) {
      controller.allContexts.add(ctx.id);
      if (typeof ctx.auxData?.frameId === "string" && ctx.auxData.frameId.length > 0) {
        controller.contextsByFrame.set(ctx.auxData.frameId, ctx.id);
      }
    }
  });

  session.on?.("Runtime.executionContextDestroyed", (raw: unknown) => {
    const event = raw as ExecutionContextDestroyedEvent | undefined;
    const id = event?.executionContextId;
    if (typeof id !== "number") {
      return;
    }
    controller.allContexts.delete(id);
    for (const [frameId, ctxId] of controller.contextsByFrame.entries()) {
      if (ctxId === id) {
        controller.contextsByFrame.delete(frameId);
      }
    }
  });

  session.on?.("Runtime.executionContextsCleared", () => {
    controller.allContexts.clear();
    controller.contextsByFrame.clear();
  });

  session.on?.("Page.domContentEventFired", () => {
    if (controller.closed || controller.allContexts.size > 0) {
      return;
    }
    const tokens = [...SECRET_AUTOCOMPLETE_TOKENS]; // secret-scan-ok: autocomplete tokens, not credentials
    void ensureIsolatedWorldOnCurrentFrames(controller, tokens, ISOLATED_STEP_TIMEOUT_MS).catch(() => {});
  });

  session.on?.("close", markClosed);
  page.on?.("close", () => {
    markClosed();
    void session.detach?.().catch(() => {});
  });
}

/**
 * Opens or returns the cached per-Page CDP isolated-world controller.
 * Returns `null` when CDP session attachment is unavailable or refused (e.g.
 * minimal test stubs or Sidekick CDP relay tabs where `Target.attachToTarget`
 * is not served), allowing callers to fall back gracefully.
 */
export async function getOrCreateIsolatedWorldController(
  page: unknown,
  timeoutMs = ISOLATED_STEP_TIMEOUT_MS,
): Promise<IsolatedWorldController | null> {
  if (!canOpenCdpSession(page)) {
    return null;
  }
  const pageObj = page as object;
  if (controllersByPage.has(pageObj)) {
    const existing = controllersByPage.get(pageObj) ?? null;
    if (!existing || !existing.closed) {
      return existing;
    }
    controllersByPage.delete(pageObj);
  }
  const inFlight = openingByPage.get(pageObj);
  if (inFlight) {
    return await inFlight;
  }

  const opening = (async (): Promise<IsolatedWorldController | null> => {
    try {
      const ctx = page.context!();
      const sessionPromise = ctx.newCDPSession!(page);
      const session = await boundedStep(
        sessionPromise,
        Math.max(1, timeoutMs),
        "isolated secret tracker newCDPSession",
      );
      if (!session || typeof session.send !== "function" || typeof session.on !== "function") {
        if (session) {
          session.detach?.().catch(() => {});
        } else {
          // Detach if the CDP session resolves after our deadline.
          sessionPromise.then((late) => late?.detach?.().catch(() => {})).catch(() => {});
        }
        controllersByPage.set(pageObj, null);
        return null;
      }
      const send: IsolatedCdpSendFn = (method, params) => session.send(method, params);
      const controller: IsolatedWorldController = {
        session,
        send,
        contextsByFrame: new Map(),
        allContexts: new Set(),
        creatingFrameWorld: new Map(),
        initScriptRegistered: false,
        initScriptInFlight: null,
        closed: false,
      };
      attachControllerListeners(page, controller);
      await Promise.all([
        boundedStep(send("Page.enable"), Math.max(1, timeoutMs), "isolated secret tracker Page.enable"),
        boundedStep(send("Runtime.enable"), Math.max(1, timeoutMs), "isolated secret tracker Runtime.enable"),
      ]);
      if (controller.closed) {
        return null;
      }
      controllersByPage.set(pageObj, controller);
      return controller;
    } catch {
      controllersByPage.set(pageObj, null);
      return null;
    } finally {
      openingByPage.delete(pageObj);
    }
  })();

  openingByPage.set(pageObj, opening);
  return await opening;
}

async function ensureInitScriptRegistered(
  controller: IsolatedWorldController,
  installExpr: string,
  timeoutMs: number,
): Promise<boolean> {
  if (controller.initScriptRegistered) {
    return true;
  }
  if (controller.initScriptInFlight) {
    return await controller.initScriptInFlight;
  }
  const task = (async (): Promise<boolean> => {
    const res = await boundedStep(
      controller.send("Page.addScriptToEvaluateOnNewDocument", {
        source: installExpr,
        worldName: SECRET_TRACKER_WORLD_NAME,
        includeCommandLineAPI: false,
      }),
      Math.max(1, timeoutMs),
      "isolated secret tracker addScriptToEvaluateOnNewDocument",
    );
    if (res !== null) {
      controller.initScriptRegistered = true;
      return true;
    }
    return false;
  })().finally(() => {
    controller.initScriptInFlight = null;
  });
  controller.initScriptInFlight = task;
  return await task;
}

async function ensureFrameIsolatedContext(
  controller: IsolatedWorldController,
  frameId: string,
  timeoutMs: number,
): Promise<number | null> {
  const existing = controller.contextsByFrame.get(frameId);
  if (typeof existing === "number") {
    return existing;
  }
  const pending = controller.creatingFrameWorld.get(frameId);
  if (pending) {
    return await pending;
  }
  const task = (async (): Promise<number | null> => {
    const created = (await boundedStep(
      controller.send("Page.createIsolatedWorld", {
        frameId,
        worldName: SECRET_TRACKER_WORLD_NAME,
      }),
      Math.max(1, timeoutMs),
      "isolated secret tracker Page.createIsolatedWorld",
    )) as { executionContextId?: number } | null;
    const ctxId = created?.executionContextId;
    if (typeof ctxId !== "number") {
      return null;
    }
    controller.contextsByFrame.set(frameId, ctxId);
    controller.allContexts.add(ctxId);
    return ctxId;
  })().finally(() => {
    controller.creatingFrameWorld.delete(frameId);
  });
  controller.creatingFrameWorld.set(frameId, task);
  return await task;
}

/**
 * Ensures every currently attached frame on `controller` has an isolated world
 * with the idempotent sticky secret-field tracker installed.
 */
export async function ensureIsolatedWorldOnCurrentFrames(
  controller: IsolatedWorldController,
  tokens: readonly string[],
  timeoutMs = ISOLATED_STEP_TIMEOUT_MS,
): Promise<number[]> {
  if (controller.closed) {
    return [];
  }
  const tree = (await boundedStep(
    controller.send("Page.getFrameTree"),
    Math.max(1, timeoutMs),
    "isolated secret tracker Page.getFrameTree",
  )) as { frameTree?: FrameTreeNode } | null;
  const frameIds: string[] = [];
  collectFrameIds(tree?.frameTree, frameIds);
  if (frameIds.length === 0) {
    return [...controller.allContexts];
  }
  const installExpr = buildInstallExpression(tokens);
  const ctxIds: number[] = [];
  await Promise.all(
    frameIds.map(async (frameId) => {
      const ctxId = await ensureFrameIsolatedContext(controller, frameId, timeoutMs);
      if (typeof ctxId !== "number") {
        return;
      }
      ctxIds.push(ctxId);
      await boundedStep(
        controller.send("Runtime.evaluate", {
          contextId: ctxId,
          expression: installExpr,
          returnByValue: true,
        }),
        Math.max(1, timeoutMs),
        "isolated secret tracker frame evaluate",
      );
    }),
  );
  return ctxIds.length > 0 ? ctxIds : [...controller.allContexts];
}

/**
 * Installs the sticky secret-field tracker in a dedicated CDP isolated world on
 * `page` (both future navigations via `Page.addScriptToEvaluateOnNewDocument`
 * with `worldName`, and currently loaded frames unless `skipExistingFrames`).
 * Returns `true` if the isolated world controller is active for this page, or
 * `false` if CDP session attachment is unavailable (caller should fall back).
 */
export async function ensureIsolatedSecretTrackerOnPage(
  page: unknown,
  opts?: EnsureStickySecretFieldTrackerOptions,
): Promise<boolean> {
  if (isPageCdpRelayStickyTracker(page)) {
    return false;
  }
  const timeoutMs = Math.max(1, opts?.timeoutMs ?? ISOLATED_STEP_TIMEOUT_MS);
  const controller = await getOrCreateIsolatedWorldController(page, timeoutMs);
  if (!controller) {
    return false;
  }
  const tokens = [...SECRET_AUTOCOMPLETE_TOKENS]; // secret-scan-ok: autocomplete tokens, not credentials
  const installExpr = buildInstallExpression(tokens);
  const registered = await ensureInitScriptRegistered(controller, installExpr, timeoutMs);
  if (!registered && controller.allContexts.size === 0) {
    return false;
  }
  if (opts?.skipExistingFrames) {
    return true;
  }
  await ensureIsolatedWorldOnCurrentFrames(controller, tokens, timeoutMs);
  return true;
}

/**
 * Installs the sticky secret-field tracker in a dedicated CDP isolated world
 * whenever CDP session attachment is available (leaving zero properties or
 * symbols on main-world `window`), falling back to the bounded main-world
 * tracker only for Sidekick CDP relay tabs (`Target.attachToTarget` refused)
 * or minimal unit-test page stubs.
 */
export async function ensureStickySecretFieldTracker(
  page: unknown,
  opts?: EnsureStickySecretFieldTrackerOptions,
): Promise<void> {
  if (await ensureIsolatedSecretTrackerOnPage(page, opts)) {
    return;
  }
  await ensureStickySecretFieldTrackerOnPage(page, opts);
}

/**
 * Returns the page's active isolated-world CDP `send` and execution context IDs
 * (ensuring current frames are initialized), or `null` if unavailable.
 */
export async function getIsolatedWorldCdpTarget(
  page: unknown,
  timeoutMs = ISOLATED_STEP_TIMEOUT_MS,
): Promise<{ send: IsolatedCdpSendFn; executionContextIds: number[] } | null> {
  if (isPageCdpRelayStickyTracker(page)) {
    return null;
  }
  const controller = await getOrCreateIsolatedWorldController(page, timeoutMs);
  if (!controller || controller.closed) {
    return null;
  }
  const tokens = [...SECRET_AUTOCOMPLETE_TOKENS]; // secret-scan-ok: autocomplete tokens, not credentials
  await ensureInitScriptRegistered(controller, buildInstallExpression(tokens), timeoutMs);
  const ctxIds =
    controller.allContexts.size > 0
      ? [...controller.allContexts]
      : await ensureIsolatedWorldOnCurrentFrames(controller, tokens, timeoutMs);
  if (ctxIds.length === 0) {
    return null;
  }
  return { send: controller.send, executionContextIds: ctxIds };
}

export type IsolatedLocatorEvalResult<T> =
  | { usedIsolatedWorld: false }
  | { usedIsolatedWorld: true; ok: true; value: T }
  | { usedIsolatedWorld: true; ok: false };

function buildArmBridgeExpression<A>(evName: string, fn: (element: Element | null, arg: A) => unknown, arg: A): string {
  return `(() => {
    try {
      const win = typeof window !== "undefined" ? window : globalThis;
      const doc = typeof document !== "undefined" ? document : null;
      if (!win || !doc || typeof doc.addEventListener !== "function") return false;
      const key = Symbol.for(${JSON.stringify(ISOLATED_BRIDGE_KEY)});
      let bridge = win[key];
      if (!bridge) {
        bridge = new Map();
        Object.defineProperty(win, key, { value: bridge, enumerable: false, configurable: false, writable: false });
      }
      const evName = ${JSON.stringify(evName)};
      const entry = { fired: false, value: null, cleanup: null };
      const handler = (event) => {
        try {
          const path = typeof event.composedPath === "function" ? event.composedPath() : [];
          const target = (path[0] ?? event.target) || null;
          entry.fired = true;
          entry.value = (${fn.toString()})(target, ${JSON.stringify(arg)});
        } catch {
          entry.fired = true;
          entry.value = null;
        }
      };
      entry.cleanup = () => {
        try { doc.removeEventListener(evName, handler, true); } catch {}
      };
      bridge.set(evName, entry);
      doc.addEventListener(evName, handler, { capture: true, once: true });
      return true;
    } catch {
      return false;
    }
  })()`;
}

function buildHarvestBridgeExpression(evName: string): string {
  return `(() => {
    try {
      const win = typeof window !== "undefined" ? window : globalThis;
      const bridge = win[Symbol.for(${JSON.stringify(ISOLATED_BRIDGE_KEY)})];
      if (!bridge) return null;
      const evName = ${JSON.stringify(evName)};
      const entry = bridge.get(evName);
      if (!entry) return null;
      bridge.delete(evName);
      if (typeof entry.cleanup === "function") entry.cleanup();
      return entry.fired ? { fired: true, value: entry.value } : { fired: false };
    } catch {
      return null;
    }
  })()`;
}

/**
 * Evaluates a standalone in-page function `fn(element, arg)` against the DOM
 * element matched by a Playwright `locator` strictly inside the page's CDP
 * isolated world — never touching main-world `window` or executing main-world
 * JS. Uses a one-shot CSPRNG event dispatched from Playwright's utility world
 * (`composed: true` so open Shadow DOM is covered) and harvested from the
 * isolated world. Returns `{ usedIsolatedWorld: false }` when the page has no
 * isolated-world CDP session (e.g. Sidekick relay or unit-test stubs).
 */
export async function evaluateLocatorInIsolatedWorld<A, R>(opts: {
  page: unknown;
  locator: unknown;
  fn: (element: Element | null, arg: A) => R;
  arg: A;
  timeoutMs: number;
}): Promise<IsolatedLocatorEvalResult<R>> {
  if (isPageCdpRelayStickyTracker(opts.page)) {
    return { usedIsolatedWorld: false };
  }
  const controller = await getOrCreateIsolatedWorldController(opts.page, opts.timeoutMs);
  if (!controller || controller.closed) {
    return { usedIsolatedWorld: false };
  }
  const locator = opts.locator as MinimalDispatchLocator | null | undefined;
  if (!locator || (typeof locator.elementHandle !== "function" && typeof locator.dispatchEvent !== "function")) {
    return { usedIsolatedWorld: false };
  }

  const tokens = [...SECRET_AUTOCOMPLETE_TOKENS]; // secret-scan-ok: autocomplete tokens, not credentials
  let ctxIds = [...controller.allContexts];
  if (ctxIds.length === 0) {
    ctxIds = await ensureIsolatedWorldOnCurrentFrames(controller, tokens, opts.timeoutMs);
  }
  if (ctxIds.length === 0) {
    return { usedIsolatedWorld: true, ok: false };
  }

  const evName = `__arc_sf_${randomBytes(16).toString("hex")}`;
  const armExpr = buildArmBridgeExpression(evName, opts.fn, opts.arg);
  const harvestExpr = buildHarvestBridgeExpression(evName);
  const armedContexts: number[] = [];
  let harvestedDone = false;

  try {
    await Promise.all(
      ctxIds.map(async (ctxId) => {
        const res = (await boundedStep(
          controller.send("Runtime.evaluate", {
            contextId: ctxId,
            expression: armExpr,
            returnByValue: true,
          }),
          opts.timeoutMs,
          "isolated secret tracker arm bridge",
        )) as { result?: { value?: unknown } } | null;
        if (res?.result?.value === true) {
          armedContexts.push(ctxId);
        }
      }),
    );

    if (armedContexts.length === 0) {
      return { usedIsolatedWorld: true, ok: false };
    }

    // Playwright's `locator.dispatchEvent` times out on `aria-ref=eN` locators,
    // whereas `locator.elementHandle()` resolves `aria-ref=` cleanly and
    // `handle.dispatchEvent()` dispatches from Playwright's utility world
    // (never touching main-world JS or `window`).
    const dispatchViaLocator = async (): Promise<boolean> => {
      if (typeof locator.elementHandle === "function") {
        const handle = await locator.elementHandle({ timeout: opts.timeoutMs });
        if (!handle || typeof handle.dispatchEvent !== "function") {
          await handle?.dispose?.().catch(() => {});
          return false;
        }
        try {
          await handle.dispatchEvent(evName, { bubbles: true, composed: true });
          return true;
        } finally {
          await handle.dispose?.().catch(() => {});
        }
      }
      if (typeof locator.dispatchEvent === "function") {
        await locator.dispatchEvent(evName, { bubbles: true, composed: true }, { timeout: opts.timeoutMs });
        return true;
      }
      return false;
    };

    const dispatched = await boundedStep(
      dispatchViaLocator(),
      opts.timeoutMs,
      "isolated secret tracker dispatch bridge",
    );
    if (dispatched !== true) {
      return { usedIsolatedWorld: true, ok: false };
    }

    const harvested = await Promise.all(
      armedContexts.map(async (ctxId) => {
        const res = (await boundedStep(
          controller.send("Runtime.evaluate", {
            contextId: ctxId,
            expression: harvestExpr,
            returnByValue: true,
          }),
          opts.timeoutMs,
          "isolated secret tracker harvest bridge",
        )) as { result?: { value?: { fired?: boolean; value?: R } | null } } | null;
        return res?.result?.value ?? null;
      }),
    );
    harvestedDone = true;

    for (const item of harvested) {
      if (item?.fired) {
        return { usedIsolatedWorld: true, ok: true, value: item.value as R };
      }
    }
    return { usedIsolatedWorld: true, ok: false };
  } finally {
    if (!harvestedDone && armedContexts.length > 0) {
      await Promise.all(
        armedContexts.map((ctxId) =>
          controller
            .send("Runtime.evaluate", {
              contextId: ctxId,
              expression: harvestExpr,
              returnByValue: true,
            })
            .catch(() => {}),
        ),
      );
    }
  }
}
