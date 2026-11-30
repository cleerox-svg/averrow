/**
 * Tenant switching, option B (migration 0340, lib/active-org.ts,
 * POST /api/auth/switch-org). Pinned here:
 *   - the resolver rules (staff / preferred / session / single / openLast /
 *     selection required / stale session org never jumps silently);
 *   - every minted token's org_id == org_scope.org_id == /me.organization.id;
 *   - refresh sticks to sessions.active_org_id, incl. after a removal;
 *   - switch-org 200 / 400 / 401 / 403 / 404 + the org_switch audit row;
 *   - invite acceptance lands in the invited org;
 *   - staff get organizations: [];
 *   - single-org users make no open-alert count reads;
 *   - a suspended org is never listed, resolved or switchable;
 *   - the /me open_alerts count is the tenant dashboard's definition;
 *   - no unordered `LIMIT 1` membership pick remains in the auth paths.
 */
import { describe, it, expect, beforeEach } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  hasSqlite, openDerivedDb, d1FromSqlite, fakeKv, type SqliteDb, type StatementLogEntry,
} from "./sqlite-d1-harness";
import { verifyJWT } from "../src/lib/jwt";
import { hashToken } from "../src/lib/hash";
import {
  issueSession, handleRefreshToken, handleMe, handleSwitchOrg, handleInviteAcceptance,
} from "../src/handlers/auth";
import { requireAuth, isAuthContext, type AuthContext } from "../src/middleware/auth";
import {
  pickActiveOrg, resolveActiveOrg, listActiveMemberships, ACTIVE_ORG_SQL, type ActiveMembership,
} from "../src/lib/active-org";
import { TENANT_OPEN_ALERTS_COUNT_SQL, countTenantOpenAlerts } from "../src/lib/tenant-open-alerts";
import type { Env, JWTPayload, UserRole } from "../src/types";

const SECRET = "test-secret-tenant-switch";
const TABLES = [
  "users", "sessions", "org_members", "organizations", "org_brands", "passkeys",
  "brands", "alerts", "invitations",
];

interface Rig { raw: SqliteDb; env: Env; audits: Array<{ action: string; details: unknown }>; log: StatementLogEntry[] }

function makeRig(): Rig {
  const raw = openDerivedDb(TABLES);
  raw.exec(`
    INSERT INTO users (id, email, name, role, status) VALUES
      ('multi',  'multi@x.co',  'Multi',  'client', 'active'),
      ('single', 'single@x.co', 'Single', 'client', 'active'),
      ('none',   'none@x.co',   'None',   'client', 'active'),
      ('root',   'root@averrow.com', 'Root', 'super_admin', 'active'),
      ('ana',    'ana@averrow.com',  'Ana',  'analyst', 'active');
    INSERT INTO organizations (id, name, slug, plan, status) VALUES
      (1, 'Acme',    'acme',    'professional', 'active'),
      (2, 'Globex',  'globex',  'business',     'active'),
      (3, 'Initech', 'initech', 'free',         'active'),
      (4, 'Gone',    'gone',    'free',         'suspended');
    INSERT INTO org_members (org_id, user_id, role, status, last_active_at) VALUES
      (1, 'multi',  'admin',  'active',  '2026-11-01 00:00:00'),
      (2, 'multi',  'viewer', 'active',  '2026-11-20 00:00:00'),
      (3, 'multi',  'owner',  'removed', '2026-11-29 00:00:00'),
      (4, 'multi',  'owner',  'active',  '2026-11-30 00:00:00'),
      (1, 'single', 'viewer', 'active',  NULL),
      (4, 'single', 'viewer', 'active',  '2026-11-30 00:00:00'),
      (1, 'root',   'owner',  'active',  NULL);
    INSERT INTO brands (id, name, canonical_domain, logo_url) VALUES
      ('b_acme', 'Acme Corp', 'acme.com', 'https://logo/acme.png'),
      ('b_acme2', 'Acme Two', 'acme2.com', NULL),
      ('b_globex', 'Globex', 'globex.com', NULL);
    INSERT INTO org_brands (id, org_id, brand_id, is_primary) VALUES
      (10, 1, 'b_acme2', 0),
      (11, 1, 'b_acme', 1),
      (12, 2, 'b_globex', 0);
  `);
  const audits: Rig["audits"] = [];
  const auditDb = {
    prepare() {
      return {
        bind(...args: unknown[]) {
          return {
            async run() {
              audits.push({ action: String(args[2]), details: args[5] ? JSON.parse(String(args[5])) : null });
              return { success: true };
            },
          };
        },
      };
    },
  };
  const log: StatementLogEntry[] = [];
  const env = {
    DB: d1FromSqlite(raw, { log }),
    AUDIT_DB: auditDb,
    CACHE: fakeKv(),
    JWT_SECRET: SECRET,
  } as unknown as Env;
  return { raw, env, audits, log };
}

