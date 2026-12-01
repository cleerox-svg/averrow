// Unified AuthProvider — single source of truth for both
// averrow-ops's /ops auth context and averrow-tenant's /tenant auth
// context. Per SHARED_LOGIN_SPEC §1+§2 the auth lifecycle is
// canonical and lives here; products parameterize via
// AuthProviderConfig.
//
// Lifecycle steps (all products):
//   1. Hydrate from localStorage cache (no-flash UX).
//   2. Read the access token from the URL hash/query (OAuth +
//      magic-link callbacks).
//   3. If no token, attempt cookie-based refresh (silent re-auth via
//      the HttpOnly `radar_refresh` cookie). This is the normal boot
//      path on every reload now that access tokens are memory-only
//      (H5, SECURITY_AUDIT_2026-06-10) — `loading` stays true until
//      the attempt settles, so hosts must not redirect to login
//      while `loading` is set.
//   4. Validate via /api/auth/me. Apply onValidatedUser hook, then (first
//      successful /me for the user id only) the account's saved theme,
//      accent and background (hydrateAppearanceFromAccount).
//      Shortcut: when the cookie refresh response carries `data.me` (the
//      exact /me payload) and it passes isValidCachedUser, that object is the
//      validated user and the /me round-trip is skipped. A missing or invalid
//      `me` (older server, server-side build failure) falls back to /me. The
//      hash/query-token path (OAuth, magic link, preview) always calls /me.
//   5. Set loading=false, render.
//
// Token storage model (H5): the refresh token lives ONLY in the
// HttpOnly cookie — it never appears in JS-readable storage or in
// any JSON response. The access token lives ONLY in host-app
// memory (httpClient adapters must not persist it to localStorage).
//
// Logout (all products):
//   1. POST /api/auth/logout (best-effort; revokes refresh cookie).
//   2. Clear tokens + cache + product-specific side state.
//   3. Navigate to logoutRedirectTo.
//
// State updates use functional setters so concurrent tab activity
// (refresh in another tab, manual logout in another tab) doesn't
// race the auth lifecycle.

import { replaceUrlKeepingState } from '../nav/historyState';
import {
  createContext, useCallback, useContext, useEffect, useState,
  type ReactNode,
} from 'react';
import type {
  SharedAuthUser, SharedAuthState, AuthHttpClient, AuthProviderConfig,
} from './types';
import { hydrateAppearanceFromAccount } from '../theme/useAppearance';
import { resetAccountSyncSession } from '../theme/accountSync';
import { clearAppHint, setAppHint } from './appHint';

const AuthContext = createContext<SharedAuthState | null>(null);

interface TokenPayload {
  accessToken:  string;
  returnTo:     string | null;
  source:       'hash' | 'query';
}

/**
 * Path-prefix check that requires a boundary character after the
 * prefix so `'/opsevil/path'` does NOT match prefix `'/ops'`. The
 * next character must be undefined (end of string), or one of
 * `/`, `?`, `#` — i.e. a real path / query / fragment boundary.
 *
 * Without this, the post-callback `replaceState` would happily
 * write `'/opsevil/path'` into the URL bar, which (although
 * same-origin and not directly XSS-exploitable via replaceState)
 * could be weaponized by future code that reads
 * `window.location.pathname` for routing decisions. Defense in
 * depth.
 */
export function isSafeReturnTo(returnTo: string, prefix: string): boolean {
  if (!returnTo || !prefix) return false;
  if (!returnTo.startsWith(prefix)) return false;
  const next = returnTo.charAt(prefix.length);
  // Empty string → end of returnTo (exact prefix match) — safe.
  // '/' → child path. '?' → query string. '#' → fragment. All safe.
  return next === '' || next === '/' || next === '?' || next === '#';
}

/**
 * Defensive validation of a localStorage-cached user. Returns the
 * value if it looks like a SharedAuthUser, null otherwise. Guards
 * against storage poisoning by malicious extensions or stale data
 * from a previous schema. The properties checked are the ones
 * downstream consumers (Profile, TopBar, role guards) read; if any
 * are missing or wrong type, we treat the cache as absent and let
 * the network /api/auth/me round-trip refill it.
 */
