/* EnglishFlow PWA service worker.
 *
 * Deliberately conservative. Two different jobs, two different caches:
 *
 *  * SHELL (versioned per build) - the app bundle, so a cold start on a train
 *    does not need the network. A new build gets a new cache name, and
 *    `activate` deletes every older shell, which is what stops old
 *    `index-<hash>.js` files from accumulating forever.
 *
 *  * DATA (per signed-in user, hard-capped) - the handful of JSON endpoints
 *    that actually make offline studying work: one lesson's detail and its
 *    transcript. Lists and statistics are NOT cached: `/api/english/courses`
 *    is called with a different query string for almost every search
 *    keystroke, so caching it by URL produced one permanent entry per query
 *    and grew without any bound. Those are cheap to refetch and useless
 *    without a network that can stream the audio anyway.
 *
 * Media is never cached here. A lesson is 15-47 MB and one careless
 * `cache.put` on a range response fills the device.
 */

/** Build id supplied by `register('/sw.js?v=...')`; changes on every build. */
const BUILD = new URL(self.location.href).searchParams.get('v') || 'dev';

/** Shell = the app bundle. Versioned, so a deploy purges the previous one. */
const SHELL = `naspilot-shell-${BUILD}`;
const SHELL_ASSETS = ['/', '/m', '/manifest.webmanifest', '/pwa-icon.svg'];

/* -- Data cache limits ---------------------------------------------------
 *
 * A transcript for a 400-cue lesson is 40-120 KB, so 200 entries is roughly
 * 8-24 MB on the device. The byte cap is the hard guarantee; the entry cap
 * keeps the index small enough to rewrite cheaply. `MAX_ENTRY_BYTES` rejects a
 * single freak response (a lesson with thousands of cues) before it lands.
 */
const DATA_MAX_ENTRIES = 200;
const DATA_MAX_BYTES = 20 * 1024 * 1024;
const MAX_ENTRY_BYTES = 2 * 1024 * 1024;
const INDEX_KEY = '/__naspilot_cache_index__';

/**
 * Endpoints whose JSON is worth keeping while offline.
 *
 * Deliberately narrow: `transcript/{id}` and `lesson/{id}` only. Both have a
 * stable, id-addressed URL, so a key is a real resource rather than one sample
 * of a search query.
 */
const OFFLINE_API = [
  /\/api\/(?:v1\/)?english\/transcript\/\d+$/,
  /\/api\/(?:v1\/)?english\/lesson\/\d+$/,
];

const isMedia = (url) => /\/api\/(v1\/)?(media|subtitle|stream)\//.test(url.pathname);

/** Which account the data cache currently belongs to. `null` = nobody. */
let scopeUserId = null;
/** Persists `scopeUserId` across worker restarts (see `restoreScope`). */
const SCOPE_CACHE = 'naspilot-meta';
const SCOPE_KEY = '/__naspilot_scope__';

/**
 * A worker is shut down whenever the browser feels like it, and this value
 * lives in memory.
 *
 * Without persisting it, the first restart after a login silently disabled
 * offline caching: the user was signed in, the page never re-announced, and
 * `fetch` fell through to the network forever. Storing a bare user id (never
 * any user data) in a one-entry cache keeps offline study working across
 * restarts, and `purgeDataCaches` still removes the payloads on sign-out.
 */
async function restoreScope() {
  try {
    const cache = await caches.open(SCOPE_CACHE);
    const hit = await cache.match(SCOPE_KEY);
    if (!hit) return;
    const value = (await hit.text()).trim();
    scopeUserId = value ? value : null;
  } catch {
    /* cache unavailable: caching simply stays off until the page announces */
  }
}

async function persistScope(userId) {
  try {
    const cache = await caches.open(SCOPE_CACHE);
    if (userId === null) {
      await cache.delete(SCOPE_KEY);
      return;
    }
    await cache.put(SCOPE_KEY, new Response(String(userId)));
  } catch {
    /* not fatal: the in-memory value still governs this worker lifetime */
  }
}

const scopeReady = restoreScope();

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(SHELL).then((cache) => cache.addAll(SHELL_ASSETS).catch(() => undefined)),
  );
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    Promise.all([
      scopeReady,
      caches
        .keys()
        .then((keys) => {
          const stale = new Set();
          for (const key of keys) {
            // Older builds of this app: a rebuildable bundle plus its index.
            if (key.startsWith('naspilot-shell-') && key !== SHELL) stale.add(key);
            // Pre-fix buckets. Everything in them is rebuildable, and the old
            // `ef-data-*` is exactly the unbounded cache being retired.
            if (key.startsWith('ef-shell-') || key.startsWith('ef-data-')) stale.add(key);
          }
          return Promise.all([...stale].map((key) => caches.delete(key)));
        }),
    ]).then(() => self.clients.claim()),
  );
});

/**
 * The page reports who is signed in.
 *
 * The data cache name embeds the user id, so a second account on the same
 * device can never be served the first account's transcripts. On sign-out every
 * data bucket is dropped.
 */
