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
/** Maximum per-page OOPIF child CDP sessions attached for isolated-world tracking. */
const MAX_CHILD_CDP_SESSIONS = 32;

export type IsolatedCdpSendFn = (method: string, params?: Record<string, unknown>) => Promise<unknown>;

type MinimalCdpSession = {
  send: (method: string, params?: Record<string, unknown>) => Promise<unknown>;
  on?: (event: string, listener: (...args: unknown[]) => void) => unknown;
  detach?: () => Promise<unknown>;
};

type MinimalPlaywrightFrame = {
  url?: () => string;
  isDetached?: () => boolean;
};

type MinimalPlaywrightPage = {
  frames?: () => unknown[];
  mainFrame?: () => unknown;
  context?: () => {
    newCDPSession?: (target: unknown) => Promise<MinimalCdpSession>;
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
  readonly childControllers: Map<object, IsolatedWorldController>;
  readonly openingChildByFrame: Map<object, Promise<IsolatedWorldController | null>>;
  readonly sameProcessFrameUrls: WeakMap<object, string>;
  ctxState: { gen: number; manual: Set<string>; destroyed: Set<number> };
};

const controllersByPage = new WeakMap<object, IsolatedWorldController | null>();
const openingByPage = new WeakMap<object, Promise<IsolatedWorldController | null>>();

function createControllerState(session: MinimalCdpSession): IsolatedWorldController {
  return {
    session,
    send: (method, params) => session.send(method, params),
    contextsByFrame: new Map(),
    allContexts: new Set(),
    creatingFrameWorld: new Map(),
    initScriptRegistered: false,
    initScriptInFlight: null,
    closed: false,
    childControllers: new Map(),
    openingChildByFrame: new Map(),
    sameProcessFrameUrls: new WeakMap(),
    ctxState: { gen: 0, manual: new Set(), destroyed: new Set() },
  };
}

function safeFrameUrl(frame: object): string {
  try {
    const url = (frame as MinimalPlaywrightFrame).url?.();
    return typeof url === "string" ? url : "";
  } catch {
    return "";
  }
}

function isFrameDetached(frame: object): boolean {
  try {
    return (frame as MinimalPlaywrightFrame).isDetached?.() === true;
  } catch {
    return true;
  }
}

function getMainFrame(page: MinimalPlaywrightPage, rawFrames: unknown[]): unknown {
  if (typeof page.mainFrame === "function") {
    try {
      return page.mainFrame();
    } catch {
      // Fall back to first frame entry when mainFrame() is unavailable.
    }
  }
  return rawFrames[0];
}

function getChildFrames(page: MinimalPlaywrightPage): object[] {
  let rawFrames: unknown[];
  try {
    const listed = page.frames?.();
    if (!Array.isArray(listed) || listed.length <= 1) {
      return [];
    }
    rawFrames = listed;
  } catch {
    return [];
  }
  const mainFrame = getMainFrame(page, rawFrames);
  const children: object[] = [];
  for (const candidate of rawFrames) {
    if (!candidate || typeof candidate !== "object" || candidate === mainFrame) {
      continue;
    }
    if (isFrameDetached(candidate)) {
      continue;
    }
    children.push(candidate);
  }
  return children;
}

function isChildFrameObject(page: MinimalPlaywrightPage, frame: unknown): frame is object {
  if (!frame || typeof frame !== "object") {
    return false;
  }
  if (typeof page.mainFrame === "function") {
    try {
      if (page.mainFrame() === frame) {
        return false;
      }
    } catch {
      return false;
    }
  } else {
    try {
      const listed = page.frames?.();
      if (!Array.isArray(listed) || listed.length <= 1 || listed[0] === frame) {
        return false;
      }
    } catch {
      return false;
    }
  }
  return !isFrameDetached(frame);
}

function closeControllerState(controller: IsolatedWorldController, detachChildren: boolean): void {
  if (controller.closed) {
    return;
  }
  controller.closed = true;
  controller.allContexts.clear();
  controller.contextsByFrame.clear();
  controller.creatingFrameWorld.clear();
  if (detachChildren && controller.childControllers.size > 0) {
    const children = [...controller.childControllers.values()];
    controller.childControllers.clear();
    for (const child of children) {
      closeControllerState(child, false);
      void child.session.detach?.().catch(() => {});
    }
  }
  controller.openingChildByFrame.clear();
}

function detachChildController(root: IsolatedWorldController, frame: object): void {
  const child = root.childControllers.get(frame);
  if (!child) {
    return;
  }
  root.childControllers.delete(frame);
  closeControllerState(child, false);
  void child.session.detach?.().catch(() => {});
}

function attachSessionLifecycleListeners(controller: IsolatedWorldController, onClose: () => void): void {
  const { session } = controller;

  session.on?.("Runtime.executionContextCreated", (raw: unknown) => {
    const event = raw as ExecutionContextCreatedEvent | undefined;
    const ctx = event?.context;
    if (!ctx || typeof ctx.id !== "number") {
      return;
    }
    if (ctx.name === SECRET_TRACKER_WORLD_NAME && ctx.auxData?.isDefault !== true) {
      const frameId = typeof ctx.auxData?.frameId === "string" ? ctx.auxData.frameId : "";
      if (controller.ctxState.manual.has(frameId) || (!frameId && controller.ctxState.manual.size > 0)) {
        return;
      }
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
    controller.ctxState.destroyed.add(id);
    controller.allContexts.delete(id);
    for (const [frameId, ctxId] of controller.contextsByFrame.entries()) {
      if (ctxId === id) {
        controller.contextsByFrame.delete(frameId);
      }
    }
  });

  session.on?.("Runtime.executionContextsCleared", () => {
    controller.ctxState = { gen: controller.ctxState.gen + 1, manual: new Set(), destroyed: new Set() };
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

  session.on?.("close", onClose);
}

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

export function isIsolatedPage(page: unknown): boolean {
  return !isPageCdpRelayStickyTracker(page) && canOpenCdpSession(page) && controllersByPage.get(page) !== null;
}
function attachControllerListeners(page: MinimalPlaywrightPage, controller: IsolatedWorldController): void {
  const { session } = controller;
  const markClosed = () => {
    if (controller.closed) {
      return;
    }
    closeControllerState(controller, true);
    controllersByPage.delete(page as object);
  };

  session.on?.("close", markClosed);

  page.on?.("framedetached", (frame: unknown) => {
    if (!frame || typeof frame !== "object") {
      return;
    }
    controller.sameProcessFrameUrls.delete(frame);
    detachChildController(controller, frame);
  });

  const handleChildFrameEvent = (frame: unknown) => {
    if (controller.closed || !isChildFrameObject(page, frame)) {
      return;
    }
    controller.sameProcessFrameUrls.delete(frame);
    const tokens = [...SECRET_AUTOCOMPLETE_TOKENS]; // secret-scan-ok: autocomplete tokens, not credentials
    void ensureOopifChildController(page, controller, frame, tokens, ISOLATED_STEP_TIMEOUT_MS, false).catch(() => {});
  };

  page.on?.("frameattached", handleChildFrameEvent);
  page.on?.("framenavigated", handleChildFrameEvent);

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
      const settled = await boundedStep(
        sessionPromise.then((value) => ({ value })).catch(() => ({ value: null })),
        Math.max(1, timeoutMs),
        "isolated secret tracker newCDPSession",
      );
      const session = settled?.value ?? null;
      if (!session || typeof session.send !== "function" || typeof session.on !== "function") {
        if (session) {
          session.detach?.().catch(() => {});
        } else if (!settled) {
          // Detach if the CDP session resolves after our deadline.
          sessionPromise.then((late) => late?.detach?.().catch(() => {})).catch(() => {});
        }
        if (settled) {
          controllersByPage.set(pageObj, null);
        }
        return null;
      }
      const controller = createControllerState(session);
      const { send } = controller;
      attachSessionLifecycleListeners(controller, () => closeControllerState(controller, true));
      const enabled = await Promise.all([
        boundedStep(send("Page.enable"), Math.max(1, timeoutMs), "isolated secret tracker Page.enable"),
        boundedStep(send("Runtime.enable"), Math.max(1, timeoutMs), "isolated secret tracker Runtime.enable"),
      ]);
      if (controller.closed || enabled.includes(null)) {
        closeControllerState(controller, true);
        void session.detach?.().catch(() => {});
        return null;
      }
      attachControllerListeners(page, controller);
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

const isValidCtx = (c: IsolatedWorldController, gen: number, id: number): boolean =>
  !c.closed && c.ctxState.gen === gen && !c.ctxState.destroyed.has(id);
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
  const gen = controller.ctxState.gen;
  controller.ctxState.manual.add(frameId);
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
    return typeof ctxId === "number" && isValidCtx(controller, gen, ctxId) ? ctxId : null;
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
      const gen = controller.ctxState.gen;
      const ctxId = await ensureFrameIsolatedContext(controller, frameId, timeoutMs);
      if (typeof ctxId !== "number") {
        return;
      }
      const installed = await boundedStep(
        controller.send("Runtime.evaluate", {
          contextId: ctxId,
          expression: installExpr,
          returnByValue: true,
        }),
        Math.max(1, timeoutMs),
        "isolated secret tracker frame evaluate",
      );
      if (installed !== null && isValidCtx(controller, gen, ctxId)) {
        controller.ctxState.manual.delete(frameId);
        controller.contextsByFrame.set(frameId, ctxId);
        controller.allContexts.add(ctxId);
        ctxIds.push(ctxId);
      } else {
        controller.allContexts.delete(ctxId);
        controller.contextsByFrame.delete(frameId);
      }
    }),
  );
  return ctxIds;
}

async function ensureOopifChildController(
  page: MinimalPlaywrightPage,
  root: IsolatedWorldController,
  frame: object,
  tokens: readonly string[],
  timeoutMs: number,
  skipExistingFrames: boolean,
): Promise<IsolatedWorldController | null> {
  if (root.closed) {
    return null;
  }
  if (isFrameDetached(frame)) {
    root.sameProcessFrameUrls.delete(frame);
    detachChildController(root, frame);
    return null;
  }
  const existing = root.childControllers.get(frame);
  if (existing) {
    if (!existing.closed) {
      const installExpr = buildInstallExpression(tokens);
      await ensureInitScriptRegistered(existing, installExpr, timeoutMs);
      if (!skipExistingFrames && existing.allContexts.size === 0) {
        await ensureIsolatedWorldOnCurrentFrames(existing, tokens, timeoutMs);
      }
      return existing.closed ? null : existing;
    }
    root.childControllers.delete(frame);
  }
  const frameUrl = safeFrameUrl(frame);
  if (root.sameProcessFrameUrls.has(frame) && root.sameProcessFrameUrls.get(frame) === frameUrl) {
    return null;
  }
  const inFlight = root.openingChildByFrame.get(frame);
  if (inFlight) {
    return await inFlight;
  }
  if (root.childControllers.size >= MAX_CHILD_CDP_SESSIONS) {
    return null;
  }
  const ctx = page.context?.();
  if (!ctx || typeof ctx.newCDPSession !== "function") {
    return null;
  }

  const opening = (async (): Promise<IsolatedWorldController | null> => {
    try {
      const sessionPromise = ctx.newCDPSession!(frame);
      let rejected = false;
      const taggedPromise = sessionPromise.catch(() => {
        rejected = true;
        return null;
      });
      const session = await boundedStep(
        taggedPromise,
        Math.max(1, timeoutMs),
        "isolated secret tracker child newCDPSession",
      );
      if (!session || typeof session.send !== "function" || typeof session.on !== "function") {
        if (session) {
          void session.detach?.().catch(() => {});
        } else if (rejected) {
          root.sameProcessFrameUrls.set(frame, frameUrl);
        } else {
          void sessionPromise.then((late) => late?.detach?.().catch(() => {})).catch(() => {});
        }
        return null;
      }
      if (session === root.session) {
        root.sameProcessFrameUrls.set(frame, frameUrl);
        return null;
      }
      if (root.closed || isFrameDetached(frame) || root.childControllers.size >= MAX_CHILD_CDP_SESSIONS) {
        void session.detach?.().catch(() => {});
        return null;
      }
      const child = createControllerState(session);
      attachSessionLifecycleListeners(child, () => {
        closeControllerState(child, false);
        if (root.childControllers.get(frame) === child) {
          root.childControllers.delete(frame);
        }
      });
      const enabled = await Promise.all([
        boundedStep(child.send("Page.enable"), Math.max(1, timeoutMs), "isolated secret tracker child Page.enable"),
        boundedStep(
          child.send("Runtime.enable"),
          Math.max(1, timeoutMs),
          "isolated secret tracker child Runtime.enable",
        ),
      ]);
      if (child.closed || root.closed || isFrameDetached(frame) || enabled.includes(null)) {
        closeControllerState(child, false);
        void session.detach?.().catch(() => {});
        return null;
      }
      root.childControllers.set(frame, child);
      const installExpr = buildInstallExpression(tokens);
      await ensureInitScriptRegistered(child, installExpr, timeoutMs);
      if (!skipExistingFrames) {
        await ensureIsolatedWorldOnCurrentFrames(child, tokens, timeoutMs);
      }
      return child.closed ? null : child;
    } catch {
      return null;
    } finally {
      root.openingChildByFrame.delete(frame);
    }
  })();

  root.openingChildByFrame.set(frame, opening);
  return await opening;
}

async function ensureOopifControllers(
  page: MinimalPlaywrightPage,
  root: IsolatedWorldController,
  tokens: readonly string[],
  timeoutMs: number,
  skipExistingFrames: boolean,
): Promise<IsolatedWorldController[]> {
  if (root.closed) {
    return [];
  }
  for (const [frame, child] of root.childControllers.entries()) {
    if (child.closed || isFrameDetached(frame)) {
      detachChildController(root, frame);
    }
  }
  const childFrames = getChildFrames(page);
  if (childFrames.length > 0) {
    await Promise.all(
      childFrames.map((frame) => ensureOopifChildController(page, root, frame, tokens, timeoutMs, skipExistingFrames)),
    );
  }
  const active: IsolatedWorldController[] = [];
  for (const child of root.childControllers.values()) {
    if (!child.closed) {
      active.push(child);
    }
  }
  return active;
}

/**
 * Installs the sticky secret-field tracker in a dedicated CDP isolated world on
 * `page` and any out-of-process child iframe targets (both future navigations
 * via `Page.addScriptToEvaluateOnNewDocument` with `worldName`, and currently
 * loaded frames unless `skipExistingFrames`).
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
  const skipExisting = opts?.skipExistingFrames === true;
  if (!skipExisting) {
    await ensureIsolatedWorldOnCurrentFrames(controller, tokens, timeoutMs);
  }
  await ensureOopifControllers(page as MinimalPlaywrightPage, controller, tokens, timeoutMs, skipExisting);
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
  if ((await ensureIsolatedSecretTrackerOnPage(page, opts)) || isIsolatedPage(page)) {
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
  if (!isIsolatedPage(opts.page)) {
    return { usedIsolatedWorld: false };
  }
  const controller = await getOrCreateIsolatedWorldController(opts.page, opts.timeoutMs);
  if (!controller || controller.closed) {
    return isIsolatedPage(opts.page) ? { usedIsolatedWorld: true, ok: false } : { usedIsolatedWorld: false };
  }
  const locator = opts.locator as MinimalDispatchLocator | null | undefined;
  if (!locator || (typeof locator.elementHandle !== "function" && typeof locator.dispatchEvent !== "function")) {
    return { usedIsolatedWorld: false };
  }

  const tokens = [...SECRET_AUTOCOMPLETE_TOKENS]; // secret-scan-ok: autocomplete tokens, not credentials
  const [rootCtxIds, childControllers] = await Promise.all([
    controller.allContexts.size > 0
      ? Promise.resolve([...controller.allContexts])
      : ensureIsolatedWorldOnCurrentFrames(controller, tokens, opts.timeoutMs),
    ensureOopifControllers(opts.page as MinimalPlaywrightPage, controller, tokens, opts.timeoutMs, false),
  ]);

  const evalTargets: Array<{ ctrl: IsolatedWorldController; ctxId: number }> = [];
  for (const ctxId of rootCtxIds) {
    evalTargets.push({ ctrl: controller, ctxId });
  }
  for (const child of childControllers) {
    for (const ctxId of child.allContexts) {
      evalTargets.push({ ctrl: child, ctxId });
    }
  }
  if (evalTargets.length === 0) {
    return { usedIsolatedWorld: true, ok: false };
  }

  const evName = `__arc_sf_${randomBytes(16).toString("hex")}`;
  const armExpr = buildArmBridgeExpression(evName, opts.fn, opts.arg);
  const harvestExpr = buildHarvestBridgeExpression(evName);
  const armedTargets: Array<{ ctrl: IsolatedWorldController; ctxId: number }> = [];
  let harvestedDone = false;

  const evalCtx = (t: { ctrl: IsolatedWorldController; ctxId: number }, expression: string) =>
    t.ctrl.send("Runtime.evaluate", { contextId: t.ctxId, expression, returnByValue: true });
  try {
    await Promise.all(
      evalTargets.map(async (target) => {
        const arm = evalCtx(target, armExpr);
        const res = (await boundedStep(arm, opts.timeoutMs, "arm bridge")) as { result?: { value?: unknown } } | null;
        if (res?.result?.value === true) {
          armedTargets.push(target);
        } else if (res === null) {
          void arm.then(() => evalCtx(target, harvestExpr)).catch(() => {});
        }
      }),
    );

    if (armedTargets.length === 0) {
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
      armedTargets.map(async (target) => {
        const res = (await boundedStep(
          target.ctrl.send("Runtime.evaluate", {
            contextId: target.ctxId,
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
    if (!harvestedDone && armedTargets.length > 0) {
      void Promise.all(
        armedTargets.map((target) =>
          target.ctrl
            .send("Runtime.evaluate", {
              contextId: target.ctxId,
              expression: harvestExpr,
              returnByValue: true,
            })
            .catch(() => {}),
        ),
      );
    }
  }
}
