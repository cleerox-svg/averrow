/**
 * Organization suspension (owner request 2026-11-30, lib/org-status.ts).
 * Suspending an org (organizations.status = 'suspended') disables TENANT
 * access to it; the platform keeps monitoring its brands. Pinned here:
 *   - PATCH /api/admin/organizations/:orgId accepts only active | suspended,
 *     audits org_suspended / org_reactivated on an actual change only, drops
 *     the org_status:<id> KV key;
 *   - suspend revokes the live sessions of active NON-staff members: a
 *     single-org member gets a forced_logout ts stamp, a multi-org member
 *     loses only the sessions pointed at this org (refresh can't resume
 *     them), staff are untouched; a KV failure → 200 + revocation_pending;
 *   - requireOrgMember refuses a non-active route org (KV-cached, D1 fallback,
 *     fail closed when both fail);
 *   - sign-in is refused for a client whose only seats are suspended;
 *   - invitations to a suspended org can't be created, resent, validated,
 *     landed on, started or accepted — and acceptance creates nothing;
 *   - brand monitoring state (org_brands) is untouched.
 */
import { describe, it, expect, beforeEach } from "vitest";
import {
  hasSqlite, openDerivedDb, d1FromSqlite, fakeKv, type SqliteDb,
} from "./sqlite-d1-harness";
import { verifyJWT } from "../src/lib/jwt";
import { hashToken } from "../src/lib/hash";
import {
  issueSession, handleRefreshToken, handleInviteAcceptance, handleOAuthInviteLogin,
} from "../src/handlers/auth";
import { handleUpdateOrg, handleOrgInvite, handleResendOrgInvite } from "../src/handlers/organizations";
import { handleValidateInvite } from "../src/handlers/invites";
import { handleInviteLanding } from "../src/handlers/invite-landing";
import { requireAuth, requireOrgMember, isAuthContext, type AuthContext } from "../src/middleware/auth";
import { parseForcedLogout } from "../src/lib/forced-logout";
import {
  isOrgActive, orgStatusCacheKey, parseOrgStatusCache, hasOnlyInactiveOrgSeats, ORG_STATUS_CACHE_TTL,
} from "../src/lib/org-status";
import { AUTH_ERROR_CODES, AUTH_ERROR_COPY } from "@averrow/shared";
import type { Env, JWTPayload, UserRole } from "../src/types";

const SECRET = "test-secret-org-suspension";
const TABLES = [
  "users", "sessions", "org_members", "organizations", "org_brands", "passkeys",
  "brands", "alerts", "invitations",
];

interface AuditRow { action: string; userId: unknown; resourceId: unknown; details: Record<string, unknown> | null; outcome: unknown }
interface Rig { raw: SqliteDb; env: Env; kv: ReturnType<typeof fakeKv>; audits: AuditRow[] }

function makeRig(): Rig {
  const raw = openDerivedDb(TABLES);
  raw.exec(`
    INSERT INTO users (id, email, name, role, status) VALUES
      ('solo',  'solo@x.co',  'Solo',  'client', 'active'),
      ('multi', 'multi@x.co', 'Multi', 'client', 'active'),
      ('loner', 'loner@x.co', 'Loner', 'client', 'active'),
      ('root',  'root@averrow.com', 'Root', 'super_admin', 'active');
    INSERT INTO organizations (id, name, slug, plan, status) VALUES
      (1, 'Acme',   'acme',   'professional', 'active'),
      (2, 'Globex', 'globex', 'business',     'active');
    INSERT INTO org_members (org_id, user_id, role, status, last_active_at, provisioned_by) VALUES
      (1, 'solo',  'owner',  'active', NULL, 'invite'),
      (1, 'multi', 'admin',  'active', '2026-11-01 00:00:00', 'invite'),
      (2, 'multi', 'viewer', 'active', '2026-11-20 00:00:00', 'invite'),
      (1, 'root',  'owner',  'active', NULL, 'lead_conversion');
    INSERT INTO brands (id, name, canonical_domain) VALUES ('b_acme', 'Acme Corp', 'acme.com');
    INSERT INTO org_brands (id, org_id, brand_id, is_primary) VALUES (10, 1, 'b_acme', 1);
  `);
  const audits: AuditRow[] = [];
  const auditDb = {
    prepare() {
      return {
        bind(...args: unknown[]) {
          return {
            async run() {
              audits.push({
                action: String(args[2]), userId: args[1], resourceId: args[4],
                details: args[5] ? JSON.parse(String(args[5])) as Record<string, unknown> : null, outcome: args[8],
              });
              return { success: true };
            },
          };
        },
      };
    },
  };
  const kv = fakeKv();
  const env = {
    DB: d1FromSqlite(raw),
    AUDIT_DB: auditDb,
    CACHE: kv,
    JWT_SECRET: SECRET,
    GOOGLE_CLIENT_ID: "gid",
  } as unknown as Env;
  return { raw, env, kv, audits };
}