self.addEventListener('message', (event) => {
  const data = event.data;
  if (!data || data.type !== 'auth-scope') return;
  const next = data.userId == null ? null : String(data.userId);
  const previous = scopeUserId;
  scopeUserId = next;
  const work = (async () => {
    await persistScope(next);
    if (next === null) {
      await purgeDataCaches();
    } else if (previous !== null && previous !== next) {
      // Account switch without an explicit logout: never leave the old one behind.
      await purgeDataCaches(previous);
    }
  })();
  event.waitUntil(work);
});

function dataCacheName(userId) {
  return `naspilot-data-u${userId}`;
}

async function purgeDataCaches(onlyUserId) {
  const keys = await caches.keys();
  const targets = keys.filter((key) => {
    if (!key.startsWith('naspilot-data-') && !key.startsWith('ef-data')) return false;
    if (onlyUserId === undefined) return true;
    return key === dataCacheName(onlyUserId);
  });
  await Promise.all(targets.map((key) => caches.delete(key)));
}

self.addEventListener('fetch', (event) => {
  const { request } = event;
  if (request.method !== 'GET') return;

  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;
  // Audio/video must reach the network; a cached 206 would break seeking.
  if (isMedia(url)) return;
  // Never cache anything that carries a credential in the query string.
  if (url.searchParams.has('token')) return;

  if (url.pathname.startsWith('/api/')) {
    if (!OFFLINE_API.some((re) => re.test(url.pathname))) return;
    // The scope may still be being restored from storage after a restart.
    event.respondWith(
      scopeReady.then(() => {
        // Without a known account there is no cache to write to; the response
        // is still returned, it just is not persisted. Safer than guessing.
        if (scopeUserId === null) return fetch(request);
        return networkFirstJson(request, scopeUserId);
      }),
    );
    return;
  }

  if (request.mode === 'navigate') {
    event.respondWith(navigationFallback(request));
    return;
  }

  event.respondWith(staleWhileRevalidate(request));
});

/** Byte size of a response, from its headers when possible. */
async function responseSize(response) {
  const declared = Number(response.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > 0) return declared;
  try {
    return (await response.clone().blob()).size;
  } catch {
    return 0;
  }
}

async function readIndex(cache) {
  try {
    const hit = await cache.match(INDEX_KEY);
    if (!hit) return { entries: [] };
    const parsed = await hit.json();
    return Array.isArray(parsed && parsed.entries) ? parsed : { entries: [] };
  } catch {
    return { entries: [] };
  }
}

async function writeIndex(cache, index) {
  await cache.put(
    INDEX_KEY,
    new Response(JSON.stringify(index), {
      headers: { 'Content-Type': 'application/json' },
    }),
  );
}

/**
 * Store one JSON response, evicting least-recently-used entries first.
 *
 * The index lives inside the cache itself, so eviction survives a worker
 * restart without needing IndexedDB.
 */
async function putWithLimit(cache, request, response) {
  const size = await responseSize(response);
  if (size <= 0 || size > MAX_ENTRY_BYTES) return;

  const index = await readIndex(cache);
  const entries = index.entries.filter((entry) => entry.url !== request.url);

  while (
    entries.length > 0 &&
    (entries.length >= DATA_MAX_ENTRIES ||
      entries.reduce((total, entry) => total + entry.size, 0) + size > DATA_MAX_BYTES)
  ) {
    const oldest = entries.reduce((a, b) => (a.usedAt <= b.usedAt ? a : b));
    await cache.delete(oldest.url).catch(() => undefined);
    entries.splice(entries.indexOf(oldest), 1);
  }

  if (entries.length >= DATA_MAX_ENTRIES) return;
  const total = entries.reduce((sum, entry) => sum + entry.size, 0);
  if (total + size > DATA_MAX_BYTES) return;

  await cache.put(request, response.clone());
  entries.push({ url: request.url, size, usedAt: Date.now() });
  await writeIndex(cache, { entries });
}

async function touchEntry(cache, request) {
  const index = await readIndex(cache);
  const entry = index.entries.find((item) => item.url === request.url);
  if (!entry) return;
  entry.usedAt = Date.now();
  await writeIndex(cache, { entries: index.entries });
}

async function networkFirstJson(request, userId) {
  const cache = await caches.open(dataCacheName(userId));
  try {
    const response = await fetch(request);
    if (response.ok) {
      await putWithLimit(cache, request, response).catch(() => undefined);
    }
    return response;
  } catch (err) {
    const cached = await cache.match(request);
    if (cached) {
      await touchEntry(cache, request).catch(() => undefined);
      return cached;
    }
    throw err;
  }
}

async function staleWhileRevalidate(request) {
  const cache = await caches.open(SHELL);
  const cached = await cache.match(request);
  const network = fetch(request, { cache: 'no-cache' })
    .then((response) => {
      // Only successful same-origin assets belong in the shell.
      if (response.ok) cache.put(request, response.clone()).catch(() => undefined);
      return response;
    })
    .catch(() => cached);
  return cached || network;
}

async function navigationFallback(request) {
  try {
    return await fetch(request);
  } catch (err) {
    const cache = await caches.open(SHELL);
    const cached = (await cache.match('/m')) || (await cache.match('/'));
    if (cached) return cached;
    throw err;
  }
}
