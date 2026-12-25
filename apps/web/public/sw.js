/*
 * Offline shell. Caches ONLY the static files listed here, under a name tied to their content. It never looks at, stores or answers
 * anything under /api/, so no sign-in answer, balance, receipt or uploaded file can end up in this cache.
 * VERSION is a hash of the files; `npm run web:version` updates it and a test fails if it is out of date.
 */
const VERSION = "364ef16256b7";
const FILES = [
  "/",
  "/app.css",
  "/icon.svg",
  "/icon-192.png",
  "/js/main.js",
  "/js/app.js",
  "/js/api.js",
  "/js/auth.js",
  "/js/ui.js",
  "/js/statement.js",
  "/js/schedule.js",
  "/js/plan.js",
  "/js/products.js",
  "/js/terms.js",
  "/js/business.js",
  "/js/brand.js",
  "/js/drafts.js",
  "/js/sessions.js",
  "/js/borrower.js",
  "/js/lang.js",
  "/js/kiribati.js",
  "/js/own.js",
  "/js/wording.js",
  "/js/owner.js",
  "/js/authenticator.js",
  "/js/qr.js",
  "/js/kit.js",
  "/js/books.js",
];
const CACHE = `shell-${VERSION}`;

self.addEventListener("install", (e) => {
  e.waitUntil(
    caches
      .open(CACHE)
      .then((c) =>
        c.addAll(FILES.map((f) => new Request(f, { cache: "reload" }))),
      ),
  );
});
self.addEventListener("activate", (e) => {
  e.waitUntil(
    caches
      .keys()
      .then((ks) =>
        Promise.all(ks.filter((k) => k !== CACHE).map((k) => caches.delete(k))),
      )
      .then(() => self.clients.claim()),
  );
});
self.addEventListener("message", (e) => {
  if (e.data === "activate") self.skipWaiting();
});
self.addEventListener("fetch", (e) => {
  const u = new URL(e.request.url);
  if (e.request.method !== "GET" || u.origin !== location.origin) return;
  const path =
    e.request.mode === "navigate" && !u.pathname.startsWith("/api/")
      ? "/"
      : u.pathname;
  if (!FILES.includes(path)) return; // everything else, including all of /api/, goes straight to the network
  e.respondWith(
    caches
      .open(CACHE)
      .then((c) => c.match(path))
      .then((hit) => hit ?? fetch(e.request)),
  );
});
