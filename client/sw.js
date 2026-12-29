/* Hombre Lobo Online - service worker (Paquete 5)
   Estrategia segura:
   - Solo cachea el shell estatico versionado (HTML/CSS/JS/iconos/manifest/offline).
   - NUNCA cachea Socket.IO (/socket.io/), peticiones no-GET ni respuestas de red dinamicas.
   - Navegaciones: red primero (siempre la version nueva si hay conexion);
     si no hay red, offline.html.
   - Estaticos: cache primero con revalidacion en segundo plano.
   - Al activar una version nueva: skipWaiting + clients.claim y borrado de
     caches viejas, para no quedarse en una version antigua. */
const CACHE = "hombre-lobo-shell-v5";
const SHELL = [
  "/",
  "/index.html",
  "/offline.html",
  "/manifest.webmanifest",
  "/css/style.css",
  "/js/main.js",
  "/js/qrcode.js",
  "/js/roleAssets.js",
  "/icons/icon-192.png",
  "/icons/icon-512.png",
  "/icons/icon-maskable-512.png",
  "/icons/apple-touch-icon.png",
];

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches.open(CACHE)
      .then((cache) => cache.addAll(SHELL))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener("fetch", (event) => {
  const req = event.request;
  if (req.method !== "GET") return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  // Socket.IO y cualquier ruta dinamica: siempre a la red, jamas a cache.
  if (url.pathname.startsWith("/socket.io/")) return;

  if (req.mode === "navigate") {
    event.respondWith(
      fetch(req).catch(() => caches.match("/offline.html"))
    );
    return;
  }

  const isShell = SHELL.includes(url.pathname);
  if (!isShell) return; // imagenes de roles y demas: red normal del navegador

  event.respondWith(
    caches.match(req).then((cached) => {
      const network = fetch(req).then((res) => {
        if (res && res.ok) {
          const copy = res.clone();
          caches.open(CACHE).then((cache) => cache.put(req, copy));
        }
        return res;
      }).catch(() => cached);
      return cached || network;
    })
  );
});
