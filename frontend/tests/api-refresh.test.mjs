/**
 * Runtime behaviour of the auth layer: refresh, timeouts, error classification.
 *
 * These are the scenarios from the review report that caused the iPhone/Edge
 * "randomly logged out" reports. They are exercised against a real local HTTP
 * server with a fake browser global, because the interesting parts are timing
 * and state (timeout, single-flight, cross-tab lock, session preservation), not
 * types.
 *
 * Run: node --test frontend/tests/api-refresh.test.mjs
 */

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';
import { copyFileSync } from 'node:fs';
import { buildModules, OUT_DIR } from './_build-auth-modules.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const require = createRequire(resolve(here, '..', 'package.json'));

/** Everything the two modules touch from the browser. */
function installBrowserGlobals({ locks } = {}) {
  const store = new Map();
  const localStorage = {
    getItem: (key) => (store.has(key) ? store.get(key) : null),
    setItem: (key, value) => void store.set(key, String(value)),
    removeItem: (key) => void store.delete(key),
    clear: () => store.clear(),
  };
  const location = {
    pathname: '/m',
    href: 'https://naspilot.test/m',
    origin: 'https://naspilot.test',
  };

  const windowObject = {
    setTimeout: (fn, ms) => setTimeout(fn, ms),
    clearTimeout: (id) => clearTimeout(id),
    location,
  };

  Object.defineProperty(globalThis, 'window', { value: windowObject, configurable: true, writable: true });
  Object.defineProperty(globalThis, 'localStorage', { value: localStorage, configurable: true, writable: true });
  Object.defineProperty(globalThis, 'navigator', {
    value: locks ? { locks } : {},
    configurable: true,
    writable: true,
  });

  return { store, location, windowObject };
}

/** A real mutex with the subset of the Web Locks API this code uses. */
function createFakeLockManager() {
  const queues = new Map();
  return {
    calls: 0,
    async request(name, callback) {
      this.calls += 1;
      const previous = queues.get(name) || Promise.resolve();
      let release;
      const current = new Promise((r) => { release = r; });
      queues.set(name, previous.then(() => current));
      await previous;
      try {
        return await callback();
      } finally {
        release();
      }
    },
  };
}

/**
 * Load a fresh copy of the compiled modules.
 *
 * Two copies model two browser tabs: separate module scope (so the in-flight
 * dedupe is not shared) over the same `localStorage` and the same lock manager.
 */
function loadTab(port, suffix = '') {
  if (suffix) {
    copyFileSync(resolve(OUT_DIR, 'api.js'), resolve(OUT_DIR, `api-${suffix}.js`));
  }
  const apiPath = suffix ? resolve(OUT_DIR, `api-${suffix}.js`) : resolve(OUT_DIR, 'api.js');
  const authPath = resolve(OUT_DIR, 'auth.js');
  for (const path of [apiPath, authPath]) {
    if (require.cache[require.resolve(path)]) delete require.cache[require.resolve(path)];
  }
  const api = require(apiPath);
  const auth = require(authPath);
  const instance = api.default ?? api;
  instance.defaults.baseURL = `http://127.0.0.1:${port}/api/v1`;
  return { api: instance, auth };
}

/* ── Test server ────────────────────────────────────────────────────────── */

const serverState = {
  refreshCalls: 0,
  refreshMode: 'ok',   // ok | invalid | timeout | gateway
  meMode: 'ok',
  hits: [],
};

let server;
let port;

