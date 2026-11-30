// Unified auth context. Both averrow-ops and averrow-tenant render
// the same AuthProvider; product-specific lifecycle deltas
// (role==='client' redirect, organization-only routing) flow
// through the AuthProviderConfig.

export interface SharedAuthUserOrganization {
  id:    number;
  name:  string;
  slug:  string;
  plan:  string;
  /** The user's role *inside* this org (owner/admin/analyst/viewer/etc). */
  role:  string;
}

/** One tenant the signed-in customer can switch to (/api/auth/me `organizations[]`). */
export interface SharedAuthOrganizationSummary extends SharedAuthUserOrganization {
  primary_brand: {
    id:               string | number;
    name:             string;
    canonical_domain: string | null;
    logo_url:         string | null;
  } | null;
  /** Open alerts in that tenant; null when not computed. */
  open_alerts: number | null;
  /** Number of brands the tenant monitors (org_brands rows). Like
   *  `primary_brand` / `open_alerts`, computed only when the user has ≥ 2
   *  tenants (null otherwise). Optional so older cache entries validate. */
  brand_count?: number | null;
}

export interface SharedAuthUser {
  id:    string;
  email: string;
  /** Backend-computed: display_name ?? name. */
  name:  string;
  /** Global role: super_admin | admin | analyst | client. */
  role:  string;
  display_name?:    string | null;
  timezone?:        string | null;
  theme_preference?: 'dark' | 'light' | null;
  /** Account-synced accent (migration 0317). Validated on read; unknown -> default. */
  accent_preference?: string | null;
  /** Account-synced dark-mode background (migration 0317). */
  base_preference?:   string | null;
  passkey_count?:   number;
  /**
   * H-3 (AUTH_AUDIT_2026-06): true when this session is restricted to
   * passkey enrollment — a privileged user (admin/super_admin) who signed
   * in without a passkey. The host renders a mandatory enrollment gate and
   * blocks the app until the user registers a passkey and signs in with it.
   * Always falsy for non-privileged users and for passkey-authenticated
   * privileged sessions.
   */
  passkey_required?: boolean;
  avatar_url?:      string;
  /** Account creation time (/api/auth/me returns it). Shown as "Member since". */
  created_at?:      string | null;
  /** The session's active org, or null (staff, or no org picked yet). */
  organization?:    SharedAuthUserOrganization | null;
  /** Every tenant the user belongs to ([] for staff). Tenant switching, option B. */
  organizations?:   SharedAuthOrganizationSummary[];
  /** True when the user has several tenants and none is chosen: route to /choose. */
  org_selection_required?: boolean;
  /** Account preference: open the last tenant at sign-in instead of the picker. */
  tenant_open_last?: boolean;
}

// ─── HTTP client adapter ─────────────────────────────────────
//
// Each product has its own HTTP client shape (ops uses an api
// class with refresh/interceptors; tenant uses top-level
// functions). The adapter lets AuthProvider talk to both
// without caring which.

export interface AuthApiResponse<T> {
  success: boolean;
  data?:   T;
  error?:  string;
}

export interface AuthHttpClient {
  /** Read the current bearer token (used to gate cache hydration). */
  getToken():       string | null;
  /** Store a new access token — IN MEMORY ONLY (H5,
   *  SECURITY_AUDIT_2026-06-10). Implementations must never write
   *  tokens to localStorage/sessionStorage. The `refresh` parameter
   *  is legacy-shaped and always passed as '' — the refresh token
   *  lives exclusively in the HttpOnly `radar_refresh` cookie. */
  setTokens(access: string, refresh: string): void;
  /** Clear all tokens locally. Called on logout + 401s. */
  clearTokens():    void;
  /** Register a callback to fire when the underlying client
   *  detects a 401. AuthProvider uses it to clear in-memory user
   *  state when the API client tears down credentials. */
  onAuthError(cb: () => void): void;
  /** GET — returns the standard envelope. */
  get<T>(path: string): Promise<AuthApiResponse<T>>;
  /** POST — body optional so logout/`{}` works without a body
   *  type assertion. */
  post<T>(path: string, body?: unknown): Promise<AuthApiResponse<T>>;
}

