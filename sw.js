const ACTION_URL = "https://myuwytzbkckemcyfvhkx.supabase.co/functions/v1/inbox-action";
const CACHE_NAME = "tnc-shell-v2";
const APP_SCOPE = self.registration.scope;
const APP_SHELL_URL = new URL("./", APP_SCOPE).href;
const LOCAL_ASSETS = [
  "./",
  "./index.html",
  "./local-store.js",
  "./manifest.json",
  "./sw.js",
  "./icon-192.png",
  "./icon-512.png",
  "./badge.png"
];
const CDN_ASSETS = [
  "https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2.45.4/dist/umd/supabase.js",
  "https://cdn.jsdelivr.net/npm/react@18.2.0/umd/react.production.min.js",
  "https://cdn.jsdelivr.net/npm/react-dom@18.2.0/umd/react-dom.production.min.js"
];
const LOCAL_ASSET_PATHS = new Set(LOCAL_ASSETS.map((path) => new URL(path, APP_SCOPE).pathname));
const CDN_ASSET_URLS = new Set(CDN_ASSETS);

const abs = (p) => (p ? new URL(p, APP_SCOPE).href : undefined);

async function cacheableResponse(response) {
  return !!response && (response.ok || response.type === "opaque");
}

async function fetchAndCache(cache, request, required) {
  try {
    const response = await fetch(request);
    if (!(await cacheableResponse(response))) throw new Error("precache_http_error");
    await cache.put(request, response.clone());
    return true;
  } catch (error) {
    if (required) throw error;
    return false;
  }
}

self.addEventListener("install", (event) => {
  event.waitUntil((async () => {
    const cache = await caches.open(CACHE_NAME);
    const local = LOCAL_ASSETS.map((path) => new Request(new URL(path, APP_SCOPE).href, { cache: "reload" }));
    const cdn = CDN_ASSETS.map((url) => new Request(url, { mode: "cors", credentials: "omit", cache: "reload" }));
    // The shell and its executable dependencies must be present before activation,
    // otherwise an offline navigation can show HTML that cannot boot the app.
    for (const request of [...local, ...cdn]) await fetchAndCache(cache, request, true);
    await self.skipWaiting();
  })());
});

self.addEventListener("activate", (event) => {
  event.waitUntil((async () => {
    const names = await caches.keys();
    await Promise.all(names.filter((name) => name.startsWith("tnc-shell-") && name !== CACHE_NAME).map((name) => caches.delete(name)));
    await self.clients.claim();
  })());
});

self.addEventListener("fetch", (event) => {
  const request = event.request;
  if (request.method !== "GET") return;

  const url = new URL(request.url);
  const isNavigation = request.mode === "navigate" && url.origin === new URL(APP_SCOPE).origin;
  const isLocalAsset = url.origin === new URL(APP_SCOPE).origin && LOCAL_ASSET_PATHS.has(url.pathname);
  const isCdnAsset = CDN_ASSET_URLS.has(url.href);
  if (!isNavigation && !isLocalAsset && !isCdnAsset) return;

  event.respondWith((async () => {
    const cache = await caches.open(CACHE_NAME);
    try {
      const response = await fetch(request);
      if (await cacheableResponse(response)) {
        if (isNavigation) {
          // Store a canonical shell URL so both / and /index.html can fall back
          // without preserving query strings or fragment state.
          await cache.put(APP_SHELL_URL, response.clone());
        } else {
          await cache.put(request, response.clone());
        }
      }
      return response;
    } catch (error) {
      const cached = await cache.match(request, { ignoreSearch: true });
      if (cached) return cached;
      if (isNavigation) {
        const shell = await cache.match(APP_SHELL_URL);
        if (shell) return shell;
        return new Response("Tô no Corre está sem conexão. Conecte-se à internet e tente novamente.", {
          status: 503,
          headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" }
        });
      }
      throw error;
    }
  })());
});

self.addEventListener("push", (event) => {
  let d = {};
  try { d = event.data.json(); } catch (e) { d = { title: "Tô no Corre", body: event.data ? event.data.text() : "" }; }
  const opts = {
    body: d.body || "",
    icon: abs("icon-192.png"),
    badge: abs("badge.png"),
    image: abs(d.image),
    tag: d.tag || d.id || "tnc",
    renotify: true,
    timestamp: Date.now(),
    vibrate: [120, 60, 120],
    data: { id: d.id, token: d.token, url: d.url },
    actions: d.id ? [{ action: "accept", title: "Confirmar" }, { action: "dismiss", title: "Descartar" }] : [],
  };
  event.waitUntil(self.registration.showNotification(d.title || "Tô no Corre", opts));
});

self.addEventListener("notificationclick", (event) => {
  const n = event.notification;
  const a = event.action;
  n.close();
  if (a === "accept" || a === "dismiss") {
    event.waitUntil(fetch(ACTION_URL, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ id: n.data.id, token: n.data.token, action: a }) })
      .then((r) => r.json())
      .then((j) => self.registration.showNotification(j.ok ? (a === "accept" ? "Compromisso confirmado" : "Compromisso descartado") : "Esse item já foi resolvido", { icon: abs("icon-192.png"), badge: abs("badge.png"), tag: "tnc-done", silent: true }))
      .then(() => new Promise((r) => setTimeout(r, 2500)))
      .then(() => self.registration.getNotifications({ tag: "tnc-done" }).then((l) => l.forEach((x) => x.close())))
      .catch(() => self.registration.showNotification("Não consegui resolver agora. Abra o app.", { icon: abs("icon-192.png"), badge: abs("badge.png") })));
    return;
  }
  event.waitUntil(self.clients.matchAll({ type: "window", includeUncontrolled: true }).then((list) => {
    for (const c of list) { if ("focus" in c) return c.focus(); }
    return self.clients.openWindow((n.data && n.data.url) || "./");
  }));
});
