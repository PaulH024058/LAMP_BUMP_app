// Offline support. The network always wins, so an update is never hidden by the cache;
// the cached copy is used only when the site cannot be reached.
const CACHE = "plasma-control";
const FILES = [
  "./", "style.css", "favicon.ico", "manifest.webmanifest", "img/icon_256.png",
  ...["app", "bump-firmware", "csv", "devices", "gauges", "links", "manager", "plot", "sim", "store", "timer-worker", "timers", "uploader"].map((f) => `js/${f}.js`),
];

self.addEventListener("install", (e) => {
  self.skipWaiting();
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(FILES.map((f) => new Request(f, { cache: "no-cache" })))));
});
self.addEventListener("activate", (e) => e.waitUntil(self.clients.claim()));
self.addEventListener("fetch", (e) => {
  if (e.request.method !== "GET" || new URL(e.request.url).origin !== location.origin) return;
  e.respondWith((async () => {
    const cache = await caches.open(CACHE);
    try {
      const res = await fetch(e.request.url, { cache: "no-cache" });
      if (res.ok) await cache.put(e.request.url, res.clone());
      return res;
    } catch (err) {
      const hit = await cache.match(e.request, { ignoreSearch: true });
      if (hit) return hit;
      throw err;
    }
  })());
});
