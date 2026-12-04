// PR-C: ops alerts are platform-wide for staff and actionable only by
// `edit_alerts` holders.
//
// Real router (registerDashboardRoutes) + real guards (signed JWTs through
// requireAuth / requireStaff / requirePermission) + real handlers, against an
// in-memory SQLite whose schema is DERIVED from migrations/
// (test/sqlite-d1-harness.ts) — a phantom column fails the test.
//
// Fixture: alerts stamped with several DIFFERENT tenant users (the way
// lib/alert-fanout.ts stamps them) across several brands. No alert belongs to
// any staff caller, so before PR-C (`a.user_id = ?` pin) every staff read was
// empty and every mutation 404'd / updated 0 rows.

import { describe, it, expect, beforeEach, vi } from "vitest";
import { Router } from "itty-router";
import type { RouterType, IRequest } from "itty-router";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { registerDashboardRoutes } from "../src/routes/dashboard";
import { dailyAlertDayKeys, alertListCacheKey, parseAlertListQuery, ALERTS_LIST_GEN_KEY } from "../src/handlers/alerts";
import { handleTenantAlerts, handleTenantAlertDetail, AVERROW_SOC_LABEL } from "../src/handlers/tenantData";
import type { AuthContext } from "../src/middleware/auth";
import { deriveSchema, splitStatements } from "./migration-schema";
import { signJWT } from "../src/lib/jwt";
import { hasSqlite, openDerivedDb, d1FromSqlite, fakeKv, type SqliteDb } from "./sqlite-d1-harness";
import type { Env, JWTPayload, UserRole } from "../src/types";

const SECRET = "test-secret-ops-alerts-platform-wide";

const TABLES = ["users", "organizations", "brands", "alerts", "threats", "saas_techniques", "takedown_requests", "org_brands"];

const STAFF_ROLES: UserRole[] = ["super_admin", "admin", "analyst", "sales", "support", "billing", "auditor"];
const EDITORS: UserRole[] = ["super_admin", "admin", "analyst", "support"];
const NON_EDITOR_STAFF: UserRole[] = ["sales", "billing", "auditor"];
// bulk-takedown creates takedown_requests → needs edit_alerts AND manage_takedowns.
const TAKEDOWN_EDITORS: UserRole[] = ["super_admin", "admin", "analyst"];

// users.role CHECK admits only super_admin/admin/analyst/client; requireAuth
// reads only `status` back, the role comes from the signed JWT.
const DB_ROLE: Record<UserRole, string> = {
  super_admin: "super_admin", admin: "admin", analyst: "analyst",
  sales: "analyst", support: "analyst", billing: "analyst", auditor: "analyst", client: "client",
};

// Seeded alerts. Created-at offsets are minutes ago (larger = older).
// a_crit_new_newest is the expected triage `top`: most severe, then newest.
const ALERTS: Array<{ id: string; brand: string; user: string; severity: string; status: string; minsAgo: number }> = [
  { id: "a_low_new",          brand: "b1", user: "t_alice", severity: "low",      status: "new",          minsAgo: 1 },
  { id: "a_high_new",         brand: "b2", user: "t_bob",   severity: "high",     status: "new",          minsAgo: 2 },
  { id: "a_crit_new_old",     brand: "b1", user: "t_carol", severity: "critical", status: "new",          minsAgo: 60 },
  { id: "a_crit_new_newest",  brand: "b3", user: "t_bob",   severity: "critical", status: "new",          minsAgo: 10 },
  { id: "a_med_ack",          brand: "b2", user: "t_alice", severity: "medium",   status: "acknowledged", minsAgo: 5 },
  { id: "a_high_resolved",    brand: "b3", user: "t_carol", severity: "high",     status: "resolved",     minsAgo: 3 },
];
const NEW_COUNT = ALERTS.filter((a) => a.status === "new").length; // 4
const CRITICAL_NEW = ALERTS.filter((a) => a.status === "new" && a.severity === "critical").length; // 2

// One fixed reference instant: seeding and assertions both call ts(), so
// recomputing Date.now() per call let the second tick over between them.
const NOW_MS = Date.now();

function ts(minsAgo: number): string {
  return new Date(NOW_MS - minsAgo * 60_000).toISOString().slice(0, 19).replace("T", " ");
}

function seed(db: SqliteDb): void {
  db.exec(`
    INSERT INTO brands (id, name, canonical_domain) VALUES
      ('b1', 'Brand One', 'one.example'),
      ('b2', 'Brand Two', 'two.example'),
      ('b3', 'Brand Three', 'three.example');
  `);
  const roles: UserRole[] = [...STAFF_ROLES, "client"];
  for (const role of roles) {
    db.prepare("INSERT INTO users (id, email, name, role, status) VALUES (?, ?, ?, ?, 'active')")
      .run(`u_${role}`, `${role}@averrow.local`, role, DB_ROLE[role]);
  }
  for (const t of ["t_alice", "t_bob", "t_carol"]) {
    db.prepare("INSERT INTO users (id, email, name, role, status) VALUES (?, ?, ?, 'client', 'active')")
      .run(t, `${t}@cust.example`, t);
  }
  const ins = db.prepare(
    `INSERT INTO alerts (id, brand_id, user_id, alert_type, severity, title, summary, status, created_at, updated_at)
     VALUES (?, ?, ?, 'phishing_detected', ?, ?, 'summary', ?, ?, ?)`,
  );
  for (const a of ALERTS) ins.run(a.id, a.brand, a.user, a.severity, `Alert ${a.id}`, a.status, ts(a.minsAgo), ts(a.minsAgo));
}

interface AuditCall { sql: string; bound: unknown[] }

function auditDb(calls: AuditCall[]): D1Database {
  return {
    prepare: (sql: string) => ({
      bind: (...bound: unknown[]) => ({
        run: async () => {
          calls.push({ sql, bound });
          return { success: true, meta: {} };
        },
      }),
    }),
  } as unknown as D1Database;
}

let raw: SqliteDb;
let env: Env;
let kv: ReturnType<typeof fakeKv>;
let audits: AuditCall[];
let router: RouterType<IRequest>;

function payloadFor(role: UserRole): Omit<JWTPayload, "iat" | "exp"> {
  const p: Omit<JWTPayload, "iat" | "exp"> = { sub: `u_${role}`, email: `${role}@averrow.local`, role };
  if (role === "client") {
    p.org_id = "7";
    p.org_role = "admin";
    p.org_scope = { org_id: 7, brand_ids: ["b1"] };
  }
  return p;
}

