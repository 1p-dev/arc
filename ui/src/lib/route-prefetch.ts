/**
 * The pages the operator is likely to open next, fetched before they are asked for.
 *
 * Every page is a lazy chunk of its own (App.tsx), and the current URL's chunks start while the entry evaluates
 * (route-preload.ts). This is the next page. Reaching an in-app link with the pointer, the keyboard or a finger starts
 * that page's chunks, so the click usually finds them in hand. And once the page has loaded and gone quiet, Admin's
 * overview is fetched as well. The chat page (`/`) stays on pointer and focus intent rather than idle prefetch: it
 * pulls ~63 chunks (~657 KB gz), which otherwise lands on every non-chat cold open two seconds after load. The idle
 * fetch is for a desktop-class device: a coarse pointer or a phone-width viewport skips it, as does a connection that
 * asks to save data or one on 2G. Those get only the link-intent fetch, which waits on a person's intent. A Sidekick
 * window gets neither: it keeps every destination but its own out of its web view (presentation.ts), so it has no next
 * page.
 *
 * A prefetch is the page's own `preload` (lazyWithRetry.ts): the same import its render makes later, so nothing is
 * fetched twice, and a failure is left to the render's retry policy.
 */
import type { ComponentType, ReactNode } from "react";
import { createRoutesFromChildren, type RouteObject } from "react-router-dom";
import { NARROW_VIEWPORT_BREAKPOINT } from "@/hooks/use-viewport";
import type { PreloadableLazyComponent } from "@/lib/lazyWithRetry";
import { parsePresentation } from "@/lib/presentation";
import { lazyPagesFor } from "@/lib/route-preload";

/** Fetched once the page has settled: Admin's overview (`/` stays on hover/focus intent to avoid pulling chat chunks on non-chat cold opens). */
export const IDLE_PREFETCH_ROUTES = ["/admin"];
/** How long after the load event the idle prefetch waits, so it never competes with the first screen's requests. */
export const IDLE_PREFETCH_AFTER_LOAD_MS = 2_000;

type NetworkInformationLike = { saveData?: boolean; effectiveType?: string };

/** Whether the connection asks to be spared prefetching: Save-Data, or an effective type of 2G or slower. */
export function connectionSavesData(nav: Navigator): boolean {
  const connection = (nav as Navigator & { connection?: NetworkInformationLike }).connection;
  return Boolean(connection?.saveData) || /(^|-)2g$/.test(connection?.effectiveType ?? "");
}

/** Whether this is a phone-class device: a coarse primary pointer (a finger), or a viewport narrower than the app's mobile breakpoint. */
export function isPhoneClassDevice(win: Window): boolean {
  let coarse = false;
  try {
    coarse = win.matchMedia("(pointer: coarse)").matches;
  } catch {
    // No matchMedia: fall back to the width alone.
  }
  return coarse || win.innerWidth < NARROW_VIEWPORT_BREAKPOINT;
}

/** The same-origin path an event's link leads to, or null when the event is not on a link this tab would follow. */
export function inAppLinkPath(target: EventTarget | null, origin: string): string | null {
  const anchor = target instanceof Element ? target.closest("a[href]") : null;
  if (!(anchor instanceof HTMLAnchorElement) || anchor.hasAttribute("download")) return null;
  if (anchor.target && anchor.target !== "_self") return null;
  try {
    const url = new URL(anchor.href);
    return url.origin === origin ? url.pathname : null;
  } catch {
    return null;
  }
}

/** A prefetch over one route table: each path is matched once and each page preloaded once. Returns pages started. */
export function createRoutePrefetcher(routes: ReactNode): (pathname: string) => number {
  let routeObjects: RouteObject[] = [];
  try {
    routeObjects = createRoutesFromChildren(routes);
  } catch {
    // An optimisation only: a route table this cannot read must never stop the app.
  }
  const seenPaths = new Set<string>();
  const startedPages = new Set<PreloadableLazyComponent<ComponentType<unknown>>>();
  return (pathname) => {
    if (seenPaths.has(pathname)) return 0;
    seenPaths.add(pathname);
    let started = 0;
    for (const page of lazyPagesFor(routeObjects, pathname)) {
      if (startedPages.has(page)) continue;
      startedPages.add(page);
      void page.preload();
      started += 1;
    }
    return started;
  };
}

/** Starts both prefetches over the app's route table; the function it returns stops them (an effect's cleanup). */
export function startRoutePrefetch(routes: ReactNode, win: Window = window): () => void {
  const presentation = parsePresentation(win.location.pathname, win.location.search);
  if (presentation.compact || presentation.sidebar || presentation.viewer) return () => undefined;
  const prefetch = createRoutePrefetcher(routes);
  // The current URL's pages are already on their way (route-preload.ts); seeding with them costs one more call to the
  // same import, and keeps a hover over a link to this page from doing anything.
  prefetch(win.location.pathname);

  const onIntent = (event: Event) => {
    const pathname = inAppLinkPath(event.target, win.location.origin);
    if (pathname) prefetch(pathname);
  };
  // `pointerover` covers a mouse arriving and a finger landing; `focusin` covers the keyboard.
  win.document.addEventListener("pointerover", onIntent, { capture: true, passive: true });
  win.document.addEventListener("focusin", onIntent, { capture: true });

  let timer: number | undefined;
  let idleHandle: number | undefined;
  const prefetchLikelyNext = () => {
    for (const pathname of IDLE_PREFETCH_ROUTES) prefetch(pathname);
  };
  const afterLoad = () => {
    timer = win.setTimeout(() => {
      if (typeof win.requestIdleCallback === "function") idleHandle = win.requestIdleCallback(prefetchLikelyNext, { timeout: 5_000 });
      else prefetchLikelyNext();
    }, IDLE_PREFETCH_AFTER_LOAD_MS);
  };
  // Read once, when the app starts: the idle fetch is a one-off, and a window resized later does not start it.
  const idle = !connectionSavesData(win.navigator) && !isPhoneClassDevice(win);
  if (idle && win.document.readyState === "complete") afterLoad();
  else if (idle) win.addEventListener("load", afterLoad, { once: true });

  return () => {
    win.document.removeEventListener("pointerover", onIntent, { capture: true });
    win.document.removeEventListener("focusin", onIntent, { capture: true });
    win.removeEventListener("load", afterLoad);
    if (timer !== undefined) win.clearTimeout(timer);
    if (idleHandle !== undefined) win.cancelIdleCallback?.(idleHandle);
  };
}
