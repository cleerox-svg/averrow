// TODO: Refactor to use handler-utils (Phase 6 continuation)
// Averrow — Authentication Handlers (Google OAuth + JWT refresh + magic-link)

import { json } from "../lib/cors";
import { signJWT, ACCESS_TOKEN_TTL, REFRESH_TOKEN_TTL, ABSOLUTE_SESSION_TTL } from "../lib/jwt";
import { hashToken, generateRefreshToken } from "../lib/hash";
import { buildGoogleAuthURL, exchangeCodeForTokens, fetchGoogleUserInfo, getRedirectUri, CANONICAL_ORIGIN } from "../lib/oauth";
import { audit } from "../lib/audit";
import { logger } from "../lib/logger";
import { forcedLogoutKey, isForcedOut, parseForcedLogout } from "../lib/forced-logout";
import { loadOrgScopeForToken, isPlatformStaff, type AuthContext } from "../middleware/auth";
import { ACTIVE_ORG_SQL, listActiveMemberships, pickActiveOrg, resolveActiveOrg, type ActiveMembership } from "../lib/active-org";
import { cachedCount } from "../lib/cached-count";
import { hasOnlyInactiveOrgSeats, isInviteOrgActive } from "../lib/org-status";
import { orgSuspendedError } from "../lib/org-suspended-copy";
import { countTenantOpenAlerts, tenantOpenAlertsCountKey, TENANT_OPEN_ALERTS_TTL_S } from "../lib/tenant-open-alerts";
import { PLACEHOLDER_EXEMPT_SQL, STAFF_ROLE_LIST_SQL, USER_HAS_CUSTOMER_MEMBERSHIP_SQL } from "../lib/lead-conversion-placeholder";
import {
  generateMagicLinkToken, hashMagicLinkToken, checkRateLimit,
  persistMagicLinkRow, inspectMagicLinkByHash, markMagicLinkUsed,
} from "../lib/magic-link";
import { sendMagicLinkEmail } from "../lib/magic-link-email";
import { renderMagicLinkConfirmPage } from "../templates/magic-link-confirm";
import type { AuthErrorCode } from "@averrow/shared";
import type { Env, UserRole } from "../types";
import { OPS_BASE, OPS_HOME, TENANT_HOME } from "../lib/app-paths";
import { scheduleOrgAlertBackfill } from "../lib/alert-backfill";
import { store } from "../lib/db-registry";

/** Org roles the claim-time alert backfill can own alerts as
 *  (lib/alert-backfill.ts owner lookup). */
const ALERT_OWNER_ORG_ROLES: ReadonlySet<string> = new Set(["owner", "admin", "analyst"]);

// ─── OAuth: initiate login ──────────────────────────────────────

export async function handleOAuthLogin(request: Request, env: Env): Promise<Response> {
  if (!env.GOOGLE_CLIENT_ID) {
    return json({ success: false, error: "Google OAuth not configured" }, 503, request.headers.get("Origin"));
  }

  // state carries a return-to URL + CSRF nonce
  const url = new URL(request.url);
  // Validated before storage; issueSession re-validates and applies the role
  // default when this is empty.
  const returnTo = validateReturnTo(url.searchParams.get("return_to")) ?? "";
  const nonce = crypto.randomUUID();

  // Store nonce in KV with 10-min TTL for CSRF validation
  await env.CACHE.put(`oauth_state:${nonce}`, returnTo, { expirationTtl: 600 });

  const redirectUri = getRedirectUri(request);
  const authUrl = buildGoogleAuthURL(env.GOOGLE_CLIENT_ID, redirectUri, nonce);

  // H3: bind the OAuth state to this browser via a short-lived cookie
  // holding sha256(nonce). The callback requires it to match the state
  // param, so a stolen/forged state can't complete login from another
  // browser.
  return oauthRedirectWithStateCookie(authUrl, await hashToken(nonce), request);
}

// ─── OAuth: initiate login via invite ───────────────────────────

export async function handleOAuthInviteLogin(request: Request, env: Env): Promise<Response> {
  if (!env.GOOGLE_CLIENT_ID) {
    return json({ success: false, error: "Google OAuth not configured" }, 503, request.headers.get("Origin"));
  }

  const url = new URL(request.url);
  const inviteToken = url.searchParams.get("token");
  if (!inviteToken) {
    return json({ success: false, error: "Missing invite token" }, 400, request.headers.get("Origin"));
  }

  // Validate the invite exists and is pending
  const tokenHash = await hashToken(inviteToken);
  const invite = await env.DB.prepare(
    "SELECT id, email, status, expires_at, org_id FROM invitations WHERE token_hash = ?",
  ).bind(tokenHash).first<{ id: string; email: string; status: string; expires_at: string; org_id: number | null }>();

  if (!invite || invite.status !== "pending") {
    return json({ success: false, error: "Invalid or consumed invite" }, 400, request.headers.get("Origin"));
  }
  if (new Date(invite.expires_at) < new Date()) {
    await env.DB.prepare("UPDATE invitations SET status = 'expired' WHERE id = ?").bind(invite.id).run();
    return json({ success: false, error: "Invite has expired" }, 410, request.headers.get("Origin"));
  }
  // Org suspension: the invite stays pending but can't be used until the org
  // is reactivated (acceptance re-checks — handleInviteAcceptance).
  if (!(await isInviteOrgActive(store(env, "core"), invite.org_id))) {
    await audit(env, {
      action: "invite_refused_org_suspended",
      resourceType: "invitation",
      resourceId: invite.id,
      details: { via: "oauth_invite_start", org_id: invite.org_id },
      outcome: "denied",
      request,
    });
    return json({ success: false, error: "Organization is suspended", code: "org_suspended" }, 409, request.headers.get("Origin"));
  }

  // Encode invite token hash into state so callback can find it
  const nonce = crypto.randomUUID();
  await env.CACHE.put(`oauth_state:${nonce}`, `__invite__:${inviteToken}`, { expirationTtl: 600 });

  const redirectUri = getRedirectUri(request);
  const authUrl = buildGoogleAuthURL(env.GOOGLE_CLIENT_ID, redirectUri, nonce);

  // H3: same browser-binding cookie as the regular login flow — both
  // paths land on the same /api/auth/callback.
  return oauthRedirectWithStateCookie(authUrl, await hashToken(nonce), request);
}

// ─── OAuth: callback ────────────────────────────────────────────

export async function handleOAuthCallback(request: Request, env: Env, workerCtx?: WaitUntilContext): Promise<Response> {
  const origin = request.headers.get("Origin");
  const url = new URL(request.url);
  const code = url.searchParams.get("code");
  const state = url.searchParams.get("state");
  const error = url.searchParams.get("error");

  if (error) {
    return redirectToLoginWithError(CANONICAL_ORIGIN, "oauth_failed");
  }
  if (!code || !state) {
    return redirectToLoginWithError(CANONICAL_ORIGIN, "oauth_failed");
  }
  if (!env.GOOGLE_CLIENT_ID || !env.GOOGLE_CLIENT_SECRET) {
    return json({ success: false, error: "OAuth not configured" }, 503, origin);
  }

  // H3: validate browser binding — the radar_oauth_state cookie set at
  // initiation must contain sha256(state). Without it, a state nonce
  // stolen (or planted) from another browser can't complete the flow.
  // Only the Google OAuth callback is guarded here; magic-link and
  // passkey flows have their own tokens and never touch oauth_state.
  const cookies = parseCookies(request.headers.get("Cookie") ?? "");
  const stateCookie = cookies[OAUTH_STATE_COOKIE];
  if (!stateCookie || stateCookie !== await hashToken(state)) {
    await audit(env, { action: "oauth_state_cookie_mismatch", outcome: "denied", request }).catch(() => {});
    return clearOAuthStateCookie(redirectToLoginWithError(CANONICAL_ORIGIN, "oauth_failed"), request);
  }

  // Validate CSRF state
  // "" is a valid stored state (login had no / an invalid return_to → the
  // role default applies in issueSession); only a missing key is a failure.
  const storedState = await env.CACHE.get(`oauth_state:${state}`);
  if (storedState === null) {
    return clearOAuthStateCookie(redirectToLoginWithError(CANONICAL_ORIGIN, "oauth_failed"), request);
  }
  await env.CACHE.delete(`oauth_state:${state}`);

  // State validated + consumed — the one-time cookie is cleared on
  // whatever response the rest of the flow produces.
  const response = await completeOAuthCallback(
    request, env, code, storedState,
    env.GOOGLE_CLIENT_ID, env.GOOGLE_CLIENT_SECRET, workerCtx,
  );
  return clearOAuthStateCookie(response, request);
}

/** Post-state-validation half of the OAuth callback: code exchange,
 *  user lookup / invite acceptance, session issuance. Split out so the
 *  caller can uniformly clear the one-time state cookie on every exit.
 *  Client id/secret are passed pre-narrowed (caller 503s when unset). */
async function completeOAuthCallback(
  request: Request,
  env: Env,
  code: string,
  storedState: string,
  googleClientId: string,
  googleClientSecret: string,
  workerCtx?: WaitUntilContext,
): Promise<Response> {
  // Exchange code for tokens
  const redirectUri = getRedirectUri(request);
  let googleUser;
  try {
    const tokens = await exchangeCodeForTokens(code, googleClientId, googleClientSecret, redirectUri);
    googleUser = await fetchGoogleUserInfo(tokens.access_token);
  } catch (err) {
    await audit(env, { action: "oauth_token_exchange_failed", details: { error: "An internal error occurred" }, outcome: "failure", request });
    return redirectToLoginWithError(CANONICAL_ORIGIN, "oauth_failed");
  }

  if (!googleUser.email_verified) {
    await audit(env, { action: "oauth_unverified_email", details: { email: googleUser.email }, outcome: "denied", request });
    return redirectToLoginWithError(CANONICAL_ORIGIN, "email_unverified");
  }

  // Check if this is an invite flow
  const isInviteFlow = storedState.startsWith("__invite__:");
  const inviteToken = isInviteFlow ? storedState.slice("__invite__:".length) : null;

  if (isInviteFlow && inviteToken) {
    return handleInviteAcceptance(request, env, googleUser, inviteToken, CANONICAL_ORIGIN, workerCtx);
  }

  // Regular login — look up existing user by google_sub
  let user = await env.DB.prepare(
    "SELECT id, email, name, role, status FROM users WHERE google_sub = ?",
  ).bind(googleUser.sub).first<{ id: string; email: string; name: string; role: UserRole; status: string }>();

  if (!user) {
    // Also check by email for users who haven't linked Google yet
    user = await env.DB.prepare(
      "SELECT id, email, name, role, status FROM users WHERE email = ? AND google_sub IS NULL",
    ).bind(googleUser.email).first<{ id: string; email: string; name: string; role: UserRole; status: string }>();

    if (user) {
      // Link Google account to existing user
      await env.DB.prepare("UPDATE users SET google_sub = ?, name = ? WHERE id = ?")
        .bind(googleUser.sub, googleUser.name, user.id).run();
    }
  }

  if (!user) {
    await audit(env, { action: "login_no_account", details: { email: googleUser.email, google_sub: googleUser.sub }, outcome: "denied", request });
    return redirectToLoginWithError(CANONICAL_ORIGIN, "no_account");
  }

  if (user.status !== "active") {
    await audit(env, { action: "login_inactive", userId: user.id, details: { status: user.status }, outcome: "denied", request });
    return redirectToLoginWithError(CANONICAL_ORIGIN, "account_deactivated");
  }

  // Issue session tokens
  return issueSession(request, env, user.id, user.email, user.role, CANONICAL_ORIGIN, storedState);
}

// ─── Token refresh ──────────────────────────────────────────────
//
// H5 (SECURITY_AUDIT_2026-06-10): the refresh token is sourced ONLY
// from the HttpOnly `radar_refresh` cookie — never from the request
// body. This is deliberate: every session-issuing flow (OAuth
// callback, invite acceptance, magic-link verify, passkey
// auth/finish) routes through `issueSession`, which always sets the
// cookie, so every live session already carries it. A body-token
// fallback was considered for migration and rejected — no client
// ever held a usable refresh token in JS-readable storage (the
// redirect hash never included one, and the legacy ops body-refresh
// path parsed a response shape this endpoint never returned), so a
// body path would only widen the attack surface XSS-stolen tokens
// could exploit. Do not add one.
//
// The rotated refresh token is likewise returned ONLY via
// Set-Cookie; the JSON envelope carries just the short-lived access
// token, which the SPAs hold in memory.

