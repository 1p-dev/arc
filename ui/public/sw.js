// Minimal service worker -- required for Safari PWA install prompt.
// Uses a network-first strategy: serve from network when available,
// fall back to cache for offline support.

const CACHE_NAME = "agency-v1";
const PRECACHE = ["/"];

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => cache.addAll(PRECACHE))
  );
  self.skipWaiting();
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(
        keys.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k))
      )
    )
  );
  self.clients.claim();
});

self.addEventListener("fetch", (event) => {
  // Only handle same-origin navigation and asset requests.
  if (event.request.method !== "GET") return;
  const url = new URL(event.request.url);
  if (url.origin !== self.location.origin) return;

  // Skip API and voice-bot proxy routes -- always go to network.
  if (url.pathname.startsWith("/api") || url.pathname.startsWith("/voice-bot")) return;

  event.respondWith(
    fetch(event.request)
      .then((response) => {
        // Cache successful navigations and assets.
        if (response.ok && (event.request.mode === "navigate" || url.pathname.match(/\.(js|css|svg|png|woff2?)$/))) {
          const clone = response.clone();
          caches.open(CACHE_NAME).then((cache) => cache.put(event.request, clone));
        }
        return response;
      })
      .catch(() => caches.match(event.request).then((cached) => cached || caches.match("/")))
  );
});