function q<T>(raw: SqliteDb, sql: string, ...args: unknown[]): T[] {
  return raw.prepare(sql).all(...(args as never[])) as T[];
}

interface Login { access: string; refresh: string; claims: JWTPayload; sid: string }

async function login(rig: Rig, userId: string, role: UserRole = "client", preferredOrgId: number | null = null): Promise<Login> {
  const res = await issueSession(new Request("https://averrow.com/api/auth/passkey/finish"), rig.env, userId,
    `${userId}@x.co`, role, "https://averrow.com", "/tenant/", "passkey", "json", preferredOrgId);
  expect(res.status).toBe(200);
  const access = ((await res.json()) as { data: { access_token: string } }).data.access_token;
  const refresh = /radar_refresh=([^;]+)/.exec(res.headers.get("Set-Cookie") ?? "")![1]!;
  const claims = (await verifyJWT(access, SECRET))!;
  return { access, refresh, claims, sid: String(claims.sid) };
}

function authed(path: string, access: string, init: RequestInit = {}): Request {
  return new Request(`https://averrow.com${path}`, {
    ...init, headers: { ...(init.headers as Record<string, string> | undefined), Authorization: `Bearer ${access}` },
  });
}

async function refreshStatus(rig: Rig, refresh: string): Promise<number> {
  const res = await handleRefreshToken(new Request("https://averrow.com/api/auth/refresh", {
    method: "POST", headers: { Cookie: `radar_refresh=${refresh}` },
  }), rig.env);
  return res.status;
}

async function authStatus(rig: Rig, access: string): Promise<number> {
  const ctx = await requireAuth(authed("/api/auth/me", access), rig.env);
  return isAuthContext(ctx) ? 200 : ctx.status;
}

async function orgRoute(rig: Rig, access: string, orgId: string): Promise<Response | AuthContext> {
  const req = authed(`/api/orgs/${orgId}/alerts`, access) as Request & { params: Record<string, string> };
  req.params = { orgId };
  return requireOrgMember(req, rig.env);
}

const rootCtx: AuthContext = {
  userId: "root", email: "root@averrow.com", role: "super_admin", orgId: null, orgRole: null,
  embeddedScope: undefined, enrollOnly: false,
} as AuthContext;

async function patchOrg(rig: Rig, orgId: string, body: unknown): Promise<Response> {
  return handleUpdateOrg(new Request(`https://averrow.com/api/admin/organizations/${orgId}`, {
    method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
  }), rig.env, orgId, rootCtx);
}

/** The invite error page HTML-escapes its message. */
function escapeHtmlText(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
}

function orgStatus(rig: Rig, id: number): string {
  return q<{ status: string }>(rig.raw, "SELECT status FROM organizations WHERE id = ?", id)[0]!.status;
}

const d = hasSqlite() ? describe : describe.skip;