/**
 * Grace window (ms) during which a just-rotated refresh token may be
 * re-presented without tripping reuse detection. Covers the realistic
 * benign race: two browser tabs sharing the same HttpOnly cookie both
 * hit a 401 and fire /api/auth/refresh near-simultaneously — the slower
 * request arrives carrying the token the faster one already rotated.
 * Tight enough that a genuinely stolen token surfacing later is still
 * caught and nukes the session family.
 */
const REFRESH_REUSE_GRACE_MS = 15_000;

export async function handleRefreshToken(request: Request, env: Env): Promise<Response> {
  const origin = request.headers.get("Origin");

  // Read refresh token from HttpOnly cookie
  const cookies = parseCookies(request.headers.get("Cookie") ?? "");
  const refreshToken = cookies["radar_refresh"];

  if (!refreshToken) {
    return json({ success: false, error: "No refresh token" }, 401, origin);
  }

  const tokenHash = await hashToken(refreshToken);

  // Find active session
  let session = await env.DB.prepare(
    `SELECT s.id, s.user_id, s.issued_at, s.expires_at, s.auth_method, s.active_org_id,
            u.email, u.role, u.status, u.tenant_open_last
     FROM sessions s
     JOIN users u ON u.id = s.user_id
     WHERE s.refresh_token_hash = ?
       AND s.revoked_at IS NULL
       AND s.expires_at > datetime('now')`,
  ).bind(tokenHash).first<{
    id: string; user_id: string; issued_at: string; expires_at: string;
    auth_method: string | null; active_org_id: number | null;
    email: string; role: UserRole; status: string; tenant_open_last: number | null;
  }>();

  if (!session) {
    // H-2 (AUTH_AUDIT_2026-06): reuse detection. The token isn't the
    // current active hash on any live session — was it a token we ALREADY
    // rotated away? If so, distinguish two cases by the rotation age:
    //   * within REFRESH_REUSE_GRACE_MS on a still-live session → benign
    //     concurrent refresh (e.g. two tabs racing on the same cookie).
    //     Adopt the session and re-rotate normally below.
    //   * otherwise (stale, or the session was already revoked) → a
    //     replayed/stolen token. Revoke the whole family + force-logout.
    const prior = await env.DB.prepare(
      `SELECT s.id, s.user_id, s.issued_at, s.expires_at, s.revoked_at, s.rotated_at, s.auth_method,
              s.active_org_id, u.email, u.role, u.status, u.tenant_open_last
         FROM sessions s
         JOIN users u ON u.id = s.user_id
        WHERE s.previous_token_hash = ?`,
    ).bind(tokenHash).first<{
      id: string; user_id: string; issued_at: string; expires_at: string;
      revoked_at: string | null; rotated_at: string | null; auth_method: string | null;
      active_org_id: number | null;
      email: string; role: UserRole; status: string; tenant_open_last: number | null;
    }>();

    if (prior) {
      const rotatedMs = prior.rotated_at ? new Date(prior.rotated_at).getTime() : 0;
      const withinGrace = prior.revoked_at === null && Date.now() - rotatedMs <= REFRESH_REUSE_GRACE_MS;

      if (withinGrace) {
        // Benign race — fall through to the normal rotation tail.
        session = {
          id: prior.id, user_id: prior.user_id,
          issued_at: prior.issued_at, expires_at: prior.expires_at,
          auth_method: prior.auth_method, active_org_id: prior.active_org_id,
          email: prior.email, role: prior.role, status: prior.status,
          tenant_open_last: prior.tenant_open_last,
        };
      } else {
        // Replay of an already-rotated token → treat as theft.
        await env.DB.prepare(
          "UPDATE sessions SET revoked_at = datetime('now') WHERE user_id = ? AND revoked_at IS NULL",
        ).bind(prior.user_id).run();
        // Belt-and-suspenders: invalidate any live access tokens for this
        // user too (the forced-logout gate rejects tokens with iat <= now).
        await env.CACHE.put(
          `forced_logout:${prior.user_id}`,
          String(Math.floor(Date.now() / 1000)),
          { expirationTtl: ABSOLUTE_SESSION_TTL },
        ).catch(() => {});
        await audit(env, { action: "refresh_token_reuse", userId: prior.user_id, outcome: "denied", request });
        return clearRefreshCookie(
          json({ success: false, error: "Session security check failed. Please log in again." }, 401, origin),
        );
      }
    }
  }

  if (!session) {
    await audit(env, { action: "refresh_invalid", outcome: "failure", request });
    return json({ success: false, error: "Invalid or expired refresh token" }, 401, origin);
  }

  // Check absolute session limit (30 days from first issue)
  const sessionAge = (Date.now() - new Date(session.issued_at).getTime()) / 1000;
  if (sessionAge > ABSOLUTE_SESSION_TTL) {
    await env.DB.prepare("UPDATE sessions SET revoked_at = datetime('now') WHERE id = ?").bind(session.id).run();
    await audit(env, { action: "refresh_absolute_limit", userId: session.user_id, outcome: "failure", request });
    return clearRefreshCookie(json({ success: false, error: "Session expired. Please log in again." }, 401, origin));
  }

  if (session.status !== "active") {
    return json({ success: false, error: "Account is not active" }, 403, origin);
  }

  // Check forced logout
  // Same KV value requireAuth reads (legacy plain-number or v2 JSON shape).
  // The ts stamp is compared against the SESSION's issue time; a listed sid
  // is this session revoked individually (normally already caught by
  // revoked_at above — checked here as a backstop).
  const forced = parseForcedLogout(await env.CACHE.get(forcedLogoutKey(session.user_id)));
  const sessionIat = Math.floor(new Date(session.issued_at).getTime() / 1000);
  if (isForcedOut(forced, sessionIat, session.id)) {
    return clearRefreshCookie(json({ success: false, error: "Session invalidated" }, 401, origin));
  }

  // Active org (tenant switching, option B): stay in the org this session
  // last resolved to (sessions.active_org_id). If that seat is gone (removed,
  // org deactivated) and the user still has several orgs, the token carries
  // no org and `me.org_selection_required` is true — never a silent jump to
  // another tenant. One decision feeds org_id, org_role, org_scope and `me`.
  const resolved = await resolveActiveOrg(store(env, "core"), session.user_id, session.role as UserRole, {
    sessionOrgId: session.active_org_id,
    openLast: session.tenant_open_last === 1,
  });
  // Org suspension — same rule as issueSession, enforced here independently
  // of the forced_logout gate (a failed / pruned KV stamp must not let a
  // session whose only seats are suspended keep minting tokens): revoke this
  // refresh session and refuse.
  if (!isPlatformStaff(session.role) && resolved.memberships.length === 0
      && await hasOnlyInactiveOrgSeats(store(env, "core"), session.user_id)) {
    await store(env, "core").prepare(
      "UPDATE sessions SET revoked_at = datetime('now') WHERE id = ? AND revoked_at IS NULL",
    ).bind(session.id).run();
    await audit(env, {
      action: "refresh_refused_org_suspended", userId: session.user_id,
      resourceType: "session", resourceId: session.id, outcome: "denied", request,
    });
    return clearRefreshCookie(json({ success: false, error: orgSuspendedError(), code: "org_suspended" }, 403, origin));
  }
  const activeOrgId = resolved.org?.org_id ?? null;
  const orgScope = await loadOrgScopeForToken(store(env, "core"), session.role as UserRole, activeOrgId);
  // What the session should remember. A pending selection caused by a stale
  // session org KEEPS that stale id as the marker, so a later refresh (even
  // with tenant_open_last on) still requires a selection instead of silently
  // opening the last-used tenant; only switch-org (or the seat coming back)
  // resolves it.
  const storedOrgId = resolved.org
    ? resolved.org.org_id
    : (resolved.selectionRequired ? (session.active_org_id ?? null) : null);

  // Rotate refresh token — issue new, remember the just-rotated hash so a
  // later replay of it is caught by the reuse-detection branch above.
  // active_org_id is rewritten (storedOrgId above) only if it still holds the
  // value read above, so a concurrent POST /api/auth/switch-org is never
  // overwritten by a racing refresh.
  const newRefreshToken = generateRefreshToken();
  const newRefreshHash = await hashToken(newRefreshToken);

  await env.DB.prepare(
    `UPDATE sessions SET refresh_token_hash = ?, previous_token_hash = ?, rotated_at = datetime('now'),
            expires_at = datetime('now', '+7 days'),
            active_org_id = CASE WHEN active_org_id IS ? THEN ? ELSE active_org_id END
      WHERE id = ?`,
  ).bind(newRefreshHash, tokenHash, session.active_org_id ?? null, storedOrgId, session.id).run();

  // Issue new access token. H-3: re-evaluate the enrollment gate on every
  // rotation from the session's recorded auth_method, so a privileged
  // session stays enrollment-scoped until the user signs in with a passkey
  // (and a legacy session with a null auth_method is downgraded until then).
  const tokenScope = enrollScopeFor(session.role as UserRole, session.auth_method as AuthMethod | null);
  const accessToken = await signJWT(
    {
      sub: session.user_id,
      email: session.email,
      role: session.role as UserRole,
      org_id: resolved.org ? String(resolved.org.org_id) : undefined,
      org_role: resolved.org?.org_role ?? undefined,
      org_scope: orgScope,
      scope: tokenScope,
      sid: session.id,
    },
    env.JWT_SECRET,
    ACCESS_TOKEN_TTL,
  );

  // Page-load perf: carry the full /api/auth/me payload so a cold SPA load
  // can skip the serial /me round-trip after refresh. Always the COOKIE
  // session's user (session.user_id) — nothing from the request body.
  // `passkey_required` mirrors the scope of the token just issued, exactly
  // what /me would report for it. Best-effort: a failure omits `me` and the
  // client falls back to GET /api/auth/me; the refresh itself never fails.
  let me: MePayload | null = null;
  try {
    me = await buildMePayload(env, session.user_id, tokenScope === PASSKEY_ENROLL_SCOPE, {
      tokenOrgId: activeOrgId,
      memberships: resolved.memberships,
    });
  } catch {
    me = null;
  }
  // The token's role/scope come from the session row read above; `me` re-reads
  // users. If a concurrent role change landed in between, omit `me` so the
  // client asks /me rather than render a UI role that disagrees with the token.
  if (me && me.role !== session.role) me = null;

  const response = json({
    success: true,
    data: {
      token: accessToken,
      expires_in: ACCESS_TOKEN_TTL,
      user: { id: session.user_id, email: session.email, role: session.role },
      ...(me ? { me } : {}),
    },
  }, 200, origin);
  // The body carries a bearer token and the user's profile: never cacheable.
  response.headers.set("Cache-Control", "no-store");

  return setRefreshCookie(response, newRefreshToken, request);
}

// ─── Logout ─────────────────────────────────────────────────────

export async function handleLogout(request: Request, env: Env, userId: string): Promise<Response> {
  const origin = request.headers.get("Origin");

  // Revoke current session's refresh token
  const cookies = parseCookies(request.headers.get("Cookie") ?? "");
  const refreshToken = cookies["radar_refresh"];
  if (refreshToken) {
    const tokenHash = await hashToken(refreshToken);
    await env.DB.prepare("UPDATE sessions SET revoked_at = datetime('now') WHERE refresh_token_hash = ?")
      .bind(tokenHash).run();
  }

  await audit(env, { action: "logout", userId, request });

  return clearRefreshCookie(json({ success: true, data: { message: "Logged out" } }, 200, origin));
}

// ─── /api/auth/me ───────────────────────────────────────────────

/** One tenant in /api/auth/me `organizations[]` (the tenant picker). */
export interface MeOrganizationSummary {
  id: number; name: string; slug: string; plan: string; role: string;
  primary_brand: { id: string; name: string; canonical_domain: string | null; logo_url: string | null } | null;
  /** Open alerts (tenant-dashboard definition); null unless the user has ≥ 2 orgs. */
  open_alerts: number | null;
  /** Number of brands the org monitors (org_brands rows); null unless the
   *  user has ≥ 2 orgs. */
  brand_count: number | null;
}

