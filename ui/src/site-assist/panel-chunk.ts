/**
 * The assist panel's chunk, and a way to have it in hand before opening.
 *
 * The panel is lazy so a page load never pays for a chat nobody asked for. But
 * opening flips `isOpen` immediately, which resizes the shell, while the panel
 * itself renders `Suspense fallback={null}` until its chunk arrives -- so an
 * auto-open on a cold cache moved the page first and painted the panel second.
 *
 * `preloadSiteAssistPanel` lets a caller wait for the chunk and open once it
 * can actually paint. It shares the lazy component's factory, and ES module
 * loading is cached by the browser, so calling both never fetches twice. On a
 * warm cache it settles in a microtask, which is the point: the wait is exactly
 * as long as it needs to be rather than a fixed guess.
 */
import { lazyWithRetry } from "@/lib/lazyWithRetry";

const importPanel = () => import("./SiteAssistPanel");

export const LazySiteAssistPanel = lazyWithRetry(importPanel);

export function preloadSiteAssistPanel(): Promise<unknown> {
  // Never reject: a chunk that fails here must not leave the panel permanently
  // unopenable. lazyWithRetry owns the retry-and-reload path when it renders.
  return importPanel().catch(() => undefined);
}
