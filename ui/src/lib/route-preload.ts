import { isValidElement, type ComponentType, type ReactNode } from "react";
import { createRoutesFromChildren, matchRoutes, type RouteObject } from "react-router-dom";
import { isPreloadableLazyComponent, type PreloadableLazyComponent } from "@/lib/lazyWithRetry";

/**
 * Starts downloading the page chunks a URL will render, from the app's own
 * route table, before anything renders them (#845).
 *
 * The app renders its routes only once the gateway has connected (SetupGate,
 * then the readiness check in OnboardingGate), so a lazy page used to be
 * requested after the Player One auth refresh, the WebSocket handshake and the first
 * round of RPCs: on a 4G phone its chunks started about 4.6 s into a cold load.
 * Called while the entry evaluates, the download runs beside all of that
 * instead. A matched route whose element is a `lazyWithRetry` component is
 * preloaded; wrappers, redirects and eager components are left alone.
 *
 * Returns how many chunks it started.
 */
export function preloadRouteChunks(routes: ReactNode, pathname: string): number {
  let routeObjects: RouteObject[];
  try {
    routeObjects = createRoutesFromChildren(routes);
  } catch {
    // An optimisation only: a route table this cannot read must never stop the app.
    return 0;
  }
  const pages = lazyPagesFor(routeObjects, pathname);
  for (const page of pages) void page.preload();
  return pages.length;
}

/**
 * The `lazyWithRetry` components a URL renders, from a route table already read with `createRoutesFromChildren`.
 * Wrappers, redirects and eager components are left out. The route prefetch (route-prefetch.ts) shares it.
 */
export function lazyPagesFor(routeObjects: RouteObject[], pathname: string): PreloadableLazyComponent<ComponentType<unknown>>[] {
  const pages: PreloadableLazyComponent<ComponentType<unknown>>[] = [];
  for (const { route } of matchRoutes(routeObjects, pathname) ?? []) {
    const element = route.element;
    if (isValidElement(element) && isPreloadableLazyComponent(element.type)) pages.push(element.type);
  }
  return pages;
}
