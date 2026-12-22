import axios, { AxiosError, type InternalAxiosRequestConfig } from 'axios';
import {
  clearSession,
  getRefreshToken,
  getToken,
  redirectToLogin,
  setRefreshToken,
  setToken,
} from './auth';
import { getApiBaseUrl } from './serverAddress';

const api = axios.create({
  baseURL: getApiBaseUrl(),
  timeout: 15000,
  headers: { 'Content-Type': 'application/json' },
});

// 请求拦截器：自动加 JWT
api.interceptors.request.use((config) => {
  const token = getToken();
  if (token) {
    config.headers.Authorization = `Bearer ${token}`;
  }
  return config;
});

/** A refresh attempt never runs longer than this. */
const REFRESH_TIMEOUT_MS = 10000;
/** Cross-tab lease lifetime; must exceed the network timeout above. */
const REFRESH_LEASE_TTL_MS = REFRESH_TIMEOUT_MS + 4000;
const REFRESH_LOCK_NAME = 'naspilot:token-refresh';
const REFRESH_LEASE_KEY = 'naspilot_refresh_lease';
const GATEWAY_STATUSES = new Set([502, 503, 504, 520, 521, 522, 523, 524]);
const wait = (milliseconds: number) => new Promise((resolve) => window.setTimeout(resolve, milliseconds));

 /**
 * Endpoints that own their own error handling.
 *
 * A 401 from `/auth/login` means "wrong password" and must reach the form so it
 * can show the server's message; running it through the refresh path used to
 * replace that message with a page reload. The refresh endpoint itself is
 * excluded because retrying it through this interceptor would recurse.
 */
const AUTH_ENDPOINTS = ['/auth/login', '/auth/register', '/auth/sms-code', '/auth/refresh', '/auth/logout'];

function isAuthEndpoint(url: string | undefined): boolean {
  if (!url) return false;
  return AUTH_ENDPOINTS.some((endpoint) => url.includes(endpoint));
}

/**
 * Why a refresh failed, because the three outcomes need different handling:
 *
 * * `ok`        — a fresh access token is in storage;
 * * `transient` — the server could not be reached (timeout, dropped tunnel,
 *                 502/522). The session is still valid: keep it and let the
 *                 caller retry later;
 * * `invalid`   — the server explicitly rejected the refresh token (expired,
 *                 revoked, reused past the grace window). Only now may the
 *                 client drop the session.
 */
export type RefreshResult =
  | { status: 'ok'; token: string }
  | { status: 'transient'; error: unknown }
  | { status: 'invalid'; error: unknown }
  | { status: 'none' };

/** Single in-flight refresh per JS context (dedupe), on top of the cross-tab lock. */
let refreshing: Promise<RefreshResult> | null = null;

/**
 * Backoff for refresh attempts that failed *transiently*.
 *
 * A dead tunnel makes every request answer 401 once the access token expires,
 * and each page retry would otherwise start another refresh. Blocking refreshes
 * for a short, growing window keeps a background retry loop from turning into a
 * request storm while still recovering quickly once the network returns.
 */
let transientFailures = 0;
let refreshBlockedUntil = 0;

function noteTransientRefreshFailure(): void {
  transientFailures += 1;
  const cooldown = Math.min(2000 * 2 ** (transientFailures - 1), 30000);
  refreshBlockedUntil = Date.now() + cooldown;
}

function noteRefreshSuccess(): void {
  transientFailures = 0;
  refreshBlockedUntil = 0;
}

/**
 * Run `work` while holding an origin-wide refresh lock.
 *
 * Two tabs refreshing at once used to present the same rotating token twice:
 * one succeeded, the other tripped reuse detection and — before the server-side
 * grace window — signed the whole account out. `navigator.locks` gives a real
 * mutex across tabs sharing the origin. Browsers without it get a
 * `localStorage` lease, which is weaker (a crash can leave the lease behind) but
 * still prevents the common case; the lease expires on its own and the
 * server-side grace window covers whatever slips through.
 */
async function withRefreshLock<T>(work: () => Promise<T>): Promise<T> {
  const locks = (navigator as Navigator & { locks?: LockManager }).locks;
  if (locks?.request) {
    return locks.request(REFRESH_LOCK_NAME, work) as Promise<T>;
  }

  const owner = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
  const deadline = Date.now() + REFRESH_LEASE_TTL_MS;
  for (;;) {
    let lease: { owner: string; expires: number } | null;
    try {
      const raw = localStorage.getItem(REFRESH_LEASE_KEY);
      lease = raw ? (JSON.parse(raw) as { owner: string; expires: number }) : null;
    } catch {
      lease = null;
    }
    const free = !lease || !lease.owner || lease.expires < Date.now();
    if (free) {
      try {
        localStorage.setItem(
          REFRESH_LEASE_KEY,
          JSON.stringify({ owner, expires: Date.now() + REFRESH_LEASE_TTL_MS }),
        );
      } catch {
        return work(); // storage unavailable (private mode): best effort
      }
      try {
        return await work();
      } finally {
        try {
          const raw = localStorage.getItem(REFRESH_LEASE_KEY);
          const held = raw ? (JSON.parse(raw) as { owner?: string }) : null;
          if (!held || held.owner === owner) localStorage.removeItem(REFRESH_LEASE_KEY);
        } catch {
          /* ignore */
        }
      }
    }
    if (Date.now() > deadline) {
      // The other tab is stuck; do not spin forever, and do not fail the user.
      return work();
    }
    await wait(150);
  }
}