/** The `data` object of GET /api/auth/me (also returned as `data.me` by
 *  POST /api/auth/refresh and POST /api/auth/switch-org). */
export interface MePayload {
  id: string; email: string; name: string; role: string; status: string;
  created_at: string; last_login: string | null; last_active: string | null;
  display_name: string | null; timezone: string | null;
  theme_preference: string | null;
  accent_preference: string | null; base_preference: string | null;
  passkey_count: number;
  passkey_required: boolean;
  /** The token's org (its `org_id` claim), re-checked as an active seat in an
   *  active org; null for staff, no org, or a pending selection. */
  organization: { id: number; name: string; slug: string; plan: string; role: string } | null;
  /** Every active seat in an active org, most recently used first; [] for staff. */
  organizations: MeOrganizationSummary[];
  /** Non-staff with ≥ 1 org whose token carries no usable org: show the
   *  picker / call POST /api/auth/switch-org. */
  org_selection_required: boolean;
  /** Account preference: sign-in opens the last used tenant (users.tenant_open_last). */
  tenant_open_last: boolean;
}

/** Org context for buildMePayload. */
export interface MeOrgContext {
  /** The org the caller's access token was minted for (JWT `org_id`). */
  tokenOrgId: number | null;
  /** Pre-read memberships (refresh: from resolveActiveOrg); omitted → read here. */
  memberships?: ActiveMembership[];
}

/** D1's bound-parameter cap is 100; stay one under it per statement. */
const ME_ORG_IN_CHUNK = 99;

/**
 * Each org's primary brand (`org_brands.is_primary = 1`, else the org's
 * lowest `org_brands.id`) and brand count, in ONE statement per ≤ 99 orgs
 * (the count is a window over the same org_brands rows — no extra read).
 */
async function loadOrgBrandFacts(
  db: Pick<D1Database, "prepare">,
  orgIds: number[],
): Promise<Map<number, { primary: MeOrganizationSummary["primary_brand"]; count: number }>> {
  const out = new Map<number, { primary: MeOrganizationSummary["primary_brand"]; count: number }>();
  for (let i = 0; i < orgIds.length; i += ME_ORG_IN_CHUNK) {
    const chunk = orgIds.slice(i, i + ME_ORG_IN_CHUNK);
    const { results } = await db.prepare(
      `SELECT x.org_id, x.brand_count, b.id, b.name, b.canonical_domain, b.logo_url
         FROM (SELECT ob.org_id, ob.brand_id,
                      ROW_NUMBER() OVER (PARTITION BY ob.org_id
                                         ORDER BY COALESCE(ob.is_primary, 0) = 1 DESC, ob.id) AS rn,
                      COUNT(*) OVER (PARTITION BY ob.org_id) AS brand_count
                 FROM org_brands ob
                WHERE ob.org_id IN (${chunk.map(() => "?").join(", ")})) x
         LEFT JOIN brands b ON b.id = x.brand_id
        WHERE x.rn = 1`,
    ).bind(...chunk).all<{
      org_id: number; brand_count: number;
      id: string | null; name: string | null; canonical_domain: string | null; logo_url: string | null;
    }>();
    for (const r of results ?? []) {
      out.set(Number(r.org_id), {
        primary: r.id !== null && r.name !== null
          ? { id: String(r.id), name: r.name, canonical_domain: r.canonical_domain, logo_url: r.logo_url }
          : null,
        count: Number(r.brand_count) || 0,
      });
    }
  }
  return out;
}

/**
 * The tenant-picker summaries. The picker data (`primary_brand`,
 * `brand_count`, `open_alerts`) is computed only for a user with ≥ 2 orgs —
 * the picker is only shown then — so a single-org /me costs no extra read.
 * `open_alerts` goes through `cachedCount` (`count.alerts.open.org:<id>`,
 * TENANT_OPEN_ALERTS_TTL_S) with the tenant dashboard's open-alert predicate
 * (lib/tenant-open-alerts.ts). A failed count is null.
 */
async function buildOrgSummaries(env: Env, memberships: ActiveMembership[]): Promise<MeOrganizationSummary[]> {
  if (memberships.length === 0) return [];
  const picker = memberships.length >= 2;
  const facts = picker
    ? await loadOrgBrandFacts(store(env, "core"), memberships.map((m) => m.org_id))
    : new Map<number, { primary: MeOrganizationSummary["primary_brand"]; count: number }>();
  const counts: Array<number | null> = picker
    ? await Promise.all(memberships.map((m) =>
        cachedCount(env, tenantOpenAlertsCountKey(m.org_id), TENANT_OPEN_ALERTS_TTL_S,
          () => countTenantOpenAlerts(store(env, "core"), m.org_id)).catch(() => null)))
    : memberships.map(() => null);
  return memberships.map((m, i) => ({
    id: m.org_id,
    name: m.name,
    slug: m.slug,
    plan: m.plan,
    role: m.org_role,
    primary_brand: facts.get(m.org_id)?.primary ?? null,
    open_alerts: counts[i] ?? null,
    brand_count: picker ? (facts.get(m.org_id)?.count ?? 0) : null,
  }));
}

/**
 * Build the /api/auth/me payload for `userId`. Returns null when the user
 * row does not exist. `organization` is the token's org (`orgCtx.tokenOrgId`)
 * only while it is still an active seat in an active org — never "some"
 * membership — so it always agrees with the token's org claims.
 */
export async function buildMePayload(
  env: Env,
  userId: string,
  enrollOnly: boolean,
  orgCtx: MeOrgContext = { tokenOrgId: null },
): Promise<MePayload | null> {
  // Pulls the new profile-personalization fields (display_name,
  // timezone, theme_preference) added in 0119, the appearance pair
  // (accent_preference, base_preference) added in 0317, plus a derived
  // passkey_count via subquery so the client-side
  // FirstSignInPasskeyPrompt can self-gate without a second round-trip.
  const row = await store(env, "core").prepare(
    `SELECT
       u.id, u.email, u.name, u.role, u.status, u.created_at,
       u.last_login, u.last_active,
       u.display_name, u.timezone, u.theme_preference,
       u.accent_preference, u.base_preference, u.tenant_open_last,
       (SELECT COUNT(*) FROM passkeys WHERE user_id = u.id) AS passkey_count
     FROM users u WHERE u.id = ?`,
  ).bind(userId).first<{
    id: string; email: string; name: string; role: string; status: string;
    created_at: string; last_login: string | null; last_active: string | null;
    display_name: string | null; timezone: string | null;
    theme_preference: string | null;
    accent_preference: string | null; base_preference: string | null;
    tenant_open_last: number | null;
    passkey_count: number;
  }>();

  if (!row) return null;
  const { tenant_open_last: openLastRaw, ...user } = row;

  // Staff are global: no tenant list, no org (the lead-conversion placeholder
  // seat is not a tenant), no extra reads.
  const staff = isPlatformStaff(user.role);
  const memberships = staff ? [] : (orgCtx.memberships ?? await listActiveMemberships(store(env, "core"), userId));
  const org = staff || orgCtx.tokenOrgId === null
    ? null
    : memberships.find((m) => m.org_id === orgCtx.tokenOrgId) ?? null;

  return {
    ...user,
    // Convenient: clients that don't care about the override pick
    // up display_name first, name as the fallback. Existing callers
    // of `name` keep working unchanged.
    name: user.display_name ?? user.name,
    // H-3: true when this session is restricted to passkey enrollment
    // (privileged user signed in without a passkey). The SPA renders a
    // mandatory enrollment gate and blocks the rest of the app.
    passkey_required: enrollOnly,
    organization: org ? {
      id: org.org_id,
      name: org.name,
      slug: org.slug,
      plan: org.plan,
      role: org.org_role,
    } : null,
    organizations: await buildOrgSummaries(env, memberships),
    org_selection_required: !staff && org === null && memberships.length > 0,
    tenant_open_last: openLastRaw === 1,
  };
}

/** Parse a JWT `org_id` claim (a decimal string) into an org id, or null. */
export function tokenOrgIdOf(orgId: string | null | undefined): number | null {
  if (!orgId || !/^[1-9][0-9]{0,15}$/.test(orgId)) return null;
  return Number(orgId);
}

export async function handleMe(
  request: Request,
  env: Env,
  userId: string,
  enrollOnly = false,
  tokenOrgId: string | null = null,
): Promise<Response> {
  const origin = request.headers.get("Origin");
  const me = await buildMePayload(env, userId, enrollOnly, { tokenOrgId: tokenOrgIdOf(tokenOrgId) });
  if (!me) {
    return json({ success: false, error: "User not found" }, 404, origin);
  }
  return json({ success: true, data: me }, 200, origin);
}

// ─── POST /api/auth/switch-org ──────────────────────────────────

/** Below this much remaining access-token lifetime a switch is refused
 *  (401): the client refreshes through the cookie path, then switches. */
export const SWITCH_ORG_MIN_REMAINING_S = 60;

/**
 * Tenant switching, option B. Re-points the caller's refresh session at
 * another org they hold an active seat in and mints a fresh access token
 * for it. The refresh token is NOT rotated (the cookie stays valid); the
 * session's `active_org_id` is what later refreshes stick to.
 *
 * Body `{ org_id: number, remember?: boolean }`. `remember` (when sent)
 * writes users.tenant_open_last. Customers only: staff 403, enrollment-scoped
 * 403, no `sid` 400, not an active seat in an active org 404 (one response
 * for non-member / removed / deactivated / nonexistent).
 *
 * A switch NEVER extends a session (security review 2026-11-30): only a
 * bearer token is presented here, so
 *   - the minted token expires exactly when the presenting token does (its
 *     remaining lifetime; < SWITCH_ORG_MIN_REMAINING_S left → 401, the client
 *     refreshes through the cookie path first);
 *   - the session must be live by the SAME rules refresh enforces: not
 *     revoked, `expires_at` in the future, and younger than
 *     ABSOLUTE_SESSION_TTL (past it the session is revoked, as refresh does);
 *   - the session write re-checks the seat in SQL, so a seat removed (or an
 *     org deactivated) between the read and the write is a 404 and nothing
 *     is written.
 */
