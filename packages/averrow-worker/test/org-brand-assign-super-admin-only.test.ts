// Owner decision 2026-11-30: ONLY a platform super_admin may add or remove an
// organization's brands. `org_brands` has no brand_id uniqueness, so an org
// owner/admin who could claim a brand could claim ANY brand (even one another
// org holds) and then read its threats / alerts / lookalikes / takedowns via
// the tenant routes and queue its 90-day alert backfill.
//
// Role matrix for POST /api/orgs/:orgId/brands and
// DELETE /api/orgs/:orgId/brands/:brandId, through the real itty router +
// registerTenantRoutes + signed JWTs (so requireOrgMember runs first), against
// in-memory SQLite derived from migrations/. Every refused call changes
// nothing (org_brands, monitored_brands, the backfill queue) and writes no
// audit row. PATCH (primary toggle) stays requireOrgAdmin — it only reorders.

import { describe, it, expect, beforeEach } from "vitest";
import { Router } from "itty-router";
import { registerTenantRoutes } from "../src/routes/tenant";
import { ORG_BRAND_CHANGE_FORBIDDEN_ERROR } from "../src/handlers/organizations";
import { signJWT } from "../src/lib/jwt";
import { hasSqlite, openDerivedDb, d1FromSqlite, fakeKv, type SqliteDb } from "./sqlite-d1-harness";
import type { Env, JWTPayload } from "../src/types";

const SECRET = "test-secret-org-brand-super-admin-only";

type Who =
  | "super_admin" | "placeholder" | "org_owner" | "org_admin" | "org_analyst"
  | "auditor" | "global_admin" | "global_admin_legacy_seat" | "client_non_member";

const PAYLOADS: Record<Who, Omit<JWTPayload, "iat" | "exp">> = {
  super_admin:              { sub: "u_sa", email: "sa@averrow.local", role: "super_admin" },
  placeholder:              { sub: "u_ph", email: "ph@averrow.local", role: "super_admin", org_id: "7", org_role: "owner" },
  org_owner:                { sub: "t_owner", email: "owner@cust.example", role: "client", org_id: "7", org_role: "owner" },
  org_admin:                { sub: "t_admin", email: "admin@cust.example", role: "client", org_id: "7", org_role: "admin" },
  org_analyst:              { sub: "t_analyst", email: "analyst@cust.example", role: "client", org_id: "7", org_role: "analyst" },
  auditor:                  { sub: "u_aud", email: "aud@averrow.local", role: "auditor" },
  global_admin:             { sub: "u_admin", email: "admin@averrow.local", role: "admin" },
  global_admin_legacy_seat: { sub: "u_admin", email: "admin@averrow.local", role: "admin", org_id: "7", org_role: "owner" },
  client_non_member:        { sub: "t_other", email: "other@else.example", role: "client", org_id: "8", org_role: "owner" },
};

const REFUSED: Who[] = [
  "org_owner", "org_admin", "org_analyst", "auditor", "global_admin",
  "global_admin_legacy_seat", "client_non_member",
];

// Stopped earlier by requireOrgMember (also 403, its own message): no org seat
// for org 7 and no global read scope.
const OUTER_GUARD: Who[] = ["client_non_member", "global_admin"];

let raw: SqliteDb;
let env: Env;
let auditWrites: string[];
let router: ReturnType<typeof Router>;

function seed(db: SqliteDb): void {
  db.exec(`
    INSERT INTO organizations (id, name, slug, max_brands) VALUES (7, 'Cust Seven', 'cust-seven', 5), (8, 'Cust Eight', 'cust-eight', 5);
    INSERT INTO brands (id, name, canonical_domain) VALUES
      ('b_own', 'Own', 'own.example'), ('b_other', 'Other', 'other.example'), ('b_free', 'Free', 'free.example');
    INSERT INTO org_brands (org_id, brand_id, is_primary) VALUES (7, 'b_own', 1), (8, 'b_other', 1);
  `);
  const user = db.prepare("INSERT INTO users (id, email, name, role, status) VALUES (?, ?, ?, ?, 'active')");
  user.run("u_sa", "sa@averrow.local", "Sam Admin", "super_admin");
  user.run("u_ph", "ph@averrow.local", "Lead Converter", "super_admin");
  user.run("u_admin", "admin@averrow.local", "Ada Admin", "admin");
  user.run("u_aud", "aud@averrow.local", "Audrey Auditor", "analyst");
  user.run("t_owner", "owner@cust.example", "Olive Owner", "client");
  user.run("t_admin", "admin@cust.example", "Al Admin", "client");
  user.run("t_analyst", "analyst@cust.example", "Ann Analyst", "client");
  user.run("t_other", "other@else.example", "Otto Other", "client");
  const member = db.prepare("INSERT INTO org_members (org_id, user_id, role, status, provisioned_by) VALUES (?, ?, ?, 'active', ?)");
  member.run(7, "t_owner", "owner", "manual");
  member.run(7, "t_admin", "admin", "manual");
  member.run(7, "t_analyst", "analyst", "manual");
  member.run(7, "u_ph", "owner", "lead_conversion");
  member.run(8, "t_other", "owner", "manual");
}