/** One network round-trip. Classifies the failure; never touches the session. */
async function requestRefresh(refreshToken: string): Promise<RefreshResult> {
  try {
    // Bare axios: going through `api` would recurse into this interceptor.
    const res = await axios.post(
      `${api.defaults.baseURL}/auth/refresh`,
      { refresh_token: refreshToken },
      { timeout: REFRESH_TIMEOUT_MS },
    );
    const nextAccess = res.data?.access_token as string | undefined;
    if (!nextAccess) return { status: 'transient', error: new Error('refresh response missing access_token') };
    setToken(nextAccess);
    setRefreshToken(res.data?.refresh_token);
    return { status: 'ok', token: nextAccess };
  } catch (error) {
    const status = (error as AxiosError)?.response?.status;
    // Only an explicit 4xx from the refresh endpoint means the credential is
    // dead. A captured portal / proxy 401 cannot reach this branch because the
    // request never leaves the origin we are talking to.
    if (status === 400 || status === 401 || status === 403) {
      return { status: 'invalid', error };
    }
    return { status: 'transient', error };
  }
}

/**
 * Renew the access token, cooperating with other tabs.
 *
 * `staleToken` is the refresh token this context believed was current. Once the
 * lock is held the value is re-read: if another tab already rotated it, that
 * tab's result is reused instead of presenting a token that is now several
 * generations old.
 */
async function refreshAccessToken(staleToken?: string | null): Promise<RefreshResult> {
  if (Date.now() < refreshBlockedUntil) {
    return { status: 'transient', error: new Error('refresh backoff active') };
  }
  const result = await withRefreshLock(async () => {
    const current = getRefreshToken();
    if (!current) return { status: 'none' as const };
    if (staleToken && current !== staleToken) {
      const existing = getToken();
      if (existing) return { status: 'ok' as const, token: existing };
    }
    return requestRefresh(current);
  });
  if (result.status === 'ok') noteRefreshSuccess();
  else if (result.status === 'transient') noteTransientRefreshFailure();
  return result;
}

/** Dedupe concurrent 401s inside this context onto one refresh + lock cycle. */
function refreshOnce(staleToken: string | null): Promise<RefreshResult> {
  if (!refreshing) {
    refreshing = refreshAccessToken(staleToken).finally(() => {
      refreshing = null;
    }) as Promise<RefreshResult>;
  }
  return refreshing;
}

// 响应拦截器：401 → 先尝试静默续期，失败才跳登录
api.interceptors.response.use(
  (res) => res,
  async (err: AxiosError) => {
    if (err.response?.status === 402 && window.location.pathname !== '/membership') {
      window.location.href = '/membership';
      return Promise.reject(err);
    }
    const original = err?.config as
      | (InternalAxiosRequestConfig & {
          __retriedWithoutV1?: boolean;
          __retriedAuth?: boolean;
          __transientRetryCount?: number;
        })
      | undefined;

    // Login / registration / refresh own their errors: show the server's
    // message, never clear the session, never trigger a refresh. (A gateway
    // retry is still allowed for login below, but never for /auth/sms-code:
    // replaying that would send a second SMS.)
    if (isAuthEndpoint(original?.url) && !original?.url?.endsWith('/auth/login')) {
      return Promise.reject(err);
    }

    const requestMethod = original?.method?.toUpperCase() || 'GET';
    const isRetryableRequest =
      ['GET', 'HEAD'].includes(requestMethod) || Boolean(original?.url?.endsWith('/auth/login'));
    const retryCount = original?.__transientRetryCount ?? 0;
    const transientFailure = isRetryableRequest && retryCount < 2 && (
      !err.response || GATEWAY_STATUSES.has(err.response.status)
    );
    if (original && transientFailure) {
      original.__transientRetryCount = retryCount + 1;
      await wait(350 * original.__transientRetryCount);
      return api.request(original);
    }

    // Compatibility fallback: some local deployments expose /api/* instead of /api/v1/*
    if (err.response?.status === 405 && original && !original.__retriedWithoutV1) {
      const oldBase = String(original.baseURL || api.defaults.baseURL || '');
      if (oldBase.includes('/api/v1')) {
        original.__retriedWithoutV1 = true;
        original.baseURL = oldBase.replace('/api/v1', '/api');
        return api.request(original);
      }
    }

    if (err.response?.status === 401) {
      if (!original) return Promise.reject(err);
      // A 401 from login/registration is a credential rejection, not an expired
      // session: refreshing and redirecting here is what hid the real message.
      if (isAuthEndpoint(original.url)) return Promise.reject(err);
      // A 401 on a request that already carried a token the server just issued
      // cannot be fixed by refreshing again: the session is genuinely gone.
      if (original.__retriedAuth) {
        clearSession();
        redirectToLogin();
        return Promise.reject(err);
      }
      original.__retriedAuth = true;
      const result = await refreshOnce(getRefreshToken());

      if (result.status === 'ok') {
        original.headers = original.headers ?? ({} as InternalAxiosRequestConfig['headers']);
        original.headers.Authorization = `Bearer ${result.token}`;
        return api.request(original);
      }
      if (result.status === 'invalid') {
        // Explicitly rejected by the server: only now is the session dropped.
        clearSession();
        redirectToLogin();
        return Promise.reject(err);
      }
      // transient (or no refresh token at all): keep the session. The page sees
      // a normal network error and can offer a retry; the user is not logged
      // out because the tunnel blinked.
      if (result.status === 'none') {
        clearSession();
        redirectToLogin();
      }
      return Promise.reject(err);
    }

    return Promise.reject(err);
  },
);

export default api;
