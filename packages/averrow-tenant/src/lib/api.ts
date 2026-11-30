// averrow-tenant — minimal API client.
//
// Matches averrow-ops's lib/api.ts JWT pattern: short-lived access
// token held IN MEMORY ONLY, sent as Authorization: Bearer. The
// long-lived refresh token lives in the HttpOnly `radar_refresh`
// cookie (H5, SECURITY_AUDIT_2026-06-10) — the browser attaches it to
// /api/auth/refresh automatically; JS never sees it. On page reload
// the shared AuthProvider bootstraps a fresh access token via that
// cookie. Fetches go to the same backend (`packages/averrow-worker`);
// proxied via vite.config.ts in dev and via worker route in prod, so
// everything is same-origin.

// One-time purge of the legacy localStorage key so tokens written by
// pre-H5 builds don't linger on disk.
try {
  localStorage.removeItem('averrow_token');
} catch {}

let accessToken: string | null = null;

export function getToken(): string | null {
  return accessToken;
}

/** H5: in-memory only — never persisted to localStorage. */
export function setToken(token: string | null): void {
  accessToken = token;
}

// The session is gone (a 401 that survived the cookie refresh). AuthProvider
// registers its sign-out handler here (lib/auth.tsx onAuthError), so non-React
// code can end the session through the existing auth flow.
let authLostHandler: (() => void) | null = null;
export function registerAuthLost(cb: () => void): void { authLostHandler = cb; }
export function signalAuthLost(): void { authLostHandler?.(); }

export interface ApiSuccess<T> { success: true; data: T; total?: number }
export interface ApiError { success: false; error: string }

/** Non-2xx response: keeps the HTTP status so callers can map 404/403 to copy. */
export class ApiHttpError extends Error {
  readonly status: number;
  /**
   * A 401 whose cookie refresh FAILED transiently (network / timeout / 5xx), as
   * opposed to being refused. The session may well be fine, so callers must not
   * treat this 401 as a sign-out.
   */
  readonly refreshTransient: boolean;
  constructor(message: string, status: number, refreshTransient = false) {
    super(message);
    this.name = 'ApiHttpError';
    this.status = status;
    this.refreshTransient = refreshTransient;
  }
}

// Single-flight cookie-based refresh — concurrent 401s share one
// attempt. Mirrors ops' ApiClient.tryRefresh.
type RefreshOutcome = 'ok' | 'refused' | 'failed';
let refreshPromise: Promise<RefreshOutcome> | null = null;

/** 'refused' = the server said no (401/403); 'failed' = network / timeout / 5xx. */
async function tryRefresh(): Promise<RefreshOutcome> {
  if (refreshPromise) return refreshPromise;

  refreshPromise = (async () => {
    try {
      // H5: the refresh token rides the HttpOnly radar_refresh cookie
      // — same-origin credentials attach it; no body token. Rotation
      // happens server-side via Set-Cookie on the response.
      const res = await fetch('/api/auth/refresh', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json' },
      });
      if (res.status === 401 || res.status === 403) return 'refused';
      if (!res.ok) return 'failed';
      const body = await res.json() as { success: boolean; data?: { token?: string } };
      if (!body.success || !body.data?.token) return 'refused';
      setToken(body.data.token);
      return 'ok';
    } catch {
      return 'failed';
    } finally {
      refreshPromise = null;
    }
  })();

  return refreshPromise;
}

async function apiFetch<T>(method: string, path: string, body?: unknown): Promise<ApiSuccess<T>> {
  const doFetch = () => {
    const token = getToken();
    return fetch(path, {
      method,
      headers: {
        ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
  };

  let res = await doFetch();

  // 401 → one cookie-based refresh, then retry once with the new
  // access token. Keeps long-lived tabs alive past the access-token
  // TTL without any JS-readable refresh token.
  let refreshTransient = false;
  if (res.status === 401) {
    const outcome = await tryRefresh();
    if (outcome === 'ok') res = await doFetch();
    else refreshTransient = outcome === 'failed';
  }

  if (!res.ok) {
    let parsed: ApiError | null = null;
    try { parsed = await res.json() as ApiError; } catch { /* non-json */ }
    throw new ApiHttpError(parsed?.error ?? `${res.status} ${res.statusText}`, res.status, refreshTransient && res.status === 401);
  }
  return res.json() as Promise<ApiSuccess<T>>;
}

export async function apiGet<T>(path: string): Promise<ApiSuccess<T>> {
  return apiFetch<T>('GET', path);
}

export async function apiPost<T, B = unknown>(path: string, body: B): Promise<ApiSuccess<T>> {
  return apiFetch<T>('POST', path, body);
}

export async function apiPatch<T, B = unknown>(path: string, body: B): Promise<ApiSuccess<T>> {
  return apiFetch<T>('PATCH', path, body);
}

export async function apiDelete<T>(path: string): Promise<ApiSuccess<T>> {
  return apiFetch<T>('DELETE', path);
}

export async function apiPut<T, B = unknown>(path: string, body: B): Promise<ApiSuccess<T>> {
  return apiFetch<T>('PUT', path, body);
}