export async function handleSwitchOrg(request: Request, env: Env, ctx: AuthContext): Promise<Response> {
  const origin = request.headers.get("Origin");
  if (ctx.enrollOnly) {
    return json({ success: false, error: "passkey_enrollment_required" }, 403, origin);
  }
  if (isPlatformStaff(ctx.role)) {
    return json({ success: false, error: "Staff accounts do not switch organizations" }, 403, origin);
  }
  if (!ctx.sessionId) {
    return json({ success: false, error: "This token is not bound to a session" }, 400, origin);
  }

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return json({ success: false, error: "Invalid JSON body" }, 400, origin);
  }
  const b = (body && typeof body === "object" ? body : {}) as Record<string, unknown>;
  const orgId = b.org_id;
  if (typeof orgId !== "number" || !Number.isSafeInteger(orgId) || orgId <= 0) {
    return json({ success: false, error: "org_id must be a positive integer" }, 400, origin);
  }
  if (b.remember !== undefined && typeof b.remember !== "boolean") {
    return json({ success: false, error: "remember must be a boolean" }, 400, origin);
  }
  const remember = b.remember as boolean | undefined;

  const memberships = await listActiveMemberships(store(env, "core"), ctx.userId);
  const target = memberships.find((m) => m.org_id === orgId);
  if (!target) {
    return json({ success: false, error: "Not a member of this organization" }, 404, origin);
  }

  // The minted token never outlives the presenting one.
  const nowS = Math.floor(Date.now() / 1000);
  const tokenExp = typeof ctx.tokenExp === "number" ? ctx.tokenExp : 0;
  const remainingS = tokenExp - nowS;
  if (remainingS < SWITCH_ORG_MIN_REMAINING_S) {
    return json({ success: false, error: "Access token about to expire; refresh first" }, 401, origin);
  }

  // One batch, every write gated on (a) the session being live by refresh's
  // rules and (b) the seat still being an active seat in an active org —
  // re-checked here, not trusted from the read above.
  const ageModifier = `-${ABSOLUTE_SESSION_TTL} seconds`;
  const sessionLive = `id = ? AND user_id = ? AND revoked_at IS NULL
        AND expires_at > datetime('now') AND issued_at > datetime('now', ?)`;
  const seatLive = `EXISTS (SELECT 1 FROM org_members om JOIN organizations o ON o.id = om.org_id
        WHERE om.org_id = ? AND om.user_id = ? AND om.status = 'active' AND ${ACTIVE_ORG_SQL})`;
  const liveBinds = [ctx.sessionId, ctx.userId, ageModifier, orgId, ctx.userId];
  const core = store(env, "core");
  const statements = [
    core.prepare(
      `UPDATE sessions SET active_org_id = ? WHERE ${sessionLive} AND ${seatLive}`,
    ).bind(orgId, ...liveBinds),
    core.prepare(
      `UPDATE org_members SET last_active_at = datetime('now')
        WHERE org_id = ? AND user_id = ? AND status = 'active'
          AND EXISTS (SELECT 1 FROM sessions WHERE ${sessionLive}) AND ${seatLive}`,
    ).bind(orgId, ctx.userId, ...liveBinds),
  ];
  if (remember !== undefined) {
    statements.push(core.prepare(
      `UPDATE users SET tenant_open_last = ?
        WHERE id = ? AND EXISTS (SELECT 1 FROM sessions WHERE ${sessionLive}) AND ${seatLive}`,
    ).bind(remember ? 1 : 0, ctx.userId, ...liveBinds));
  }
  const results = await core.batch(statements);
  if (!Number(results[0]?.meta?.changes ?? 0)) {
    // Nothing was written. Tell a dead session (401) from a vanished seat (404).
    const sess = await core.prepare(
      `SELECT revoked_at,
              expires_at > datetime('now') AS not_expired,
              issued_at <= datetime('now', ?) AS too_old
         FROM sessions WHERE id = ? AND user_id = ?`,
    ).bind(ageModifier, ctx.sessionId, ctx.userId)
      .first<{ revoked_at: string | null; not_expired: number; too_old: number }>();
    if (!sess || sess.revoked_at !== null || !sess.not_expired) {
      return json({ success: false, error: "Session invalidated" }, 401, origin);
    }
    if (sess.too_old) {
      // Same as refresh past the absolute limit: end the session.
      await core.prepare("UPDATE sessions SET revoked_at = datetime('now') WHERE id = ? AND revoked_at IS NULL")
        .bind(ctx.sessionId).run();
      await audit(env, { action: "org_switch_absolute_limit", userId: ctx.userId, outcome: "failure", request });
      return json({ success: false, error: "Session expired. Please log in again." }, 401, origin);
    }
    return json({ success: false, error: "Not a member of this organization" }, 404, origin);
  }

  const orgScope = await loadOrgScopeForToken(core, ctx.role, orgId);
  const accessToken = await signJWT(
    {
      sub: ctx.userId,
      email: ctx.email,
      role: ctx.role,
      org_id: String(orgId),
      org_role: target.org_role,
      org_scope: orgScope,
      sid: ctx.sessionId,
    },
    env.JWT_SECRET,
    remainingS,
    // Exactly the presenting token's exp — never later, whatever the
    // handler's elapsed time (remainingS was measured before the batch).
    { absoluteExp: tokenExp },
  );

  // The seat was just stamped as the most recently used: same order a fresh
  // listActiveMemberships read would return, without the second read.
  const reordered = [target, ...memberships.filter((m) => m.org_id !== orgId)];
  const me = await buildMePayload(env, ctx.userId, false, { tokenOrgId: orgId, memberships: reordered });
  if (!me) {
    return json({ success: false, error: "User not found" }, 404, origin);
  }

  await audit(env, {
    action: "org_switch",
    userId: ctx.userId,
    resourceType: "organization",
    resourceId: String(orgId),
    details: { from_org_id: tokenOrgIdOf(ctx.orgId), to_org_id: orgId, remember: remember ?? null },
    request,
  });

  const response = json({
    success: true,
    // Remaining lifetime as of the response (the token's exp is fixed).
    data: { access_token: accessToken, expires_in: Math.max(0, tokenExp - Math.floor(Date.now() / 1000)), me },
  }, 200, origin);
  // Bearer token + profile in the body: never cacheable.
  response.headers.set("Cache-Control", "no-store");
  return response;
}

// ─── Internal helpers ───────────────────────────────────────────

/** Exported for test/no-tenant-staff.test.ts; production entry is the OAuth
 *  callback's invite branch (`__invite__:` state) above. */
export async function handleInviteAcceptance(
  request: Request,
  env: Env,
  googleUser: { sub: string; email: string; name: string },
  inviteToken: string,
  siteOrigin: string,
  workerCtx?: WaitUntilContext,
): Promise<Response> {
  const tokenHash = await hashToken(inviteToken);
  const invite = await env.DB.prepare(
    "SELECT id, email, role, status, expires_at, org_id, org_role FROM invitations WHERE token_hash = ? AND status = 'pending'",
  ).bind(tokenHash).first<{ id: string; email: string; role: string; status: string; expires_at: string; org_id: number | null; org_role: string | null }>();

  if (!invite) {
    await audit(env, { action: "invite_accept_invalid", details: { email: googleUser.email }, outcome: "failure", request });
    return redirectToLoginWithError(siteOrigin, "invite_invalid");
  }

  if (new Date(invite.expires_at) < new Date()) {
    await env.DB.prepare("UPDATE invitations SET status = 'expired' WHERE id = ?").bind(invite.id).run();
    return redirectToLoginWithError(siteOrigin, "invite_expired");
  }

  // Email must match invitation
  if (invite.email.toLowerCase() !== googleUser.email.toLowerCase()) {
    await audit(env, {
      action: "invite_email_mismatch",
      details: { expected: invite.email, got: googleUser.email },
      outcome: "denied",
      request,
    });
    return redirectToLoginWithError(siteOrigin, "invite_email_mismatch");
  }

  // Org suspension: refuse BEFORE any user row or seat is created. The invite
  // stays pending and works again once the org is reactivated. (A suspension
  // landing after this read seats the member in a suspended org; issueSession
  // then never resolves that org, and refuses the sign-in outright when it is
  // the user's only seat.)
  if (!(await isInviteOrgActive(store(env, "core"), invite.org_id))) {
    await audit(env, {
      action: "invite_accept_refused_org_suspended",
      resourceType: "invitation",
      resourceId: invite.id,
      details: { email: googleUser.email, org_id: invite.org_id },
      outcome: "denied",
      request,
    });
    return redirectToLoginWithError(siteOrigin, "org_suspended");
  }

  // Check if user already exists. Match email case-insensitively (users.email
  // is not unique and historical rows were stored as typed, e.g. `Bob@x.com`)
  // and read EVERY matching row: the staff guards below must see a staff row
  // even when another row for the same address is a client. LOWER(email)
  // bypasses idx_users_email; acceptable on this once-per-invite path over a
  // small table. The row reused for the account prefers the google_sub match,
  // then an exact email match, then the oldest.
  let userId: string;
  const { results: matches } = await env.DB.prepare(
    `SELECT id, role FROM users
     WHERE google_sub = ? OR LOWER(email) = LOWER(?)
     ORDER BY (google_sub = ?) DESC, (email = ?) DESC, created_at ASC`,
  ).bind(googleUser.sub, googleUser.email, googleUser.sub, googleUser.email)
    .all<{ id: string; role: string }>();
  const existing = matches[0] ?? null;

  // PR-F — no tenant-affiliated staff (owner decision 2026-10-03).
  // (a) An ORG invite (org_id set, role 'client') accepted by an existing
  //     staff account used to overwrite users.role with 'client', silently
  //     demoting the staff user. Refuse instead (if ANY matching row is
  //     staff); users.role is untouched and the invite stays pending.
  // (b) A STAFF invite accepted by an existing account that is an active
  //     customer-org member would create tenant-affiliated staff — the same
  //     state the admin role PATCH refuses. Refuse it too. The lead-conversion
  //     placeholder owner row (provisioned_by='lead_conversion') is the one
  //     allowed staff membership and is ignored — but only while its user is
  //     still staff (PLACEHOLDER_EXEMPT_SQL); a client's leftover placeholder
  //     is a real membership.
  const staffMatch = matches.find((m) => isPlatformStaff(m.role));
  if (invite.org_id && staffMatch) {
    await audit(env, {
      action: "invite_accept_refused_staff_account",
      userId: staffMatch.id,
      resourceType: "invitation",
      resourceId: invite.id,
      details: { email: googleUser.email, org_id: invite.org_id, existing_role: staffMatch.role },
      outcome: "denied",
      request,
    });
    return redirectToLoginWithError(siteOrigin, "invite_account_conflict");
  }
  // (c) An invite must never CHANGE an existing staff account's role. The
  //     write below overwrites users.role with invite.role, so a non-org
  //     invite minted by an `admin` (manage_invites) for a super_admin's
  //     email would demote them on acceptance — skipping the super_admin-only
  //     rule, the placeholder cleanup and the forced_logout of the admin user
  //     PATCH. Refuse whenever ANY matching row is staff with a different
  //     role; the role and the invite are untouched. Role changes for an
  //     existing staff account go through PATCH /api/admin/users/:id only.
  //     A same-role invite (re-linking a Google sub) still works.
  const staffRoleChange = matches.find((m) => isPlatformStaff(m.role) && m.role !== invite.role);
  if (staffRoleChange) {
    await audit(env, {
      action: "invite_accept_refused_staff_role_change",
      userId: staffRoleChange.id,
      resourceType: "invitation",
      resourceId: invite.id,
      details: { email: googleUser.email, existing_role: staffRoleChange.role, invite_role: invite.role },
      outcome: "denied",
      request,
    });
    return redirectToLoginWithError(siteOrigin, "invite_account_conflict");
  }
  if (matches.length > 0 && isPlatformStaff(invite.role)) {
    const membership = await env.DB.prepare(
      `SELECT om.user_id, om.org_id FROM org_members om
       WHERE om.user_id IN (SELECT id FROM users WHERE google_sub = ? OR LOWER(email) = LOWER(?))
         AND om.status = 'active' AND NOT (${PLACEHOLDER_EXEMPT_SQL})
       LIMIT 1`,
    ).bind(googleUser.sub, googleUser.email).first<{ user_id: string; org_id: number }>();
    if (membership) {
      await audit(env, {
        action: "invite_accept_refused_org_member",
        userId: membership.user_id,
        resourceType: "invitation",
        resourceId: invite.id,
        details: { email: googleUser.email, invite_role: invite.role, org_id: membership.org_id },
        outcome: "denied",
        request,
      });
      return redirectToLoginWithError(siteOrigin, "invite_account_conflict");
    }
  }

  if (existing) {
    userId = existing.id;
    // Update google_sub + role if needed. Only a non-staff account can reach
    // here with a different role (guard (c) above): client → staff.
    // Pinned to the role read above (optimistic concurrency): if an admin
    // changed it in between, the guards were decided on stale data — refuse.
    // A STAFF-role write also re-checks the no-tenant-staff rule IN SQL: an
    // active customer membership that landed after the pre-check above (a
    // concurrent org-invite acceptance) makes it match 0 rows.
    const staffWrite = isPlatformStaff(invite.role);
    const updated = await env.DB.prepare(
      `UPDATE users SET google_sub = ?, name = ?, role = ? WHERE id = ? AND role = ?` +
      (staffWrite ? ` AND NOT ${USER_HAS_CUSTOMER_MEMBERSHIP_SQL}` : ""),
    ).bind(googleUser.sub, googleUser.name, invite.role, userId, existing.role).run();
    if (!Number(updated.meta?.changes ?? 0)) {
      const now = await env.DB.prepare("SELECT role FROM users WHERE id = ?")
        .bind(userId).first<{ role: string }>();
      if (staffWrite && now?.role === existing.role) {
        // Role unchanged → the membership guard is what refused the write.
        await audit(env, {
          action: "invite_accept_refused_org_member",
          userId,
          resourceType: "invitation",
          resourceId: invite.id,
          details: { email: googleUser.email, invite_role: invite.role, concurrent: true },
          outcome: "denied",
          request,
        });
        return redirectToLoginWithError(siteOrigin, "invite_account_conflict");
      }
      await audit(env, {
        action: "invite_accept_refused_concurrent_change",
        userId,
        resourceType: "invitation",
        resourceId: invite.id,
        details: { email: googleUser.email, read_role: existing.role, invite_role: invite.role },
        outcome: "failure",
        request,
      });
      return redirectToLoginWithError(siteOrigin, "invite_changed");
    }
    if (existing.role !== invite.role) {
      // Same revocation as the admin role PATCH: the old tokens embed the old
      // role + org_scope. The stamp is one second in the past because the
      // session issued just below gets iat = now, and the gates reject
      // iat <= stamp — stamping `now` would revoke the new session too. The
      // residual (an old-role token minted within this same second) is the
      // same user, at the lower old role, for at most one access-token TTL.
      // A KV failure must not fail the sign-in; it is audited instead.
      try {
        await env.CACHE.put(
          `forced_logout:${userId}`,
          String(Math.floor(Date.now() / 1000) - 1),
          { expirationTtl: ABSOLUTE_SESSION_TTL },
        );
      } catch (err) {
        await audit(env, {
          action: "user_role_change_revocation_failed",
          userId,
          resourceType: "user",
          resourceId: userId,
          details: { via: "invite_acceptance", invitation_id: invite.id, previous_role: existing.role, new_role: invite.role, error: err instanceof Error ? err.message : String(err) },
          outcome: "failure",
          request,
        });
      }
    }
  } else {
    userId = crypto.randomUUID();
    await env.DB.prepare(
      `INSERT INTO users (id, google_sub, email, name, role, status, invited_by)
       VALUES (?, ?, ?, ?, ?, 'active', (SELECT invited_by FROM invitations WHERE id = ?))`,
    ).bind(userId, googleUser.sub, googleUser.email, googleUser.name, invite.role, invite.id).run();
  }

  // Create org membership if invite has org context. Runs BEFORE the invite
  // is marked accepted so a refusal below leaves it pending.
  let joinedOrgAsAlertOwner = false;
  if (invite.org_id) {
    // No tenant staff, enforced IN SQL: the staff guards above ran on an
    // earlier read, and a concurrent admin role PATCH can make this user
    // staff in between — then the INSERT selects no row. (INSERT OR IGNORE
    // also yields 0 rows for an existing (org_id, user_id) row, so a 0 is
    // attributed to the staff guard only if the user is staff now.)
    //
    // Read BEFORE the insert whether the org already had an active member
    // able to own backfilled alerts: if it did, its claim-time backfill
    // already ran with an owner and this acceptance must not re-queue every
    // brand. Only an alert-owner role needs the read.
    const inviteOrgRole = invite.org_role || "viewer";
    // A failed read must never fail sign-in: default to "no owner yet" —
    // re-queueing the org's brands is idempotent.
    let orgHadAlertOwner = true;
    if (ALERT_OWNER_ORG_ROLES.has(inviteOrgRole)) {
      try {
        orgHadAlertOwner = (await store(env, "core").prepare(
          `SELECT 1 AS x FROM org_members
            WHERE org_id = ? AND status = 'active' AND role IN ('owner', 'admin', 'analyst')
            LIMIT 1`,
        ).bind(invite.org_id).first<{ x: number }>()) !== null;
      } catch (err) {
        orgHadAlertOwner = false;
        logger.warn("invite_accept_alert_owner_read_failed", {
          org_id: invite.org_id, error: err instanceof Error ? err.message : String(err),
        });
      }
    }
    const inserted = await env.DB.prepare(`
      INSERT OR IGNORE INTO org_members (org_id, user_id, role, status, invited_by, invited_at, accepted_at, provisioned_by)
      SELECT ?, ?, ?, 'active', (SELECT invited_by FROM invitations WHERE id = ?), datetime('now'), datetime('now'), 'invite'
      WHERE NOT EXISTS (SELECT 1 FROM users WHERE id = ? AND role IN (${STAFF_ROLE_LIST_SQL}))
        AND EXISTS (SELECT 1 FROM organizations o WHERE o.id = ? AND ${ACTIVE_ORG_SQL})
    `).bind(invite.org_id, userId, invite.org_role || "viewer", invite.id, userId, invite.org_id).run();
    if (!Number(inserted.meta?.changes ?? 0)) {
      // Org suspended between the pre-check above and this INSERT: no seat
      // was written. Refuse before the placeholder cleanup, the invite update
      // and the alert-backfill queue below; the invite stays pending.
      if (!(await isInviteOrgActive(store(env, "core"), invite.org_id))) {
        await audit(env, {
          action: "invite_accept_refused_org_suspended",
          userId,
          resourceType: "invitation",
          resourceId: invite.id,
          details: { email: googleUser.email, org_id: invite.org_id, concurrent: true },
          outcome: "denied",
          request,
        });
        return redirectToLoginWithError(siteOrigin, "org_suspended");
      }
      const now = await env.DB.prepare("SELECT role FROM users WHERE id = ?")
        .bind(userId).first<{ role: string }>();
      if (now && isPlatformStaff(now.role)) {
        await audit(env, {
          action: "invite_accept_refused_staff_account",
          userId,
          resourceType: "invitation",
          resourceId: invite.id,
          details: { email: googleUser.email, org_id: invite.org_id, existing_role: now.role, concurrent: true },
          outcome: "denied",
          request,
        });
        return redirectToLoginWithError(siteOrigin, "invite_account_conflict");
      }
    }
    // A newly seated owner/admin/analyst can own backfilled alerts (the
    // owner lookup in lib/alert-backfill.ts) — see the scheduling below.
    joinedOrgAsAlertOwner = Number(inserted.meta?.changes ?? 0) > 0
      && ALERT_OWNER_ORG_ROLES.has(inviteOrgRole)
      && !orgHadAlertOwner;

    // Lead conversion (leadConversion.ts) seats the converting super_admin as
    // a TEMPORARY 'owner' (provisioned_by='lead_conversion') so the org has an
    // owner before the customer arrives. The first customer owner to accept
    // replaces it: deactivate the placeholder for THIS org only, and only once
    // the customer's own owner row is actually active (INSERT OR IGNORE above
    // can no-op on a stale row) so the org is never left owner-less.
    // Idempotent — later owner acceptances match no active placeholder row.
    if (invite.org_role === "owner" && !isPlatformStaff(invite.role)) {
      const removed = await env.DB.prepare(
        `UPDATE org_members SET status = 'removed', deprovisioned_at = datetime('now')
         WHERE org_id = ? AND provisioned_by = 'lead_conversion' AND status = 'active'
           AND EXISTS (SELECT 1 FROM org_members
                       WHERE org_id = ? AND user_id = ? AND role = 'owner' AND status = 'active')`,
      ).bind(invite.org_id, invite.org_id, userId).run();
      if ((removed.meta?.changes ?? 0) > 0) {
        await audit(env, {
          action: "lead_conversion_placeholder_removed",
          userId,
          resourceType: "organization",
          resourceId: String(invite.org_id),
          details: { invitation_id: invite.id, placeholders_removed: removed.meta.changes },
          request,
        });
      }
    }
  }

  // Mark invitation as accepted
  await env.DB.prepare("UPDATE invitations SET status = 'accepted', accepted_at = datetime('now') WHERE id = ?")
    .bind(invite.id).run();

  await audit(env, {
    action: "invite_accepted",
    userId,
    resourceType: "invitation",
    resourceId: invite.id,
    details: { role: invite.role, email: googleUser.email, org_id: invite.org_id },
    request,
  });

  // The org's claim-time alert backfill (org create / assign brand) is a
  // no-op while the org has no ACTIVE owner/admin/analyst member — the normal
  // state for an org staff created before inviting the customer admin. This
  // is that org's FIRST such member, so queue every org brand for Navigator's
  // bounded drain (lib/alert-backfill.ts): deferred, best-effort, idempotent.
  if (joinedOrgAsAlertOwner && invite.org_id) {
    await scheduleOrgAlertBackfill(env, workerCtx, invite.org_id, "invite_accept");
  }

  // Land in the org the user was just invited to (they may hold seats in
  // others): preferredOrgId wins over the last-used / picker rules.
  return issueSession(
    request, env, userId, googleUser.email, invite.role as UserRole, siteOrigin,
    undefined, "google_oauth", "redirect", invite.org_id ?? null,
  );
}

