/**
 * Staff review routes for the official-app auto-fill
 * (handlers/appStoreOfficialCandidates.ts): the router + real auth guard
 * against signed JWTs and the migration-derived schema.
 *
 * Approve / reject reuse the PATCH /api/brands/:brandId/official-apps guard:
 * requireStaffMutation (no auditor / client) + assertBrandAccess(write)
 * (admin / super_admin, or the brand is on monitored_brands).
 */

import { describe, it, expect } from "vitest";
import { Router } from "itty-router";
import type { RouterType, IRequest } from "itty-router";
import { registerBrandRoutes } from "../src/routes/brands";
import { signJWT } from "../src/lib/jwt";
import type { Env, UserRole } from "../src/types";
import { d1FromSqlite, fakeKv, hasSqlite, openDerivedDb, type SqliteDb } from "./sqlite-d1-harness";

const SECRET = "test-secret-official-candidates";

function setup(): { raw: SqliteDb; auditRaw: SqliteDb; env: Env } {
  const raw = openDerivedDb(["brands", "users", "monitored_brands", "app_store_listings", "app_store_official_candidates"]);
  for (const [id, role] of [["u_admin", "admin"], ["u_analyst", "analyst"], ["u_auditor", "analyst"], ["u_client", "client"]] as const) {
    raw.prepare("INSERT INTO users (id, email, name, role, status) VALUES (?, ?, ?, ?, 'active')").run(id, `${id}@x.test`, id, role);
  }
  raw.prepare("INSERT INTO brands (id, name, canonical_domain, tier, source, official_apps) VALUES (?, ?, ?, 'monitored', 'manual', ?)")
    .run("b1", "Acme", "acme.com", JSON.stringify([{ platform: "ios", app_id: "900" }]));
  raw.prepare("INSERT INTO brands (id, name, canonical_domain, tier, source, official_apps) VALUES (?, ?, ?, 'monitored', 'manual', NULL)")
    .run("b2", "Beta", "beta.com");
  raw.prepare("INSERT INTO monitored_brands (brand_id, added_by) VALUES ('b2', 'u_admin')").run();
  const cand = raw.prepare(`INSERT INTO app_store_official_candidates
    (id, brand_id, platform, app_id, bundle_id, app_name, developer_name, developer_id, reason, evidence, status)
    VALUES (?, ?, 'ios', ?, ?, ?, 'Dev Inc', 'dev1', 'not_strict_anchored', '{"x":1}', 'pending')`);
  cand.run("c1", "b1", "101", "com.acme.a", "Acme A");
  cand.run("c2", "b1", "102", null, "Acme B");
  cand.run("c3", "b2", "201", "com.beta", "Beta");
  raw.prepare(`INSERT INTO app_store_listings (id, brand_id, store, app_id, bundle_id, app_name, classification, classified_by)
    VALUES ('l1', 'b1', 'ios', '101', 'com.acme.a', 'Acme A', 'impersonation', 'system')`).run();

  const auditRaw = openDerivedDb([]);
  auditRaw.exec(`CREATE TABLE audit_log (id TEXT, user_id TEXT, action TEXT, resource_type TEXT, resource_id TEXT,
    details TEXT, ip_address TEXT, user_agent TEXT, outcome TEXT)`);
  const env = {
    JWT_SECRET: SECRET,
    DB: d1FromSqlite(raw),
    AUDIT_DB: d1FromSqlite(auditRaw),
    CACHE: fakeKv(),
  } as unknown as Env;
  return { raw, auditRaw, env };
}

function router(): RouterType<IRequest> {
  const r = Router();
  registerBrandRoutes(r);
  return r;
}

async function call(env: Env, method: string, path: string, sub: string, role: UserRole): Promise<Response> {
  const token = await signJWT({ sub, email: `${sub}@x.test`, role }, SECRET, 300);
  const req = new Request(`https://averrow.com${path}`, { method, headers: { Authorization: `Bearer ${token}` } });
  return (await router().fetch(req, env)) as Response;
}

const status = (raw: SqliteDb, id: string) =>
  (raw.prepare("SELECT status FROM app_store_official_candidates WHERE id = ?").all(id)[0] as { status: string }).status;
const apps = (raw: SqliteDb, id: string) => {
  const r = raw.prepare("SELECT official_apps FROM brands WHERE id = ?").all(id)[0] as { official_apps: string | null };
  return r.official_apps ? (JSON.parse(r.official_apps) as Array<Record<string, string>>) : [];
};

