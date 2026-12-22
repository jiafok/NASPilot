/**
 * Service-worker cache behaviour, exercised without a browser.
 *
 * `frontend/public/sw.js` is a classic worker script (no imports), so it can be
 * loaded into a `vm` context with a fake `caches`/`self`. That makes the parts
 * that caused un bounded growth testable in CI without adding a test runner or a
 * browser dependency.
 *
 * Run: node --test frontend/tests/sw-cache.test.mjs
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';
import vm from 'node:vm';

const here = dirname(fileURLToPath(import.meta.url));
const SW_PATH = resolve(here, '..', 'public', 'sw.js');
const SW_SOURCE = readFileSync(SW_PATH, 'utf8');
const ORIGIN = 'https://naspilot.test';

/* ── Fake Cache Storage ─────────────────────────────────────────────────── */

/** A tiny subset of `Cache`, enough for this worker's code paths. */
class FakeCache {
  constructor(name) {
    this.name = name;
    this.entries = new Map();
  }

  key(request) {
    return typeof request === 'string' ? new URL(request, ORIGIN).href : request.url;
  }

  async match(request) {
    const hit = this.entries.get(this.key(request));
    return hit ? hit.clone() : undefined;
  }

  async put(request, response) {
    this.entries.set(this.key(request), response.clone());
  }

  async delete(request) {
    return this.entries.delete(this.key(request));
  }

  async addAll(urls) {
    for (const url of urls) {
      this.entries.set(new URL(url, ORIGIN).href, new Response('asset', { status: 200 }));
    }
  }

  async keys() {
    return [...this.entries.keys()];
  }
}

class FakeCacheStorage {
  constructor() {
    this.caches = new Map();
  }

  async open(name) {
    if (!this.caches.has(name)) this.caches.set(name, new FakeCache(name));
    return this.caches.get(name);
  }

  async keys() {
    return [...this.caches.keys()];
  }

  async delete(name) {
    return this.caches.delete(name);
  }

  async has(name) {
    return this.caches.has(name);
  }
}

/* ── Fake worker global ─────────────────────────────────────────────────── */

function loadWorker({ build = 'testbuild', fetchImpl, storage: sharedStorage } = {}) {
  const listeners = { fetch: [], install: [], activate: [], message: [] };
  const storage = sharedStorage || new FakeCacheStorage();
  const waits = [];
  const posted = [];

  const self = {
    location: new URL(`${ORIGIN}/sw.js?v=${build}`),
    addEventListener: (type, handler) => listeners[type]?.push(handler),
    skipWaiting: () => undefined,
    clients: { claim: async () => undefined },
  };

  const context = {
    self,
    caches: storage,
    URL,
    Response,
    Request,
    Headers,
    console,
    setTimeout,
    clearTimeout,
    fetch: fetchImpl || (async () => new Response('{"ok":true}', { status: 200 })),
  };
  context.globalThis = context;

  vm.createContext(context);
  vm.runInContext(SW_SOURCE, context, { filename: 'sw.js' });

  /** Run the install handler so the shell cache exists. */
  async function install() {
    for (const handler of listeners.install) {
      handler({ waitUntil: (p) => waits.push(p) });
    }
    await Promise.all(waits.splice(0));
  }

  /** Run the activate handler (purges stale shells). */
  async function activate() {
    for (const handler of listeners.activate) {
      handler({ waitUntil: (p) => waits.push(p) });
    }
    await Promise.all(waits.splice(0));
  }

  /** Post a message to the worker (`auth-scope`). */
  async function postMessage(data) {
    for (const handler of listeners.message) {
      handler({ data, waitUntil: (p) => waits.push(p) });
    }
    await Promise.all(waits.splice(0).map((p) => p.catch(() => undefined)));
  }

  /**
   * Dispatch a fetch event. Returns `{ responded, response, error }`.
   * `responded === false` means the worker did not handle the request (the
   * browser's own networking applies).
   */
  async function dispatchFetch(url, { mode = 'cors', method = 'GET' } = {}) {
    let responder = null;
    const request = new Request(new URL(url, ORIGIN).href, { method, mode });
    for (const handler of listeners.fetch) {
      handler({ request, respondWith: (p) => { responder = p; } });
    }
    if (!responder) return { responded: false };
    try {
      return { responded: true, response: await responder };
    } catch (error) {
      return { responded: true, error };
    }
  }

  return { storage, install, activate, postMessage, dispatchFetch, listeners, posted };
}