d("PATCH /api/admin/organizations/:orgId — status", () => {
  let rig: Rig;
  beforeEach(() => { rig = makeRig(); });

  it("accepts only active | suspended (no 'deactivated'); unknown org is 404", async () => {
    for (const status of ["deactivated", "inactive", "", "SUSPENDED"]) {
      const res = await patchOrg(rig, "1", { status });
      expect(res.status).toBe(400);
    }
    expect(orgStatus(rig, 1)).toBe("active");
    expect((await patchOrg(rig, "999", { status: "suspended" })).status).toBe(404);
    expect(rig.audits.filter((a) => a.action.startsWith("org_"))).toEqual([]);
  });

  it("suspend: audit with previous status + signed-out ids, KV holds the NEW status, brands untouched", async () => {
    await rig.kv.put(orgStatusCacheKey(1), JSON.stringify({ status: "active", checked_at: Date.now() }));
    // A non-canonical id ("01") normalises to the same row and cache key.
    const res = await patchOrg(rig, "01", { status: "suspended" });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { data: { status: string }; revocation_pending?: boolean };
    expect(body.data.status).toBe("suspended");
    expect(body.revocation_pending).toBeUndefined();
    expect(parseOrgStatusCache(await rig.kv.get(orgStatusCacheKey(1)))).toEqual({ status: "suspended" });
    expect(rig.kv.store.has("org_status:01")).toBe(false);
    const row = rig.audits.find((a) => a.action === "org_suspended")!;
    expect(row.userId).toBe("root");
    expect(row.resourceId).toBe("1");
    expect(row.details).toMatchObject({
      previous_status: "active", new_status: "suspended", members_signed_out: 2,
      signed_out_user_ids_truncated: false,
    });
    expect([...(row.details!.signed_out_user_ids as string[])].sort()).toEqual(["multi", "solo"]);
    // The platform keeps monitoring: org_brands / members are not touched.
    expect(q(rig.raw, "SELECT brand_id FROM org_brands WHERE org_id = 1")).toEqual([{ brand_id: "b_acme" }]);
    expect(q(rig.raw, "SELECT COUNT(*) AS n FROM org_members WHERE org_id = 1 AND status = 'active'")).toEqual([{ n: 3 }]);
  });

  it("re-sending 'suspended' re-runs revocation (retry audit); 'active' on an active org audits nothing; reactivate", async () => {
    await patchOrg(rig, "1", { status: "suspended" });
    rig.audits.length = 0;
    // A session minted after the first suspend (e.g. a missed revocation).
    rig.raw.exec("UPDATE organizations SET status = 'active' WHERE id = 1");
    const late = await login(rig, "multi", "client", 1);
    rig.raw.exec("UPDATE organizations SET status = 'suspended' WHERE id = 1");
    rig.audits.length = 0;
    const retry = await patchOrg(rig, "1", { status: "suspended" });
    expect(retry.status).toBe(200);
    expect(rig.audits.map((a) => a.action)).toEqual(["org_suspension_revocation_retry"]);
    expect(rig.audits[0]!.details).toMatchObject({ previous_status: "suspended", new_status: "suspended" });
    expect(q(rig.raw, "SELECT revoked_at IS NOT NULL AS r FROM sessions WHERE id = ?", late.sid)).toEqual([{ r: 1 }]);

    await patchOrg(rig, "2", { status: "active" });
    expect(rig.audits.filter((a) => a.action.startsWith("org_") && a.resourceId === "2")).toEqual([]);

    rig.audits.length = 0;
    const res = await patchOrg(rig, "1", { status: "active" });
    expect(res.status).toBe(200);
    expect(orgStatus(rig, 1)).toBe("active");
    expect(parseOrgStatusCache(await rig.kv.get(orgStatusCacheKey(1)))).toEqual({ status: "active" });
    expect(rig.audits.find((a) => a.action === "org_reactivated")!.details)
      .toMatchObject({ previous_status: "suspended", new_status: "active" });
  });

  it("revokes: single-org member stamped, multi-org member only this org's sessions, staff untouched", async () => {
    const solo = await login(rig, "solo");
    const multiInAcme = await login(rig, "multi", "client", 1);
    const multiInGlobex = await login(rig, "multi", "client", 2);
    const root = await login(rig, "root", "super_admin");
    expect(multiInAcme.claims.org_id).toBe("1");
    expect(multiInGlobex.claims.org_id).toBe("2");

    // Issued in an earlier second than the stamp.
    await new Promise((r) => setTimeout(r, 1100));
    const res = await patchOrg(rig, "1", { status: "suspended" });
    expect(res.status).toBe(200);

    // solo: ts stamp → access token + refresh both dead.
    expect(parseForcedLogout(await rig.kv.get("forced_logout:solo"))!.ts).not.toBeNull();
    expect(await authStatus(rig, solo.access)).toBe(401);
    expect(await refreshStatus(rig, solo.refresh)).toBe(401);

    // multi: no blanket stamp; the Acme session is revoked in D1 and listed,
    // the Globex session keeps working (token + refresh).
    const multiState = parseForcedLogout(await rig.kv.get("forced_logout:multi"))!;
    expect(multiState.ts).toBeNull();
    expect(Object.keys(multiState.sids)).toEqual([multiInAcme.sid]);
    expect(q(rig.raw, "SELECT id FROM sessions WHERE user_id = 'multi' AND revoked_at IS NOT NULL"))
      .toEqual([{ id: multiInAcme.sid }]);
    expect(await authStatus(rig, multiInAcme.access)).toBe(401);
    expect(await refreshStatus(rig, multiInAcme.refresh)).toBe(401);
    // Even once the sid falls out of the KV list, revoked_at keeps refresh dead.
    await rig.kv.delete("forced_logout:multi");
    expect(await refreshStatus(rig, multiInAcme.refresh)).toBe(401);
    expect(await authStatus(rig, multiInGlobex.access)).toBe(200);
    expect(await refreshStatus(rig, multiInGlobex.refresh)).toBe(200);

    // Staff (the lead-conversion placeholder owner) is global: untouched.
    expect(await rig.kv.get("forced_logout:root")).toBeNull();
    expect(await authStatus(rig, root.access)).toBe(200);

    expect(rig.audits.find((a) => a.action === "org_suspended")!.details)
      .toMatchObject({ members_signed_out: 2, sessions_revoked: 1 });
  });

  it("a KV failure keeps the suspension and returns 200 + revocation_pending + audit", async () => {
    await login(rig, "solo");
    const failing = {
      ...rig.kv,
      get: rig.kv.get,
      delete: rig.kv.delete,
      put: async (key: string, value: string, opts?: unknown) => {
        if (key.startsWith("forced_logout:")) throw new Error("kv down");
        return (rig.kv.put as (k: string, v: string, o?: unknown) => Promise<void>)(key, value, opts);
      },
    };
    (rig.env as unknown as { CACHE: unknown }).CACHE = failing;
    const res = await patchOrg(rig, "1", { status: "suspended" });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { revocation_pending?: boolean; warning?: string };
    expect(body.revocation_pending).toBe(true);
    expect(body.warning).toMatch(/could not be revoked/);
    expect(orgStatus(rig, 1)).toBe("suspended");
    const fail = rig.audits.find((a) => a.action === "org_suspension_revocation_failed")!;
    expect(fail.outcome).toBe("failure");
    expect(JSON.stringify(fail.details)).toContain("solo");
  });
});