describe.skipIf(!hasSqlite())("official-candidate review routes", () => {
  it("list: staff (auditor included) can read; a client cannot; status filter validated", async () => {
    const { env } = setup();
    const ok = await call(env, "GET", "/api/admin/app-store/official-candidates?status=pending&brand_id=b1", "u_auditor", "auditor");
    expect(ok.status).toBe(200);
    const body = await ok.json<{ data: Array<{ id: string; evidence: unknown }>; total: number }>();
    expect(body.total).toBe(2);
    expect(body.data.map((d) => d.id).sort()).toEqual(["c1", "c2"]);
    expect(body.data[0]!.evidence).toEqual({ x: 1 });
    expect((await call(env, "GET", "/api/admin/app-store/official-candidates", "u_client", "client")).status).toBe(403);
    expect((await call(env, "GET", "/api/admin/app-store/official-candidates?status=bogus", "u_admin", "admin")).status).toBe(400);
  });

  it("approve/reject: auditor and client are refused and nothing changes", async () => {
    const { raw, env } = setup();
    for (const [sub, role] of [["u_auditor", "auditor"], ["u_client", "client"]] as const) {
      for (const action of ["approve", "reject"]) {
        const res = await call(env, "POST", `/api/admin/app-store/official-candidates/c1/${action}`, sub, role);
        expect(res.status).toBe(403);
      }
    }
    expect(status(raw, "c1")).toBe("pending");
    expect(apps(raw, "b1")).toHaveLength(1);
  });

  it("approve/reject: an analyst is refused on a brand outside monitored_brands, allowed on one inside", async () => {
    const { raw, env } = setup();
    expect((await call(env, "POST", "/api/admin/app-store/official-candidates/c1/approve", "u_analyst", "analyst")).status).toBe(403);
    expect(status(raw, "c1")).toBe("pending");
    const res = await call(env, "POST", "/api/admin/app-store/official-candidates/c3/approve", "u_analyst", "analyst");
    expect(res.status).toBe(200);
    expect(status(raw, "c3")).toBe("approved");
    expect(apps(raw, "b2")).toEqual([{ platform: "ios", app_id: "201", bundle_id: "com.beta", developer_name: "Dev Inc", developer_id: "dev1" }]);
  });

  it("approve merges without removing entries, re-classifies, audits, and a second decision is 409", async () => {
    const { raw, auditRaw, env } = setup();
    const res = await call(env, "POST", "/api/admin/app-store/official-candidates/c1/approve", "u_admin", "admin");
    expect(res.status).toBe(200);
    expect((await res.json<{ data: { official_apps_added: number } }>()).data.official_apps_added).toBe(1);
    expect(apps(raw, "b1").map((a) => a.app_id)).toEqual(["900", "101"]);
    expect(raw.prepare("SELECT classification FROM app_store_listings WHERE id = 'l1'").all()[0]).toEqual({ classification: "official" });
    const row = raw.prepare("SELECT status, decided_by FROM app_store_official_candidates WHERE id = 'c1'").all()[0];
    expect(row).toEqual({ status: "approved", decided_by: "u_admin" });
    expect(auditRaw.prepare("SELECT action, resource_id, user_id FROM audit_log").all())
      .toEqual([{ action: "app_store_official_candidate_approve", resource_id: "c1", user_id: "u_admin" }]);
    expect((await call(env, "POST", "/api/admin/app-store/official-candidates/c1/reject", "u_admin", "admin")).status).toBe(409);
  });

  it("reject leaves official_apps untouched; unknown id is 404", async () => {
    const { raw, env } = setup();
    expect((await call(env, "POST", "/api/admin/app-store/official-candidates/c2/reject", "u_admin", "admin")).status).toBe(200);
    expect(status(raw, "c2")).toBe("rejected");
    expect(apps(raw, "b1")).toHaveLength(1);
    expect((await call(env, "POST", "/api/admin/app-store/official-candidates/nope/approve", "u_admin", "admin")).status).toBe(404);
  });

  it("approve refuses to overwrite non-array official_apps and releases the claim", async () => {
    const { raw, env } = setup();
    raw.exec(`UPDATE brands SET official_apps = '{"legacy":1}' WHERE id = 'b1'`);
    expect((await call(env, "POST", "/api/admin/app-store/official-candidates/c1/approve", "u_admin", "admin")).status).toBe(422);
    expect(status(raw, "c1")).toBe("pending");
    expect(raw.prepare("SELECT official_apps FROM brands WHERE id = 'b1'").all()[0]).toEqual({ official_apps: '{"legacy":1}' });
  });
});
