import { lazy, type ComponentType, type LazyExoticComponent } from "react";

const RELOAD_PREFIX = "lazyWithRetry:reloaded:";

/**
 * How long one forced reload counts against a module.
 *
 * Long enough that a reload which lands on the same broken chunk does not
 * immediately reload again (that is the loop this guard exists to prevent),
 * short enough that a failure now does not silently consume the allowance for
 * an unrelated failure later in the same tab.
 */
const RELOAD_WINDOW_MS = 60_000;

/**
 * Session storage is not always reachable: private windows, disabled site
 * data, and embedded webviews all throw on access rather than returning null.
 * The guard is an optimisation, so losing it must never turn a load that
 * worked into a failure -- which the previous unguarded `removeItem` on the
 * success path could do.
 */
function storage(): Storage | undefined {
  try {
    return window.sessionStorage;
  } catch {
    return undefined;
  }
}

/**
 * A guard key per module, not one for the whole tab.
 *
 * The flag used to be a single global key, so the first route to exhaust its
 * one reload denied that reload to every other route for the rest of the
 * session: an unrelated chunk failing an hour later rethrew immediately
 * without ever attempting its own recovery. The factory source is stable
 * within a build and distinct per module, which is all this needs.
 */
function guardKey(factory: () => unknown): string {
  const source = factory.toString();
  let hash = 0;
  for (let index = 0; index < source.length; index += 1) {
    hash = (Math.imul(hash, 31) + source.charCodeAt(index)) | 0;
  }
  return `${RELOAD_PREFIX}${(hash >>> 0).toString(36)}`;
}

function reloadedRecently(key: string, now: number): boolean {
  const store = storage();
  if (!store) return false;
  try {
    const raw = store.getItem(key);
    if (!raw) return false;
    const at = Number(raw);
    // A malformed or expired stamp is treated as absent, and cleared so it
    // cannot accumulate. Without the expiry the flag was permanent for the
    // session unless some later lazy load happened to succeed and clear it.
    if (!Number.isFinite(at) || now - at >= RELOAD_WINDOW_MS) {
      store.removeItem(key);
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

function writeGuard(key: string, now: number): void {
  try {
    storage()?.setItem(key, String(now));
  } catch {
    // Nothing to do: without storage the guard degrades to "reload once per
    // page load", which is still bounded because the reload replaces the page.
  }
}

function clearGuard(key: string): void {
  try {
    storage()?.removeItem(key);
  } catch {
    // See storage(): never let bookkeeping fail a successful load.
  }
}

export type LoadWithRetryDeps = {
  reload: () => void;
  now: () => number;
  delay: (ms: number) => Promise<void>;
};

const defaultDeps: LoadWithRetryDeps = {
  reload: () => window.location.reload(),
  now: () => Date.now(),
  delay: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
};

/**
 * The retry policy, separated from React so it can be tested directly.
 *
 * Import a lazy module, surviving "Failed to fetch dynamically imported
 * module". Those happen when a chunk URL becomes invalid mid-navigation:
 *   - in prod, after a deploy swaps the hashed chunk filenames out from under
 *     a tab still holding the previous index.html;
 *   - in dev, when Vite re-optimises deps and the `?v=<hash>` URLs a tab
 *     already holds go stale.
 *
 * Retry once after a short delay for a transient race; if it still fails,
 * force one full reload to pull a fresh chunk map. The guard bounds that to
 * one reload per module per window, so a chunk that is genuinely broken
 * surfaces its real import error to the error boundary instead of reloading
 * forever -- and a different module, or the same one after the window, still
 * gets its own attempt.
 */
export async function loadWithRetry<T>(
  factory: () => Promise<T>,
  deps: LoadWithRetryDeps = defaultDeps,
): Promise<T> {
  const key = guardKey(factory);
  try {
    const loaded = await factory();
    clearGuard(key);
    return loaded;
  } catch {
    try {
      await deps.delay(400);
      const loaded = await factory();
      clearGuard(key);
      return loaded;
    } catch (retryError) {
      if (!reloadedRecently(key, deps.now())) {
        writeGuard(key, deps.now());
        deps.reload();
        // Never resolve: let the reload take over rather than flashing an
        // error state in the moment before navigation.
        return new Promise<T>(() => {});
      }
      throw retryError;
    }
  }
}

/** A lazy component that can start its own download before it renders. */
export type PreloadableLazyComponent<T extends ComponentType<unknown>> = LazyExoticComponent<T> & {
  /**
   * Starts fetching the module without rendering it; the browser's module
   * cache means the render later reuses this fetch rather than making another.
   * Never rejects: a failure here is left to the render, where the retry and
   * reload policy above applies.
   */
  preload: () => Promise<void>;
};

/** Drop-in replacement for React.lazy carrying the policy above. */
export function lazyWithRetry<T extends ComponentType<unknown>>(
  factory: () => Promise<{ default: T }>,
): PreloadableLazyComponent<T> {
  const component = lazy(() => loadWithRetry(factory)) as PreloadableLazyComponent<T>;
  component.preload = () => factory().then(
    () => undefined,
    () => undefined,
  );
  return component;
}

/** Whether a component type is one lazyWithRetry made, so it can be preloaded. */
export function isPreloadableLazyComponent(type: unknown): type is PreloadableLazyComponent<ComponentType<unknown>> {
  return (
    typeof type === "object" &&
    type !== null &&
    typeof (type as { preload?: unknown }).preload === "function"
  );
}
