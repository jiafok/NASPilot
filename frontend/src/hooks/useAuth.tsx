import React, { createContext, useContext, useState, useEffect, useCallback } from 'react';
import { AxiosError } from 'axios';
import api from '../utils/api';
import {
  announceAuthScope,
  clearSession,
  getToken,
  getUser,
  logout as hardLogout,
  redirectToLogin,
  setRefreshToken,
  setToken,
  setUser,
} from '../utils/auth';
import type { UserInfo } from '../utils/auth';

interface AuthContextType {
  user: UserInfo | null;
  loading: boolean;
  login: (username: string, password: string) => Promise<void>;
  logout: () => void;
}

const AuthContext = createContext<AuthContextType>({
  user: null,
  loading: true,
  login: async () => {},
  logout: () => {},
});

/** Statuses that mean "the server is up but this request cannot succeed now". */
const RETRYABLE_STATUSES = new Set([408, 425, 429, 500, 502, 503, 504, 520, 521, 522, 523, 524]);

function isRetryable(error: unknown): boolean {
  const response = (error as AxiosError | undefined)?.response;
  // No response at all: timeout, DNS, dropped IPv6 tunnel. Definitely retry.
  if (!response) return true;
  return RETRYABLE_STATUSES.has(response.status);
}

export function AuthProvider({ children }: { children: React.ReactNode }) {
  const [user, setUserState] = useState<UserInfo | null>(getUser());
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    if (!getToken()) {
      setLoading(false);
      return;
    }

    let cancelled = false;

    /**
     * Restore the session without treating a network blip as a logout.
     *
     * The old code did `.catch(() => logout())`, so a single 502 from the
     * reverse proxy — or one dropped IPv6 packet — wiped the stored tokens and
     * bounced the user to the login page. That is the exact symptom being
     * fixed: the session was valid, only the tunnel blinked.
     *
     * Rules:
     *  * 401/403 after the interceptor's own refresh attempt → the session is
     *    genuinely dead (the interceptor has already cleared it and redirected).
     *  * network error / 5xx → keep the session, keep the cached user (so the
     *    UI never flashes empty), and retry a bounded number of times.
     */
    const attempt = async (tryIndex: number): Promise<void> => {
      try {
        const res = await api.get('/auth/me');
        if (cancelled) return;
        setUserState(res.data);
        setUser(res.data);
        // Scope the offline cache to this account so a later login cannot read
        // the previous user's transcripts.
        announceAuthScope(res.data?.id ?? null);
      } catch (error) {
        if (cancelled) return;
        const status = (error as AxiosError | undefined)?.response?.status;
        if (status === 401 || status === 403) {
          // The interceptor already cleared the session and redirected when it
          // was recoverable; 403 means "no permission", not "not signed in", so
          // keep the user object and let the guards show their own message.
          if (status === 401) {
            clearSession();
            setUserState(null);
            redirectToLogin();
          }
          return;
        }
        if (tryIndex < 2 && isRetryable(error)) {
          const delay = 1000 * 2 ** tryIndex; // 1s, 2s
          await new Promise((resolve) => window.setTimeout(resolve, delay));
          if (!cancelled) await attempt(tryIndex + 1);
          return;
        }
        // Out of retries: keep whatever we have. Being offline is not being
        // signed out, and the stored user keeps authenticated screens usable.
      } finally {
        if (!cancelled) setLoading(false);
      }
    };

    void attempt(0);

    return () => {
      cancelled = true;
    };
  }, []);

  const loginFn = useCallback(async (username: string, password: string) => {
    const res = await api.post('/auth/login', { username, password });
    setToken(res.data.access_token);
    // Persisted so the session survives the 24h access-token lifetime instead
    // of forcing a password prompt the next morning.
    setRefreshToken(res.data.refresh_token);
    // The token pair is already valid at this point. `/auth/me` may still fail
    // (the token response came back but the follow-up request hit a blip), and
    // dropping the session for that would throw away a *successful* login.
    const fromLogin = res.data.user as UserInfo | undefined;
    if (fromLogin) {
      setUserState(fromLogin);
      setUser(fromLogin);
      announceAuthScope(fromLogin.id ?? null);
    }
    try {
      const me = await api.get('/auth/me');
      setUserState(me.data);
      setUser(me.data);
    } catch (error) {
      const status = (error as AxiosError | undefined)?.response?.status;
      // Only a credential rejection means the login did not really work.
      if (status === 401 || status === 403) throw error;
      // Otherwise keep the session and fall back to the user object the login
      // response already returned.
    }
  }, []);

  const logoutFn = useCallback(() => {
    setUserState(null);
    // Revoke server-side first: clearing storage alone would leave a valid
    // refresh token behind, so the device stayed signed in.
    const refreshToken = localStorage.getItem('refresh_token');
    if (refreshToken) {
      api.post('/auth/logout', { refresh_token: refreshToken }).catch(() => undefined);
    }
    // hardLogout also purges the user-private Cache Storage buckets, so the
    // next account cannot read this one's cached transcripts.
    hardLogout();
  }, []);

  return (
    <AuthContext.Provider value={{ user, loading, login: loginFn, logout: logoutFn }}>
      {children}
    </AuthContext.Provider>
  );
}

export function useAuth() {
  return useContext(AuthContext);
}