export type AuthMethod = "google_oauth" | "magic_link" | "passkey";

/** Mode controls the response shape:
 *   - 'redirect': 302 to siteOrigin + returnToPath + #token (used by OAuth
 *     callback + magic-link verify — both are top-level browser navigations).
 *   - 'json':     200 { success, data: { access_token, expires_in, return_to } }
 *     (used by passkey auth/finish — XHR caller navigates manually). */
export type IssueSessionMode = 'redirect' | 'json';

/** Scope marker for an enrollment-only restricted session (H-3). */
export const PASSKEY_ENROLL_SCOPE = "passkey_enroll" as const;

/** Roles that must hold (and authenticate with) a passkey for full access. */
export function isPrivilegedRole(role: UserRole): boolean {
  return role === "admin" || role === "super_admin";
}

/**
 * H-3 (AUTH_AUDIT_2026-06): decide whether a freshly-authenticated session
 * is restricted to passkey enrollment. Privileged users (admin/super_admin)
 * only get a full session when they signed in WITH a passkey; any other
 * method yields an enrollment-only session so they can register one and then
 * sign in with it. Non-privileged roles are never restricted.
 */
export function enrollScopeFor(role: UserRole, method: AuthMethod | null): typeof PASSKEY_ENROLL_SCOPE | undefined {
  return isPrivilegedRole(role) && method !== "passkey" ? PASSKEY_ENROLL_SCOPE : undefined;
}

