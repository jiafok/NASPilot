export interface UserInfo {
  id: number;
  username: string;
  email: string | null;
  is_admin: boolean;
  membership?: {
    plan: string;
    can_learn: boolean;
    expires_at: string | null;
    days_remaining: number | null;
  } | null;
}

export function getToken(): string | null {
  return localStorage.getItem('token');
}

export function setToken(token: string): void {
  localStorage.setItem('token', token);
}

/**
 * Long-lived credential used to renew the 24h access token.
 *
 * Without it the user had to retype their password every morning — the single
 * worst retention problem for a commute-time app.
 */
export function getRefreshToken(): string | null {
  return localStorage.getItem('refresh_token');
}

export function setRefreshToken(token: string | null | undefined): void {
  if (token) localStorage.setItem('refresh_token', token);
  else localStorage.removeItem('refresh_token');
}

export function setUser(user: UserInfo): void {
  localStorage.setItem('user', JSON.stringify(user));
}

export function getUser(): UserInfo | null {
  const raw = localStorage.getItem('user');
  if (!raw) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

/**
 * Cache Storage buckets holding user-private payloads (transcripts, lesson
 * JSON). `ef-data` is the pre-fix name.
 *
 * A NAS box often hosts several PWAs on the same origin path space, so only
 * buckets matching these prefixes are ever deleted — never `caches.keys()`
 * wholesale, which would take another app's offline data with it.
 */
const PRIVATE_CACHE_PREFIXES = ['naspilot-data', 'ef-data'];
/** Holds only the current account id, so the worker can resume offline caching. */
const SCOPE_CACHE_NAME = 'naspilot-meta';

/**
 * Delete cached user-private payloads (transcripts, lesson JSON).
 *
 * Called on logout so the next account cannot be served the previous account's
 * data from Cache Storage, and so the bucket does not grow forever. The app
 * shell is deliberately kept: it makes the next cold start fast and contains no
 * user data.
 *
 * Fire-and-forget on purpose — logout must never wait on storage I/O.
 */
export function clearPrivateCaches(): void {
  if (typeof caches === 'undefined') return;
  void caches
    .keys()
    .then((names) =>
      Promise.all(
        names
          .filter(
            (name) =>
              name === SCOPE_CACHE_NAME ||
              PRIVATE_CACHE_PREFIXES.some((prefix) => name.startsWith(prefix)),
          )
          .map((name) => caches.delete(name)),
      ),
    )
    .catch(() => undefined);
  // The worker may still be serving reads from its in-memory scope, and it may
  // be in the middle of a write; both are detached from the user now.
  announceAuthScope(null);
}

/**
 * Tell the service worker which account the cached data belongs to.
 *
 * The worker keys its offline cache by user id, so a second account on the same
 * device can never be served the first account's transcripts. Passing `null`
 * (logout) makes the worker drop every private bucket it owns.
 */
export function announceAuthScope(userId: number | null): void {
  try {
    navigator.serviceWorker?.controller?.postMessage({
      type: 'auth-scope',
      userId: userId == null ? null : String(userId),
    });
  } catch {
    /* no service worker — nothing cached to scope */
  }
}

export function clearSession(): void {
  localStorage.removeItem('token');
  localStorage.removeItem('refresh_token');
  localStorage.removeItem('user');
}

/**
 * Navigate to the login page at most once.
 *
 * Several parallel requests can all conclude "the session is gone". Without
 * this guard each one assigns `window.location`, and the page reloads in a
 * loop that looks like the app is broken.
 */
let redirecting = false;

export function redirectToLogin(): void {
  if (redirecting || typeof window === 'undefined') return;
  if (window.location.pathname === '/login' || window.location.pathname === '/register') return;
  redirecting = true;
  window.location.href = '/login';
}

export function logout(): void {
  clearSession();
  clearPrivateCaches();
  redirectToLogin();
}

export function isAuthenticated(): boolean {
  return !!getToken();
}
