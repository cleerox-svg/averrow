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
import { handleOfficialAutofill } from "../src/handlers/appStoreOfficialCandidates";
import { removedOfficialAppEntries } from "../src/handlers/appStoreMonitor";
import { rememberRemovedOfficialApps, undoRemovedOfficialApps } from "../src/lib/app-store-official-autofill";
import { signJWT } from "../src/lib/jwt";
import type { Env, UserRole } from "../src/types";
import { d1FromSqlite, fakeKv, hasSqlite, openDerivedDb, type SqliteDb } from "./sqlite-d1-harness";

const SECRET = "test-secret-official-candidates";

function setup(): { raw: SqliteDb; auditRaw: SqliteDb; env: Env } {
  const raw = openDerivedDb(["brands", "users", "monitored_brands", "app_store_listings", "app_store_official_candidates", "alerts", "takedown_requests"]);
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
    // The auto-fill's AASA lookup reads this cache first, so no test reaches the network.
    CACHE: fakeKv({
      "aasa:v1:acme.com": JSON.stringify({
        ok: true, url: "https://acme.com/.well-known/apple-app-site-association",
        appIds: ["ABCDE12345.com.acme.a2", "ABCDE12345.com.acme.z", "ABCDE12345.com.acme.y"],
      }),
    }),
  } as unknown as Env;
  return { raw, auditRaw, env };
}

function router(): RouterType<IRequest> {
  const r = Router();
  registerBrandRoutes(r);
  return r;
}