export async function issueSession(
  request: Request,
  env: Env,
  userId: string,
  email: string,
  role: UserRole,
  siteOrigin: string,
  returnToPath?: string,
  method: AuthMethod = "google_oauth",
  mode: IssueSessionMode = "redirect",
  /** Land in this org when the user holds an active seat in it (invite
   *  acceptance passes the invited org). */
  preferredOrgId: number | null = null,
): Promise<Response> {
  // Active org (tenant switching, option B — lib/active-org.ts): the invited
  // org on invite acceptance, else the only org, else (several) the last
  // used one when the user opted in, else none + a pending selection. One
  // decision feeds org_id, org_role and org_scope. users.tenant_open_last is
  // read only when it can matter (several orgs).
  let activeOrg: ActiveMembership | null = null;
  if (!isPlatformStaff(role)) {
    const memberships = await listActiveMemberships(store(env, "core"), userId);
    let openLast = false;
    if (memberships.length > 1) {
      const pref = await store(env, "core").prepare("SELECT tenant_open_last FROM users WHERE id = ?")
        .bind(userId).first<{ tenant_open_last: number | null }>();
      openLast = pref?.tenant_open_last === 1;
    }
    activeOrg = pickActiveOrg(memberships, { preferredOrgId, openLast }).org;
    // Org suspension (lib/org-status.ts): a customer whose only seats are in
    // suspended orgs gets no session at all. Covers every sign-in path that
    // mints here (Google OAuth, magic link, passkey, invite acceptance). A
    // client with no seat anywhere is unchanged (signs in, sees no org).
    if (memberships.length === 0 && await hasOnlyInactiveOrgSeats(store(env, "core"), userId)) {
      await audit(env, { action: "login_refused_org_suspended", userId, details: { method }, outcome: "denied", request });
      if (mode === "json") {
        return json({ success: false, error: orgSuspendedError(), code: "org_suspended" }, 403, request.headers.get("Origin"));
      }
      return redirectToLoginWithError(siteOrigin, "org_suspended");
    }
  }
  const activeOrgId = activeOrg?.org_id ?? null;

  // Resolve scope once and embed in the JWT so the request hot path
  // never has to look it up again (saves 2 D1 queries per request).
  const orgScope = await loadOrgScopeForToken(store(env, "core"), role, activeOrgId);

  // H-3: privileged non-passkey logins are restricted to passkey enrollment.
  const enrollScope = enrollScopeFor(role, method);

  // Session id first: the access token carries it as `sid` so a per-device
  // revoke can reject this device's live access tokens (lib/forced-logout.ts).
  const sessionId = crypto.randomUUID();

  // Generate tokens
  const jwtPayload: Omit<import("../types").JWTPayload, "iat" | "exp"> = {
    sub: userId,
    email,
    role,
    org_id: activeOrg ? String(activeOrg.org_id) : undefined,
    org_role: activeOrg?.org_role ?? undefined,
    org_scope: orgScope,
    scope: enrollScope,
    sid: sessionId,
  };
  const accessToken = await signJWT(jwtPayload, env.JWT_SECRET, ACCESS_TOKEN_TTL);
  const refreshToken = generateRefreshToken();
  const refreshHash = await hashToken(refreshToken);

  // Create session record
  // L2: CF-Connecting-IP only — X-Forwarded-For is client-spoofable.
  const ip = request.headers.get("CF-Connecting-IP") ?? null;
  const ua = request.headers.get("User-Agent") ?? null;

  await env.DB.prepare(
    `INSERT INTO sessions (id, user_id, refresh_token_hash, expires_at, ip_address, user_agent, auth_method, active_org_id)
     VALUES (?, ?, ?, datetime('now', '+7 days'), ?, ?, ?, ?)`,
  ).bind(sessionId, userId, refreshHash, ip, ua, method, activeOrgId).run();

  // Update last_login, and stamp the resolved seat as the last used one.
  const core = store(env, "core");
  const loginWrites = [
    core.prepare("UPDATE users SET last_login = datetime('now'), last_active = datetime('now') WHERE id = ?")
      .bind(userId),
  ];
  if (activeOrgId !== null) {
    loginWrites.push(core.prepare(
      "UPDATE org_members SET last_active_at = datetime('now') WHERE org_id = ? AND user_id = ? AND status = 'active'",
    ).bind(activeOrgId, userId));
  }
  await core.batch(loginWrites);

  await audit(env, { action: "login", userId, details: { method }, request });

  // Phase D D2c rebadge gate (server-side backstop): customer-tenant
  // users (role='client') route to /tenant/ regardless of what
  // returnToPath was. The averrow-ops auth bootstrap ALSO redirects
  // these users client-side; this is the worker-side belt to the
  // SPA's suspenders so a client never lands inside /ops/ or the
  // legacy /observatory alias (which redirects to /ops anyway). Clients
  // only keep an explicit return_to if it's already a /tenant path.
  // The single return_to gate: anything that isn't a plain /ops or /tenant
  // path (fragment, encoded '#', '..', '\', protocol-relative, absolute URL,
  // legacy '/observatory') falls back to the role default.
  const returnTo = resolveReturnTo(returnToPath, role);

  if (mode === 'json') {
    // For AJAX callers (passkeys.ts on the SPA): JSON envelope, refresh
    // cookie still set via Set-Cookie. Caller does the navigation.
    const response = json({
      success: true,
      data: {
        access_token: accessToken,
        expires_in: ACCESS_TOKEN_TTL,
        return_to: returnTo,
      },
    }, 200, request.headers.get("Origin"));
    return setRefreshCookie(response, refreshToken, request);
  }

  // Redirect mode — browser-navigation entrypoints (OAuth callback,
  // magic-link verify). Drop the token in the URL hash so it never
  // hits an HTTP log.
  // Both React apps read `#token=` on load (shared AuthProvider
  // readTokensFromUrl), and resolveReturnTo only yields /ops or /tenant
  // paths, so the session always lands in an app. (The old /auth/callback
  // fallback was a legacy-SPA route that is no longer served — 404.)
  const redirectUrl = `${siteOrigin}${returnTo}#token=${accessToken}&expires_in=${ACCESS_TOKEN_TTL}`;
  const response = new Response(null, { status: 302, headers: { Location: redirectUrl } });
  return setRefreshCookie(response, refreshToken, request);
}

// ─── return_to validation ───────────────────────────────────────

/** A plain same-origin path into one of the two apps: no fragment, no '%'
 *  in the path (so no encoded '#' / '/' / '.'), no backslash, optional
 *  query of printable URL characters only (no '#', '\', spaces or control
 *  characters — a decoded CR/LF would make the Location header throw). The access token is appended as `#token=`, so
 *  a return_to that could carry its own fragment would let an attacker
 *  plant THEIR token ahead of ours (AuthProvider reads the first one). */
const SAFE_RETURN_TO = new RegExp(
  `^\\/(${OPS_BASE.slice(1)}|tenant)(\\/[A-Za-z0-9._~\\-/]*)?(\\?[A-Za-z0-9._~\\-/=&%+,:;@!$'()*]*)?$`,
);
const MAX_RETURN_TO_LENGTH = 200;

/** The validated path, or null. No role logic — see resolveReturnTo. */
export function validateReturnTo(raw: string | null | undefined): string | null {
  if (typeof raw !== "string" || raw.length === 0 || raw.length > MAX_RETURN_TO_LENGTH) return null;
  if (!SAFE_RETURN_TO.test(raw)) return null;
  const path = raw.split("?", 1)[0]!;
  if (path.split("/").some((seg) => seg === "." || seg === "..")) return null;
  // No empty segment ("/ops//evil.com"): same-origin, but never a path we mint.
  if (path.includes("//")) return null;
  return raw;
}

/** Where a fresh session lands: a valid return_to, else the role default
 *  (staff /ops/, client /tenant/). Clients never land in /ops — Phase D D2c
 *  server-side backstop to the ops SPA's own client redirect. */
export function resolveReturnTo(raw: string | null | undefined, role: UserRole): string {
  const fallback = role === "client" ? TENANT_HOME : OPS_HOME;
  const valid = validateReturnTo(raw);
  if (!valid) return fallback;
  if (role === "client" && !valid.startsWith("/tenant")) return fallback;
  return valid;
}

function setRefreshCookie(response: Response, refreshToken: string, request: Request): Response {
  const isSecure = new URL(request.url).protocol === "https:";
  const headers = new Headers(response.headers);
  headers.append(
    "Set-Cookie",
    `radar_refresh=${refreshToken}; HttpOnly; ${isSecure ? "Secure; " : ""}SameSite=Strict; Path=/api/auth; Max-Age=${REFRESH_TOKEN_TTL}`,
  );
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}

// ─── OAuth state cookie (H3 browser binding) ────────────────────
//
// Set at login initiation, holds sha256(state nonce). SameSite MUST
// be Lax (not Strict): the callback is a cross-site top-level
// navigation from accounts.google.com, and Strict cookies are not
// sent on cross-site navigations — the flow would always fail.
const OAUTH_STATE_COOKIE = "radar_oauth_state";

function oauthRedirectWithStateCookie(authUrl: string, stateHash: string, request: Request): Response {
  const isSecure = new URL(request.url).protocol === "https:";
  const headers = new Headers({ Location: authUrl });
  headers.append(
    "Set-Cookie",
    `${OAUTH_STATE_COOKIE}=${stateHash}; HttpOnly; ${isSecure ? "Secure; " : ""}SameSite=Lax; Path=/api/auth; Max-Age=600`,
  );
  return new Response(null, { status: 302, headers });
}

function clearOAuthStateCookie(response: Response, request: Request): Response {
  const isSecure = new URL(request.url).protocol === "https:";
  const headers = new Headers(response.headers);
  headers.append(
    "Set-Cookie",
    `${OAUTH_STATE_COOKIE}=; HttpOnly; ${isSecure ? "Secure; " : ""}SameSite=Lax; Path=/api/auth; Max-Age=0`,
  );
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}

function clearRefreshCookie(response: Response): Response {
  const headers = new Headers(response.headers);
  headers.append("Set-Cookie", "radar_refresh=; HttpOnly; Secure; SameSite=Strict; Path=/api/auth; Max-Age=0");
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}

/** The one sign-in page. The tenant app has no login of its own (its
 *  logged-out guard sends people to `/`, which routes here), and
 *  `issueSession` sends a `client` to /tenant/ after any sign-in, so every
 *  flow — staff, client invite, magic link — fails back to this page. */
export const LOGIN_PATH = `${OPS_BASE}/login`;

/** Every sign-in failure: 302 to the login page with a stable CODE from
 *  `@averrow/shared` `AUTH_ERROR_CODES`, never free text — the LoginPage
 *  maps the code to customer copy, and a URL-borne sentence would be a
 *  content-spoofing vector. (Replaces the old free-text redirect to the
 *  legacy SPA's `auth/error` route, which is no longer served — 404.) Origin is fixed by the caller:
 *  CANONICAL_ORIGIN for the Google callback, the request origin for the
 *  magic link — no `return_to` is followed on a failure. */
export function redirectToLoginWithError(origin: string, code: AuthErrorCode): Response {
  return new Response(null, {
    status: 302,
    headers: {
      Location: `${origin}${LOGIN_PATH}?error=${code}`,
      "Cache-Control": "no-store",
    },
  });
}

// ─── Magic-link sign-in ─────────────────────────────────────────
//
// Email-based passwordless flow for users without Google accounts. Mirrors
// the FarmTrack pattern (see AUTH_PWA_NOTIFICATIONS.md §1.3): the request
// endpoint always returns a benign success envelope so it can't be used to
// enumerate which emails have accounts on the platform. The verify endpoint
// mints a session via the same `issueSession` helper as the OAuth flow, so
// downstream JWT / refresh-cookie / org_scope behavior is identical.

interface MagicLinkRequestBody {
  email?: string;
  return_to?: string;
}

const GENERIC_REQUEST_RESPONSE = {
  success: true,
  message: "If an account exists for that email, a sign-in link has been sent.",
  expires_in_minutes: 30,
};

/** The slice of ExecutionContext the magic-link request needs (testable). */
export type WaitUntilContext = Pick<ExecutionContext, "waitUntil">;

/**
 * POST /api/auth/magic-link/request
 *
 * Anti-enumeration: the 200 body is identical for every address AND the
 * work awaited before responding is identical too — body validation and
 * the per-email rate limit only, neither of which depends on whether the
 * account exists. The account lookup, token row, Resend send and every
 * audit row run in `ctx.waitUntil` after the response is returned.
 * (Before this, the existing-account path awaited the Resend round trip
 * and the missing-account path did not, so response time revealed which
 * addresses have accounts. The per-email rate limit does NOT prevent
 * that — one probe per address is enough.)
 */
export async function handleMagicLinkRequest(
  request: Request,
  env: Env,
  ctx: WaitUntilContext,
): Promise<Response> {
  const origin = request.headers.get("Origin");
  try {
    const body = (await request.json().catch(() => ({}))) as MagicLinkRequestBody;
    const rawEmail = (body.email ?? "").trim().toLowerCase();
    if (!rawEmail || !rawEmail.includes("@")) {
      return json({ success: false, error: "A valid email is required." }, 400, origin);
    }

    const resendApiKey = env.RESEND_API_KEY;
    if (!resendApiKey) {
      // Log loudly so the operator notices the env gap; user gets the
      // generic envelope so they don't see the misconfiguration. Platform-
      // wide config, so it can't distinguish one address from another.
      console.error("[magic-link] RESEND_API_KEY not configured — request dropped");
      return json(GENERIC_REQUEST_RESPONSE, 200, origin);
    }

    // Per-email rate limit, applied before (and independent of) any account
    // lookup so a 429 says nothing about account existence. It bounds email
    // volume; it is NOT the timing defence — deferring every
    // account-dependent step (below) is.
    const retryAfter = await checkRateLimit(env, rawEmail);
    if (retryAfter !== null) {
      return json({
        success: false,
        error: `Too many requests. Try again in ${Math.ceil(retryAfter / 60)} minute(s).`,
      }, 429, origin);
    }

    // Everything account-dependent runs after the response is sent.
    ctx.waitUntil(deliverMagicLink(env, request, {
      email: rawEmail,
      resendApiKey,
      returnTo: sanitizeReturnTo(body.return_to),
      siteOrigin: new URL(request.url).origin,
    }));

    // Always the generic envelope — same body whether or not the account
    // exists, and whether or not the deferred send later succeeds.
    return json(GENERIC_REQUEST_RESPONSE, 200, origin);
  } catch (err) {
    console.error("[magic-link] request error:", err);
    return json(GENERIC_REQUEST_RESPONSE, 200, origin);
  }
}

interface DeferredMagicLink {
  email: string;
  resendApiKey: string;
  returnTo: string | null;
  siteOrigin: string;
}

/**
 * The deferred half of a magic-link request (runs in `ctx.waitUntil`):
 * account lookup → token row → Resend send → audit. Never rejects — every
 * failure is logged and audited, so the waitUntil promise can't surface as
 * an unhandled rejection.
 */
