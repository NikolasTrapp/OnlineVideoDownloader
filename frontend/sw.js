"use strict";

const CACHE_NAME = "ovd-shell-v7";
const SHELL_ASSETS = [
  "./",
  "./index.html",
  "./styles.css?v=7",
  "./sigv4.js?v=7",
  "./app.js?v=7",
  "./manifest.json?v=7",
  "./locales/en.json?v=7",
  "./locales/pt-BR.json?v=7",
  "./icons/icon.svg",
  "./icons/icon-192.png",
  "./icons/apple-touch-icon.png",
];

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches
      .open(CACHE_NAME)
      .then((cache) => cache.addAll(SHELL_ASSETS))
      .then(() => self.skipWaiting())
      .catch(() => self.skipWaiting())
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(keys.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k)))
      )
      .then(() => self.clients.claim())
  );
});

self.addEventListener("fetch", (event) => {
  const req = event.request;
  if (req.method !== "GET") return;

  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;

  const hasShareParams = url.searchParams.has("url") || url.searchParams.has("text");

  // Network-first so GitHub Pages updates always show up promptly.
  event.respondWith(
    fetch(req)
      .then((resp) => {
        if (!hasShareParams && resp && resp.status === 200 && resp.type === "basic") {
          const clone = resp.clone();
          caches.open(CACHE_NAME).then((cache) => cache.put(req, clone)).catch(() => {});
        }
        return resp;
      })
      .catch(() =>
        caches.match(req).then((cached) => {
          if (cached) return cached;
          if (req.mode === "navigate") return caches.match("./index.html");
          return undefined;
        })
      )
  );
});