async function call(env: Env, method: string, path: string, sub: string, role: UserRole, body?: unknown): Promise<Response> {
  const token = await signJWT({ sub, email: `${sub}@x.test`, role }, SECRET, 300);
  const req = new Request(`https://averrow.com${path}`, {
    method,
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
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

  it("list: returns the candidate listing's app_url, http(s) only, else null", async () => {
    const { raw, env } = setup();
    raw.exec("UPDATE app_store_official_candidates SET listing_id = 'l1' WHERE id = 'c1'");
    raw.prepare(`INSERT INTO app_store_listings (id, brand_id, store, app_id, app_name, app_url)
      VALUES ('l2', 'b1', 'ios', '102', 'Acme B', 'javascript:alert(1)')`).run();
    raw.exec("UPDATE app_store_official_candidates SET listing_id = 'l2' WHERE id = 'c2'");
    raw.exec("UPDATE app_store_listings SET app_url = 'https://apps.apple.com/app/id101' WHERE id = 'l1'");
    const res = await call(env, "GET", "/api/admin/app-store/official-candidates", "u_admin", "admin");
    const body = await res.json<{ data: Array<{ id: string; app_url: string | null }> }>();
    const byId = Object.fromEntries(body.data.map((d) => [d.id, d.app_url]));
    expect(byId).toEqual({ c1: "https://apps.apple.com/app/id101", c2: null, c3: null });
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
    // Store-issued ids only: the candidate's developer_name is never written.
    expect(apps(raw, "b2")).toEqual([{ platform: "ios", app_id: "201", bundle_id: "com.beta", developer_id: "dev1" }]);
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
    const again = await call(env, "POST", "/api/admin/app-store/official-candidates/c1/reject", "u_admin", "admin");
    expect(again.status).toBe(409);
    expect(await again.json()).toMatchObject({ success: false, code: "already_decided" });
  });

  it("approve: a lost official_apps compare-and-set is 409 code merge_conflict and the candidate is pending again", async () => {
    const { raw, env } = setup();
    let n = 0;
    const inner = env.DB;
    // Another writer changes official_apps before every merge UPDATE (both CAS attempts lose).
    (env as unknown as { DB: D1Database }).DB = new Proxy(inner, {
      get(t, p, r) {
        if (p === "prepare") return (sql: string) => {
          if (/^\s*UPDATE brands SET official_apps/.test(sql)) {
            n++;
            raw.prepare("UPDATE brands SET official_apps = ? WHERE id = 'b1'").run(JSON.stringify([{ platform: "ios", app_id: `9${n}` }]));
          }
          return t.prepare(sql);
        };
        return Reflect.get(t, p, r) as unknown;
      },
    });
    const res = await call(env, "POST", "/api/admin/app-store/official-candidates/c1/approve", "u_admin", "admin");
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ success: false, code: "merge_conflict" });
    expect(status(raw, "c1")).toBe("pending");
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

describe("removedOfficialAppEntries", () => {
  it("returns stored entries the new list drops (app id or bundle id match keeps an entry); bundle-only ones too", () => {
    const prev = [
      { platform: "iOS", app_id: "1", bundle_id: "com.a", developer_name: "A" },
      { platform: "ios", app_id: "2" },
      { platform: "ios", bundle_id: "com.only", developer_id: "dev9" },
      { platform: "android", app_id: 7 },
      "junk",
    ];
    expect(removedOfficialAppEntries(prev, [{ platform: "ios", app_id: "2" }])).toEqual([
      { platform: "ios", app_id: "1", bundle_id: "com.a", developer_id: null },
      { platform: "ios", app_id: null, bundle_id: "com.only", developer_id: "dev9" },
      { platform: "android", app_id: "7", bundle_id: null, developer_id: null },
    ]);
    expect(removedOfficialAppEntries(prev, [
      { platform: "ios", app_id: "1" }, { platform: "ios", app_id: "2" }, { platform: "android", app_id: "7" },
      { platform: "ios", bundle_id: "COM.ONLY" },
    ])).toEqual([]);
    // The same app kept by its bundle id (app_id dropped from the entry) is not a removal.
    expect(removedOfficialAppEntries([{ platform: "ios", app_id: "1", bundle_id: "com.a" }], [{ platform: "ios", bundle_id: "com.A" }]))
      .toEqual([]);
  });
});

describe.skipIf(!hasSqlite())("official-apps removal memory + auto-fill audit", () => {
  it("PATCH that removes an entry records a rejected candidate, so auto-fill never re-adds it", async () => {
    const { raw, auditRaw, env } = setup();
    raw.exec(`UPDATE brands SET official_apps = '[{"platform":"ios","app_id":"900"},{"platform":"ios","app_id":"101","bundle_id":"com.acme.a"}]' WHERE id = 'b1'`);
    raw.exec("UPDATE app_store_official_candidates SET status = 'auto_filled' WHERE id = 'c1'");
    const res = await call(env, "PATCH", "/api/brands/b1/official-apps", "u_admin", "admin",
      { official_apps: [{ platform: "ios", app_id: "900", developer_name: "Acme" }, { platform: "ios", app_id: "555" }] });
    expect(res.status).toBe(200);
    // Hand-edited entries keep developer_name.
    expect(apps(raw, "b1")).toEqual([{ platform: "ios", app_id: "900", developer_name: "Acme" }, { platform: "ios", app_id: "555" }]);
    expect(raw.prepare("SELECT status, reason, decided_by FROM app_store_official_candidates WHERE brand_id = 'b1' AND app_id = '101'").all())
      .toEqual([{ status: "rejected", reason: "removed_from_official_apps", decided_by: "u_admin" }]);
    const details = JSON.parse((auditRaw.prepare("SELECT details FROM audit_log WHERE action = 'official_apps_update'").all()[0] as { details: string }).details);
    expect(details).toMatchObject({ removed_count: 1, removed: [{ platform: "ios", app_id: "101" }] });

    // A strong candidate listing for the removed app is skipped as already decided.
    raw.exec(`UPDATE brands SET tranco_rank = 100 WHERE id = 'b1'`);
    raw.prepare(`INSERT INTO app_store_listings (id, brand_id, store, app_id, bundle_id, app_name, developer_name, developer_id,
        rating_count, release_date, seller_url, classification, classification_v2, rule_v2, evidence_v2)
      VALUES ('l101', 'b1', 'ios', '101', 'com.acme.a2', 'Acme A', 'Acme Inc', 'devA', 90000, '2015-01-01', 'https://acme.com',
        'suspicious', 'legitimate', 'S1a', '{"developer_strict":true,"publisher_anchored":true}')`).run();
    const url = new URL("https://averrow.com/api/internal/app-store-official-autofill?dry_run=0");
    const run = await handleOfficialAutofill(new Request(url, { method: "POST" }), env, url);
    const data = (await run.json<{ data: { by_reason: Record<string, number>; official_apps_added: number } }>()).data;
    expect(data.by_reason.already_decided).toBe(1);
    expect(data.official_apps_added).toBe(0);
    expect(apps(raw, "b1").map((a) => a.app_id)).toEqual(["900", "555"]);
  });

  it("re-classify on an allowlisted bundle id matches the entry's store only", async () => {
    const { raw, env } = setup();
    raw.prepare(`INSERT INTO app_store_listings (id, brand_id, store, app_id, bundle_id, app_name, classification, classified_by)
      VALUES ('l_and', 'b1', 'android', 'zzz', 'com.acme.a', 'Acme A', 'impersonation', 'system')`).run();
    await call(env, "PATCH", "/api/brands/b1/official-apps", "u_admin", "admin",
      { official_apps: [{ platform: "ios", bundle_id: "com.acme.a" }] });
    expect(raw.prepare("SELECT id, classification FROM app_store_listings ORDER BY id").all()).toEqual([
      { id: "l1", classification: "official" },
      { id: "l_and", classification: "impersonation" },
    ]);
  });

  it("an applied auto-fill audits the added (brand_id, app_id) pairs; a failed one is still audited", async () => {
    const { raw, auditRaw, env } = setup();
    raw.exec(`UPDATE brands SET tranco_rank = 100 WHERE id = 'b1'`);
    raw.prepare(`INSERT INTO app_store_listings (id, brand_id, store, app_id, bundle_id, app_name, developer_name, developer_id,
        rating_count, release_date, seller_url, classification, classification_v2, rule_v2, evidence_v2)
      VALUES ('l300', 'b1', 'ios', '300', 'com.acme.z', 'Acme Z', 'Acme Inc', 'devA', 90000, '2015-01-01', 'https://acme.com',
        'suspicious', 'legitimate', 'S1a', '{"developer_strict":true,"publisher_anchored":true}')`).run();
    const url = new URL("https://averrow.com/api/internal/app-store-official-autofill?dry_run=0");
    expect((await handleOfficialAutofill(new Request(url, { method: "POST" }), env, url)).status).toBe(200);
    const row = auditRaw.prepare("SELECT details FROM audit_log WHERE action = 'app_store_official_autofill'").all()[0] as { details: string };
    expect(JSON.parse(row.details)).toMatchObject({ outcome: "success", official_apps_added: 1, added: [{ brand_id: "b1", app_id: "300" }] });

    // Fail part-way: the re-classify UPDATE throws after the merge landed.
    raw.prepare(`INSERT INTO app_store_listings (id, brand_id, store, app_id, bundle_id, app_name, developer_name, developer_id,
        rating_count, release_date, seller_url, classification, classification_v2, rule_v2, evidence_v2)
      VALUES ('l301', 'b1', 'ios', '301', 'com.acme.y', 'Acme Y', 'Acme Inc', 'devA', 90000, '2015-01-01', 'https://acme.com',
        'suspicious', 'legitimate', 'S1a', '{"developer_strict":true,"publisher_anchored":true}')`).run();
    raw.exec("UPDATE app_store_listings SET classified_by = 'system' WHERE id = 'l301'");
    raw.exec(`CREATE TRIGGER no_reclassify BEFORE UPDATE OF classification ON app_store_listings
      BEGIN SELECT RAISE(ABORT, 'reclassify blocked'); END`);
    auditRaw.exec("DELETE FROM audit_log");
    const failed = await handleOfficialAutofill(new Request(url, { method: "POST" }), env, url);
    expect(failed.status).toBe(500);
    const frow = auditRaw.prepare("SELECT details FROM audit_log WHERE action = 'app_store_official_autofill'").all()[0] as { details: string };
    expect(JSON.parse(frow.details)).toMatchObject({ outcome: "failed", official_apps_added: 1, added: [{ brand_id: "b1", app_id: "301" }] });
    expect(apps(raw, "b1").map((a) => a.app_id)).toEqual(["900", "300", "301"]);
  });
});

describe.skipIf(!hasSqlite())("official-apps review fixes", () => {
  it("PATCH is a compare-and-set: a concurrent change is 409 and nothing is overwritten", async () => {
    const { raw, env } = setup();
    const inner = env.DB;
    // Another writer changes official_apps between the PATCH's read and its UPDATE.
    (env as unknown as { DB: D1Database }).DB = new Proxy(inner, {
      get(t, p, r) {
        if (p === "prepare") return (sql: string) => {
          if (/^\s*UPDATE brands SET official_apps/.test(sql)) raw.exec(`UPDATE brands SET official_apps = '[{"platform":"ios","app_id":"999"}]' WHERE id = 'b1'`);
          return t.prepare(sql);
        };
        return Reflect.get(t, p, r) as unknown;
      },
    });
    const res = await call(env, "PATCH", "/api/brands/b1/official-apps", "u_admin", "admin", { official_apps: [{ platform: "ios", app_id: "555" }] });
    expect(res.status).toBe(409);
    expect(apps(raw, "b1")).toEqual([{ platform: "ios", app_id: "999" }]);
  });

  it("PATCH writes the removal memory before the list changes, with the listing's developer_id", async () => {
    const { raw, env } = setup();
    raw.prepare(`INSERT INTO app_store_listings (id, brand_id, store, app_id, app_name, developer_id, classification)
      VALUES ('l900', 'b1', 'ios', '900', 'Acme Old', 'devOld', 'official')`).run();
    const order: string[] = [];
    const inner = env.DB;
    (env as unknown as { DB: D1Database }).DB = new Proxy(inner, {
      get(t, p, r) {
        if (p === "prepare") return (sql: string) => {
          if (/^\s*UPDATE brands SET official_apps/.test(sql)) order.push("update");
          return t.prepare(sql);
        };
        if (p === "batch") return async (stmts: D1PreparedStatement[]) => { order.push("memory"); return t.batch(stmts); };
        return Reflect.get(t, p, r) as unknown;
      },
    });
    expect((await call(env, "PATCH", "/api/brands/b1/official-apps", "u_admin", "admin", { official_apps: [] })).status).toBe(200);
    expect(order).toEqual(["memory", "update"]);
    expect(raw.prepare("SELECT status, developer_id FROM app_store_official_candidates WHERE brand_id = 'b1' AND app_id = '900'").all())
      .toEqual([{ status: "rejected", developer_id: "devOld" }]);
  });

  it("PATCH 409: the removal memory this call wrote is taken back (inserted rows deleted, changed rows restored)", async () => {
    const { raw, env } = setup();
    raw.exec(`UPDATE brands SET official_apps = '[{"platform":"ios","app_id":"900"},{"platform":"ios","app_id":"101"}]' WHERE id = 'b1'`);
    // An unrelated earlier rejection must survive untouched.
    raw.exec(`INSERT INTO app_store_official_candidates (id, brand_id, platform, app_id, reason, evidence, status, decided_by)
              VALUES ('c_old', 'b1', 'ios', '777', 'removed_from_official_apps', '{"removed_from_official_apps":true}', 'rejected', 'u_other')`);
    const before = raw.prepare("SELECT * FROM app_store_official_candidates ORDER BY id").all();
    let written = 0;
    const inner = env.DB;
    (env as unknown as { DB: D1Database }).DB = new Proxy(inner, {
      get(t, p, r) {
        if (p === "prepare") return (sql: string) => {
          if (/^\s*UPDATE brands SET official_apps/.test(sql)) {
            // The memory really was written before the lost compare-and-set.
            written = (raw.prepare("SELECT COUNT(*) AS n FROM app_store_official_candidates WHERE json_extract(evidence, '$.removal_call_id') IS NOT NULL").all()[0] as { n: number }).n;
            raw.exec(`UPDATE brands SET official_apps = '[{"platform":"ios","app_id":"999"}]' WHERE id = 'b1'`);
          }
          return t.prepare(sql);
        };
        return Reflect.get(t, p, r) as unknown;
      },
    });
    const res = await call(env, "PATCH", "/api/brands/b1/official-apps", "u_admin", "admin", { official_apps: [] });
    expect(res.status).toBe(409);
    expect(written).toBe(2); // 900 inserted, c1 (101) changed
    expect(raw.prepare("SELECT * FROM app_store_official_candidates ORDER BY id").all()).toEqual(before);
    expect(apps(raw, "b1")).toEqual([{ platform: "ios", app_id: "999" }]);
  });

  it("removal memory stays small over ~20 add/remove cycles (prior stored as JSON, its own prior stripped)", async () => {
    const { raw, env } = setup();
    for (let i = 0; i < 20; i++) {
      raw.exec(`UPDATE brands SET official_apps = '[{"platform":"ios","app_id":"101"}]' WHERE id = 'b1'`);
      expect((await call(env, "PATCH", "/api/brands/b1/official-apps", "u_admin", "admin", { official_apps: [] })).status).toBe(200);
    }
    const ev = (raw.prepare("SELECT evidence FROM app_store_official_candidates WHERE id = 'c1'").all()[0] as { evidence: string }).evidence;
    expect(ev.length).toBeLessThan(600);
    // Each landed call marks its memory committed and drops the prior.
    expect(JSON.parse(ev)).toMatchObject({ removed_from_official_apps: true, committed: true });
    expect(JSON.parse(ev).prior).toBeUndefined();

    // Uncommitted overwrites (calls that never reach their CAS) keep a prior,
    // stored as JSON with its own prior stripped, so it stays bounded too.
    const db = d1FromSqlite(raw);
    for (let i = 0; i < 20; i++) {
      await rememberRemovedOfficialApps(db, "b1", [{ platform: "ios", app_id: "101", bundle_id: null, developer_id: null }], "u_admin");
    }
    const ev2 = (raw.prepare("SELECT evidence FROM app_store_official_candidates WHERE id = 'c1'").all()[0] as { evidence: string }).evidence;
    expect(ev2.length).toBeLessThan(600);
    const parsed = JSON.parse(ev2) as { prior: { evidence: Record<string, unknown> } };
    expect(typeof parsed.prior.evidence).toBe("object"); // JSON, not an escaped string
    expect(parsed.prior.evidence.prior).toBeUndefined();
    expect(parsed.prior.evidence.removed_from_official_apps).toBe(true);
  });

  it("three writers: an undo that restores another call's memory leaves it rejected and audits it", async () => {
    const { raw, auditRaw, env } = setup();
    raw.exec(`UPDATE brands SET official_apps = '[{"platform":"ios","app_id":"101"}]' WHERE id = 'b1'`);
    // Call A writes its memory for 101 (c1, pending) and has not finished its CAS yet.
    const a = await rememberRemovedOfficialApps(d1FromSqlite(raw), "b1", [{ platform: "ios", app_id: "101", bundle_id: null, developer_id: null }], "u_a");
    // Call B (this PATCH) overwrites it, then loses its CAS.
    const inner = env.DB;
    (env as unknown as { DB: D1Database }).DB = new Proxy(inner, {
      get(t, p, r) {
        if (p === "prepare") return (sql: string) => {
          if (/^\s*UPDATE brands SET official_apps/.test(sql)) raw.exec(`UPDATE brands SET official_apps = '[{"platform":"ios","app_id":"999"}]' WHERE id = 'b1'`);
          return t.prepare(sql);
        };
        return Reflect.get(t, p, r) as unknown;
      },
    });
    const res = await call(env, "PATCH", "/api/brands/b1/official-apps", "u_admin", "admin", { official_apps: [] });
    expect(res.status).toBe(409);
    const row = raw.prepare("SELECT status, evidence FROM app_store_official_candidates WHERE id = 'c1'").all()[0] as { status: string; evidence: string };
    expect(row.status).toBe("rejected");
    expect(JSON.parse(row.evidence)).toMatchObject({ removal_call_id: a.callId, prior_lost: true });
    const audits = auditRaw.prepare("SELECT details FROM audit_log WHERE action = 'official_apps_removal_memory_unreverted'").all() as Array<{ details: string }>;
    expect(audits).toHaveLength(1);
    expect(JSON.parse(audits[0]!.details)).toMatchObject({
      reason: "prior_from_other_call", rows: [{ id: "c1", app_id: "101", issue: "prior_from_other_call", other_call_id: a.callId }],
    });
    // A's own undo can no longer tell whether it inserted the row: it keeps it and reports it.
    const undoA = await undoRemovedOfficialApps(d1FromSqlite(raw), "b1", a.callId);
    expect(undoA.unreverted).toEqual([{ id: "c1", platform: "ios", app_id: "101", issue: "prior_lost", other_call_id: null }]);
    expect(status(raw, "c1")).toBe("rejected");
  });

  it("a replayed memory batch (first attempt committed, response lost) is idempotent: a lost CAS still reverts it cleanly", async () => {
    const { raw, auditRaw, env } = setup();
    raw.exec(`UPDATE brands SET official_apps = '[{"platform":"ios","app_id":"900"},{"platform":"ios","app_id":"101"}]' WHERE id = 'b1'`);
    const before = raw.prepare("SELECT * FROM app_store_official_candidates ORDER BY id").all();
    let replays = 0;
    const inner = env.DB;
    (env as unknown as { DB: D1Database }).DB = new Proxy(inner, {
      get(t, p, r) {
        if (p === "batch") return async (stmts: D1PreparedStatement[]) => {
          const out = await t.batch(stmts);
          if (replays++ === 0) throw new Error("Network connection lost"); // committed, response lost
          return out;
        };
        if (p === "prepare") return (sql: string) => {
          if (/^\s*UPDATE brands SET official_apps/.test(sql)) raw.exec(`UPDATE brands SET official_apps = '[{"platform":"ios","app_id":"999"}]' WHERE id = 'b1'`);
          return t.prepare(sql);
        };
        return Reflect.get(t, p, r) as unknown;
      },
    });
    const res = await call(env, "PATCH", "/api/brands/b1/official-apps", "u_admin", "admin", { official_apps: [] });
    expect(res.status).toBe(409);
    expect(replays).toBeGreaterThanOrEqual(2);
    // 900 (inserted) is gone; c1 (changed) has its original state back.
    expect(raw.prepare("SELECT * FROM app_store_official_candidates ORDER BY id").all()).toEqual(before);
    expect(auditRaw.prepare("SELECT action FROM audit_log WHERE action = 'official_apps_removal_memory_unreverted'").all()).toEqual([]);
  });

  it("undo backstop: a prior naming the same call is reported, never silently restored", async () => {
    const { raw } = setup();
    raw.prepare("UPDATE app_store_official_candidates SET status = 'rejected', evidence = ? WHERE id = 'c1'").run(JSON.stringify({
      removed_from_official_apps: true, removal_call_id: "call-1",
      prior: { status: "rejected", reason: "removed_from_official_apps", evidence: { removed_from_official_apps: true, removal_call_id: "call-1" } },
    }));
    const undo = await undoRemovedOfficialApps(d1FromSqlite(raw), "b1", "call-1");
    expect(undo.unreverted).toEqual([{ id: "c1", platform: "ios", app_id: "101", issue: "prior_is_own_call", other_call_id: "call-1" }]);
    expect(status(raw, "c1")).toBe("rejected");
  });

  it("X commits, the app is re-added, then A removes it and loses its CAS: X's committed memory is restored, no alarm", async () => {
    const { raw, auditRaw, env } = setup();
    raw.exec(`UPDATE brands SET official_apps = '[{"platform":"ios","app_id":"101"}]' WHERE id = 'b1'`);
    expect((await call(env, "PATCH", "/api/brands/b1/official-apps", "u_admin", "admin", { official_apps: [] })).status).toBe(200); // X
    const afterX = raw.prepare("SELECT * FROM app_store_official_candidates WHERE id = 'c1'").all();
    expect((await call(env, "PATCH", "/api/brands/b1/official-apps", "u_admin", "admin", { official_apps: [{ platform: "ios", app_id: "101" }] })).status).toBe(200);
    const inner = env.DB;
    (env as unknown as { DB: D1Database }).DB = new Proxy(inner, {
      get(t, p, r) {
        if (p === "prepare") return (sql: string) => {
          if (/^\s*UPDATE brands SET official_apps/.test(sql)) raw.exec(`UPDATE brands SET official_apps = '[{"platform":"ios","app_id":"999"}]' WHERE id = 'b1'`);
          return t.prepare(sql);
        };
        return Reflect.get(t, p, r) as unknown;
      },
    });
    expect((await call(env, "PATCH", "/api/brands/b1/official-apps", "u_admin", "admin", { official_apps: [] })).status).toBe(409); // A
    expect(raw.prepare("SELECT * FROM app_store_official_candidates WHERE id = 'c1'").all()).toEqual(afterX);
    expect(auditRaw.prepare("SELECT action FROM audit_log WHERE action = 'official_apps_removal_memory_unreverted'").all()).toEqual([]);
  });

  it("a memory write that throws part-way undoes the chunks it committed and audits it", async () => {
    const { raw, auditRaw, env } = setup();
    const many = Array.from({ length: 60 }, (_, i) => ({ platform: "ios", app_id: String(5000 + i) }));
    raw.prepare("UPDATE brands SET official_apps = ? WHERE id = 'b1'").run(JSON.stringify(many));
    const before = raw.prepare("SELECT * FROM app_store_official_candidates ORDER BY id").all();
    let batches = 0;
    const inner = env.DB;
    (env as unknown as { DB: D1Database }).DB = new Proxy(inner, {
      get(t, p, r) {
        if (p === "batch") return async (stmts: D1PreparedStatement[]) => {
          if (++batches === 2) throw new Error("boom: not transient");
          return t.batch(stmts);
        };
        return Reflect.get(t, p, r) as unknown;
      },
    });
    const res = await call(env, "PATCH", "/api/brands/b1/official-apps", "u_admin", "admin", { official_apps: [] });
    expect(res.status).toBe(500);
    expect(raw.prepare("SELECT * FROM app_store_official_candidates ORDER BY id").all()).toEqual(before);
    expect(apps(raw, "b1")).toHaveLength(60);
    const rows = auditRaw.prepare("SELECT details FROM audit_log WHERE action = 'official_apps_removal_memory_unreverted'").all() as Array<{ details: string }>;
    expect(rows).toHaveLength(1);
    expect(JSON.parse(rows[0]!.details)).toMatchObject({ reason: "remember_failed" });
  });

  it("approve: a failed release after a failed merge still answers the merge error and says the claim is stuck", async () => {
    const { raw, env } = setup();
    raw.exec(`UPDATE brands SET official_apps = '{"legacy":1}' WHERE id = 'b1'`);
    const inner = env.DB;
    (env as unknown as { DB: D1Database }).DB = new Proxy(inner, {
      get(t, p, r) {
        if (p === "prepare") return (sql: string) => {
          if (/SET status = 'pending', decided_by = NULL/.test(sql)) throw new Error("release blew up");
          return t.prepare(sql);
        };
        return Reflect.get(t, p, r) as unknown;
      },
    });
    const res = await call(env, "POST", "/api/admin/app-store/official-candidates/c1/approve", "u_admin", "admin");
    expect(res.status).toBe(422);
    const body = await res.json<{ error: string; released: boolean }>();
    expect(body.released).toBe(false);
    expect(body.error).toMatch(/still marked approved/u);
    expect(status(raw, "c1")).toBe("approved");
  });

  it("a bundle-only removal resolves its listing whatever the stored store's case", async () => {
    const { raw } = setup();
    raw.prepare(`INSERT INTO app_store_listings (id, brand_id, store, app_id, bundle_id, app_name)
      VALUES ('l_case', 'b1', 'iOS', '333', 'com.acme.case', 'Acme Case')`).run();
    await rememberRemovedOfficialApps(d1FromSqlite(raw), "b1", [{ platform: "ios", app_id: null, bundle_id: "com.acme.case", developer_id: null }], "u_admin");
    expect(raw.prepare("SELECT app_id, status FROM app_store_official_candidates WHERE app_id = '333'").all())
      .toEqual([{ app_id: "333", status: "rejected" }]);
  });

  it("a thrown CAS UPDATE: memory is taken back when the write did not land (500); a landed write is a success (200)", async () => {
    for (const committed of [false, true]) {
      const { raw, auditRaw, env } = setup();
      raw.exec(`UPDATE brands SET official_apps = '[{"platform":"ios","app_id":"900"},{"platform":"ios","app_id":"101"}]' WHERE id = 'b1'`);
      const before = raw.prepare("SELECT * FROM app_store_official_candidates ORDER BY id").all();
      const inner = env.DB;
      (env as unknown as { DB: D1Database }).DB = new Proxy(inner, {
        get(t, p, r) {
          if (p === "prepare") return (sql: string) => {
            const stmt = t.prepare(sql);
            if (!/^\s*UPDATE brands SET official_apps/.test(sql)) return stmt;
            return { bind: (...args: unknown[]) => ({ run: async () => {
              if (committed) await stmt.bind(...args).run();
              throw new Error("Network connection lost");
            } }) } as unknown as D1PreparedStatement;
          };
          return Reflect.get(t, p, r) as unknown;
        },
      });
      const res = await call(env, "PATCH", "/api/brands/b1/official-apps", "u_admin", "admin", { official_apps: [] });
      expect(res.status).toBe(committed ? 200 : 500);
      if (committed) {
        expect(apps(raw, "b1")).toEqual([]);
        expect(raw.prepare("SELECT app_id, status, json_extract(evidence, '$.committed') AS c FROM app_store_official_candidates WHERE status = 'rejected' ORDER BY app_id").all())
          .toEqual([{ app_id: "101", status: "rejected", c: 1 }, { app_id: "900", status: "rejected", c: 1 }]);
        // The success path ran: re-classify (l1 is listing 101 — no longer allowlisted, so untouched) and the audit row.
        expect(auditRaw.prepare("SELECT action FROM audit_log WHERE action = 'official_apps_update'").all()).toHaveLength(1);
      } else {
        expect(raw.prepare("SELECT * FROM app_store_official_candidates ORDER BY id").all()).toEqual(before);
      }
    }
  });

  it("PATCH remembers bundle-only removals: by the listing's app id, else developer-level by developer_id", async () => {
    const { raw, auditRaw, env } = setup();
    raw.exec("UPDATE app_store_listings SET developer_id = 'devL' WHERE id = 'l1'");
    raw.prepare("UPDATE brands SET official_apps = ? WHERE id = 'b1'").run(JSON.stringify([
      { platform: "ios", app_id: "900" },
      { platform: "ios", bundle_id: "COM.ACME.A" }, // listing l1 → app 101 (candidate c1)
      { platform: "ios", bundle_id: "com.acme.gone", developer_id: "devG" }, // no listing, developer known
      { platform: "ios", bundle_id: "com.acme.unknown" }, // no listing, no developer
    ]));
    const res = await call(env, "PATCH", "/api/brands/b1/official-apps", "u_admin", "admin",
      { official_apps: [{ platform: "ios", app_id: "900" }] });
    expect(res.status).toBe(200);
    expect(raw.prepare(`SELECT app_id, bundle_id, developer_id, status, reason FROM app_store_official_candidates
      WHERE brand_id = 'b1' AND status = 'rejected' ORDER BY app_id`).all()).toEqual([
      { app_id: "101", bundle_id: "com.acme.a", developer_id: "dev1", status: "rejected", reason: "removed_from_official_apps" },
      { app_id: "bundle:com.acme.gone", bundle_id: "com.acme.gone", developer_id: "devG", status: "rejected", reason: "removed_from_official_apps" },
    ]);
    const details = JSON.parse((auditRaw.prepare("SELECT details FROM audit_log WHERE action = 'official_apps_update'").all()[0] as { details: string }).details);
    expect(details).toMatchObject({ removed_count: 3, rejected_candidates_written: 2, removed_unremembered: 1 });
  });

  it("a bundle-only removal is not remembered for an app the new list still carries by app id", async () => {
    const { raw, env } = setup();
    raw.exec(`UPDATE brands SET official_apps = '[{"platform":"ios","bundle_id":"com.acme.a"}]' WHERE id = 'b1'`);
    const res = await call(env, "PATCH", "/api/brands/b1/official-apps", "u_admin", "admin",
      { official_apps: [{ platform: "ios", app_id: "101" }] });
    expect(res.status).toBe(200);
    expect(status(raw, "c1")).toBe("pending");
  });

  it("re-classify matches an allowlisted bundle id case-insensitively", async () => {
    const { raw, env } = setup();
    await call(env, "PATCH", "/api/brands/b1/official-apps", "u_admin", "admin",
      { official_apps: [{ platform: "ios", app_id: "900" }, { platform: "ios", bundle_id: "COM.ACME.A" }] });
    expect(raw.prepare("SELECT classification FROM app_store_listings WHERE id = 'l1'").all()).toEqual([{ classification: "official" }]);
  });

  it("approve: a merge that throws releases the claim back to pending (503)", async () => {
    const { raw, env } = setup();
    const inner = env.DB;
    (env as unknown as { DB: D1Database }).DB = new Proxy(inner, {
      get(t, p, r) {
        if (p === "prepare") return (sql: string) => {
          if (/^\s*SELECT official_apps FROM brands/.test(sql)) throw new Error("no such table: boom");
          return t.prepare(sql);
        };
        return Reflect.get(t, p, r) as unknown;
      },
    });
    const res = await call(env, "POST", "/api/admin/app-store/official-candidates/c1/approve", "u_admin", "admin");
    expect(res.status).toBe(503);
    expect(raw.prepare("SELECT status, decided_by, decided_at FROM app_store_official_candidates WHERE id = 'c1'").all())
      .toEqual([{ status: "pending", decided_by: null, decided_at: null }]);
  });

  it("decide: a claim whose first response was lost (committed, retried) still succeeds for its caller", async () => {
    const { raw, env } = setup();
    const inner = env.DB;
    let lost = false;
    (env as unknown as { DB: D1Database }).DB = new Proxy(inner, {
      get(t, p, r) {
        if (p === "prepare") return (sql: string) => {
          const stmt = t.prepare(sql);
          if (!/SET status = \?, decided_by = \?/.test(sql)) return stmt;
          const wrap = (st: D1PreparedStatement): D1PreparedStatement => new Proxy(st, {
            get(x, q, y) {
              if (q === "bind") return (...a: unknown[]) => wrap(x.bind(...a));
              if (q === "run") return async () => { const out = await x.run(); if (!lost) { lost = true; throw new Error("Network connection lost"); } return out; };
              return Reflect.get(x, q, y) as unknown;
            },
          });
          return wrap(stmt);
        };
        return Reflect.get(t, p, r) as unknown;
      },
    });
    const res = await call(env, "POST", "/api/admin/app-store/official-candidates/c2/reject", "u_admin", "admin");
    expect(lost).toBe(true);
    expect(res.status).toBe(200);
    expect(status(raw, "c2")).toBe("rejected");
  });
});