async function call(who: Who, method: string, path: string, body?: unknown): Promise<Response> {
  const token = await signJWT(PAYLOADS[who], SECRET, 300);
  const req = new Request(`https://averrow.com${path}`, {
    method,
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return (await router.fetch(req, env)) as Response;
}

function orgBrands(): unknown[] {
  return raw.prepare("SELECT org_id, brand_id, is_primary FROM org_brands ORDER BY org_id, brand_id").all();
}

function backfillKeys(): string[] {
  return [...(env.CACHE as unknown as { store: Map<string, string> }).store.keys()]
    .filter((k) => k.startsWith("alert_backfill:pending:"));
}

describe.skipIf(!hasSqlite())("org brand assign/remove: super_admin only (owner decision 2026-11-30)", () => {
  beforeEach(() => {
    raw = openDerivedDb(["users", "organizations", "brands", "org_brands", "org_members", "monitored_brands"]);
    seed(raw);
    auditWrites = [];
    env = {
      JWT_SECRET: SECRET,
      DB: d1FromSqlite(raw),
      CACHE: fakeKv(),
      AUDIT_DB: {
        prepare: () => ({ bind: (...args: unknown[]) => ({ run: async () => { auditWrites.push(String(args[2])); return {}; } }) }),
      },
    } as unknown as Env;
    router = Router();
    registerTenantRoutes(router);
  });

  describe("POST /api/orgs/:orgId/brands", () => {
    for (const who of REFUSED) {
      it(`${who} → 403, nothing assigned, enrolled, queued or audited`, async () => {
        const before = orgBrands();
        // b_other is held by org 8 — the cross-org claim this rule closes.
        for (const brand_id of ["b_free", "b_other"]) {
          const res = await call(who, "POST", "/api/orgs/7/brands", { brand_id });
          expect(res.status).toBe(403);
          const body = await res.json() as { success: boolean; error: string };
          expect(body.success).toBe(false);
          if (!OUTER_GUARD.includes(who)) expect(body.error).toBe(ORG_BRAND_CHANGE_FORBIDDEN_ERROR);
        }
        expect(orgBrands()).toEqual(before);
        expect(raw.prepare("SELECT COUNT(*) AS n FROM monitored_brands").get()).toEqual({ n: 0 });
        expect(backfillKeys()).toEqual([]);
        expect(auditWrites).not.toContain("org_brand_assigned");
      });
    }

    for (const who of ["super_admin", "placeholder"] as const) {
      it(`${who} → 201 with the existing side effects`, async () => {
        const res = await call(who, "POST", "/api/orgs/7/brands", { brand_id: "b_free" });
        expect(res.status).toBe(201);
        expect(orgBrands()).toContainEqual({ org_id: 7, brand_id: "b_free", is_primary: 0 });
        expect(raw.prepare("SELECT brand_id, tenant_id, added_by FROM monitored_brands").all())
          .toEqual([{ brand_id: "b_free", tenant_id: "__internal__", added_by: PAYLOADS[who].sub }]);
        expect(backfillKeys()).toEqual(["alert_backfill:pending:b_free"]);
        expect(auditWrites).toContain("org_brand_assigned");
      });
    }

    it("super_admin duplicate assignment → 409", async () => {
      const res = await call("super_admin", "POST", "/api/orgs/7/brands", { brand_id: "b_own" });
      expect(res.status).toBe(409);
    });
  });

  describe("DELETE /api/orgs/:orgId/brands/:brandId", () => {
    for (const who of REFUSED) {
      it(`${who} → 403, nothing removed or audited`, async () => {
        const before = orgBrands();
        const res = await call(who, "DELETE", "/api/orgs/7/brands/b_own");
        expect(res.status).toBe(403);
        const body = await res.json() as { success: boolean; error: string };
        expect(body.success).toBe(false);
        if (!OUTER_GUARD.includes(who)) expect(body.error).toBe(ORG_BRAND_CHANGE_FORBIDDEN_ERROR);
        expect(orgBrands()).toEqual(before);
        expect(auditWrites).not.toContain("org_brand_removed");
      });
    }

    it("super_admin → 200 and the row is gone; a second call → 404", async () => {
      const res = await call("super_admin", "DELETE", "/api/orgs/7/brands/b_own");
      expect(res.status).toBe(200);
      expect(orgBrands()).toEqual([{ org_id: 8, brand_id: "b_other", is_primary: 1 }]);
      expect(auditWrites).toContain("org_brand_removed");
      const again = await call("super_admin", "DELETE", "/api/orgs/7/brands/b_own");
      expect(again.status).toBe(404);
    });
  });

  it("PATCH primary toggle is unchanged: an org admin may still reorder its own brands", async () => {
    raw.exec("INSERT INTO org_brands (org_id, brand_id, is_primary) VALUES (7, 'b_free', 0)");
    const res = await call("org_admin", "PATCH", "/api/orgs/7/brands/b_free", { is_primary: true });
    expect(res.status).toBe(200);
    expect(orgBrands()).toContainEqual({ org_id: 7, brand_id: "b_free", is_primary: 1 });
  });
});
