/* NEME POS - offline service worker (v1, 2026-12-04)

   Keeps a copy of the app on this device so NEME POS opens with no internet.
   - App files (index.html, Parts Finder, icons): try the internet first so updates
     arrive straight away; if it's down or too slow, use the saved copy.
   - Libraries and fonts (Firebase SDK, Google Fonts, CDNs): use the saved copy and
     refresh it in the background.
   - Cloud data, logins, AI scans and WhatsApp are never touched here - they always
     go straight to the internet (Firestore keeps its own offline copy of the data).
*/
'use strict';

const CORE = 'neme-core';   // files from this site
const LIB = 'neme-lib';     // libraries + fonts from other sites
const SCOPE = new URL(self.registration.scope);
const BASE = SCOPE.pathname; // e.g. /Neme/

// Saved when the app is first opened - all of these must download
const CORE_FILES = [
  'index.html', 'manifest.webmanifest',
  'icons/icon-192.png', 'icons/icon-512.png', 'icons/maskable-512.png', 'icons/apple-touch-icon.png'
];
// Also saved up front, but fine if they fail (they get saved the first time they're used)
const EXTRA_FILES = ['pads/index.html'];
const LIB_URLS = [
  'https://fonts.googleapis.com/css2?family=DM+Mono:wght@400;500&family=Rajdhani:wght@600;700&family=DM+Sans:wght@400;500;600&display=swap',
  'https://www.gstatic.com/firebasejs/10.14.1/firebase-app-compat.js',
  'https://www.gstatic.com/firebasejs/10.14.1/firebase-auth-compat.js',
  'https://www.gstatic.com/firebasejs/10.14.1/firebase-firestore-compat.js',
  'https://cdnjs.cloudflare.com/ajax/libs/html5-qrcode/2.3.8/html5-qrcode.min.js',
  'https://cdnjs.cloudflare.com/ajax/libs/exceljs/4.3.0/exceljs.min.js'
];
// Parts Finder catalogs - downloaded in the background the first time Parts Finder opens
const PADS_DATA = [
  'pads-data.js', 'shoes-data.js', 'clutch-data.js', 'reg-data.js', 'sol-data.js', 'rec-data.js',
  'uj-data.js', 'sd-data.js', 'wp-data.js', 'bear-data.js', 'hyd-data.js', 'kyb-data.js',
  'seiken-data.js', 'cv-data.js', 'glow-data.js', 'seal-data.js', 'steer-data.js'
];
const LIB_HOSTS = ['fonts.googleapis.com', 'fonts.gstatic.com', 'cdn.jsdelivr.net', 'cdnjs.cloudflare.com'];

// One saved copy per file: ignore ?v=... and treat a folder as its index.html
function keyFor(u) {
  const url = new URL(u, SCOPE);
  url.search = '';
  url.hash = '';
  if (url.pathname.endsWith('/')) url.pathname += 'index.html';
  return url.href;
}

function isLib(url) {
  if (url.hostname === 'www.gstatic.com') return url.pathname.startsWith('/firebasejs/');
  return LIB_HOSTS.includes(url.hostname);
}