/* ── Tests: what must NOT be cached ─────────────────────────────────────── */

test('search and filter queries are not cached (the unbounded-growth path)', async () => {
  const w = loadWorker();
  await w.install();
  await w.postMessage({ type: 'auth-scope', userId: '1' });

  // Every keystroke used to create a new permanent cache entry.
  for (const q of ['a', 'ab', 'abc', 'abcd']) {
    const result = await w.dispatchFetch(`/api/v1/english/courses?q=${q}&page=1&page_size=20`);
    assert.equal(result.responded, false, 'courses list must fall through to the network');
  }
  for (const url of ['/api/v1/english/filters', '/api/v1/english/stats?days=90', '/api/english/courses']) {
    const result = await w.dispatchFetch(url);
    assert.equal(result.responded, false, `${url} must not be intercepted`);
  }

  const dataCaches = (await w.storage.keys()).filter((k) => k.startsWith('naspilot-data-'));
  for (const name of dataCaches) {
    const cache = await w.storage.open(name);
    assert.deepEqual(await cache.keys(), [], 'no list/stat response may be persisted');
  }
});

test('media, blob-ish and tokenized URLs are never intercepted', async () => {
  const w = loadWorker();
  await w.install();
  await w.postMessage({ type: 'auth-scope', userId: '1' });

  for (const url of [
    '/api/media/12',
    '/api/stream/media/12',
    '/api/subtitle/12',
    '/api/v1/english/transcript/12?token=abc',
  ]) {
    const result = await w.dispatchFetch(url);
    assert.equal(result.responded, false, `${url} must reach the network`);
  }
});

/* ── Tests: offline data that must keep working ─────────────────────────── */

test('transcript and lesson detail are cached and served offline', async () => {
  const w = loadWorker();
  await w.install();
  await w.postMessage({ type: 'auth-scope', userId: '7' });

  // Online: cached.
  const online = await w.dispatchFetch('/api/v1/english/transcript/42');
  assert.equal(online.responded, true);
  assert.equal(online.response.status, 200);

  // Offline: same worker, network gone, cache answers.
  const offlineWorker = loadWorker({
    fetchImpl: async () => {
      throw new TypeError('network down');
    },
  });
  await offlineWorker.install();
  await offlineWorker.postMessage({ type: 'auth-scope', userId: '7' });
  // Carry the bucket over instead of re-downloading.
  const seeded = await w.storage.open('naspilot-data-u7');
  const target = await offlineWorker.storage.open('naspilot-data-u7');
  for (const [key, value] of seeded.entries) target.entries.set(key, value);

  const offline = await offlineWorker.dispatchFetch('/api/v1/english/transcript/42');
  assert.equal(offline.responded, true);
  assert.equal(offline.response.status, 200);
  assert.equal(await offline.response.text(), '{"ok":true}');
});

test('lesson detail is an offline endpoint too', async () => {
  const w = loadWorker();
  await w.install();
  await w.postMessage({ type: 'auth-scope', userId: '3' });
  const result = await w.dispatchFetch('/api/v1/english/lesson/9');
  assert.equal(result.responded, true);
  const cache = await w.storage.open('naspilot-data-u3');
  assert.ok((await cache.keys()).some((k) => k.endsWith('/api/v1/english/lesson/9')));
});

