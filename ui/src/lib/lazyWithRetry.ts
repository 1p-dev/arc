import { lazy, type ComponentType, type LazyExoticComponent } from "react";

const RELOAD_FLAG = "lazyWithRetry:reloaded";

/**
 * Drop-in replacement for React.lazy that survives "Failed to fetch
 * dynamically imported module" errors on route chunks. Those happen when a
 * chunk URL becomes invalid mid-navigation:
 *   - in prod, after a deploy swaps the hashed chunk filenames out from under a
 *     tab that still holds the previous index.html;
 *   - in dev, when Vite re-optimises deps (or HMR reconnects) and reloads,
 *     invalidating the `?v=<hash>` module URLs.
 *
 * Strategy: retry the import once after a short delay (covers a transient
 * network / re-optimise race); if it still fails, force a single full reload to
 * pull the fresh index.html + chunk map. A sessionStorage flag prevents an
 * infinite reload loop when the chunk is genuinely broken — after one failed
 * reload we rethrow so the error boundary / console surfaces the real cause.
 */
export function lazyWithRetry<T extends ComponentType<unknown>>(
  factory: () => Promise<{ default: T }>,
): LazyExoticComponent<T> {
  return lazy(async () => {
    try {
      const mod = await factory();
      // Clear the guard on any successful load so a future genuine failure can
      // still trigger its one allowed reload.
      window.sessionStorage.removeItem(RELOAD_FLAG);
      return mod;
    } catch {
      try {
        await new Promise((resolve) => setTimeout(resolve, 400));
        const mod = await factory();
        window.sessionStorage.removeItem(RELOAD_FLAG);
        return mod;
      } catch (retryErr) {
        if (!window.sessionStorage.getItem(RELOAD_FLAG)) {
          window.sessionStorage.setItem(RELOAD_FLAG, "1");
          window.location.reload();
          // Never resolve: let the reload take over rather than flashing an
          // error state in the half-second before navigation.
          return new Promise<{ default: T }>(() => {});
        }
        throw retryErr;
      }
    }
  });
}