function q<T>(raw: SqliteDb, sql: string, ...args: unknown[]): T[] {
  return raw.prepare(sql).all(...(args as never[])) as T[];
}

interface Login { access: string; refresh: string; claims: JWTPayload; sid: string }

async function login(rig: Rig, userId: string, role: UserRole, preferredOrgId: number | null = null): Promise<Login> {
  const res = await issueSession(new Request("https://averrow.com/api/auth/passkey/finish"), rig.env, userId,
    `${userId}@x.co`, role, "https://averrow.com", "/tenant/", "passkey", "json", preferredOrgId);
  expect(res.status).toBe(200);
  const access = ((await res.json()) as { data: { access_token: string } }).data.access_token;
  const refresh = /radar_refresh=([^;]+)/.exec(res.headers.get("Set-Cookie") ?? "")![1]!;
  const claims = (await verifyJWT(access, SECRET))!;
  return { access, refresh, claims, sid: String(claims.sid) };
}

async function meWith(rig: Rig, access: string): Promise<Record<string, unknown>> {
  const ctx = await ctxFor(rig, access);
  const res = await handleMe(new Request("https://averrow.com/api/auth/me"), rig.env, ctx.userId, ctx.enrollOnly, ctx.orgId);
  expect(res.status).toBe(200);
  return ((await res.json()) as { data: Record<string, unknown> }).data;
}

async function ctxFor(rig: Rig, access: string): Promise<AuthContext> {
  const ctx = await requireAuth(new Request("https://averrow.com/x", { headers: { Authorization: `Bearer ${access}` } }), rig.env);
  if (!isAuthContext(ctx)) throw new Error(`auth failed: ${ctx.status}`);
  return ctx;
}

async function refreshWith(rig: Rig, refresh: string): Promise<{ token: string; claims: JWTPayload; me: Record<string, unknown>; cookie: string }> {
  const res = await handleRefreshToken(new Request("https://averrow.com/api/auth/refresh", {
    method: "POST", headers: { Cookie: `radar_refresh=${refresh}` },
  }), rig.env);
  expect(res.status).toBe(200);
  const body = (await res.json()) as { data: { token: string; me: Record<string, unknown> } };
  const cookie = /radar_refresh=([^;]+)/.exec(res.headers.get("Set-Cookie") ?? "")![1]!;
  return { token: body.data.token, claims: (await verifyJWT(body.data.token, SECRET))!, me: body.data.me, cookie };
}