test('nothing is cached before the account is known', async () => {
  const w = loadWorker();
  await w.install();
  const result = await w.dispatchFetch('/api/v1/english/transcript/1');
  // The request still reaches the network; what matters is that no cache bucket
  // was invented for an unknown account.
  if (result.responded) assert.equal(result.response.status, 200);

  const buckets = (await w.storage.keys()).filter((k) => k.startsWith('naspilot-data-'));
  assert.deepEqual(buckets, [], 'unknown user: do not guess a cache bucket');
});

/* ── Tests: hard limits ─────────────────────────────────────────────────── */

test('data cache evicts the least recently used entry past the entry cap', async () => {
  const w = loadWorker();
  await w.install();
  await w.postMessage({ type: 'auth-scope', userId: '5' });

  // 200 entries are allowed; the 201st must push the oldest one out.
  for (let id = 1; id <= 220; id += 1) {
    await w.dispatchFetch(`/api/v1/english/transcript/${id}`);
  }

  const cache = await w.storage.open('naspilot-data-u5');
  const keys = await cache.keys();
  const dataKeys = keys.filter((k) => !k.includes('__naspilot_cache_index__'));
  assert.ok(dataKeys.length <= 200, `entry cap breached: ${dataKeys.length}`);
  // Oldest (transcript/1) evicted, newest retained.
  assert.ok(!dataKeys.some((k) => k.endsWith('/transcript/1')), 'oldest entry should be evicted');
  assert.ok(dataKeys.some((k) => k.endsWith('/transcript/220')), 'newest entry must be kept');
});

test('a single oversized JSON response is not cached', async () => {
  const big = 'x'.repeat(3 * 1024 * 1024);
  const w = loadWorker({
    fetchImpl: async () => new Response(JSON.stringify({ blob: big }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    }),
  });
  await w.install();
  await w.postMessage({ type: 'auth-scope', userId: '8' });

  const result = await w.dispatchFetch('/api/v1/english/transcript/999');
  assert.equal(result.responded, true, 'the response is still returned to the page');

  const cache = await w.storage.open('naspilot-data-u8');
  const keys = await cache.keys();
  assert.equal(keys.filter((k) => k.includes('/transcript/999')).length, 0);
});

/* ── Tests: lifecycle ───────────────────────────────────────────────────── */

test('new build purges old shells but leaves other apps alone', async () => {
  const w = loadWorker({ build: 'build2' });
  // Pre-seed: an older shell, the current shell, a legacy bucket, and a
  // completely unrelated app on the same origin.
  await w.storage.open('naspilot-shell-build1');
  await w.storage.open('naspilot-shell-build2');
  await w.storage.open('ef-shell-v3');
  await w.storage.open('ef-data-v3');
  await w.storage.open('someother-app-cache');

  await w.activate();

  const remaining = await w.storage.keys();
  assert.ok(remaining.includes('naspilot-shell-build2'), 'current shell must survive');
  assert.ok(!remaining.includes('naspilot-shell-build1'), 'old shell must be purged');
  assert.ok(!remaining.includes('ef-shell-v3'), 'legacy shell must be purged');
  assert.ok(!remaining.includes('ef-data-v3'), 'legacy data bucket must be purged');
  assert.ok(remaining.includes('someother-app-cache'), 'unrelated caches must be untouched');
});

test('logout drops every private bucket', async () => {
  const w = loadWorker();
  await w.install();
  await w.postMessage({ type: 'auth-scope', userId: '1' });
  await w.dispatchFetch('/api/v1/english/transcript/1');

  await w.postMessage({ type: 'auth-scope', userId: null });

  const remaining = await w.storage.keys();
  assert.deepEqual(remaining.filter((k) => k.startsWith('naspilot-data-')), []);
  assert.ok(remaining.some((k) => k.startsWith('naspilot-shell-')), 'shell is kept');
});

