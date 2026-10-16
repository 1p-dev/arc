import { vi, type Mock } from "vitest";

/**
 * Watch the page's top-level navigations. jsdom cannot navigate, and its
 * `location.assign` cannot be spied on (the property is unforgeable), so the
 * global `location` is swapped for one that reads through to the real one and
 * records `assign` instead. Every real caller goes through `location.assign`,
 * so the spy sees each leave in order, including those the end-session latch
 * in lib/platform-sign-in.ts lets through. Undo with `vi.unstubAllGlobals()`.
 */
export function watchTopLevelNavigation(): Mock<(url: string | URL) => void> {
  const real = window.location;
  const assign = vi.fn<(url: string | URL) => void>();
  // The target is a blank object, not the real location: a proxy may not
  // answer anything but the target's own value for an unforgeable property.
  const watched = new Proxy({} as Location, {
    get(_target, key) {
      if (key === "assign") return assign;
      const value: unknown = Reflect.get(real, key);
      return typeof value === "function" ? (value as (...args: unknown[]) => unknown).bind(real) : value;
    },
  });
  vi.stubGlobal("location", watched);
  return assign;
}