before(async () => {
  buildModules();
  server = createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    serverState.hits.push(`${req.method} ${url.pathname}`);
    const send = (status, body) => {
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(body));
    };

    if (url.pathname === '/api/v1/auth/refresh') {
      serverState.refreshCalls += 1;
      if (serverState.refreshMode === 'timeout') return; // never answer
      if (serverState.refreshMode === 'gateway') return send(502, { detail: 'bad gateway' });
      if (serverState.refreshMode === 'invalid') return send(401, { detail: 'refresh token 无效或已过期' });
      return send(200, {
        access_token: `access-${serverState.refreshCalls}`,
        refresh_token: `refresh-${serverState.refreshCalls}`,
        expires_in: 86400,
        user: { id: 1, username: 'learner', is_admin: false },
      });
    }

    if (url.pathname === '/api/v1/auth/login') {
      return send(401, { detail: 'Invalid username or password' });
    }
    if (url.pathname === '/api/v1/auth/sms-code') {
      return send(429, { detail: '发送过于频繁，请稍后再试' });
    }
    if (url.pathname === '/api/v1/auth/me') {
      if (serverState.meMode === 'error') return send(500, { detail: 'boom' });
      return send(200, { id: 1, username: 'learner', is_admin: false });
    }
    if (url.pathname.startsWith('/api/v1/english/')) {
      // Model the real behaviour: a fresh access token works, anything else 401s.
      const authorization = String(req.headers.authorization || '');
      if (authorization.startsWith('Bearer access-')) return send(200, { ok: true });
      return send(401, { detail: 'Invalid token' });
    }
    // Anything else: 401 to model an expired access token.
    return send(401, { detail: 'Invalid token' });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  port = server.address().port;
});

after(() => {
  server?.close();
});

function resetState() {
  serverState.refreshCalls = 0;
  serverState.refreshMode = 'ok';
  serverState.meMode = 'ok';
  serverState.hits = [];
}

/* ── T03: expired access token → refresh → retry succeeds ───────────────── */

test('T03: a 401 refreshes the token and replays the original request', async () => {
  resetState();
  const { store } = installBrowserGlobals();
  store.set('token', 'expired');
  store.set('refresh_token', 'refresh-old');
  const { api } = loadTab(port);

  const res = await api.get('/english/home', { headers: { 'X-Test': '1' } });
  assert.equal(res.status, 200);
  assert.equal(serverState.refreshCalls, 1);
  assert.equal(store.get('token'), 'access-1');
  assert.equal(store.get('refresh_token'), 'refresh-1');
});

/* ── T04: two tabs refresh concurrently ─────────────────────────────────── */

test('T04: two tabs do not present the same rotating token twice', async () => {
  resetState();
  const locks = createFakeLockManager();
  const { store } = installBrowserGlobals({ locks });
  store.set('token', 'expired');
  store.set('refresh_token', 'refresh-old');

  const tabA = loadTab(port, 'a').api;
  const tabB = loadTab(port, 'b').api;

  const [a, b] = await Promise.all([
    tabA.get('/english/home').catch((e) => e),
    tabB.get('/english/home').catch((e) => e),
  ]);

  assert.ok(!(a instanceof Error), `tab A failed: ${a?.message}`);
  assert.ok(!(b instanceof Error), `tab B failed: ${b?.message}`);
  assert.equal(serverState.refreshCalls, 1, 'exactly one network refresh for both tabs');
  assert.equal(locks.calls > 0, true, 'the cross-tab lock was used');
});

/* ── T05/T06: refresh times out or the gateway fails ────────────────────── */

for (const mode of ['timeout', 'gateway']) {
  test(`T05/T06: a ${mode} refresh keeps the session recoverable`, async () => {
    resetState();
    serverState.refreshMode = mode;
    const { store, location } = installBrowserGlobals();
    store.set('token', 'expired');
    store.set('refresh_token', 'refresh-old');
    const { api } = loadTab(port, mode);

    const started = Date.now();
    const error = await api.get('/english/home').catch((e) => e);
    const elapsed = Date.now() - started;

    assert.ok(error instanceof Error, 'the page still sees a failure it can retry');
    if (mode === 'timeout') {
      assert.ok(elapsed < 12000, `refresh must time out, took ${elapsed}ms`);
    }
    assert.equal(store.get('token'), 'expired', 'token must not be dropped');
    assert.equal(store.get('refresh_token'), 'refresh-old', 'refresh token must survive');
    assert.notEqual(location.href, '/login', 'must not redirect on a network failure');
  });
}