async function call(role: UserRole, path: string, method = "GET", body?: unknown): Promise<Response> {
  const token = await signJWT(payloadFor(role), SECRET, 300);
  const init: RequestInit = { method, headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" } };
  if (body !== undefined) init.body = JSON.stringify(body);
  return (await router.fetch(new Request(`https://averrow.com${path}`, init), env)) as Response;
}

function statusOf(id: string): string {
  const rows = raw.prepare("SELECT status FROM alerts WHERE id = ?").all(id) as Array<{ status: string }>;
  return rows[0]!.status;
}

describe.skipIf(!hasSqlite())("PR-C: ops alerts are platform-wide for staff", () => {
  beforeEach(() => {
    raw = openDerivedDb(TABLES);
    seed(raw);
    const d1 = d1FromSqlite(raw);
    const withSession = () => ({ prepare: (sql: string) => d1.prepare(sql), getBookmark: () => null });
    kv = fakeKv();
    audits = [];
    env = {
      JWT_SECRET: SECRET,
      DB: Object.assign(d1, { withSession }),
      CACHE: kv,
      AUDIT_DB: auditDb(audits),
    } as unknown as Env;
    router = Router();
    registerDashboardRoutes(router);
  });

  for (const role of STAFF_ROLES) {
    it(`${role}: list returns every alert, severity-ordered then newest`, async () => {
      const res = await call(role, "/api/alerts?limit=50");
      expect(res.status).toBe(200);
      const body = await res.json<{ data: Array<{ id: string; severity: string }>; total: number }>();
      expect(body.total).toBe(ALERTS.length);
      expect(body.data.map((a) => a.id)).toEqual([
        "a_crit_new_newest", "a_crit_new_old",
        "a_high_new", "a_high_resolved",
        "a_med_ack",
        "a_low_new",
      ]);
    });

    it(`${role}: get reaches an alert owned by a tenant user`, async () => {
      const res = await call(role, "/api/alerts/a_high_new");
      expect(res.status).toBe(200);
      const body = await res.json<{ data: { id: string; brand_name: string } }>();
      expect(body.data.id).toBe("a_high_new");
      expect(body.data.brand_name).toBe("Brand Two");
    });

    it(`${role}: stats count the whole platform`, async () => {
      const res = await call(role, "/api/alerts/stats");
      expect(res.status).toBe(200);
      const { data } = await res.json<{ data: Record<string, unknown> }>();
      expect(data.total).toBe(ALERTS.length);
      expect(data.new_count).toBe(NEW_COUNT);
      expect(data.critical).toBe(2);
      expect(data.high).toBe(2);
      expect(data.auto_dismissed).toBe(0);
      // by_brand (unbounded GROUP BY, unused by ops) was dropped.
      expect(data).not.toHaveProperty("by_brand");
    });

    it(`${role}: triage-summary is platform-wide with the most-severe-newest top`, async () => {
      const res = await call(role, "/api/alerts/triage-summary");
      expect(res.status).toBe(200);
      const body = await res.json<{ success: boolean; data: Record<string, unknown> }>();
      expect(body).toEqual({
        success: true,
        data: {
          new_count: NEW_COUNT,
          critical_count: CRITICAL_NEW,
          top: {
            id: "a_crit_new_newest",
            title: "Alert a_crit_new_newest",
            severity: "critical",
            brand_id: "b3",
            brand_name: "Brand Three",
            alert_type: "phishing_detected",
            created_at: ts(10),
          },
        },
      });
      expect([...kv.store.keys()]).toContain("alerts_triage:global");
    });
  }

  it("triage-summary top is null when nothing is new", async () => {
    raw.exec("UPDATE alerts SET status = 'acknowledged'");
    const { data } = await (await call("admin", "/api/alerts/triage-summary")).json<{ data: Record<string, unknown> }>();
    expect(data).toEqual({ new_count: 0, critical_count: 0, top: null });
  });

  for (const role of EDITORS) {
    it(`${role}: PATCH acts on any tenant's alert and is audited with the actor`, async () => {
      const res = await call(role, "/api/alerts/a_high_new", "PATCH", { status: "acknowledged" });
      expect(res.status).toBe(200);
      expect(statusOf("a_high_new")).toBe("acknowledged");
      const entry = audits.find((a) => a.bound.includes("alert_update"));
      expect(entry, "alert_update audit row").toBeDefined();
      expect(entry!.bound[1]).toBe(`u_${role}`); // user_id = who acted
      expect(entry!.bound[4]).toBe("a_high_new");
      expect(JSON.parse(String(entry!.bound[5]))).toMatchObject({ previous_status: "new", new_status: "acknowledged" });
    });

    it(`${role}: PATCH staff claim writes staff_assigned_to, never the customer's assigned_to`, async () => {
      const res = await call(role, "/api/alerts/a_low_new", "PATCH", { staff_assigned_to: `u_${role}` });
      expect(res.status).toBe(200);
      const row = raw.prepare("SELECT assigned_to, assigned_at, staff_assigned_to, staff_assigned_at FROM alerts WHERE id = 'a_low_new'").all()[0] as Record<string, unknown>;
      expect(row.staff_assigned_to).toBe(`u_${role}`);
      expect(row.staff_assigned_at).not.toBeNull();
      expect(row.assigned_to).toBeNull();
      expect(row.assigned_at).toBeNull();
      const entry = audits.find((a) => a.bound.includes("alert_update"))!;
      expect(JSON.parse(String(entry.bound[5]))).toMatchObject({ previous_staff_assigned_to: null, staff_assigned_to: `u_${role}` });
    });

    it(`${role}: bulk-acknowledge by ids spans tenants`, async () => {
      const res = await call(role, "/api/alerts/bulk-acknowledge", "POST", { alert_ids: ["a_low_new", "a_high_new", "a_med_ack"] });
      expect(res.status).toBe(200);
      const { data } = await res.json<{ data: { updated: number } }>();
      expect(data.updated).toBe(2); // a_med_ack was already acknowledged
      expect(statusOf("a_low_new")).toBe("acknowledged");
      expect(statusOf("a_high_new")).toBe("acknowledged");
      expect(audits.some((a) => a.bound.includes("alert_bulk_acknowledge") && a.bound[1] === `u_${role}`)).toBe(true);
    });

    it(`${role}: bulk-acknowledge by brand covers every tenant user's alerts`, async () => {
      const res = await call(role, "/api/alerts/bulk-acknowledge", "POST", { brand_id: "b1" });
      expect(res.status).toBe(200);
      const { data } = await res.json<{ data: { updated: number } }>();
      expect(data.updated).toBe(2); // a_low_new (alice) + a_crit_new_old (carol)
    });

  }

  for (const role of TAKEDOWN_EDITORS) {
    it(`${role}: bulk-takedown resolves alerts from any tenant`, async () => {
      const res = await call(role, "/api/alerts/bulk-takedown", "POST", { alert_ids: ["a_high_new", "a_crit_new_old"] });
      expect(res.status).toBe(200);
      const { data } = await res.json<{ data: { takedowns_created: number; alerts_acknowledged: number; alert_ids: string[]; remaining: number } }>();
      expect(data.takedowns_created).toBe(2);
      expect(data.alerts_acknowledged).toBe(2);
      expect([...data.alert_ids].sort()).toEqual(["a_crit_new_old", "a_high_new"]);
      expect(data.remaining).toBe(0);
      const n = raw.prepare("SELECT COUNT(*) AS n FROM takedown_requests").all()[0] as { n: number };
      expect(n.n).toBe(2);
      expect(audits.some((a) => a.bound.includes("alert_bulk_takedown") && a.bound[1] === `u_${role}`)).toBe(true);
    });
  }

  it("support (edit_alerts but no manage_takedowns): bulk-takedown is 403 and creates nothing", async () => {
    const res = await call("support", "/api/alerts/bulk-takedown", "POST", { alert_ids: ["a_high_new", "a_crit_new_old"] });
    expect(res.status).toBe(403);
    const body = await res.json<{ success: boolean; error: string }>();
    expect(body).toEqual({ success: false, error: "Forbidden: requires 'manage_takedowns' permission" });
    const n = raw.prepare("SELECT COUNT(*) AS n FROM takedown_requests").all()[0] as { n: number };
    expect(n.n).toBe(0);
    expect(statusOf("a_high_new")).toBe("new");
    expect(statusOf("a_crit_new_old")).toBe("new");
    expect(audits).toEqual([]);
  });

  for (const role of NON_EDITOR_STAFF) {
    it(`${role}: every alert mutation is 403 and nothing changes`, async () => {
      const results = [
        await call(role, "/api/alerts/a_high_new", "PATCH", { status: "acknowledged" }),
        await call(role, "/api/alerts/bulk-acknowledge", "POST", { alert_ids: ["a_high_new"] }),
        await call(role, "/api/alerts/bulk-takedown", "POST", { alert_ids: ["a_high_new"] }),
      ];
      expect(results.map((r) => r.status)).toEqual([403, 403, 403]);
      expect(statusOf("a_high_new")).toBe("new");
      expect(audits).toEqual([]);
    });
  }

  it("client is 403 on every /api/alerts route, read or write", async () => {
    const results = [
      await call("client", "/api/alerts"),
      await call("client", "/api/alerts/a_low_new"),
      await call("client", "/api/alerts/stats"),
      await call("client", "/api/alerts/triage-summary"),
      await call("client", "/api/alerts/a_low_new", "PATCH", { status: "acknowledged" }),
      await call("client", "/api/alerts/bulk-acknowledge", "POST", { alert_ids: ["a_low_new"] }),
      await call("client", "/api/alerts/bulk-takedown", "POST", { alert_ids: ["a_low_new"] }),
    ];
    expect(results.map((r) => r.status)).toEqual([403, 403, 403, 403, 403, 403, 403]);
    expect(statusOf("a_low_new")).toBe("new");
  });

  it("a PATCH drops the cached triage summary + stats, so the next read reflects it", async () => {
    const before = await (await call("analyst", "/api/alerts/triage-summary")).json<{ data: { new_count: number; critical_count: number; top: { id: string } } }>();
    expect(before.data.new_count).toBe(NEW_COUNT);
    expect(before.data.top.id).toBe("a_crit_new_newest");
    await call("analyst", "/api/alerts/stats");
    expect(kv.store.has("alerts_triage:global")).toBe(true);
    expect(kv.store.has("alerts_stats:global")).toBe(true);

    // A different staff member acts — the shared global cache must drop.
    const patch = await call("support", "/api/alerts/a_crit_new_newest", "PATCH", { status: "resolved" });
    expect(patch.status).toBe(200);
    expect(kv.store.has("alerts_triage:global")).toBe(false);
    expect(kv.store.has("alerts_stats:global")).toBe(false);

    const after = await (await call("analyst", "/api/alerts/triage-summary")).json<{ data: { new_count: number; critical_count: number; top: { id: string } } }>();
    expect(after.data.new_count).toBe(NEW_COUNT - 1);
    expect(after.data.critical_count).toBe(CRITICAL_NEW - 1);
    expect(after.data.top.id).toBe("a_crit_new_old");

    const stats = await (await call("analyst", "/api/alerts/stats")).json<{ data: { new_count: number; resolved: number } }>();
    expect(stats.data.new_count).toBe(NEW_COUNT - 1);
    expect(stats.data.resolved).toBe(2);
  });

  it("a bulk-acknowledge also drops the cached triage summary", async () => {
    await call("admin", "/api/alerts/triage-summary");
    expect(kv.store.has("alerts_triage:global")).toBe(true);
    await call("admin", "/api/alerts/bulk-acknowledge", "POST", { brand_id: "b3" });
    const after = await (await call("admin", "/api/alerts/triage-summary")).json<{ data: { new_count: number; top: { id: string } } }>();
    expect(after.data.new_count).toBe(NEW_COUNT - 1);
    expect(after.data.top.id).toBe("a_crit_new_old");
  });

  // ─── GET /api/alerts list cache (perf PR 3) ─────────────────────────

  describe("list cache: keyed by generation + scope + every param, dropped by every ops mutation", () => {
    type ListBody = { data: Array<{ id: string; status: string }>; total: number };
    const listKeys = () => [...kv.store.keys()].filter((k) => k.startsWith("cv:alerts_list:"));
    const list = async (path = "/api/alerts?status=new&limit=50") =>
      (await call("analyst", path)).json<ListBody>();

    it("a repeat read is served from KV (an out-of-band DB change is invisible until the TTL / a mutation)", async () => {
      const first = await list();
      expect(first.total).toBe(NEW_COUNT);
      expect(listKeys()).toHaveLength(1);
      // Not an ops mutation → no invalidation; the cached page is served.
      raw.prepare("UPDATE alerts SET status = 'resolved' WHERE id = 'a_low_new'").run();
      expect((await list()).total).toBe(NEW_COUNT);
    });

    it("the key carries the global scope segment and every effective param", async () => {
      await list("/api/alerts?status=new&severity=critical&alert_type=phishing_detected&brand_id=b1&search=Alert&limit=5&offset=1");
      const [key] = listKeys();
      expect(key).toBe(
        "cv:alerts_list:v1:0:global:status=new&severity=critical&alert_type=phishing_detected&brand_id=b1&search=Alert&limit=5&offset=1",
      );
    });

    it("different params → different keys; equivalent spellings share one", async () => {
      await list("/api/alerts?status=new&limit=50");
      await list("/api/alerts?limit=50&status=new");            // reordered → same key
      await list("/api/alerts?status=new&limit=50&severity=");  // empty filter = no filter → same key
      expect(listKeys()).toHaveLength(1);
      await list("/api/alerts?status=new&limit=50&offset=50");
      await list("/api/alerts?status=acknowledged&limit=50");
      await list("/api/alerts?status=new&limit=999");           // clamped to 200 — its own key
      await list("/api/alerts?status=new&limit=200");           // same bound LIMIT → same key as 999
      expect(listKeys()).toHaveLength(4);
    });

    it("alertListCacheKey / parseAlertListQuery: normalised, ordered, encoded", () => {
      const q = parseAlertListQuery(new URL("https://x/api/alerts?search=a%26b%3Dc&limit=500&status="));
      expect(q).toEqual({ status: null, severity: null, alertType: null, brandId: null, search: "a&b=c", limit: 200, offset: 0 });
      // limit clamped to [1, 200] (100 on NaN), offset >= 0 (0 on NaN): `?limit=-1`
      // (SQLite LIMIT -1 = no limit) can't return or cache the whole table.
      const parse = (qs: string) => parseAlertListQuery(new URL(`https://x/api/alerts?${qs}`));
      expect(parse("limit=-1")).toMatchObject({ limit: 1, offset: 0 });
      expect(parse("limit=0&offset=-5")).toMatchObject({ limit: 1, offset: 0 });
      expect(parse("limit=abc&offset=xyz")).toMatchObject({ limit: 100, offset: 0 });
      expect(parse("")).toMatchObject({ limit: 100, offset: 0 });
      expect(alertListCacheKey("g1", "org:7:abc", q)).toBe(
        "alerts_list:v1:g1:org:7:abc:status=&severity=&alert_type=&brand_id=&search=a%26b%3Dc&limit=200&offset=0",
      );
    });

    it("?limit=-1 returns one row, not the whole table", async () => {
      const body = await list("/api/alerts?limit=-1");
      expect(body.data).toHaveLength(1);
      expect(body.total).toBe(ALERTS.length);
    });

    const MUTATIONS: Array<{ name: string; run: () => Promise<Response>; changed: number }> = [
      { name: "PATCH /api/alerts/:id", run: () => call("analyst", "/api/alerts/a_high_new", "PATCH", { status: "acknowledged" }), changed: 1 },
      { name: "bulk-acknowledge", run: () => call("analyst", "/api/alerts/bulk-acknowledge", "POST", { alert_ids: ["a_low_new", "a_high_new"] }), changed: 2 },
      { name: "bulk-takedown", run: () => call("analyst", "/api/alerts/bulk-takedown", "POST", { alert_ids: ["a_crit_new_old"] }), changed: 1 },
    ];
    for (const m of MUTATIONS) {
      it(`${m.name} bumps the list generation, so the next list read reflects the change`, async () => {
        expect((await list()).total).toBe(NEW_COUNT);
        const genBefore = kv.store.get(ALERTS_LIST_GEN_KEY) ?? "0";
        const res = await m.run();
        expect(res.status).toBe(200);
        expect(kv.store.get(ALERTS_LIST_GEN_KEY)).toBeDefined();
        expect(kv.store.get(ALERTS_LIST_GEN_KEY)).not.toBe(genBefore);
        expect((await list()).total).toBe(NEW_COUNT - m.changed);
        // The pre-mutation page is still in KV but unreachable (old generation).
        expect(listKeys()).toHaveLength(2);
      });
    }

    it("a mutation that changes nothing (bulk-acknowledge on non-new ids) does not invalidate", async () => {
      await list();
      await call("analyst", "/api/alerts/bulk-acknowledge", "POST", { alert_ids: ["a_med_ack"] });
      expect(kv.store.has(ALERTS_LIST_GEN_KEY)).toBe(false);
    });
  });

  // ─── PR-C review fixes ──────────────────────────────────────────────

  function auditDetails(action: string): Record<string, unknown> {
    const entry = audits.find((a) => a.bound.includes(action));
    expect(entry, `${action} audit row`).toBeDefined();
    return JSON.parse(String(entry!.bound[5])) as Record<string, unknown>;
  }

  /** Seed `n` extra status='new' alerts on `brand` (all owned by a tenant user). */
  function seedNew(brand: string, n: number, prefix = "bulk"): void {
    const ins = raw.prepare(
      `INSERT INTO alerts (id, brand_id, user_id, alert_type, severity, title, summary, status, created_at, updated_at)
       VALUES (?, ?, 't_alice', 'phishing_detected', 'medium', ?, 'summary', 'new', ?, ?)`,
    );
    for (let i = 0; i < n; i++) ins.run(`${prefix}_${i}`, brand, `Bulk ${i}`, ts(100 + i), ts(100 + i));
  }

  function count(sql: string): number {
    return (raw.prepare(sql).all()[0] as { n: number }).n;
  }

  describe("staff assignment + notes", () => {
    it("PATCH with assigned_to is 400 and changes nothing", async () => {
      const res = await call("admin", "/api/alerts/a_low_new", "PATCH", { assigned_to: "u_admin", status: "acknowledged" });
      expect(res.status).toBe(400);
      const body = await res.json<{ success: boolean; error: string }>();
      expect(body.error).toMatch(/staff_assigned_to/);
      expect(statusOf("a_low_new")).toBe("new");
      expect(audits).toEqual([]);
    });

    it("staff_assigned_to must be an active staff user (client / unknown / suspended → 400)", async () => {
      raw.prepare("INSERT INTO users (id, email, name, role, status) VALUES ('u_gone', 'gone@averrow.local', 'gone', 'analyst', 'suspended')").run();
      for (const bad of ["t_alice", "u_client", "u_nope", "u_gone", "", 42]) {
        const res = await call("admin", "/api/alerts/a_low_new", "PATCH", { staff_assigned_to: bad });
        expect(res.status, String(bad)).toBe(400);
      }
      const row = raw.prepare("SELECT staff_assigned_to FROM alerts WHERE id = 'a_low_new'").all()[0] as Record<string, unknown>;
      expect(row.staff_assigned_to).toBeNull();
    });

    it("any staff user (even a non-editor role) can be the staff assignee; null releases the claim", async () => {
      expect((await call("admin", "/api/alerts/a_low_new", "PATCH", { staff_assigned_to: "u_sales" })).status).toBe(200);
      expect((await call("admin", "/api/alerts/a_low_new", "PATCH", { staff_assigned_to: null })).status).toBe(200);
      const row = raw.prepare("SELECT staff_assigned_to, staff_assigned_at FROM alerts WHERE id = 'a_low_new'").all()[0] as Record<string, unknown>;
      expect(row).toEqual({ staff_assigned_to: null, staff_assigned_at: null });
    });

    it("notes go to staff_notes (never resolution_notes); audit notes truncated to 500", async () => {
      const longNote = "n".repeat(1200);
      const res = await call("analyst", "/api/alerts/a_high_new", "PATCH", { status: "resolved", notes: longNote });
      expect(res.status).toBe(200);
      const row = raw.prepare("SELECT status, resolved_at, resolution_notes, staff_notes FROM alerts WHERE id = 'a_high_new'").all()[0] as Record<string, unknown>;
      expect(row.status).toBe("resolved");
      expect(row.resolved_at).not.toBeNull();
      expect(row.resolution_notes).toBeNull();
      expect(row.staff_notes).toBe(longNote);
      const d = auditDetails("alert_update");
      expect(String(d.staff_notes)).toHaveLength(500);
    });

    it("notes alone is a valid PATCH; over 4000 chars is 400", async () => {
      expect((await call("analyst", "/api/alerts/a_high_new", "PATCH", { notes: "triaged" })).status).toBe(200);
      expect(statusOf("a_high_new")).toBe("new");
      expect((await call("analyst", "/api/alerts/a_high_new", "PATCH", { notes: "x".repeat(4001) })).status).toBe(400);
    });

    it("get-by-id carries the customer assignee name, the staff assignee + notes, and the SaaS technique columns", async () => {
      raw.exec("UPDATE alerts SET assigned_to = 't_alice' WHERE id = 'a_high_new'");
      await call("admin", "/api/alerts/a_high_new", "PATCH", { staff_assigned_to: "u_analyst", notes: "internal: checking registrar" });
      const res = await call("support", "/api/alerts/a_high_new");
      expect(res.status).toBe(200);
      const { data } = await res.json<{ data: Record<string, unknown> }>();
      expect(data).toMatchObject({
        id: "a_high_new",
        assigned_to: "t_alice",
        assigned_to_name: "t_alice",
        assigned_to_email: "t_alice@cust.example",
        staff_assigned_to: "u_analyst",
        staff_assigned_to_name: "analyst",
        staff_assigned_to_email: "analyst@averrow.local",
        staff_notes: "internal: checking registrar",
      });
      expect(data.staff_assigned_at).not.toBeNull();
      for (const k of ["saas_technique_id", "saas_technique_name", "saas_technique_phase", "saas_technique_phase_label", "saas_technique_severity"]) {
        expect(data, k).toHaveProperty(k);
      }
    });

    it("list rows carry staff_assigned_to_name + staff_notes", async () => {
      await call("admin", "/api/alerts/a_low_new", "PATCH", { staff_assigned_to: "u_admin", notes: "mine" });
      const { data } = await (await call("analyst", "/api/alerts?limit=50")).json<{ data: Array<Record<string, unknown>> }>();
      const row = data.find((a) => a.id === "a_low_new")!;
      expect(row).toMatchObject({ staff_assigned_to: "u_admin", staff_assigned_to_name: "admin", staff_notes: "mine", assigned_to: null });
    });
  });

  describe("tenant view of staff actions", () => {
    const TENANT: AuthContext = {
      userId: "t_alice", email: "t_alice@cust.example", role: "client",
      orgId: "7", orgRole: "admin", embeddedScope: undefined,
    } as AuthContext;

    beforeEach(() => {
      raw.exec("INSERT INTO org_brands (org_id, brand_id) VALUES (7, 'b1'), (7, 'b2')");
    });

    async function tenantList(): Promise<Array<Record<string, unknown>>> {
      const res = await handleTenantAlerts(new Request("https://averrow.com/api/orgs/7/alerts"), env, "7", TENANT);
      expect(res.status).toBe(200);
      return (await res.json<{ data: Array<Record<string, unknown>> }>()).data;
    }
    async function tenantDetail(id: string): Promise<Record<string, unknown>> {
      const res = await handleTenantAlertDetail(new Request(`https://averrow.com/api/orgs/7/alerts/${id}`), env, "7", id, TENANT);
      expect(res.status).toBe(200);
      return (await res.json<{ data: Record<string, unknown> }>()).data;
    }

    it("a staff claim shows as 'Averrow SOC'; no staff_* key, staff name or staff note reaches the customer", async () => {
      await call("analyst", "/api/alerts/a_high_new", "PATCH", { status: "investigating", staff_assigned_to: "u_analyst", notes: "SECRET-STAFF-NOTE" });

      const list = await tenantList();
      const detail = await tenantDetail("a_high_new");
      for (const view of [list.find((a) => a.id === "a_high_new")!, detail]) {
        expect(view.status).toBe("investigating"); // staff status changes ARE visible
        expect(view.assigned_to).toBeNull();
        expect(view.assigned_to_name).toBe(AVERROW_SOC_LABEL);
        expect(view.handled_by_averrow).toBe(true);
        expect(view.resolution_notes ?? null).toBeNull();
        expect(Object.keys(view).filter((k) => k.startsWith("staff_"))).toEqual([]);
        const text = JSON.stringify(view);
        expect(text).not.toContain("SECRET-STAFF-NOTE");
        expect(text).not.toContain("u_analyst");
        expect(text).not.toContain("analyst@averrow.local");
      }
      // Alerts staff never touched: no label, flag false.
      const untouched = list.find((a) => a.id === "a_low_new")!;
      expect(untouched).toMatchObject({ handled_by_averrow: false, assigned_to_name: null });
    });

    it("the customer's own assignee is untouched and wins over the staff claim", async () => {
      raw.exec("UPDATE alerts SET assigned_to = 't_bob', assigned_at = datetime('now') WHERE id = 'a_low_new'");
      await call("admin", "/api/alerts/a_low_new", "PATCH", { staff_assigned_to: "u_admin" });
      const row = raw.prepare("SELECT assigned_to FROM alerts WHERE id = 'a_low_new'").all()[0] as Record<string, unknown>;
      expect(row.assigned_to).toBe("t_bob");
      const detail = await tenantDetail("a_low_new");
      expect(detail).toMatchObject({ assigned_to: "t_bob", assigned_to_name: "t_bob", handled_by_averrow: true });
      expect(Object.keys(detail).filter((k) => k.startsWith("staff_"))).toEqual([]);
    });
  });

  describe("bulk caps (D1 100-bind limit)", () => {
    const tooMany = Array.from({ length: 91 }, (_, i) => `x_${i}`);

    it("more than 90 alert_ids → 400 on both bulk endpoints, nothing changes", async () => {
      for (const path of ["/api/alerts/bulk-acknowledge", "/api/alerts/bulk-takedown"]) {
        const res = await call("admin", path, "POST", { alert_ids: [...tooMany, "a_low_new"] });
        expect(res.status, path).toBe(400);
        expect((await res.json<{ error: string }>()).error).toMatch(/at most 90/);
      }
      expect(statusOf("a_low_new")).toBe("new");
      expect(count("SELECT COUNT(*) AS n FROM takedown_requests")).toBe(0);
    });

    it("exactly 90 ids is accepted", async () => {
      seedNew("b2", 90);
      const ids = Array.from({ length: 90 }, (_, i) => `bulk_${i}`);
      const res = await call("admin", "/api/alerts/bulk-acknowledge", "POST", { alert_ids: ids });
      expect(res.status).toBe(200);
      expect((await res.json<{ data: { updated: number } }>()).data.updated).toBe(90);
    });

    it("brand-wide acknowledge caps at 90, returns remaining, audits the affected ids", async () => {
      seedNew("b1", 95); // + a_low_new + a_crit_new_old already new on b1 = 97
      const first = await call("admin", "/api/alerts/bulk-acknowledge", "POST", { brand_id: "b1" });
      expect(first.status).toBe(200);
      const d1 = (await first.json<{ data: { updated: number; remaining: number; alert_ids: string[] } }>()).data;
      expect(d1.updated).toBe(90);
      expect(d1.remaining).toBe(7);
      expect(d1.alert_ids).toHaveLength(90);
      // most severe first: the critical b1 alert is in the first page
      expect(d1.alert_ids).toContain("a_crit_new_old");
      const ad = auditDetails("alert_bulk_acknowledge");
      expect(ad.affected_ids).toEqual(d1.alert_ids);
      expect((ad.affected_ids as unknown[]).every((x) => typeof x === "string")).toBe(true);

      const second = await call("admin", "/api/alerts/bulk-acknowledge", "POST", { brand_id: "b1" });
      const d2 = (await second.json<{ data: { updated: number; remaining: number } }>()).data;
      expect(d2).toMatchObject({ updated: 7, remaining: 0 });
      expect(count("SELECT COUNT(*) AS n FROM alerts WHERE brand_id = 'b1' AND status = 'new'")).toBe(0);
    });
  });

  describe("bulk takedown", () => {
    it("ids path skips resolved / false_positive / investigating alerts", async () => {
      raw.exec("UPDATE alerts SET status = 'false_positive' WHERE id = 'a_low_new'");
      raw.exec("UPDATE alerts SET status = 'investigating' WHERE id = 'a_crit_new_old'");
      const res = await call("admin", "/api/alerts/bulk-takedown", "POST", {
        alert_ids: ["a_high_resolved", "a_low_new", "a_crit_new_old", "a_med_ack", "a_high_new"],
      });
      expect(res.status).toBe(200);
      const { data } = await res.json<{ data: { takedowns_created: number; alerts_acknowledged: number; alert_ids: string[] } }>();
      expect(data.takedowns_created).toBe(2);
      expect([...data.alert_ids].sort()).toEqual(["a_high_new", "a_med_ack"]);
      expect(data.alerts_acknowledged).toBe(1); // a_med_ack was already acknowledged
      expect(statusOf("a_high_resolved")).toBe("resolved");
      expect(statusOf("a_low_new")).toBe("false_positive");
      expect(statusOf("a_crit_new_old")).toBe("investigating");
      const linked = raw.prepare("SELECT source_type, source_id FROM takedown_requests ORDER BY source_id").all();
      expect(linked).toEqual([
        { source_type: "alert", source_id: "a_high_new" },
        { source_type: "alert", source_id: "a_med_ack" },
      ]);
      expect(auditDetails("alert_bulk_takedown")).toMatchObject({ takedowns_created: 2 });
    });

    it("by brand: only new/acknowledged alerts, and a repeat call creates no duplicates", async () => {
      const res = await call("admin", "/api/alerts/bulk-takedown", "POST", { brand_id: "b3" });
      expect(res.status).toBe(200);
      const { data } = await res.json<{ data: { takedowns_created: number; alert_ids: string[]; remaining: number } }>();
      expect(data).toMatchObject({ takedowns_created: 1, alert_ids: ["a_crit_new_newest"], remaining: 0 });
      expect(statusOf("a_crit_new_newest")).toBe("acknowledged");
      expect(statusOf("a_high_resolved")).toBe("resolved");
      expect(auditDetails("alert_bulk_takedown").affected_ids).toEqual(["a_crit_new_newest"]);

      const again = await call("admin", "/api/alerts/bulk-takedown", "POST", { brand_id: "b3" });
      expect(again.status).toBe(404);
      expect(count("SELECT COUNT(*) AS n FROM takedown_requests")).toBe(1);
    });

    it("by brand: bounded to 90 per call with remaining", async () => {
      seedNew("b2", 95); // + a_high_new (new) + a_med_ack (ack) = 97 eligible
      const d1 = (await (await call("admin", "/api/alerts/bulk-takedown", "POST", { brand_id: "b2" }))
        .json<{ data: { takedowns_created: number; remaining: number } }>()).data;
      expect(d1).toMatchObject({ takedowns_created: 90, remaining: 7 });
      const d2 = (await (await call("admin", "/api/alerts/bulk-takedown", "POST", { brand_id: "b2" }))
        .json<{ data: { takedowns_created: number; remaining: number } }>()).data;
      expect(d2).toMatchObject({ takedowns_created: 7, remaining: 0 });
      expect(count("SELECT COUNT(*) AS n FROM takedown_requests")).toBe(97);
    });

    it("is atomic: takedown inserts + acknowledge share one batch, so a failing acknowledge rolls back every insert", async () => {
      // Make the harness batch transactional like D1's, and record what ran inside it.
      const batched: string[] = [];
      (env.DB as unknown as { batch: (s: unknown[]) => Promise<unknown[]> }).batch = async (stmts: unknown[]) => {
        raw.exec("BEGIN");
        try {
          const out: unknown[] = [];
          for (const s of stmts as Array<{ run: () => Promise<unknown>; __sql: string }>) {
            batched.push(s.__sql);
            out.push(await s.run());
          }
          raw.exec("COMMIT");
          return out;
        } catch (e) {
          raw.exec("ROLLBACK");
          throw e;
        }
      };
      raw.exec(`CREATE TRIGGER fail_ack BEFORE UPDATE OF status ON alerts
                BEGIN SELECT RAISE(ABORT, 'ack failed'); END;`);

      const res = await call("admin", "/api/alerts/bulk-takedown", "POST", { alert_ids: ["a_high_new", "a_crit_new_old"] });
      expect(res.status).toBe(500);
      expect(batched.filter((q) => q.includes("INSERT INTO takedown_requests"))).toHaveLength(2);
      expect(batched.some((q) => q.includes("UPDATE alerts SET status = 'acknowledged'"))).toBe(true);
      expect(count("SELECT COUNT(*) AS n FROM takedown_requests")).toBe(0);
      expect(statusOf("a_high_new")).toBe("new");
      expect(audits).toEqual([]);
    });
  });

  it("stats.auto_dismissed counts only `auto:`-stamped false positives", async () => {
    raw.exec(`UPDATE alerts SET status = 'false_positive', resolution_notes = 'auto: clean enrichment' WHERE id = 'a_low_new'`);
    raw.exec(`UPDATE alerts SET status = 'false_positive', resolution_notes = 'customer says benign' WHERE id = 'a_high_new'`);
    const { data } = await (await call("admin", "/api/alerts/stats")).json<{ data: Record<string, unknown> }>();
    expect(data.dismissed).toBe(2);
    expect(data.auto_dismissed).toBe(1);
  });

  describe("stats SLA fields (platform-wide, mirror ops slaFor)", () => {
    async function stats(): Promise<Record<string, unknown>> {
      const res = await call("admin", "/api/alerts/stats");
      expect(res.status).toBe(200);
      return (await res.json<{ data: Record<string, unknown> }>()).data;
    }

    it("fixture: only the 60-min-old open critical (15m window) is breached, 45 min over", async () => {
      // a_crit_new_newest is 10/15 = 0.67 of window → ok, not at-risk.
      expect(await stats()).toMatchObject({
        sla_breached: 1,
        sla_breached_critical: 1,
        sla_at_risk: 0,
        sla_oldest_breach_minutes: 45,
      });
    });

    it("counts at-risk, ignores closed/investigating alerts, low gets 24h, accepts ISO created_at", async () => {
      const iso = (minsAgo: number) => new Date(NOW_MS - minsAgo * 60_000).toISOString();
      const ins = raw.prepare(
        `INSERT INTO alerts (id, brand_id, user_id, alert_type, severity, title, summary, status, created_at, updated_at)
         VALUES (?, 'b1', 't_alice', 'phishing_detected', ?, 'x', 'summary', ?, ?, ?)`,
      );
      ins.run("s_high_warn_iso", "high", "acknowledged", iso(50), iso(50));       // 50/60 → at-risk
      ins.run("s_med_breach_iso", "medium", "new", iso(300), iso(300));           // 300-240 = 60 over
      ins.run("s_crit_resolved", "critical", "resolved", ts(1000), ts(1000));     // closed → no SLA
      ins.run("s_crit_fp", "critical", "false_positive", ts(1000), ts(1000));     // closed → no SLA
      ins.run("s_low_ok", "low", "new", ts(30), ts(30));                          // 24h window → ok
      ins.run("s_crit_investigating", "critical", "investigating", ts(500), ts(500)); // not open per slaFor
      expect(await stats()).toMatchObject({
        sla_breached: 2,          // a_crit_new_old + s_med_breach_iso
        sla_breached_critical: 1, // a_crit_new_old
        sla_at_risk: 1,           // s_high_warn_iso
        sla_oldest_breach_minutes: 60,
      });
    });

    it("SUM/MAX over zero rows normalise to 0, never null", async () => {
      raw.exec("DELETE FROM alerts");
      const data = await stats();
      for (const k of ["total", "sla_breached", "sla_breached_critical", "sla_at_risk", "sla_oldest_breach_minutes"]) {
        expect(data[k], k).toBe(0);
      }
    });

    it("no breach → oldest_breach_minutes is 0", async () => {
      raw.exec("UPDATE alerts SET status = 'resolved' WHERE id = 'a_crit_new_old'");
      expect(await stats()).toMatchObject({ sla_breached: 0, sla_breached_critical: 0, sla_oldest_breach_minutes: 0 });
    });
  });

  describe("stats tile fields (open_* + 7-day series)", () => {
    async function stats(): Promise<Record<string, unknown>> {
      const res = await call("admin", "/api/alerts/stats");
      expect(res.status).toBe(200);
      return (await res.json<{ data: Record<string, unknown> }>()).data;
    }
    const DAY_MS = 86_400_000;
    const utcDay = (ms: number) => Math.floor(ms / DAY_MS);
    // Index into the oldest→newest 7-slot series for an instant `minsAgo` before NOW_MS.
    const slot = (minsAgo: number) => 6 - (utcDay(NOW_MS) - utcDay(NOW_MS - minsAgo * 60_000));
    function expectedSeries(rows: Array<{ minsAgo: number; count?: boolean }>): number[] {
      const out = [0, 0, 0, 0, 0, 0, 0];
      for (const r of rows) {
        const i = slot(r.minsAgo);
        if (i >= 0 && i <= 6 && r.count !== false) out[i]! += 1;
      }
      return out;
    }

    it("open_total / open_critical count only new + acknowledged", async () => {
      // Fixture: 4 new + 1 acknowledged open; 2 open criticals.
      raw.exec(`UPDATE alerts SET status = 'investigating' WHERE id = 'a_low_new'`);
      raw.exec(
        `INSERT INTO alerts (id, brand_id, user_id, alert_type, severity, title, summary, status, created_at, updated_at)
         VALUES ('o_crit_ack', 'b2', 't_bob', 'phishing_detected', 'critical', 'x', 'summary', 'acknowledged', '${ts(5)}', '${ts(5)}'),
                ('o_crit_fp',  'b2', 't_bob', 'phishing_detected', 'critical', 'x', 'summary', 'false_positive', '${ts(5)}', '${ts(5)}')`,
      );
      expect(await stats()).toMatchObject({ open_total: 5, open_critical: 3 });
    });

    it("daily_new_7d: 7 slots oldest→newest, zero-filled, ISO rows bucketed, >6-day-old rows excluded", async () => {
      const iso = (minsAgo: number) => new Date(NOW_MS - minsAgo * 60_000).toISOString();
      const ins = raw.prepare(
        `INSERT INTO alerts (id, brand_id, user_id, alert_type, severity, title, summary, status, resolution_notes, created_at, updated_at)
         VALUES (?, 'b1', 't_alice', 'phishing_detected', 'low', 'x', 'summary', ?, ?, ?, ?)`,
      );
      const D2 = 2 * 1440 + 30;   // two days ago
      const D6 = 6 * 1440;        // six days ago — oldest slot (window starts at 00:00 UTC six days back)
      const D8 = 8 * 1440;        // eight days ago — excluded
      ins.run("d_iso_2d", "new", null, iso(D2), iso(D2));
      ins.run("d_auto_2d", "false_positive", "auto: clean enrichment", ts(D2), ts(D2));
      ins.run("d_manual_fp_2d", "false_positive", "customer says benign", ts(D2), ts(D2));
      ins.run("d_6d", "new", null, ts(D6), ts(D6));
      ins.run("d_8d", "new", null, ts(D8), ts(D8));
      ins.run("d_8d_iso", "new", null, iso(D8), iso(D8));

      const data = await stats();
      const allRows = [...ALERTS.map((a) => ({ minsAgo: a.minsAgo })),
        { minsAgo: D2 }, { minsAgo: D2 }, { minsAgo: D2 }, { minsAgo: D6 }, { minsAgo: D8 }, { minsAgo: D8 }];
      const series = data.daily_new_7d as number[];
      expect(series).toHaveLength(7);
      expect(series).toEqual(expectedSeries(allRows));
      // Explicit spot checks independent of the helper.
      expect(series[slot(D2)]).toBe(3);
      expect(series.reduce((s, n) => s + n, 0)).toBe(ALERTS.length + 4);
      // Only the auto:-stamped false positive counts, on its created day.
      const auto = data.daily_auto_dismissed_7d as number[];
      expect(auto).toHaveLength(7);
      expect(auto).toEqual(expectedSeries([{ minsAgo: D2 }]));
    });

    it("empty table → all-zero series and zero open counts, never null", async () => {
      raw.exec("DELETE FROM alerts");
      expect(await stats()).toMatchObject({
        open_total: 0,
        open_critical: 0,
        daily_new_7d: [0, 0, 0, 0, 0, 0, 0],
        daily_auto_dismissed_7d: [0, 0, 0, 0, 0, 0, 0],
      });
    });

    it("the series is cached with the rest of the stats object", async () => {
      await stats();
      const cached = JSON.parse(kv.store.get("alerts_stats:global")!) as Record<string, unknown>;
      expect(cached.daily_new_7d).toHaveLength(7);
      expect(cached).toHaveProperty("open_total", 5);
    });

    it("dailyAlertDayKeys: 7 UTC keys oldest→newest, crossing a month end", () => {
      expect(dailyAlertDayKeys(Date.parse("2025-03-01T00:00:05Z"))).toEqual([
        "2025-02-23", "2025-02-24", "2025-02-25", "2025-02-26", "2025-02-27", "2025-02-28", "2025-03-01",
      ]);
    });

    it("just after 00:00 UTC: SQL window and day keys share one clock (Date.now pinned)", async () => {
      // Pinned far from the real date so a window still derived from SQLite
      // date('now') would miss every seeded row and fail loudly.
      const pinned = Date.parse("2025-03-01T00:00:05Z");
      const spy = vi.spyOn(Date, "now").mockReturnValue(pinned);
      try {
        raw.exec("DELETE FROM alerts");
        const ins = raw.prepare(
          `INSERT INTO alerts (id, brand_id, user_id, alert_type, severity, title, summary, status, resolution_notes, created_at, updated_at)
           VALUES (?, 'b1', 't_alice', 'phishing_detected', 'low', 'x', 'summary', ?, ?, ?, ?)`,
        );
        const row = (id: string, at: string, status = "new", notes: string | null = null) => ins.run(id, status, notes, at, at);
        row("m_today", "2025-03-01 00:00:01");                    // slot 6
        row("m_today_iso", "2025-03-01T00:00:03.000Z");           // slot 6
        row("m_yesterday", "2025-02-28 23:59:58");                // slot 5
        row("m_yesterday_auto", "2025-02-28 12:00:00", "false_positive", "auto: clean"); // slot 5
        row("m_oldest", "2025-02-23 00:00:00");                   // slot 0 (window boundary, inclusive)
        row("m_oldest_iso", "2025-02-23T00:00:00Z");              // slot 0
        row("m_out", "2025-02-22 23:59:59");                      // before window
        row("m_out_iso", "2025-02-22T23:59:59.999Z");             // before window
        const data = await stats();
        expect(data.daily_new_7d).toEqual([2, 0, 0, 0, 0, 2, 2]);
        expect(data.daily_auto_dismissed_7d).toEqual([0, 0, 0, 0, 0, 1, 0]);
      } finally {
        spy.mockRestore();
      }
    });
  });
});

// ─── Migration 0275: additive only, applies to the pre-0275 shape ─────

describe.skipIf(!hasSqlite())("migration 0275 alert staff fields", () => {
  const file = readFileSync(new URL("../migrations/0275_alert_staff_fields.sql", import.meta.url), "utf8");
  const statements = splitStatements(file);
  const alters = statements.filter((s) => /^ALTER TABLE/i.test(s));
  const indexes = statements.filter((s) => /^CREATE INDEX/i.test(s));

  it("only ADD COLUMNs + CREATE INDEX IF NOT EXISTS (no DROP / column ALTER)", () => {
    expect(alters).toHaveLength(3);
    for (const a of alters) expect(a).toMatch(/^ALTER TABLE alerts ADD COLUMN staff_\w+ TEXT$/);
    expect(indexes).toHaveLength(1);
    expect(indexes[0]).toMatch(/^CREATE INDEX IF NOT EXISTS/);
    expect(statements).toHaveLength(alters.length + indexes.length);
  });

  it("applies cleanly to the pre-0275 schema; the index statement is re-runnable", () => {
    const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite") as { DatabaseSync: new (p: string) => SqliteDb };
    const db = new DatabaseSync(":memory:");
    // The derived `alerts` shape is post-0347 (a rebuild that carries the
    // staff columns), so the pre-0275 alerts table is rebuilt from the last
    // recreate before it (0245) plus 0247's org_id; takedown_requests still
    // comes from the derived schema.
    for (const stmt of deriveSchema(["takedown_requests"]).ddl) db.exec(stmt);
    const create0245 = splitStatements(
      readFileSync(new URL("../migrations/0245_alerts_executive_impersonation.sql", import.meta.url), "utf8"),
    ).find((st) => /^CREATE TABLE alerts_new\b/.test(st))!;
    db.exec(create0245.replace(/^CREATE TABLE alerts_new\b/, "CREATE TABLE alerts"));
    db.exec("ALTER TABLE alerts ADD COLUMN org_id INTEGER");
    const colsBefore = (db.prepare("PRAGMA table_info(alerts)").all() as Array<{ name: string }>).map((c) => c.name);
    expect(colsBefore).not.toContain("staff_assigned_to");
    for (const s of statements) db.exec(s);
    // D1 records applied migrations in d1_migrations and never re-runs a file
    // (ADD COLUMN itself can't be repeated in SQLite); the index is idempotent.
    for (const s of indexes) db.exec(s);
    const colsAfter = (db.prepare("PRAGMA table_info(alerts)").all() as Array<{ name: string }>).map((c) => c.name);
    expect(colsAfter).toEqual(expect.arrayContaining(["staff_assigned_to", "staff_assigned_at", "staff_notes"]));
    const plan = (db.prepare(
      `EXPLAIN QUERY PLAN SELECT 1 FROM takedown_requests tr WHERE tr.source_type = 'alert' AND tr.source_id = ?`,
    ).all("a1") as Array<{ detail: string }>).map((r) => r.detail).join(" | ");
    expect(plan).toContain("idx_takedown_requests_alert_source");
  });
});
