const CACHE_NAME = "warnfirst-app-v4";

self.addEventListener("install", () => {
	self.skipWaiting();
});

self.addEventListener("activate", (event) => {
	event.waitUntil(
		caches.keys().then((keys) => Promise.all(keys.map((k) => caches.delete(k)))),
	);
	self.clients.claim();
});

// Network-first so updates are never stuck behind stale HTML/JS cache
self.addEventListener("fetch", (event) => {
	const url = new URL(event.request.url);
	if (url.origin !== location.origin) return;
	event.respondWith(
		fetch(event.request).catch(() => caches.match(event.request)),
	);
});