test('switching accounts purges the previous account bucket', async () => {
  const w = loadWorker();
  await w.install();
  await w.postMessage({ type: 'auth-scope', userId: '1' });
  await w.dispatchFetch('/api/v1/english/transcript/1');
  assert.ok((await w.storage.keys()).includes('naspilot-data-u1'));

  await w.postMessage({ type: 'auth-scope', userId: '2' });

  const remaining = await w.storage.keys();
  assert.ok(!remaining.includes('naspilot-data-u1'), 'previous account data must be gone');
});

test('two accounts never share a cache bucket', async () => {
  const w = loadWorker();
  await w.install();
  await w.postMessage({ type: 'auth-scope', userId: '11' });
  await w.dispatchFetch('/api/v1/english/transcript/1');
  await w.postMessage({ type: 'auth-scope', userId: '22' });
  await w.dispatchFetch('/api/v1/english/transcript/2');

  const cache = await w.storage.open('naspilot-data-u22');
  const keys = await cache.keys();
  assert.ok(keys.some((k) => k.endsWith('/transcript/2')));
  assert.ok(!keys.some((k) => k.endsWith('/transcript/1')), 'account 22 must not see account 11 data');
});

test('the account scope survives a worker restart (offline study keeps working)', async () => {
  const first = loadWorker();
  await first.install();
  await first.postMessage({ type: 'auth-scope', userId: '31' });
  await first.dispatchFetch('/api/v1/english/transcript/77');

  // A new worker over the *same* Cache Storage: the browser restarted it while
  // the page stayed signed in and never re-announced. Without a persisted scope
  // the transcript would be silently dropped from the cache forever.
  const restarted = loadWorker({ storage: first.storage });
  await restarted.install();
  await restarted.activate();

  const result = await restarted.dispatchFetch('/api/v1/english/transcript/78');
  assert.equal(result.responded, true);
  const cache = await restarted.storage.open('naspilot-data-u31');
  const keys = await cache.keys();
  assert.ok(keys.some((k) => k.endsWith('/transcript/78')), 'the restored scope must keep caching');
});

test('the persisted scope is dropped on logout', async () => {
  const w = loadWorker();
  await w.install();
  await w.postMessage({ type: 'auth-scope', userId: '41' });
  await w.dispatchFetch('/api/v1/english/transcript/1');
  await w.postMessage({ type: 'auth-scope', userId: null });

  const meta = await w.storage.open('naspilot-meta');
  assert.deepEqual(await meta.keys(), [], 'no account id may survive sign-out');

  // And a restarted worker must therefore resume with no account at all.
  const restarted = loadWorker({ storage: w.storage });
  await restarted.install();
  await restarted.activate();
  await restarted.dispatchFetch('/api/v1/english/transcript/2');

  const buckets = (await restarted.storage.keys()).filter((k) => k.startsWith('naspilot-data-'));
  assert.deepEqual(buckets, [], 'a signed-out worker must not cache');
});

test('a no-store API response is still cached for offline use (no policy conflict)', async () => {
  // The backend now answers every /api/* request with `Cache-Control: no-store`
  // so a shared proxy can never replay one user's data to another. The Cache
  // API is not the HTTP cache: `cache.put()` ignores `no-store` (only 206,
  // non-http(s) schemes and `Vary: *` are rejected), so offline study keeps
  // working while the intermediary cache stays out of it.
  const w = loadWorker({
    fetchImpl: async () =>
      new Response('{"segments":[]}', {
        status: 200,
        headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store, private' },
      }),
  });
  await w.install();
  await w.postMessage({ type: 'auth-scope', userId: '9' });

  const online = await w.dispatchFetch('/api/v1/english/transcript/55');
  assert.equal(online.response.headers.get('cache-control'), 'no-store, private', 'the page keeps the header');

  const cache = await w.storage.open('naspilot-data-u9');
  const keys = await cache.keys();
  assert.ok(keys.some((k) => k.endsWith('/transcript/55')), 'SW cache must still store it');
});