d("requireOrgMember — suspended route org", () => {
  let rig: Rig;
  beforeEach(() => { rig = makeRig(); });

  it("admits an active org, refuses it once suspended (token still names it)", async () => {
    const solo = await login(rig, "solo");
    expect(isAuthContext(await orgRoute(rig, solo.access, "1"))).toBe(true);
    // The status was cached on the first request.
    expect(parseOrgStatusCache(await rig.kv.get(orgStatusCacheKey(1)))).toEqual({ status: "active" });

    // A direct DB change is seen once the cache entry is dropped (the PATCH
    // drops it; an out-of-app change waits ≤ ORG_STATUS_CACHE_TTL).
    rig.raw.exec("UPDATE organizations SET status = 'suspended' WHERE id = 1");
    expect(isAuthContext(await orgRoute(rig, solo.access, "1"))).toBe(true);
    await rig.kv.delete(orgStatusCacheKey(1));
    const res = await orgRoute(rig, solo.access, "1") as Response;
    expect(res.status).toBe(403);
    expect(((await res.json()) as { error: string; code: string })).toEqual({
      success: false, error: AUTH_ERROR_COPY.org_suspended, code: "org_suspended",
    });
  });

  it("a stale cache entry past the trust window is ignored", async () => {
    rig.raw.exec("UPDATE organizations SET status = 'suspended' WHERE id = 1");
    await rig.kv.put(orgStatusCacheKey(1), JSON.stringify({
      status: "active", checked_at: Date.now() - (ORG_STATUS_CACHE_TTL + 5) * 1000,
    }));
    expect(await isOrgActive(rig.env, 1)).toBe(false);
  });

  it("KV read error falls through to D1; D1 failing too fails closed (503)", async () => {
    const solo = await login(rig, "solo");
    const kvGetThrows = { ...rig.kv, get: async (k: string) => {
      if (k.startsWith("org_status:")) throw new Error("kv down");
      return rig.kv.get(k);
    } };
    (rig.env as unknown as { CACHE: unknown }).CACHE = kvGetThrows;
    expect(isAuthContext(await orgRoute(rig, solo.access, "1"))).toBe(true);

    rig.kv.store.delete(orgStatusCacheKey(1));
    const realDb = rig.env.DB;
    (rig.env as unknown as { DB: unknown }).DB = {
      prepare(sql: string) {
        if (sql.includes("FROM organizations")) throw new Error("d1 down");
        return realDb.prepare(sql);
      },
      batch: realDb.batch.bind(realDb),
    };
    const res = await orgRoute(rig, solo.access, "1") as Response;
    expect(res.status).toBe(503);
  });

  it("global-read roles bypass (super_admin can still inspect a suspended org)", async () => {
    rig.raw.exec("UPDATE organizations SET status = 'suspended' WHERE id = 1");
    const root = await login(rig, "root", "super_admin");
    expect(isAuthContext(await orgRoute(rig, root.access, "1"))).toBe(true);
  });
});