function switchReq(body: unknown, access?: string): Request {
  return new Request("https://averrow.com/api/auth/switch-org", {
    method: "POST",
    headers: { "Content-Type": "application/json", ...(access ? { Authorization: `Bearer ${access}` } : {}) },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
}

async function switchOrg(rig: Rig, l: Login, body: unknown): Promise<Response> {
  return handleSwitchOrg(switchReq(body, l.access), rig.env, await ctxFor(rig, l.access));
}

/** One token decision: org_id claim == org_scope.org_id == /me.organization.id. */
async function expectCoherent(rig: Rig, access: string, orgId: number | null): Promise<Record<string, unknown>> {
  const claims = (await verifyJWT(access, SECRET))!;
  const me = await meWith(rig, access);
  if (orgId === null) {
    expect(claims.org_id).toBeUndefined();
    expect(claims.org_scope).toEqual({ org_id: 0, brand_ids: [] });
    expect(me.organization).toBeNull();
  } else {
    expect(claims.org_id).toBe(String(orgId));
    expect(claims.org_scope?.org_id).toBe(orgId);
    expect((me.organization as { id: number }).id).toBe(orgId);
  }
  return me;
}

function m(org_id: number, last: string | null = null): ActiveMembership {
  return { org_id, org_role: "viewer", name: `o${org_id}`, slug: `o${org_id}`, plan: "free", last_active_at: last };
}

// ─── Resolver (pure) ────────────────────────────────────────────

describe("pickActiveOrg rules", () => {
  const two = [m(2, "2026-11-20"), m(1, "2026-11-01")];
  it("no memberships → none, no selection", () => {
    expect(pickActiveOrg([], { openLast: true })).toEqual({ org: null, selectionRequired: false });
  });
  it("preferred wins when it is a membership; ignored otherwise", () => {
    expect(pickActiveOrg(two, { preferredOrgId: 1, sessionOrgId: 2, openLast: true }).org?.org_id).toBe(1);
    expect(pickActiveOrg(two, { preferredOrgId: 99, sessionOrgId: 1, openLast: false }).org?.org_id).toBe(1);
  });
  it("valid session org sticks", () => {
    expect(pickActiveOrg(two, { sessionOrgId: 1, openLast: true }).org?.org_id).toBe(1);
  });
  it("exactly one membership → it (also when the session org went stale)", () => {
    expect(pickActiveOrg([m(5)], { openLast: false }).org?.org_id).toBe(5);
    expect(pickActiveOrg([m(5)], { sessionOrgId: 9, openLast: false }).org?.org_id).toBe(5);
  });
  it("several + openLast → first (last used); several without → selection required", () => {
    expect(pickActiveOrg(two, { openLast: true })).toEqual({ org: two[0], selectionRequired: false });
    expect(pickActiveOrg(two, { openLast: false })).toEqual({ org: null, selectionRequired: true });
  });
  it("several + stale session org → selection required even with openLast (no silent jump)", () => {
    expect(pickActiveOrg(two, { sessionOrgId: 9, openLast: true })).toEqual({ org: null, selectionRequired: true });
  });
});

describe("ACTIVE_ORG_SQL", () => {
  it("is the single deactivation filter", () => {
    expect(ACTIVE_ORG_SQL).toBe("o.status = 'active'");
  });
});

describe.skipIf(!hasSqlite())("resolveActiveOrg / listActiveMemberships", () => {
  let rig: Rig;
  beforeEach(() => { rig = makeRig(); });

  it("staff → null / false / [] with zero D1 reads", async () => {
    const forbidden = { prepare() { throw new Error("no reads for staff"); } } as unknown as D1Database;
    for (const role of ["super_admin", "admin", "analyst", "auditor"] as UserRole[]) {
      expect(await resolveActiveOrg(forbidden, "root", role, { openLast: true }))
        .toEqual({ org: null, selectionRequired: false, memberships: [] });
    }
  });

  it("orders by last_active_at DESC NULLS LAST then org id; excludes removed seats and suspended orgs", async () => {
    expect((await listActiveMemberships(rig.env.DB, "multi")).map((x) => x.org_id)).toEqual([2, 1]);
    rig.raw.exec("INSERT INTO organizations (id, name, slug, plan) VALUES (5, 'E', 'e', 'free'), (6, 'F', 'f', 'free')");
    rig.raw.exec("INSERT INTO org_members (org_id, user_id, role, status) VALUES (6, 'multi', 'viewer', 'active'), (5, 'multi', 'viewer', 'active')");
    expect((await listActiveMemberships(rig.env.DB, "multi")).map((x) => x.org_id)).toEqual([2, 1, 5, 6]);
  });
});

// ─── Login / refresh / me ───────────────────────────────────────

describe.skipIf(!hasSqlite())("login + /me + refresh", () => {
  let rig: Rig;
  beforeEach(() => { rig = makeRig(); });

  it("single-org user: resolves it, coherent claims, stamps the seat, no picker reads", async () => {
    const l = await login(rig, "single", "client");
    expect(q<{ active_org_id: number }>(rig.raw, "SELECT active_org_id FROM sessions WHERE id = ?", l.sid)[0]!.active_org_id).toBe(1);
    expect(q<{ last_active_at: string | null }>(rig.raw,
      "SELECT last_active_at FROM org_members WHERE org_id = 1 AND user_id = 'single'")[0]!.last_active_at).not.toBeNull();
    const me = await expectCoherent(rig, l.access, 1);
    // Suspended org 4 is not listed even though it is the most recent seat.
    // Picker data is not computed for a single org.
    expect(me.organizations).toEqual([{
      id: 1, name: "Acme", slug: "acme", plan: "professional", role: "viewer",
      primary_brand: null, open_alerts: null, brand_count: null,
    }]);
    expect(me.org_selection_required).toBe(false);
    expect(me.tenant_open_last).toBe(false);
  });

  it("/me statement count: single-org exactly 2 reads (user + memberships), staff 1", async () => {
    const single = await login(rig, "single", "client");
    const ctx = await ctxFor(rig, single.access);
    rig.log.length = 0;
    await handleMe(new Request("https://averrow.com/api/auth/me"), rig.env, ctx.userId, false, ctx.orgId);
    expect(rig.log.map((e) => e.sql.replace(/\s+/g, " ").slice(0, 40))).toHaveLength(2);
    expect(rig.log.some((e) => /FROM alerts|FROM org_brands/i.test(e.sql))).toBe(false);

    const staff = await login(rig, "root", "super_admin");
    const sctx = await ctxFor(rig, staff.access);
    rig.log.length = 0;
    await handleMe(new Request("https://averrow.com/api/auth/me"), rig.env, sctx.userId, false, sctx.orgId);
    expect(rig.log).toHaveLength(1);
  });

  it("multi-org user without the preference: no org, selection required, picker data with open alerts", async () => {
    rig.raw.exec(`
      INSERT INTO alerts (id, user_id, brand_id, alert_type, severity, title, summary, status, org_id) VALUES
        ('a1', 'multi', 'b_acme',   'phishing_detected', 'high', 't', 's', 'new',          NULL),
        ('a2', 'multi', 'b_acme2',  'phishing_detected', 'high', 't', 's', 'investigating', 1),
        ('a3', 'multi', 'b_acme',   'phishing_detected', 'high', 't', 's', 'resolved',      NULL),
        ('a4', 'multi', 'b_acme',   'phishing_detected', 'high', 't', 's', 'new',           2),
        ('a5', 'multi', 'b_globex', 'phishing_detected', 'high', 't', 's', 'acknowledged',  NULL);
    `);
    const l = await login(rig, "multi", "client");
    expect(q<{ active_org_id: number | null }>(rig.raw, "SELECT active_org_id FROM sessions WHERE id = ?", l.sid)[0]!.active_org_id).toBeNull();
    const me = await expectCoherent(rig, l.access, null);
    expect(me.org_selection_required).toBe(true);
    const orgs = me.organizations as Array<{ id: number; open_alerts: number | null; primary_brand: { id: string } | null }>;
    expect(orgs.map((o) => o.id)).toEqual([2, 1]);
    // Primary: is_primary row, else lowest org_brands.id.
    expect(orgs[0]!.primary_brand?.id).toBe("b_globex");
    expect(orgs[1]!.primary_brand?.id).toBe("b_acme");
    expect(orgs.map((o) => (o as unknown as { brand_count: number | null }).brand_count)).toEqual([1, 2]);
    // Exactly the tenant dashboard definition.
    expect(orgs.find((o) => o.id === 1)!.open_alerts).toBe(await countTenantOpenAlerts(rig.env.DB, 1));
    expect(orgs.find((o) => o.id === 1)!.open_alerts).toBe(2);
    expect(orgs.find((o) => o.id === 2)!.open_alerts).toBe(1);
  });

  it("multi-org user with tenant_open_last: opens the last used org", async () => {
    rig.raw.exec("UPDATE users SET tenant_open_last = 1 WHERE id = 'multi'");
    const l = await login(rig, "multi", "client");
    const me = await expectCoherent(rig, l.access, 2);
    expect(me.tenant_open_last).toBe(true);
    expect(me.org_selection_required).toBe(false);
  });

  it("staff (incl. a placeholder seat): organizations [], no org claims", async () => {
    const l = await login(rig, "root", "super_admin");
    expect(l.claims.org_id).toBeUndefined();
    expect(l.claims.org_scope).toBeUndefined();
    const me = await meWith(rig, l.access);
    expect(me.organizations).toEqual([]);
    expect(me.organization).toBeNull();
    expect(me.org_selection_required).toBe(false);
  });

  it("user with no membership: no org, no selection", async () => {
    const l = await login(rig, "none", "client");
    const me = await expectCoherent(rig, l.access, null);
    expect(me.organizations).toEqual([]);
    expect(me.org_selection_required).toBe(false);
  });

  it("refresh sticks to the session org; after removal with ≥2 orgs left → selection required, marker kept", async () => {
    rig.raw.exec("INSERT INTO org_members (org_id, user_id, role, status) VALUES (3, 'single', 'viewer', 'active')");
    rig.raw.exec("UPDATE org_members SET status = 'active' WHERE org_id = 3 AND user_id = 'multi'");
    const l = await login(rig, "multi", "client", 1);
    expect(l.claims.org_id).toBe("1");

    // Last-used order would now say 3; the session stays in 1.
    const r1 = await refreshWith(rig, l.refresh);
    expect(r1.claims.org_id).toBe("1");
    expect(r1.claims.org_scope?.org_id).toBe(1);
    expect((r1.me.organization as { id: number }).id).toBe(1);

    rig.raw.exec("UPDATE org_members SET status = 'removed' WHERE org_id = 1 AND user_id = 'multi'");
    rig.raw.exec("UPDATE users SET tenant_open_last = 1 WHERE id = 'multi'");
    // Even with tenant_open_last now set, the stale session org must not jump.
    const r2res = await handleRefreshToken(new Request("https://averrow.com/api/auth/refresh", {
      method: "POST", headers: { Cookie: `radar_refresh=${l.refresh}` },
    }), rig.env);
    // l.refresh was rotated by r1 but is inside the 15 s grace window → adopted.
    expect(r2res.status).toBe(200);
    const r2 = (await r2res.json()) as { data: { token: string; me: Record<string, unknown> } };
    const c2 = (await verifyJWT(r2.data.token, SECRET))!;
    expect(c2.org_id).toBeUndefined();
    expect(c2.org_scope).toEqual({ org_id: 0, brand_ids: [] });
    expect(r2.data.me.organization).toBeNull();
    expect(r2.data.me.org_selection_required).toBe(true);
    // The stale id stays as the pending-selection marker.
    expect(q<{ active_org_id: number | null }>(rig.raw, "SELECT active_org_id FROM sessions WHERE id = ?", l.sid)[0]!.active_org_id).toBe(1);

    // Two more consecutive refreshes with tenant_open_last on: still no silent jump.
    const cookie2 = /radar_refresh=([^;]+)/.exec(r2res.headers.get("Set-Cookie") ?? "")![1]!;
    const r3 = await refreshWith(rig, cookie2);
    expect(r3.claims.org_id).toBeUndefined();
    expect(r3.me.org_selection_required).toBe(true);
    const r4 = await refreshWith(rig, r3.cookie);
    expect(r4.claims.org_id).toBeUndefined();
    expect(r4.me.org_selection_required).toBe(true);

    // switch-org resolves it; the next refresh sticks to the choice.
    const sw = await handleSwitchOrg(switchReq({ org_id: 3 }, r4.token), rig.env, await ctxFor(rig, r4.token));
    expect(sw.status).toBe(200);
    const r5 = await refreshWith(rig, r4.cookie);
    expect(r5.claims.org_id).toBe("3");
  });

  it("refresh after removal with one org left → that org", async () => {
    const l = await login(rig, "multi", "client", 1);
    rig.raw.exec("UPDATE org_members SET status = 'removed' WHERE org_id = 1 AND user_id = 'multi'");
    const r = await refreshWith(rig, l.refresh);
    expect(r.claims.org_id).toBe("2");
    expect(r.claims.org_scope?.org_id).toBe(2);
    expect((r.me.organization as { id: number }).id).toBe(2);
  });

  it("a stale token org (removed seat) is not reported by /me", async () => {
    const l = await login(rig, "multi", "client", 1);
    rig.raw.exec("UPDATE org_members SET status = 'removed' WHERE org_id = 1 AND user_id = 'multi'");
    const me = await meWith(rig, l.access);
    expect(me.organization).toBeNull();
    expect(me.org_selection_required).toBe(true);
  });
});

// ─── switch-org ─────────────────────────────────────────────────

describe.skipIf(!hasSqlite())("POST /api/auth/switch-org", () => {
  let rig: Rig;
  beforeEach(() => { rig = makeRig(); });

  it("switches: coherent token, session + seat updated, audited, refresh sticks; no cookie rotation", async () => {
    const l = await login(rig, "multi", "client");
    const res = await switchOrg(rig, l, { org_id: 1 });
    expect(res.status).toBe(200);
    expect(res.headers.get("Cache-Control")).toBe("no-store");
    expect(res.headers.get("Set-Cookie")).toBeNull();
    const body = (await res.json()) as { success: boolean; data: { access_token: string; expires_in: number; me: Record<string, unknown> } };
    expect(Object.keys(body.data)).toEqual(["access_token", "expires_in", "me"]);
    const claims = (await verifyJWT(body.data.access_token, SECRET))!;
    expect(claims.sid).toBe(l.sid);
    expect(claims.org_role).toBe("admin");
    expect((body.data.me.organization as { id: number }).id).toBe(1);
    expect(body.data.me.org_selection_required).toBe(false);
    await expectCoherent(rig, body.data.access_token, 1);
    expect(q<{ active_org_id: number }>(rig.raw, "SELECT active_org_id FROM sessions WHERE id = ?", l.sid)[0]!.active_org_id).toBe(1);
    // Seat stamped → now the most recently used.
    expect((await listActiveMemberships(rig.env.DB, "multi"))[0]!.org_id).toBe(1);
    expect(q<{ tenant_open_last: number }>(rig.raw, "SELECT tenant_open_last FROM users WHERE id = 'multi'")[0]!.tenant_open_last).toBe(0);
    expect(rig.audits.find((a) => a.action === "org_switch")?.details)
      .toEqual({ from_org_id: null, to_org_id: 1, remember: null });

    const r = await refreshWith(rig, l.refresh);
    expect(r.claims.org_id).toBe("1");
  });

  it("remember writes users.tenant_open_last (true and false)", async () => {
    const l = await login(rig, "multi", "client");
    expect((await switchOrg(rig, l, { org_id: 2, remember: true })).status).toBe(200);
    expect(q<{ tenant_open_last: number }>(rig.raw, "SELECT tenant_open_last FROM users WHERE id = 'multi'")[0]!.tenant_open_last).toBe(1);
    expect((await switchOrg(rig, l, { org_id: 1, remember: false })).status).toBe(200);
    expect(q<{ tenant_open_last: number }>(rig.raw, "SELECT tenant_open_last FROM users WHERE id = 'multi'")[0]!.tenant_open_last).toBe(0);
    const audit = rig.audits.filter((a) => a.action === "org_switch").map((a) => a.details);
    expect(audit).toEqual([
      { from_org_id: null, to_org_id: 2, remember: true },
      { from_org_id: null, to_org_id: 1, remember: false },
    ]);
  });

  it("404 (one response) for non-member, removed seat, suspended org, nonexistent org", async () => {
    const l = await login(rig, "multi", "client");
    rig.raw.exec("INSERT INTO organizations (id, name, slug) VALUES (8, 'Other', 'other')");
    const bodies = new Set<string>();
    for (const org_id of [8, 3, 4, 999]) {
      const res = await switchOrg(rig, l, { org_id });
      expect(res.status, String(org_id)).toBe(404);
      bodies.add(await res.text());
    }
    expect([...bodies]).toEqual([JSON.stringify({ success: false, error: "Not a member of this organization" })]);
    expect(q<{ active_org_id: number | null }>(rig.raw, "SELECT active_org_id FROM sessions WHERE id = ?", l.sid)[0]!.active_org_id).toBeNull();
    expect(rig.audits.some((a) => a.action === "org_switch")).toBe(false);
  });

  it("401 when the session was revoked; nothing else is written", async () => {
    const l = await login(rig, "multi", "client");
    rig.raw.prepare("UPDATE sessions SET revoked_at = datetime('now') WHERE id = ?").run(l.sid);
    const res = await switchOrg(rig, l, { org_id: 1, remember: true });
    expect(res.status).toBe(401);
    expect(q<{ tenant_open_last: number }>(rig.raw, "SELECT tenant_open_last FROM users WHERE id = 'multi'")[0]!.tenant_open_last).toBe(0);
    expect(q<{ last_active_at: string }>(rig.raw, "SELECT last_active_at FROM org_members WHERE org_id = 1 AND user_id = 'multi'")[0]!.last_active_at)
      .toBe("2026-11-01 00:00:00");
  });

  it("the minted token never outlives the presenting one (also when switching to the current org)", async () => {
    const l = await login(rig, "multi", "client", 1);
    const presentingExp = l.claims.exp;
    for (const org_id of [1, 2, 1]) {
      const before = Math.floor(Date.now() / 1000);
      const res = await switchOrg(rig, l, { org_id });
      expect(res.status).toBe(200);
      const body = (await res.json()) as { data: { access_token: string; expires_in: number } };
      const minted = (await verifyJWT(body.data.access_token, SECRET))!;
      // Exactly the presenting token's exp (absolute, not re-derived from the clock).
      expect(minted.exp).toBe(presentingExp);
      expect(body.data.expires_in).toBeLessThanOrEqual(presentingExp - before);
      // Chained switches from the minted token can't extend either.
      const chained = await handleSwitchOrg(switchReq({ org_id }, body.data.access_token), rig.env,
        await ctxFor(rig, body.data.access_token));
      expect(chained.status).toBe(200);
      const c = (await verifyJWT(((await chained.json()) as { data: { access_token: string } }).data.access_token, SECRET))!;
      expect(c.exp).toBe(presentingExp);
    }
  });

  it("401 when the presenting token has < 60 s left (or no exp)", async () => {
    const l = await login(rig, "multi", "client");
    const base = await ctxFor(rig, l.access);
    const nearlyDead = { ...base, tokenExp: Math.floor(Date.now() / 1000) + 30 };
    expect((await handleSwitchOrg(switchReq({ org_id: 1 }), rig.env, nearlyDead)).status).toBe(401);
    const noExp = { ...base, tokenExp: undefined };
    expect((await handleSwitchOrg(switchReq({ org_id: 1 }), rig.env, noExp)).status).toBe(401);
    expect(q<{ active_org_id: number | null }>(rig.raw, "SELECT active_org_id FROM sessions WHERE id = ?", l.sid)[0]!.active_org_id).toBeNull();
  });

  it("401 when the session's expires_at has passed; nothing written", async () => {
    const l = await login(rig, "multi", "client");
    rig.raw.prepare("UPDATE sessions SET expires_at = datetime('now', '-1 minute') WHERE id = ?").run(l.sid);
    const res = await switchOrg(rig, l, { org_id: 1, remember: true });
    expect(res.status).toBe(401);
    expect(q<{ active_org_id: number | null }>(rig.raw, "SELECT active_org_id FROM sessions WHERE id = ?", l.sid)[0]!.active_org_id).toBeNull();
    expect(q<{ tenant_open_last: number }>(rig.raw, "SELECT tenant_open_last FROM users WHERE id = 'multi'")[0]!.tenant_open_last).toBe(0);
  });

  it("401 + session revoked when past the absolute session lifetime (same as refresh)", async () => {
    const l = await login(rig, "multi", "client");
    rig.raw.prepare("UPDATE sessions SET issued_at = datetime('now', '-31 days') WHERE id = ?").run(l.sid);
    const res = await switchOrg(rig, l, { org_id: 1 });
    expect(res.status).toBe(401);
    expect(q<{ revoked_at: string | null; active_org_id: number | null }>(rig.raw,
      "SELECT revoked_at, active_org_id FROM sessions WHERE id = ?", l.sid)[0]).toEqual(
      expect.objectContaining({ active_org_id: null }));
    expect(q<{ revoked_at: string | null }>(rig.raw, "SELECT revoked_at FROM sessions WHERE id = ?", l.sid)[0]!.revoked_at).not.toBeNull();
    expect(rig.audits.some((a) => a.action === "org_switch_absolute_limit")).toBe(true);
    expect(rig.audits.some((a) => a.action === "org_switch")).toBe(false);
  });

  it("404 when the seat is removed between the membership read and the write; nothing written", async () => {
    const l = await login(rig, "multi", "client");
    const realBatch = rig.env.DB.batch.bind(rig.env.DB);
    (rig.env.DB as unknown as { batch: typeof realBatch }).batch = async (stmts) => {
      rig.raw.exec("UPDATE org_members SET status = 'removed' WHERE org_id = 1 AND user_id = 'multi'");
      return realBatch(stmts);
    };
    const res = await switchOrg(rig, l, { org_id: 1, remember: true });
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ success: false, error: "Not a member of this organization" });
    expect(q<{ active_org_id: number | null }>(rig.raw, "SELECT active_org_id FROM sessions WHERE id = ?", l.sid)[0]!.active_org_id).toBeNull();
    expect(q<{ tenant_open_last: number }>(rig.raw, "SELECT tenant_open_last FROM users WHERE id = 'multi'")[0]!.tenant_open_last).toBe(0);
    expect(rig.audits.some((a) => a.action === "org_switch")).toBe(false);
  });

  it("404 when the org is deactivated between the read and the write", async () => {
    const l = await login(rig, "multi", "client");
    const realBatch = rig.env.DB.batch.bind(rig.env.DB);
    (rig.env.DB as unknown as { batch: typeof realBatch }).batch = async (stmts) => {
      rig.raw.exec("UPDATE organizations SET status = 'suspended' WHERE id = 2");
      return realBatch(stmts);
    };
    expect((await switchOrg(rig, l, { org_id: 2 })).status).toBe(404);
  });

  it("403 for staff and for an enrollment-scoped context", async () => {
    const l = await login(rig, "ana", "analyst");
    expect((await switchOrg(rig, l, { org_id: 1 })).status).toBe(403);
    const clientCtx: AuthContext = {
      userId: "multi", email: "multi@x.co", role: "client", orgId: null, orgRole: null,
      embeddedScope: undefined, enrollOnly: true, sessionId: "s",
    };
    expect((await handleSwitchOrg(switchReq({ org_id: 1 }), rig.env, clientCtx)).status).toBe(403);
  });

  it("400 without a session id, and for a malformed body", async () => {
    const noSid: AuthContext = {
      userId: "multi", email: "multi@x.co", role: "client", orgId: null, orgRole: null,
      embeddedScope: undefined, enrollOnly: false, sessionId: null,
    };
    expect((await handleSwitchOrg(switchReq({ org_id: 1 }), rig.env, noSid)).status).toBe(400);
    const l = await login(rig, "multi", "client");
    for (const body of ["not json", { org_id: "1" }, { org_id: 1.5 }, { org_id: 0 }, {}, { org_id: 1, remember: "yes" }]) {
      expect((await switchOrg(rig, l, body)).status, JSON.stringify(body)).toBe(400);
    }
  });
});

