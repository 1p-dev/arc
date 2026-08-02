import {
  prioritizeSessionLocator,
  startSessionLocatorCatchupWorker,
  stopSessionLocatorCatchupWorker,
} from "./chat-history-index.js";

const SURFACE_PRIORITY_BRIDGE = Symbol.for("easy.session-locator.surface-priority");

type SurfacePriorityBridge = (sessionKey: string) => void;

const prioritizeSurfaceSession: SurfacePriorityBridge = (sessionKey) => {
  prioritizeSessionLocator(sessionKey, "surface");
};

function runtimeGlobal(): Record<PropertyKey, unknown> {
  return globalThis as unknown as Record<PropertyKey, unknown>;
}

/** Start catch-up and expose the process-local bridge used by plugin surfaces. */
export function startSessionLocatorRuntime(): void {
  runtimeGlobal()[SURFACE_PRIORITY_BRIDGE] = prioritizeSurfaceSession;
  startSessionLocatorCatchupWorker();
}

/** Stop catch-up and remove only the bridge installed by this module instance. */
export function stopSessionLocatorRuntime(): void {
  const root = runtimeGlobal();
  if (root[SURFACE_PRIORITY_BRIDGE] === prioritizeSurfaceSession) {
    delete root[SURFACE_PRIORITY_BRIDGE];
  }
  stopSessionLocatorCatchupWorker();
}