export async function deliverMagicLink(env: Env, request: Request, job: DeferredMagicLink): Promise<void> {
  try {
    const user = await env.DB.prepare(
      "SELECT id, status FROM users WHERE LOWER(email) = ?",
    ).bind(job.email).first<{ id: string; status: string }>();

    if (!user || user.status !== "active") {
      // Nothing is sent. Audit so a real human can investigate
      // suspicious patterns later.
      await audit(env, {
        action: "magic_link_request_no_account",
        details: { email: job.email },
        request,
      }).catch(() => {});
      return;
    }

    // Generate the token, hash it, persist the row, send the email.
    const token = generateMagicLinkToken();
    const tokenHash = await hashMagicLinkToken(token);
    // L2: CF-Connecting-IP only — X-Forwarded-For is client-spoofable.
    const ip = request.headers.get("CF-Connecting-IP") ?? null;
    const ua = request.headers.get("User-Agent") ?? null;

    await persistMagicLinkRow(env, {
      email: job.email,
      tokenHash,
      ip,
      userAgent: ua,
      returnTo: job.returnTo,
    });

    const signInUrl = `${job.siteOrigin}/api/auth/magic-link/${encodeURIComponent(token)}`;

    const sendResult = await sendMagicLinkEmail(job.resendApiKey, {
      recipientEmail: job.email,
      signInUrl,
      ipAddress: ip,
      userAgent: ua,
    });

    await audit(env, {
      action: sendResult.ok ? "magic_link_request_sent" : "magic_link_request_send_failed",
      userId: user.id,
      details: { email: job.email, error: sendResult.error },
      request,
    }).catch(() => {});
  } catch (err) {
    const error = err instanceof Error ? err.message : String(err);
    logger.error("magic_link_request_deferred_error", { error });
    await audit(env, {
      action: "magic_link_request_error",
      outcome: "failure",
      details: { email: job.email, error },
      request,
    }).catch(() => {});
  }
}

/** Map a non-valid inspection to its login error code. */
function magicLinkErrorCode(state: "missing" | "used" | "expired"): AuthErrorCode {
  return state === "expired" ? "link_expired" : "link_used_or_invalid";
}

/** Headers for every magic-link interstitial / verify response. */
const MAGIC_LINK_PAGE_HEADERS: Record<string, string> = {
  "Content-Type": "text/html; charset=utf-8",
  "Cache-Control": "no-store",
  "X-Robots-Tag": "noindex, nofollow",
};

/**
 * GET /api/auth/magic-link/:token — the link in the email.
 *
 * Validates the token WITHOUT consuming it and renders the interstitial
 * (templates/magic-link-confirm.ts) whose button POSTs the token to
 * /api/auth/magic-link/verify. Mail scanners that prefetch the link only
 * ever reach this read-only path, so the person's own click still works.
 * An unusable token → the login page with a code.
 */
export async function handleMagicLinkLanding(
  request: Request,
  env: Env,
  rawToken: string,
): Promise<Response> {
  const siteOrigin = new URL(request.url).origin;
  try {
    if (!rawToken) {
      return redirectToLoginWithError(siteOrigin, "invalid_link");
    }
    const inspection = await inspectMagicLinkByHash(env, await hashMagicLinkToken(rawToken));
    if (inspection.state !== "valid") {
      return redirectToLoginWithError(siteOrigin, magicLinkErrorCode(inspection.state));
    }
    return new Response(renderMagicLinkConfirmPage(rawToken, inspection.row.email), {
      status: 200,
      headers: MAGIC_LINK_PAGE_HEADERS,
    });
  } catch (err) {
    logger.error("magic_link_landing_error", { error: err instanceof Error ? err.message : String(err) });
    return redirectToLoginWithError(siteOrigin, "signin_failed");
  }
}

/** Login-CSRF guard for the consuming POST: a cross-site page must not be
 *  able to sign the visitor into the ATTACKER's account by auto-submitting
 *  the attacker's own token. Browsers send Origin on form POSTs and
 *  Sec-Fetch-Site on all modern engines; when either is present it must say
 *  same-origin. (Neither present = a non-browser client, which can't ride a
 *  victim's cookies anyway.) */
//
// `Origin: null` is what a browser sends when the page's referrer policy
// hides the origin (e.g. no-referrer); it carries no information, so it is
// accepted ONLY alongside `Sec-Fetch-Site: same-origin` (browser-set, not
// script-forgeable). The interstitial uses `strict-origin`, so real browsers
// send the site origin; the null branch is defence in depth.
export function isSameOriginPost(request: Request): boolean {
  const selfOrigin = new URL(request.url).origin;
  const origin = request.headers.get("Origin");
  const site = request.headers.get("Sec-Fetch-Site");
  if (site !== null && site !== "same-origin") return false;
  if (origin === "null") return site === "same-origin";
  if (origin !== null && origin !== selfOrigin) return false;
  return true;
}

/** Token from a form POST body (`token=`), or a JSON `{ token }`. */
async function readMagicLinkToken(request: Request): Promise<string> {
  const contentType = request.headers.get("Content-Type") ?? "";
  try {
    if (contentType.includes("application/json")) {
      const body: unknown = await request.json();
      if (body && typeof body === "object" && "token" in body) {
        const t = (body as { token: unknown }).token;
        return typeof t === "string" ? t : "";
      }
      return "";
    }
    const form = await request.formData();
    const t = form.get("token");
    return typeof t === "string" ? t : "";
  } catch {
    return "";
  }
}

/**
 * POST /api/auth/magic-link/verify — the interstitial's button.
 *
 * Consumes the single-use token (from the body, never the URL), mints the
 * session and 302s exactly as the old consuming GET did (refresh cookie +
 * `#token=` hash redirect via `issueSession`). Same audits as before.
 */
export async function handleMagicLinkVerify(
  request: Request,
  env: Env,
): Promise<Response> {
  const siteOrigin = new URL(request.url).origin;
  try {
    if (!isSameOriginPost(request)) {
      await audit(env, { action: "magic_link_verify_cross_site", outcome: "denied", request }).catch(() => {});
      return redirectToLoginWithError(siteOrigin, "signin_failed");
    }
    const rawToken = await readMagicLinkToken(request);
    if (!rawToken) {
      return redirectToLoginWithError(siteOrigin, "invalid_link");
    }
    const tokenHash = await hashMagicLinkToken(rawToken);
    const inspection = await inspectMagicLinkByHash(env, tokenHash);
    if (inspection.state !== "valid") {
      return redirectToLoginWithError(siteOrigin, magicLinkErrorCode(inspection.state));
    }
    const row = inspection.row;

    // Find the user — re-verify they still exist + are active. Email is
    // the source of truth on the magic-link row (we never store user_id
    // there, so a reused token after an account deletion can't mint a
    // session for the wrong account).
    const user = await env.DB.prepare(
      "SELECT id, email, role, status FROM users WHERE LOWER(email) = ?",
    ).bind(row.email).first<{ id: string; email: string; role: UserRole; status: string }>();

    if (!user || user.status !== "active") {
      await markMagicLinkUsed(env, row.id).catch(() => {});
      await audit(env, {
        action: "magic_link_verify_no_account",
        details: { email: row.email },
        request,
      }).catch(() => {});
      return redirectToLoginWithError(siteOrigin, "account_deactivated");
    }

    // Mark the token used FIRST so a simultaneous click can't double-spend:
    // the conditional UPDATE (`used_at IS NULL`) lets exactly one caller
    // consume it; the loser of a race gets the used-link error.
    if (!(await markMagicLinkUsed(env, row.id))) {
      return redirectToLoginWithError(siteOrigin, "link_used_or_invalid");
    }

    return issueSession(
      request,
      env,
      user.id,
      user.email,
      user.role,
      siteOrigin,
      row.return_to ?? undefined,
      "magic_link",
    );
  } catch (err) {
    console.error("[magic-link] verify error:", err);
    return redirectToLoginWithError(siteOrigin, "signin_failed");
  }
}

/** Same gate as issueSession (validateReturnTo): only plain /ops or /tenant
 *  paths are stored on the magic-link row. */
function sanitizeReturnTo(returnTo: string | undefined): string | null {
  return validateReturnTo(returnTo);
}

function parseCookies(cookieHeader: string): Record<string, string> {
  const cookies: Record<string, string> = {};
  for (const pair of cookieHeader.split(";")) {
    const [key, ...rest] = pair.trim().split("=");
    if (key) cookies[key] = rest.join("=");
  }
  return cookies;
}

// ─── Service-account JWT minting ────────────────────────────────
//
// Issues a long-lived JWT for the dedicated MCP service-account user,
// creating that user on first call. Auth is via AVERROW_INTERNAL_SECRET
// (NOT a user JWT) — same pattern as every other /api/internal/* handler.
//
// Design rationale:
//   - The averrow-mcp UI verification tools need to hit user-context
//     endpoints (/api/auth/me, /api/dashboard/overview, etc) which won't
//     accept the internal secret. They need a real user JWT.
//   - Storing a 12h JWT and rotating manually was unworkable.
//   - This endpoint mints a 90-day JWT for the service account; the MCP
//     calls it once, caches the JWT in KV, and re-mints when <7 days
//     remain. User intervention drops from "rotate every 12h" to never.
//
// Service user is identified by a fixed ID ("service_account_mcp") so
// the row is created once and reused. INSERT OR IGNORE keeps the call
// idempotent. The JWT carries the read-only `auditor` role (SECURITY_AUDIT
// O1) — a global-read seat that satisfies requireStaff/requireOrgMember but
// FAILS requireAdmin/requireSuperAdmin. That is sufficient for the GET-only
// smoke_test + assert_endpoint probes and denies the service token any
// super_admin-gated surface if it leaks. `auditor` isn't permitted by the
// users.role CHECK constraint, so the DB row stores a CHECK-valid staff
// placeholder while the minted JWT carries the real role (same discipline as
// the UI-preview path — see uiPreviewDbRole).

const SERVICE_ACCOUNT_ID = "service_account_mcp";
const SERVICE_ACCOUNT_EMAIL = "service-mcp@averrow.local";
const SERVICE_ACCOUNT_NAME = "MCP Service Account";
/** 30 days — short enough that a leaked token expires before becoming a
 *  long-running risk (tightened from 90d in SECURITY_AUDIT O1). The MCP
 *  re-mints when <7 days remain, so this re-mints roughly every ~23 days;
 *  on-demand minting means no operator burden. */
const SERVICE_JWT_TTL_SECONDS = 60 * 60 * 24 * 30;

export async function handleMintServiceJwt(request: Request, env: Env): Promise<Response> {
  const origin = request.headers.get("Origin");
  try {
    // Ensure the service-account user row exists. Idempotent on
    // repeated calls — INSERT OR IGNORE keys on the primary id. The row
    // stores a CHECK-valid staff placeholder ('analyst', via uiPreviewDbRole)
    // while the minted JWT carries the real `auditor` role — the row's role is
    // cosmetic for authz (requireAuth trusts the JWT claim, not the DB).
    // WARNING: never authorize on THIS row's DB role. The 'analyst' placeholder
    // carries edit_alerts + manage_takedowns; any future gate that reads the DB
    // role (roleHasPermission(dbRow.role, …) / role==='analyst') would silently
    // hand this service account mutation rights the read-only `auditor` JWT is
    // designed to deny. Authorize on ctx.role (JWT-derived) only. (appsec O1/F1)
    const serviceDbRole = uiPreviewDbRole("auditor"); // -> 'analyst'
    await env.DB.prepare(
      `INSERT OR IGNORE INTO users (id, email, name, role, status, created_at)
       VALUES (?, ?, ?, ?, 'active', datetime('now'))`,
    ).bind(SERVICE_ACCOUNT_ID, SERVICE_ACCOUNT_EMAIL, SERVICE_ACCOUNT_NAME, serviceDbRole).run();

    // One-time idempotent normalization: an EXISTING prod service row was
    // created with role='super_admin' before O1. The row role is cosmetic for
    // authz, but leaving a stored super_admin row is a latent risk, so
    // downgrade it to the placeholder. Row UPDATE, not a schema change.
    await env.DB.prepare(
      "UPDATE users SET role = ? WHERE id = ? AND role != ?",
    ).bind(serviceDbRole, SERVICE_ACCOUNT_ID, serviceDbRole).run();

    // Verify the user is active in case it was suspended manually after
    // creation. We don't want to hand out a JWT for a non-active user
    // since the auth middleware would reject it on the next request.
    const user = await env.DB.prepare(
      "SELECT status FROM users WHERE id = ?",
    ).bind(SERVICE_ACCOUNT_ID).first<{ status: string }>();
    if (!user || user.status !== "active") {
      return json(
        { success: false, error: "Service account is not active" },
        503,
        origin,
      );
    }

    // Mint a 30-day JWT. embeddedScope/org_scope is omitted — the `auditor`
    // role bypasses org scope via hasGlobalReadScope in middleware/auth.ts.
    const jwt = await signJWT(
      {
        sub: SERVICE_ACCOUNT_ID,
        email: SERVICE_ACCOUNT_EMAIL,
        role: "auditor",
      },
      env.JWT_SECRET,
      SERVICE_JWT_TTL_SECONDS,
    );

    const expiresAt = new Date(
      (Math.floor(Date.now() / 1000) + SERVICE_JWT_TTL_SECONDS) * 1000,
    ).toISOString();

    return json(
      {
        success: true,
        data: {
          jwt,
          expires_at: expiresAt,
          ttl_seconds: SERVICE_JWT_TTL_SECONDS,
          user_id: SERVICE_ACCOUNT_ID,
        },
      },
      200,
      origin,
    );
  } catch (err) {
    return json(
      { success: false, error: err instanceof Error ? err.message : String(err) },
      500,
      origin,
    );
  }
}