d("sign-in with only suspended seats", () => {
  let rig: Rig;
  beforeEach(() => { rig = makeRig(); });

  it("org_suspended is a registered auth error code with customer copy", () => {
    expect(AUTH_ERROR_CODES).toContain("org_suspended");
    expect(AUTH_ERROR_COPY.org_suspended).toMatch(/suspended/);
  });

  it("redirect mode (OAuth / magic link) → login ?error=org_suspended, no session", async () => {
    rig.raw.exec("UPDATE organizations SET status = 'suspended' WHERE id = 1");
    expect(await hasOnlyInactiveOrgSeats(rig.env.DB, "solo")).toBe(true);
    const res = await issueSession(new Request("https://averrow.com/api/auth/callback"), rig.env, "solo",
      "solo@x.co", "client", "https://averrow.com", undefined, "google_oauth", "redirect");
    expect(res.status).toBe(302);
    expect(res.headers.get("Location")).toMatch(/\?error=org_suspended$/);
    expect(q(rig.raw, "SELECT id FROM sessions WHERE user_id = 'solo'")).toEqual([]);
    expect(rig.audits.find((a) => a.action === "login_refused_org_suspended")!.outcome).toBe("denied");
  });

  it("json mode (passkey) → 403 org_suspended", async () => {
    rig.raw.exec("UPDATE organizations SET status = 'suspended' WHERE id = 1");
    const res = await issueSession(new Request("https://averrow.com/api/auth/passkey/finish"), rig.env, "solo",
      "solo@x.co", "client", "https://averrow.com", "/tenant/", "passkey", "json");
    expect(res.status).toBe(403);
    expect(((await res.json()) as { code: string }).code).toBe("org_suspended");
  });

  it("a member with another active org signs in there; a seat-less client is unchanged", async () => {
    rig.raw.exec("UPDATE organizations SET status = 'suspended' WHERE id = 1");
    expect(await hasOnlyInactiveOrgSeats(rig.env.DB, "multi")).toBe(false);
    const multi = await login(rig, "multi");
    expect(multi.claims.org_id).toBe("2");
    expect(await hasOnlyInactiveOrgSeats(rig.env.DB, "loner")).toBe(false);
    const loner = await login(rig, "loner");
    expect(loner.claims.org_id).toBeUndefined();
  });

  it("reactivation restores sign-in", async () => {
    await patchOrg(rig, "1", { status: "suspended" });
    await patchOrg(rig, "1", { status: "active" });
    // The suspension's forced_logout stamp rejects iat <= its second.
    await new Promise((r) => setTimeout(r, 1100));
    const solo = await login(rig, "solo");
    expect(solo.claims.org_id).toBe("1");
    expect(isAuthContext(await orgRoute(rig, solo.access, "1"))).toBe(true);
  });
});