// ─── Invite acceptance ──────────────────────────────────────────

describe.skipIf(!hasSqlite())("invite acceptance lands in the invited org", () => {
  it("an existing multi-org customer accepting an invite to org 3 gets an org-3 token", async () => {
    const rig = makeRig();
    rig.raw.exec("UPDATE users SET tenant_open_last = 1, google_sub = 'g-multi' WHERE id = 'multi'");
    const token = "tok-inv";
    rig.raw.prepare(
      `INSERT INTO invitations (id, email, role, token_hash, invited_by, expires_at, org_id, org_role)
       VALUES ('inv', 'multi@x.co', 'client', ?, 'root', ?, 3, 'viewer')`,
    ).run(await hashToken(token), new Date(Date.now() + 3_600_000).toISOString());
    rig.raw.exec("DELETE FROM org_members WHERE org_id = 3 AND user_id = 'multi'");
    const res = await handleInviteAcceptance(new Request("https://averrow.com/api/auth/callback"), rig.env,
      { sub: "g-multi", email: "multi@x.co", name: "Multi" }, token, "https://averrow.com");
    expect(res.status).toBe(302);
    const access = /#token=([^&]+)/.exec(res.headers.get("Location") ?? "")![1]!;
    await expectCoherent(rig, access, 3);
  });
});