// ─── UI-preview JWT minting (Claude Code UI inspection) ─────────
//
// Mints a SHORT-LIVED, LOW-PRIVILEGE JWT so an automated agent (Claude
// Code) can load the live SPA and inspect the UI. Auth is via
// AVERROW_PREVIEW_SECRET (S1, Phase 1 PR-A — separated from
// AVERROW_INTERNAL_SECRET so the mint capability is a distinct grant), and
// strictly LESS powerful: the role is hard-capped (staff → auditor
// read-only, tenant → client) so it can NEVER mint an admin/mutation-
// capable token, and the TTL is hard-capped too.
//
// Inject the token by navigating a browser to the returned `preview_url`
// (`<origin>/ops/#token=…` or `/tenant/#token=…`) — the SPA's AuthProvider
// reads the hash, validates /api/auth/me, and boots.
//
// Kill switch (≤ about 75s):
//   UPDATE users SET status='suspended'
//     WHERE id IN ('claude_ui_staff','claude_ui_tenant');
//   requireAuth rejects once its status cache lapses — 60s KV trust window +
//   15s per-isolate memo (lib/auth-user-cache.ts; a manual SQL change is not
//   invalidated); add a
//   force-logout of each id for an immediate cut-off. Re-enable with
//   status='active' (non-active users are never cached, so that is instant).
// Full removal:
//   DELETE FROM org_members WHERE user_id='claude_ui_tenant';
//   DELETE FROM users WHERE id IN ('claude_ui_staff','claude_ui_tenant');

interface UiPreviewPreset {
  id: string;
  email: string;
  name: string;
  returnTo: string;
}
const UI_PREVIEW_STAFF: UiPreviewPreset = {
  id: "claude_ui_staff",
  email: "claude-ui-staff@averrow.local",
  name: "Claude UI Preview (Staff)",
  returnTo: OPS_HOME,
};
const UI_PREVIEW_TENANT: UiPreviewPreset = {
  id: "claude_ui_tenant",
  email: "claude-ui-tenant@averrow.local",
  name: "Claude UI Preview (Tenant)",
  returnTo: TENANT_HOME,
};
/** User ids of the shared UI-preview identities. Many minted preview tokens
 *  share each id, so self-service session mutations (logout-all,
 *  revoke-others, per-session revoke) are refused for them — a preview
 *  holder must not stamp forced_logout on the shared identity. */
export const UI_PREVIEW_USER_IDS: readonly string[] = [UI_PREVIEW_STAFF.id, UI_PREVIEW_TENANT.id];

/** Roles the staff preview may request. Restricted to `auditor` ONLY
 *  (S1, Phase 1 PR-A): the staff preview must be strictly read-only, and
 *  `analyst`/`admin` both carry mutation permissions (edit_alerts,
 *  manage_takedowns), so admitting them left an internal-secret →
 *  mutation-capable-mint escalation path. `super_admin` was already
 *  absent. Read-only global visibility comes from the `auditor` seat
 *  (AUTH_AUDIT_2026-06). */
export const UI_PREVIEW_STAFF_ROLES: UserRole[] = ["auditor"];
const UI_PREVIEW_DEFAULT_TTL_MIN = 60;
const UI_PREVIEW_MAX_TTL_MIN = 240;

/** The DB `users.role` value to persist for a given minted JWT role. `auditor`
 *  isn't permitted by the users.role CHECK constraint and rebuilding that
 *  table on D1 is unsafe (FK cascade), so the preview row stores a CHECK-valid
 *  placeholder ('analyst', still staff so the SPA doesn't bounce it to
 *  /tenant) while the minted JWT carries the real `auditor` role. Preview
 *  tokens are standalone (no refresh cookie), so the DB role is never read
 *  back to re-mint — only /api/auth/me surfaces it cosmetically. */
export function uiPreviewDbRole(jwtRole: UserRole): UserRole {
  return jwtRole === "auditor" ? "analyst" : jwtRole;
}

export async function handleMintUiPreviewJwt(request: Request, env: Env): Promise<Response> {
  const origin = request.headers.get("Origin");
  try {
    const url = new URL(request.url);
    const surface = url.searchParams.get("surface");
    if (surface !== "staff" && surface !== "tenant") {
      return json({ success: false, error: "surface must be 'staff' or 'tenant'" }, 400, origin);
    }

    // Resolve preset + role. Tenant is always 'client'; the staff preview
    // is locked to the read-only 'auditor' role (S1, Phase 1 PR-A) — no
    // mutation-capable role can be minted.
    const preset = surface === "staff" ? UI_PREVIEW_STAFF : UI_PREVIEW_TENANT;
    let role: UserRole;
    if (surface === "staff") {
      const roleParam = (url.searchParams.get("role") ?? "auditor") as UserRole;
      if (!UI_PREVIEW_STAFF_ROLES.includes(roleParam)) {
        return json({ success: false, error: "staff role must be 'auditor'" }, 400, origin);
      }
      role = roleParam;
    } else {
      role = "client";
    }
    // The JWT carries `role`; the DB row stores a CHECK-valid placeholder.
    const dbRole = uiPreviewDbRole(role);

    // TTL clamp.
    const reqTtl = parseInt(url.searchParams.get("ttl_minutes") ?? "", 10);
    const ttlMin = Number.isFinite(reqTtl) && reqTtl > 0
      ? Math.min(reqTtl, UI_PREVIEW_MAX_TTL_MIN)
      : UI_PREVIEW_DEFAULT_TTL_MIN;
    const ttlSec = ttlMin * 60;

    // Ensure the dedicated preview user exists. Does NOT auto-reactivate a
    // suspended user — the kill switch must hold across re-mints.
    await env.DB.prepare(
      `INSERT OR IGNORE INTO users (id, email, name, role, status, created_at)
       VALUES (?, ?, ?, ?, 'active', datetime('now'))`,
    ).bind(preset.id, preset.email, preset.name, dbRole).run();

    const existing = await env.DB.prepare("SELECT status, role FROM users WHERE id = ?")
      .bind(preset.id).first<{ status: string; role: string }>();
    if (!existing || existing.status !== "active") {
      return json({ success: false, error: "Preview user is suspended" }, 503, origin);
    }
    // Keep the stored (CHECK-valid) role in sync with the placeholder for the
    // requested JWT role. The JWT role is authoritative for access.
    if (existing.role !== dbRole) {
      await env.DB.prepare("UPDATE users SET role = ? WHERE id = ?").bind(dbRole, preset.id).run();
    }

    // Tenant preview: optionally scope to a real org so org-filtered pages
    // render real data. Adds an idempotent viewer membership.
    let orgIdNum: number | undefined;
    if (surface === "tenant") {
      const orgIdRaw = url.searchParams.get("org_id");
      if (orgIdRaw) {
        orgIdNum = parseInt(orgIdRaw, 10);
        if (!Number.isFinite(orgIdNum)) {
          return json({ success: false, error: "org_id must be numeric" }, 400, origin);
        }
        const org = await env.DB.prepare("SELECT id, status FROM organizations WHERE id = ?")
          .bind(orgIdNum).first<{ id: number; status: string | null }>();
        if (!org) return json({ success: false, error: "org_id not found" }, 404, origin);
        // A suspended org can't be previewed as a tenant (no seat is written).
        if (org.status !== "active") return json({ success: false, error: "org_id is suspended" }, 409, origin);
        // Upsert the seat for THIS org: a previously removed seat is
        // re-activated, and the role is forced back to 'viewer' (least
        // privilege — the preview seat is never more than a viewer).
        await env.DB.prepare(
          `INSERT INTO org_members (org_id, user_id, role, status, provisioned_by, invited_at, accepted_at)
           VALUES (?, ?, 'viewer', 'active', 'ui_preview', datetime('now'), datetime('now'))
           ON CONFLICT (org_id, user_id) DO UPDATE SET
             role = 'viewer', status = 'active', deprovisioned_at = NULL,
             accepted_at = COALESCE(org_members.accepted_at, datetime('now'))`,
        ).bind(orgIdNum, preset.id).run();
      }
    }

    // Resolve org context for the JWT so org-scoped queries work. With an
    // explicit org_id the token is for THAT org (the preview user may hold
    // seats in others); without one, its most recently used active seat.
    const core = store(env, "core");
    // Staff previews carry no org (staff are global — lib/active-org.ts rule 1).
    const membership = isPlatformStaff(role)
      ? null
      : orgIdNum !== undefined
      ? await core.prepare(`
          SELECT om.org_id, om.role AS org_role
          FROM org_members om
          JOIN organizations o ON o.id = om.org_id
          WHERE om.user_id = ? AND om.org_id = ? AND om.status = 'active'
          LIMIT 1
        `).bind(preset.id, orgIdNum).first<{ org_id: number; org_role: string }>()
      : ((await listActiveMemberships(core, preset.id))[0] ?? null);

    // The embedded brand scope is built from the SAME membership row as the
    // JWT's org_id, so the two can never disagree. Without an explicit
    // org_id the seat is the most recently used active one
    // (listActiveMemberships), never an unordered pick. Same shape as it:
    // staff → no scope (global); client without a seat → org 0, no brands.
    if (orgIdNum !== undefined && !membership) {
      return json({ success: false, error: "Preview seat for org_id is not active" }, 503, origin);
    }
    let orgScope: { org_id: number; brand_ids: string[] } | undefined;
    if (isPlatformStaff(role)) {
      orgScope = undefined;
    } else if (membership) {
      const brands = await core.prepare("SELECT brand_id FROM org_brands WHERE org_id = ?")
        .bind(membership.org_id).all<{ brand_id: string }>();
      orgScope = { org_id: membership.org_id, brand_ids: (brands.results ?? []).map((b) => b.brand_id) };
    } else {
      orgScope = { org_id: 0, brand_ids: [] };
    }

    const jwt = await signJWT(
      {
        sub: preset.id,
        email: preset.email,
        role,
        org_id: membership?.org_id?.toString() ?? undefined,
        org_role: membership?.org_role ?? undefined,
        org_scope: orgScope,
      },
      env.JWT_SECRET,
      ttlSec,
    );

    const siteOrigin = new URL(request.url).origin;
    const previewUrl = `${siteOrigin}${preset.returnTo}#token=${jwt}&expires_in=${ttlSec}`;
    const expiresAt = new Date((Math.floor(Date.now() / 1000) + ttlSec) * 1000).toISOString();

    await audit(env, {
      action: "ui_preview_jwt_minted",
      userId: preset.id,
      details: { surface, role, org_id: orgIdNum ?? null, ttl_minutes: ttlMin },
      request,
    }).catch(() => {});

    return json({
      success: true,
      data: {
        jwt,
        preview_url: previewUrl,
        expires_at: expiresAt,
        ttl_seconds: ttlSec,
        user_id: preset.id,
        role,
        surface,
        org_id: orgIdNum ?? null,
      },
    }, 200, origin);
  } catch (err) {
    return json(
      { success: false, error: err instanceof Error ? err.message : String(err) },
      500,
      origin,
    );
  }
}