// ─── Per-product lifecycle hooks ─────────────────────────────

/** What to do after `/api/auth/me` returns a valid user. Most
 *  products `continue`. averrow-ops returns `redirect` when the
 *  user is a customer (role==='client') so they bounce to /tenant/. */
export type ValidatedUserDecision =
  | { kind: 'continue' }
  | { kind: 'redirect'; to: string };

export interface AuthProviderConfig {
  /** localStorage key for the cached user record. Per-product so
   *  ops + tenant don't fight over the same slot when both apps
   *  share a domain. e.g. 'averrow-user' / 'averrow-tenant-user'. */
  userCacheKey:     string;
  /** Path to start the OAuth login redirect. REQUIRED — no
   *  default. Each product MUST set its own return_to so a future
   *  product (FarmTrack, etc.) doesn't silently inherit /ops/. */
  loginPath:        string;
  /** Path to POST to revoke the session on logout.
   *  Default `/api/auth/logout`. */
  logoutPath?:      string;
  /** Path to POST to silently refresh the access token via
   *  HTTP-only cookie. Default `/api/auth/refresh`. */
  refreshPath?:     string;
  /** Path to GET the current user's session.
   *  Default `/api/auth/me`. */
  mePath?:          string;
  /** Where to navigate after logout. Default `/`. */
  logoutRedirectTo?: string;
  /** When AuthProvider reads tokens from the URL hash, the host
   *  may include a return_to. We only restore it if it begins
   *  with this prefix (defends against malicious return_to). */
  returnToPrefix?:  string;
  /** Which app this is, for the public home page's signed-in redirect
   *  hint (see appHint.ts). Set while a session is valid, cleared when it
   *  is lost. Omit for products that don't take part (e.g. FarmTrack). */
  appHint?:         'ops' | 'tenant';
  /** Per-product hook called after /api/auth/me succeeds.
   *  - 'continue' lets the user into this app (default).
   *  - 'redirect' hard-navigates to `to` (e.g. role='client'
   *    bouncing from /ops to /tenant). */
  onValidatedUser?: (user: SharedAuthUser) => ValidatedUserDecision;
  /** Called during logout so the host can clear product-specific
   *  side state (e.g. lastSignInMethod, theme overrides). */
  onLogoutCleanup?: () => void;
  /** Silent-refresh mode. 'cookie-refresh' (default, and what both
   *  averrow-ops and averrow-tenant use since H5) attempts the
   *  HttpOnly-cookie refresh on boot when no access token is in
   *  memory. 'token-only' skips it — only for hosts that genuinely
   *  never receive the radar_refresh cookie. */
  refreshMode?:     'cookie-refresh' | 'token-only';
}

// ─── AuthState (the value useAuth() returns) ─────────────────

export interface SharedAuthState {
  user:             SharedAuthUser | null;
  loading:          boolean;
  isAuthenticated:  boolean;
  /** Convenience derived selectors. Hosts can compute their own
   *  product-specific selectors (isBrandAdmin, hasModuleX, …)
   *  from `user` if these aren't enough. */
  isSuperAdmin:     boolean;
  /** True when user has an organization membership. */
  hasOrg:           boolean;
  /** Tenants the user can switch between (empty for staff / single-tenant until /me loads). */
  organizations:    SharedAuthOrganizationSummary[];
  /** Several tenants and none chosen yet: the host must show the picker. */
  orgSelectionRequired: boolean;
  login:            () => void;
  logout:           () => Promise<void>;
  /** Sign out, then go straight to the OAuth login path (the worker
   *  always sends Google `prompt=select_account`, so Google shows the
   *  account chooser). */
  switchAccount:    () => Promise<void>;
  /** Re-fetch /api/auth/me and refresh local state. */
  refreshUser:      () => Promise<void>;
}