self.addEventListener('install', (event) => {
  self.skipWaiting();
  event.waitUntil((async () => {
    const core = await caches.open(CORE);
    await Promise.all(CORE_FILES.map(async (f) => {
      const url = new URL(f, SCOPE).href;
      const res = await fetch(url, { cache: 'reload' });
      if (!res.ok) throw new Error('Could not save ' + f + ' (' + res.status + ')');
      await core.put(keyFor(url), res);
    }));
    await Promise.all(EXTRA_FILES.map(async (f) => {
      try {
        const url = new URL(f, SCOPE).href;
        const res = await fetch(url, { cache: 'reload' });
        if (res.ok) await core.put(keyFor(url), res);
      } catch (e) { /* saved later when used */ }
    }));
    const lib = await caches.open(LIB);
    await Promise.all(LIB_URLS.map(async (u) => {
      try {
        if (await lib.match(u, { ignoreVary: true })) return;
        let res;
        try { res = await fetch(u, { mode: 'cors', credentials: 'omit' }); } catch (e) { res = await fetch(u, { mode: 'no-cors' }); }
        if (res && (res.ok || res.type === 'opaque')) await lib.put(u, res);
      } catch (e) { /* saved later when used */ }
    }));
  })());
});

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    for (const k of await caches.keys()) if (k !== CORE && k !== LIB) await caches.delete(k);
    await self.clients.claim();
  })());
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  let url;
  try { url = new URL(req.url); } catch (e) { return; }

  if (url.origin === self.location.origin) {
    if (!url.pathname.startsWith(BASE) || url.pathname === BASE + 'sw.js') return;
    if (req.headers.has('range')) return;
    const key = keyFor(req.url);
    const work = networkFirst(req, key, req.mode === 'navigate' ? 3500 : 5000);
    event.respondWith(work.response);
    event.waitUntil(work.done);
    if (key === keyFor('pads/index.html')) event.waitUntil(precachePads());
    return;
  }
  if (isLib(url)) {
    const work = staleWhileRevalidate(req);
    event.respondWith(work.response);
    event.waitUntil(work.done);
  }
  // anything else (Firestore, logins, AI, WhatsApp, PartSouq...) goes straight to the internet
});

// Internet first (fresh copy, saved for next time); the saved copy if offline or too slow
function networkFirst(req, key, waitMs) {
  let saving = Promise.resolve();
  // Always ask the server whether there's a newer copy (a tiny "not modified" reply when
  // nothing changed), so app updates show up straight away instead of up to 10 min later.
  const fresh = req.mode === 'navigate'
    ? fetch(req.url, { cache: 'no-cache', credentials: 'same-origin', redirect: 'manual' })
    : fetch(req, { cache: 'no-cache' });
  const net = fresh.then((res) => {
    if (res && res.ok && res.type === 'basic') {
      const copy = res.clone();
      saving = caches.open(CORE).then((c) => c.put(key, copy)).catch(() => {});
    }
    return res;
  });
  const done = net.then(() => saving, () => {});
  const response = (async () => {
    const saved = await caches.open(CORE).then((c) => c.match(key, { ignoreVary: true }));
    if (!saved) return net.catch(() => Response.error()); // nothing saved yet: normal internet load
    let timer;
    const tooSlow = new Promise((resolve) => { timer = setTimeout(() => resolve(null), waitMs); });
    try {
      const res = await Promise.race([net, tooSlow]);
      if (res && res.ok) return res;
    } catch (e) { /* offline */ } finally { clearTimeout(timer); }
    return saved;
  })();
  return { response, done };
}

// Saved copy straight away; refresh it in the background
function staleWhileRevalidate(req) {
  let saving = Promise.resolve();
  const net = fetch(req).then((res) => {
    if (res && (res.ok || res.type === 'opaque')) {
      const copy = res.clone();
      saving = caches.open(LIB).then((c) => c.put(req, copy)).catch(() => {});
    }
    return res;
  });
  const done = net.then(() => saving, () => {});
  const response = caches.open(LIB)
    .then((c) => c.match(req, { ignoreVary: true }))
    .then((hit) => hit || net.catch(() => Response.error()));
  return { response, done };
}

// Save every Parts Finder catalog for offline use (one at a time, skips ones already saved)
let padsJob = null;
function precachePads() {
  if (padsJob) return padsJob;
  padsJob = (async () => {
    const c = await caches.open(CORE);
    for (const f of PADS_DATA) {
      const url = keyFor('pads/' + f);
      if (await c.match(url, { ignoreVary: true })) continue;
      let res;
      try { res = await fetch(url); } catch (e) { break; } // offline - try again next time
      if (res.ok) await c.put(url, res);
    }
  })().catch(() => {}).finally(() => { padsJob = null; });
  return padsJob;
}
