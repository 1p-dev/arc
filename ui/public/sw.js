// Minimal service worker -- registered only so Safari treats the app as
// installable. The previous version did network-first caching with a
// `caches.match("/")` offline fallback, which surfaced stale index.html
// referencing deleted hashed-asset filenames after a deploy and forced
// users to ctrl+shift+r. We do not cache anything here; freshness is
// the browser HTTP cache's job, validated by gateway response headers.

self.addEventListener("install", () => {
  self.skipWaiting();
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    (async () => {
      const keys = await caches.keys();
      await Promise.all(keys.map((k) => caches.delete(k)));
      await self.clients.claim();
    })(),
  );
});

// Safari's PWA install heuristic requires a `fetch` event listener to be
// present. Returning without calling event.respondWith() lets the request
// go through the browser's normal HTTP cache + network path.
self.addEventListener("fetch", () => {});