export function isValidCachedUser(value: unknown): value is SharedAuthUser {
  if (!value || typeof value !== 'object') return false;
  const v = value as Record<string, unknown>;
  if (typeof v.id    !== 'string') return false;
  if (typeof v.email !== 'string') return false;
  if (typeof v.name  !== 'string') return false;
  if (typeof v.role  !== 'string') return false;
  // H-3 defense-in-depth: passkey_required/passkey_count drive the
  // mandatory enrollment gate (see PasskeyEnrollmentGate.tsx). Undefined is
  // fine (cache entries written before H-3 shipped never had these fields),
  // but a wrong-typed value — poisoned storage or a future schema
  // regression — should invalidate the whole cache entry rather than
  // silently hydrate a user object the gate can misread.
  if (v.passkey_required != null && typeof v.passkey_required !== 'boolean') return false;
  if (v.passkey_count    != null && typeof v.passkey_count    !== 'number')  return false;
  if (v.organization != null) {
    if (typeof v.organization !== 'object') return false;
    const o = v.organization as Record<string, unknown>;
    if (typeof o.id   !== 'number') return false;
    if (typeof o.name !== 'string') return false;
    if (typeof o.slug !== 'string') return false;
    if (typeof o.plan !== 'string') return false;
    if (typeof o.role !== 'string') return false;
  }
  // Tenant switching: org_selection_required / organizations drive the /choose
  // gate, so a wrong-typed value invalidates the cache entry (a refresh that
  // returns org_selection_required must still validate and route to /choose).
  if (v.org_selection_required != null && typeof v.org_selection_required !== 'boolean') return false;
  if (v.tenant_open_last != null && typeof v.tenant_open_last !== 'boolean') return false;
  if (v.organizations != null) {
    if (!Array.isArray(v.organizations)) return false;
    for (const item of v.organizations) {
      if (!item || typeof item !== 'object') return false;
      const o = item as Record<string, unknown>;
      if (typeof o.id !== 'number' || typeof o.name !== 'string' || typeof o.role !== 'string') return false;
    }
  }
  return true;
}

// H5: only the short-lived access token rides the callback URL. The
// refresh token is delivered exclusively via the HttpOnly
// `radar_refresh` Set-Cookie on the session-issuing response and is
// never readable from JS.
function readTokensFromUrl(): TokenPayload | null {
  if (typeof window === 'undefined') return null;
  const hashParams = new URLSearchParams(window.location.hash.slice(1));
  const hashToken  = hashParams.get('token');
  if (hashToken) {
    return {
      accessToken:  hashToken,
      returnTo:     hashParams.get('return_to'),
      source:       'hash',
    };
  }
  const queryParams = new URLSearchParams(window.location.search);
  const queryToken  = queryParams.get('access_token');
  if (queryToken) {
    return {
      accessToken:  queryToken,
      returnTo:     null,
      source:       'query',
    };
  }
  return null;
}

interface AuthProviderProps {
  children:   ReactNode;
  httpClient: AuthHttpClient;
  config:     AuthProviderConfig;
}