d("invitations to a suspended org", () => {
  let rig: Rig;
  const token = "invite-token-suspended";
  beforeEach(async () => {
    rig = makeRig();
    rig.raw.prepare(
      `INSERT INTO invitations (id, email, role, token_hash, invited_by, expires_at, org_id, org_role)
       VALUES ('inv', 'new@x.co', 'client', ?, 'root', ?, 1, 'viewer')`,
    ).run(await hashToken(token), new Date(Date.now() + 3_600_000).toISOString());
    rig.raw.exec("UPDATE organizations SET status = 'suspended' WHERE id = 1");
  });

  it("acceptance is refused before any user or seat is created; the invite stays pending", async () => {
    const res = await handleInviteAcceptance(new Request("https://averrow.com/api/auth/callback"), rig.env,
      { sub: "g-new", email: "new@x.co", name: "New" }, token, "https://averrow.com");
    expect(res.status).toBe(302);
    expect(res.headers.get("Location")).toMatch(/\?error=org_suspended$/);
    expect(q(rig.raw, "SELECT id FROM users WHERE email = 'new@x.co'")).toEqual([]);
    expect(q(rig.raw, "SELECT status FROM invitations WHERE id = 'inv'")).toEqual([{ status: "pending" }]);
    const row = rig.audits.find((a) => a.action === "invite_accept_refused_org_suspended")!;
    expect(row.resourceId).toBe("inv");
    expect(row.outcome).toBe("denied");

    // Reactivated → the same invite works.
    rig.raw.exec("UPDATE organizations SET status = 'active' WHERE id = 1");
    const ok = await handleInviteAcceptance(new Request("https://averrow.com/api/auth/callback"), rig.env,
      { sub: "g-new", email: "new@x.co", name: "New" }, token, "https://averrow.com");
    expect(ok.headers.get("Location")).toMatch(/#token=/);
  });

  it("validate, landing page and OAuth start report it unusable", async () => {
    const v = await handleValidateInvite(new Request("https://averrow.com/api/invites/validate"), rig.env, token);
    expect(v.status).toBe(409);
    expect(((await v.json()) as { code: string }).code).toBe("org_suspended");

    const landing = await handleInviteLanding(new Request(`https://averrow.com/invite?token=${token}`), rig.env);
    expect(landing.status).toBe(409);
    expect(await landing.text()).toContain(escapeHtmlText(AUTH_ERROR_COPY.org_suspended));

    const start = await handleOAuthInviteLogin(new Request(`https://averrow.com/api/auth/invite?token=${token}`), rig.env);
    expect(start.status).toBe(409);
    expect(q(rig.raw, "SELECT status FROM invitations WHERE id = 'inv'")).toEqual([{ status: "pending" }]);

    const refusals = rig.audits.filter((a) => a.action === "invite_refused_org_suspended");
    expect(refusals.map((a) => (a.details as { via: string }).via)).toEqual(["validate", "landing", "oauth_invite_start"]);
    for (const r of refusals) {
      expect(r.resourceId).toBe("inv");
      expect(r.outcome).toBe("denied");
    }
  });

  it("create and resend → 409 Organization is suspended (even for super_admin)", async () => {
    const create = await handleOrgInvite(new Request("https://averrow.com/api/orgs/1/invites", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email: "another@x.co", org_role: "viewer" }),
    }), rig.env, "1", rootCtx);
    expect(create.status).toBe(409);
    expect(((await create.json()) as { error: string }).error).toBe("Organization is suspended");
    expect(q(rig.raw, "SELECT COUNT(*) AS n FROM invitations")).toEqual([{ n: 1 }]);

    const tokenHashBefore = q<{ token_hash: string }>(rig.raw, "SELECT token_hash FROM invitations WHERE id = 'inv'")[0]!.token_hash;
    const resend = await handleResendOrgInvite(new Request("https://averrow.com/api/orgs/1/invites/inv/resend", {
      method: "POST",
    }), rig.env, "1", "inv", rootCtx);
    expect(resend.status).toBe(409);
    expect(q<{ token_hash: string }>(rig.raw, "SELECT token_hash FROM invitations WHERE id = 'inv'")[0]!.token_hash)
      .toBe(tokenHashBefore);

    const refusals = rig.audits.filter((a) => a.action === "invite_refused_org_suspended");
    expect(refusals.map((a) => [(a.details as { via: string }).via, a.userId, a.outcome]))
      .toEqual([["create", "root", "denied"], ["resend", "root", "denied"]]);
  });

  it("a suspension landing between the pre-check and the seat INSERT writes no seat, no placeholder removal, no backfill", async () => {
    // Owner invite: acceptance would normally deactivate the lead-conversion
    // placeholder (root) and queue the org's alert backfill.
    rig.raw.exec("UPDATE organizations SET status = 'active' WHERE id = 1");
    rig.raw.exec("UPDATE invitations SET org_role = 'owner' WHERE id = 'inv'");
    rig.raw.exec("DELETE FROM org_members WHERE org_id = 1 AND user_id IN ('solo', 'multi')");
    const realDb = rig.env.DB;
    (rig.env as unknown as { DB: unknown }).DB = {
      prepare(sql: string) {
        if (sql.includes("INSERT OR IGNORE INTO org_members")) {
          rig.raw.exec("UPDATE organizations SET status = 'suspended' WHERE id = 1");
        }
        return realDb.prepare(sql);
      },
      batch: realDb.batch.bind(realDb),
    };
    const res = await handleInviteAcceptance(new Request("https://averrow.com/api/auth/callback"), rig.env,
      { sub: "g-new", email: "new@x.co", name: "New" }, token, "https://averrow.com");
    expect(res.headers.get("Location")).toMatch(/\?error=org_suspended$/);
    expect(q(rig.raw, "SELECT COUNT(*) AS n FROM org_members WHERE org_id = 1 AND user_id <> 'root'")).toEqual([{ n: 0 }]);
    expect(q(rig.raw, "SELECT status FROM org_members WHERE org_id = 1 AND user_id = 'root'")).toEqual([{ status: "active" }]);
    expect(q(rig.raw, "SELECT status FROM invitations WHERE id = 'inv'")).toEqual([{ status: "pending" }]);
    expect([...rig.kv.store.keys()].filter((k) => k.startsWith("alert_backfill:"))).toEqual([]);
    expect(rig.audits.find((a) => a.action === "invite_accept_refused_org_suspended")!.details)
      .toMatchObject({ concurrent: true });
  });
});