// ─── Static guards ──────────────────────────────────────────────

const SRC = join(__dirname, "..", "src");
const read = (p: string): string => readFileSync(join(SRC, p), "utf8");

describe("open-alert count parity (tenant dashboard ↔ /me picker)", () => {
  it("the dashboard uses the shared helper, not its own copy of the predicate", () => {
    const dash = read("handlers/tenantData.ts");
    expect(dash).toContain("countTenantOpenAlerts(env.DB, Number(orgId))");
    expect(dash).not.toMatch(/COUNT\(\*\) AS cnt FROM alerts a\s+JOIN org_brands ob/);
    const auth = read("handlers/auth.ts");
    expect(auth).toMatch(/countTenantOpenAlerts\(.*, m\.org_id\)/);
    expect(TENANT_OPEN_ALERTS_COUNT_SQL).toContain("a.status IN ('new', 'acknowledged', 'investigating')");
  });
});

describe("loadOrgScopeForToken is only fed validated org ids", () => {
  it("every src call site passes a resolver/seat-checked id", () => {
    const allowed = new Set(["activeOrgId", "orgId"]);
    const files = ["handlers/auth.ts", "middleware/auth.ts", "handlers/organizations.ts", "handlers/tenantData.ts"];
    const sites: string[] = [];
    for (const f of files) {
      for (const m of read(f).matchAll(/loadOrgScopeForToken\(([^;]*?)\);/g)) {
        if (m[1]!.includes("db: ")) continue; // the definition
        const arg = m[1]!.split(",").pop()!.trim();
        sites.push(`${f}:${arg}`);
        expect(allowed.has(arg), `${f}: ${m[0]}`).toBe(true);
      }
    }
    // refresh + issueSession (activeOrgId, from resolveActiveOrg / pickActiveOrg)
    // and switch-org (orgId, only after the seat-gated session write).
    expect(sites.sort()).toEqual(["handlers/auth.ts:activeOrgId", "handlers/auth.ts:activeOrgId", "handlers/auth.ts:orgId"]);
    const auth = read("handlers/auth.ts");
    const sw = auth.slice(auth.indexOf("export async function handleSwitchOrg"));
    expect(sw.indexOf("loadOrgScopeForToken(")).toBeGreaterThan(sw.indexOf("await core.batch(statements)"));
  });
});

describe("no unordered membership pick remains", () => {
  const files = ["handlers/auth.ts", "middleware/auth.ts", "lib/active-org.ts"];
  it("no `user_id = ? AND status = 'active' LIMIT 1` org_members pick", () => {
    for (const f of files) {
      expect(read(f), f).not.toMatch(/FROM org_members WHERE user_id = \? AND status = 'active' LIMIT 1/);
    }
  });
  it("every org_members statement selecting a membership row with LIMIT 1 pins the org id", () => {
    for (const f of files) {
      const literals = read(f).match(/`[^`]*`|"[^"\n]*"/g) ?? [];
      for (const lit of literals) {
        if (!/FROM org_members/.test(lit) || !/LIMIT 1/.test(lit)) continue;
        // A membership PICK selects org_id/role for the token; existence
        // checks (SELECT 1 / user_id, org_id for an audit) are not picks.
        if (!/om\.role AS org_role|SELECT org_id FROM org_members/.test(lit)) continue;
        expect(lit, `${f}: ${lit.slice(0, 120)}`).toMatch(/om\.org_id = \?|ORDER BY/);
      }
    }
  });
  it("the old helper is gone", () => {
    expect(read("handlers/auth.ts")).not.toContain("loadActiveMembership(");
  });
});