export function AuthProvider({ children, httpClient, config }: AuthProviderProps) {
  const {
    userCacheKey,
    // loginPath is REQUIRED — no default. Defaulting to /ops/ would
    // silently misroute customers on a future product (FarmTrack,
    // etc.) that forgot to override.
    loginPath,
    logoutPath       = '/api/auth/logout',
    refreshPath      = '/api/auth/refresh',
    mePath           = '/api/auth/me',
    logoutRedirectTo = '/',
    // No default: an unset prefix restores no return_to (isSafeReturnTo
    // rejects an empty prefix) rather than inheriting one product's path.
    returnToPrefix,
    appHint,
    onValidatedUser,
    onLogoutCleanup,
    refreshMode      = 'cookie-refresh',
  } = config;

  // Cache helpers — bound to the per-product key. Returns null on
  // any parse failure OR shape mismatch (defends against poisoned
  // localStorage from malicious browser extensions or stale entries
  // from previous schema versions). On mismatch we also clear the
  // bad entry so the network /api/auth/me round-trip can refill it
  // cleanly.
  const loadCachedUser = useCallback((): SharedAuthUser | null => {
    if (typeof window === 'undefined') return null;
    try {
      const raw = localStorage.getItem(userCacheKey);
      if (!raw) return null;
      const parsed = JSON.parse(raw);
      if (!isValidCachedUser(parsed)) {
        try { localStorage.removeItem(userCacheKey); } catch {}
        return null;
      }
      return parsed;
    } catch {
      // Invalid JSON. Clear so we don't keep parsing it on every render.
      try { localStorage.removeItem(userCacheKey); } catch {}
      return null;
    }
  }, [userCacheKey]);

  const saveCachedUser = useCallback((u: SharedAuthUser | null) => {
    try {
      if (u) localStorage.setItem(userCacheKey, JSON.stringify(u));
      else   localStorage.removeItem(userCacheKey);
    } catch {}
  }, [userCacheKey]);

  // Hydrate from cache on first render so the shell paints
  // immediately. Validation runs in the background. With memory-only
  // access tokens (H5) a full page reload starts with getToken() ===
  // null, so this fast path only fires when the provider remounts
  // within an already-bootstrapped document; reloads take the
  // cookie-refresh path in checkAuth with loading=true throughout.
  const [user, setUserState] = useState<SharedAuthUser | null>(() => {
    const cached = loadCachedUser();
    return cached && httpClient.getToken() ? cached : null;
  });
  const [loading, setLoading] = useState<boolean>(() => {
    return !(loadCachedUser() && httpClient.getToken());
  });

  const setUser = useCallback((u: SharedAuthUser | null) => {
    setUserState(u);
    saveCachedUser(u);
    // Every sign-out path (logout, 401, a failed /me, no session) ends the
    // account-appearance session, so the next user on this tab hydrates their
    // own values and never inherits the previous user's save state.
    if (!u) resetAccountSyncSession();
    // Public home-page redirect hint (see appHint.ts): present exactly while a
    // session is valid, removed on EVERY path that loses it (logout, 401, failed
    // /me, no cookie session) — synchronously, before any host redirect to `/`.
    if (appHint) {
      // Staff who open the customer app keep the staff app as their home.
      if (u) setAppHint(appHint === 'tenant' && u.role !== 'client' ? 'ops' : appHint);
      else clearAppHint();
    }
  }, [saveCachedUser, appHint]);

  const checkAuth = useCallback(async () => {
    // 1. Pull the access token from the URL if this is a callback.
    const fromUrl = readTokensFromUrl();
    if (fromUrl && typeof window !== 'undefined') {
      httpClient.setTokens(fromUrl.accessToken, '');
      if (fromUrl.source === 'hash' && fromUrl.returnTo && returnToPrefix && isSafeReturnTo(fromUrl.returnTo, returnToPrefix)) {
        replaceUrlKeepingState(fromUrl.returnTo);
      } else {
        // Strip the token noise from the URL bar even when returnTo
        // is unsafe — never echo attacker-controlled values back.
        replaceUrlKeepingState(window.location.pathname);
      }
    }

    // 2. No token → try silent cookie refresh. This is the standard
    //    reload path for BOTH products now that access tokens are
    //    memory-only (H5): the HttpOnly radar_refresh cookie (set on
    //    every session-issuing flow) mints a fresh access token.
    //    credentials: 'same-origin' — the SPAs are served from the
    //    same origin as the API (worker assets in prod, Vite proxy in
    //    dev), and the cookie is SameSite=Strict anyway.
    let refreshedMe: SharedAuthUser | null = null;
    if (!httpClient.getToken() && refreshMode === 'cookie-refresh') {
      try {
        const refreshRes = await fetch(refreshPath, {
          method:      'POST',
          credentials: 'same-origin',
          headers:     { 'Content-Type': 'application/json' },
          // 10s, not the old 3s: with memory-only access tokens this
          // refresh gates EVERY reload of a signed-in user — an
          // aborted attempt reads as "logged out" and bounces them to
          // the public homepage, so we give slow networks headroom.
          signal:      AbortSignal.timeout(10000),
        });
        if (refreshRes.ok) {
          const data = await refreshRes.json() as { data?: { token?: string; me?: unknown } };
          if (data.data?.token) {
            httpClient.setTokens(data.data.token, '');
            if (isValidCachedUser(data.data.me)) refreshedMe = data.data.me;
          }
        }
      } catch { /* swallow — anon access falls through */ }
    }

    if (!httpClient.getToken()) {
      setUser(null);
      setLoading(false);
      return;
    }

    // 3. Validate via /api/auth/me — unless the refresh response already
    //    carried the validated user (saves a serial round-trip on cold load).
    try {
      const res = refreshedMe
        ? { success: true, data: refreshedMe }
        : await httpClient.get<SharedAuthUser>(mePath);
      if (res.success && res.data) {
        const decision = onValidatedUser?.(res.data) ?? { kind: 'continue' };
        if (decision.kind === 'redirect') {
          if (typeof window !== 'undefined') window.location.href = decision.to;
          return;
        }
        setUser(res.data);
        // Account-synced theme/accent/background: the server value wins over
        // this device's localStorage, on the FIRST successful /me for this
        // user id only (refreshUser re-runs this; see theme/accountSync).
        // No-op while APPEARANCE_PICKER_ENABLED is off (FACELIFT reverted).
        hydrateAppearanceFromAccount(res.data);
      } else {
        setUser(null);
        httpClient.clearTokens();
      }
    } catch {
      // httpClient.onAuthError already handles 401 cleanup; swallow
      // other errors so a transient network blip doesn't log the
      // user out.
    } finally {
      setLoading(false);
    }
  }, [httpClient, mePath, onValidatedUser, refreshMode, refreshPath, returnToPrefix, setUser]);

  useEffect(() => {
    httpClient.onAuthError(() => {
      setUser(null);
      httpClient.clearTokens();
    });

    // Hydrate-path redirect — if the cached user's onValidatedUser
    // would redirect them, do it before the network round-trip.
    const cached = loadCachedUser();
    if (cached && httpClient.getToken() && onValidatedUser) {
      const decision = onValidatedUser(cached);
      if (decision.kind === 'redirect') {
        if (typeof window !== 'undefined') window.location.href = decision.to;
        return;
      }
    }

    void checkAuth();
  }, [checkAuth, httpClient, loadCachedUser, onValidatedUser, setUser]);

  const login = useCallback(() => {
    if (typeof window !== 'undefined') window.location.href = loginPath;
  }, [loginPath]);

  const teardown = useCallback(async (destination: string) => {
    // Best-effort: a network error here still proceeds with local
    // teardown so the user isn't trapped on the shell.
    try { await httpClient.post(logoutPath, {}); } catch { /* swallow */ }
    httpClient.clearTokens();
    setUser(null);
    onLogoutCleanup?.();
    if (typeof window !== 'undefined') window.location.href = destination;
  }, [httpClient, logoutPath, onLogoutCleanup, setUser]);

  const logout = useCallback(() => teardown(logoutRedirectTo), [teardown, logoutRedirectTo]);
  const switchAccount = useCallback(() => teardown(loginPath), [teardown, loginPath]);

  const value: SharedAuthState = {
    user,
    loading,
    isAuthenticated: !!user,
    isSuperAdmin:    user?.role === 'super_admin',
    hasOrg:          !!user?.organization,
    organizations:   user?.organizations ?? [],
    orgSelectionRequired: !!user?.org_selection_required,
    login,
    logout,
    switchAccount,
    refreshUser:     checkAuth,
  };

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export function useAuth(): SharedAuthState {
  const ctx = useContext(AuthContext);
  if (!ctx) throw new Error('useAuth must be used within AuthProvider');
  return ctx;
}
