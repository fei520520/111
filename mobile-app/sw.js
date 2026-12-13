const CACHE_NAME = "warnfirst-app-v3";
const ASSETS = [
	"./",
	"./index.html",
	"./style.css",
	"./app.js",
	"./manifest.json",
	"./icon.svg",
	"./core/response-arbiter.js",
	"./core/hazard-watch.js",
	"./core/risk-forecast.js",
	"./core/view-guidance.js",
	"./core/local-safety-guard.js",
	"./core/compass-scan-tracker.js",
	"./core/travel-mode.js",
	"./core/dialogue-memory.js",
	"./core/fast-reflex.js",
	"./core/telemetry-stats.js",
];

self.addEventListener("install", (event) => {
	event.waitUntil(caches.open(CACHE_NAME).then((cache) => cache.addAll(ASSETS)));
	self.skipWaiting();
});

self.addEventListener("activate", (event) => {
	event.waitUntil(
		caches.keys().then((keys) =>
			Promise.all(keys.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k))),
		),
	);
	self.clients.claim();
});

self.addEventListener("fetch", (event) => {
	const url = new URL(event.request.url);
	if (url.origin !== location.origin) return;
	event.respondWith(
		caches.match(event.request).then((cached) => cached || fetch(event.request)),
	);
});