/* ── T09: refresh explicitly rejected ───────────────────────────────────── */

test('T09: an explicit refresh rejection clears the session and redirects', async () => {
  resetState();
  serverState.refreshMode = 'invalid';
  const { store, location } = installBrowserGlobals();
  store.set('token', 'expired');
  store.set('refresh_token', 'refresh-old');
  const { api } = loadTab(port, 'invalid');

  await api.get('/english/home').catch(() => undefined);

  assert.equal(store.has('token'), false);
  assert.equal(store.has('refresh_token'), false);
  assert.equal(location.href, '/login');
});

/* ── T02: wrong password must not look like an expired session ──────────── */

test('T02: a login 401 surfaces the server message and touches nothing', async () => {
  resetState();
  const { store, location } = installBrowserGlobals();
  const { api } = loadTab(port, 'login');

  const error = await api.post('/auth/login', { username: 'u', password: 'bad' }).catch((e) => e);

  assert.equal(error.response.status, 401);
  assert.equal(error.response.data.detail, 'Invalid username or password');
  assert.equal(serverState.refreshCalls, 0, 'login must never trigger a refresh');
  // A rejection must not be turned into a redirect; the form shows the message.
  assert.equal(location.href, 'https://naspilot.test/m', 'login must not redirect');
  assert.equal(store.has('refresh_token'), false);
});

test('T02b: sms-code is never retried (would send a second SMS)', async () => {
  resetState();
  installBrowserGlobals();
  const { api } = loadTab(port, 'sms');

  const error = await api.post('/auth/sms-code', { phone: '13900000001' }).catch((e) => e);
  assert.equal(error.response.status, 429);
  const calls = serverState.hits.filter((h) => h.endsWith('/auth/sms-code'));
  assert.equal(calls.length, 1);
});

/* ── T07/T08: /auth/me failures keep the session ────────────────────────── */

test('T07: a 500 from /auth/me does not end the session', async () => {
  resetState();
  serverState.meMode = 'error';
  const { store } = installBrowserGlobals();
  store.set('token', 'valid');
  store.set('refresh_token', 'refresh-valid');
  const { api } = loadTab(port, 'me500');

  const error = await api.get('/auth/me').catch((e) => e);
  assert.equal(error.response.status, 500);
  assert.equal(store.get('token'), 'valid');
  assert.equal(store.get('refresh_token'), 'refresh-valid');
});

/* ── T11: recovery after the network returns ────────────────────────────── */

test('T11: refresh backoff expires and the session recovers', async () => {
  resetState();
  serverState.refreshMode = 'gateway';
  const { store } = installBrowserGlobals();
  store.set('token', 'expired');
  store.set('refresh_token', 'refresh-old');
  const { api } = loadTab(port, 'recover');

  await api.get('/english/home').catch(() => undefined);
  const callsAfterFailure = serverState.refreshCalls;
  assert.ok(callsAfterFailure >= 1);
  assert.equal(store.get('refresh_token'), 'refresh-old', 'still recoverable');

  // Network is back; the backoff must not lock the user out permanently.
  serverState.refreshMode = 'ok';
  await new Promise((r) => setTimeout(r, 2100));
  const res = await api.get('/english/home').catch((e) => e);

  assert.ok(!(res instanceof Error), `recovery failed: ${res?.message}`);
  assert.match(store.get('token') ?? '', /^access-\d+$/, 'a fresh access token must be stored');
});

/* ── T10: logout behaves ────────────────────────────────────────────────── */

test('T10: logout clears the session and does not loop redirects', async () => {
  resetState();
  const { store, location } = installBrowserGlobals();
  store.set('token', 'valid');
  store.set('refresh_token', 'refresh-valid');
  const { auth } = loadTab(port, 'logout');

  auth.logout();
  assert.equal(store.size, 0, 'token, refresh token and user must be gone');
  assert.equal(location.href, '/login');

  // A second logout (e.g. two components unmounting) must be a no-op.
  const before = location.href;
  auth.logout();
  assert.equal(location.href, before);
});