d("refresh with only suspended seats (independent of forced_logout)", () => {
  let rig: Rig;
  beforeEach(() => { rig = makeRig(); });

  it("revokes the session and returns 403 org_suspended; a multi-org member refreshes into the other org", async () => {
    const solo = await login(rig, "solo");
    const multi = await login(rig, "multi", "client", 1);
    // Suspended out-of-band: no PATCH, so no forced_logout stamp / sid list.
    rig.raw.exec("UPDATE organizations SET status = 'suspended' WHERE id = 1");
    expect(await rig.kv.get("forced_logout:solo")).toBeNull();

    const res = await handleRefreshToken(new Request("https://averrow.com/api/auth/refresh", {
      method: "POST", headers: { Cookie: `radar_refresh=${solo.refresh}` },
    }), rig.env);
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ success: false, code: "org_suspended", error: AUTH_ERROR_COPY.org_suspended });
    expect(res.headers.get("Set-Cookie")).toMatch(/radar_refresh=;/);
    expect(q(rig.raw, "SELECT revoked_at IS NOT NULL AS r FROM sessions WHERE id = ?", solo.sid)).toEqual([{ r: 1 }]);
    expect(rig.audits.find((a) => a.action === "refresh_refused_org_suspended")!.outcome).toBe("denied");
    // Revoked for good: reactivating does not resurrect the session.
    rig.raw.exec("UPDATE organizations SET status = 'active' WHERE id = 1");
    expect(await refreshStatus(rig, solo.refresh)).toBe(401);

    rig.raw.exec("UPDATE organizations SET status = 'suspended' WHERE id = 1");
    expect(await refreshStatus(rig, multi.refresh)).toBe(200);
  });
});
