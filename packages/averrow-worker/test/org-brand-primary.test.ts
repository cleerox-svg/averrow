/**
 * PATCH /api/orgs/:orgId/brands/:brandId `{ is_primary: true }` — the only
 * way to move an org's primary brand after assignment (2026-11-30). Single
 * primary per org, one batch, 404 for an unassigned brand (no change), gated
 * on requireOrgAdmin (looser than assign/remove brand, which are super_admin
 * only since 2026-11-30: setting the primary never claims a brand).
 */

import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { hasSqlite, openDerivedDb, d1FromSqlite, type SqliteDb } from "./sqlite-d1-harness";
import { handleSetOrgBrandPrimary } from "../src/handlers/organizations";
import type { AuthContext } from "../src/middleware/auth";
import type { Env } from "../src/types";

function rig(): { raw: SqliteDb; env: Env; audits: string[] } {
  const raw = openDerivedDb(["org_brands"]);
  raw.exec(`INSERT INTO org_brands (org_id, brand_id, is_primary) VALUES
    (1, 'a', 1), (1, 'b', 0), (1, 'c', 0), (2, 'a', 1), (2, 'z', 0)`);
  const audits: string[] = [];
  const auditDb = {
    prepare: () => ({ bind: (...args: unknown[]) => ({ run: async () => { audits.push(String(args[2])); return {}; } }) }),
  };
  const env = { DB: d1FromSqlite(raw), AUDIT_DB: auditDb } as unknown as Env;
  return { raw, env, audits };
}

const req = (body: unknown) =>
  new Request("https://x/api/orgs/1/brands/b", { method: "PATCH", body: JSON.stringify(body) });

const ctx = (over: Partial<AuthContext>): AuthContext =>
  ({ userId: "u1", email: "u@x", role: "client", orgId: "1", orgRole: "admin", ...over }) as AuthContext;

const primaries = (raw: SqliteDb, org: number) =>
  (raw.prepare("SELECT brand_id FROM org_brands WHERE org_id = ? AND is_primary = 1 ORDER BY brand_id").all(org) as Array<{ brand_id: string }>)
    .map((r) => r.brand_id);

describe.skipIf(!hasSqlite())("handleSetOrgBrandPrimary", () => {
  it("moves the single primary within the org only", async () => {
    const { raw, env, audits } = rig();
    const res = await handleSetOrgBrandPrimary(req({ is_primary: true }), env, "1", "b", ctx({}));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ success: true, data: { org_id: 1, brand_id: "b", is_primary: true } });
    expect(primaries(raw, 1)).toEqual(["b"]);
    expect(primaries(raw, 2)).toEqual(["a"]);
    expect(audits).toEqual(["org_brand_primary_set"]);
  });

  it("is idempotent for the current primary", async () => {
    const { raw, env } = rig();
    const res = await handleSetOrgBrandPrimary(req({ is_primary: true }), env, "1", "a", ctx({}));
    expect(res.status).toBe(200);
    expect(primaries(raw, 1)).toEqual(["a"]);
  });

  it("404 for a brand not assigned to the org, and nothing changes", async () => {
    const { raw, env, audits } = rig();
    const res = await handleSetOrgBrandPrimary(req({ is_primary: true }), env, "1", "z", ctx({}));
    expect(res.status).toBe(404);
    expect(primaries(raw, 1)).toEqual(["a"]);
    expect(primaries(raw, 2)).toEqual(["a"]);
    expect(audits).toEqual([]);
  });

  it("400 unless the body is exactly is_primary: true", async () => {
    const { env } = rig();
    for (const body of [{ is_primary: false }, { is_primary: 1 }, {}, null]) {
      const res = await handleSetOrgBrandPrimary(req(body), env, "1", "b", ctx({}));
      expect(res.status).toBe(400);
    }
  });

  it("requireOrgAdmin gate: org viewer/analyst 403, other org 403, auditor 403, super_admin ok", async () => {
    const { env } = rig();
    for (const c of [
      ctx({ orgRole: "viewer" }),
      ctx({ orgRole: "analyst" }),
      ctx({ orgId: "2", orgRole: "owner" }),
      ctx({ role: "auditor", orgId: null as unknown as string, orgRole: undefined }),
      ctx({ role: "admin", orgId: null as unknown as string, orgRole: undefined }),
    ]) {
      const res = await handleSetOrgBrandPrimary(req({ is_primary: true }), env, "1", "b", c);
      expect(res.status).toBe(403);
    }
    const owner = await handleSetOrgBrandPrimary(req({ is_primary: true }), env, "1", "b", ctx({ orgRole: "owner" }));
    expect(owner.status).toBe(200);
    const sa = await handleSetOrgBrandPrimary(req({ is_primary: true }), env, "1", "c", ctx({ role: "super_admin", orgId: null as unknown as string }));
    expect(sa.status).toBe(200);
  });
});

describe("route wiring", () => {
  it("PATCH /api/orgs/:orgId/brands/:brandId goes through requireOrgMember", () => {
    const src = readFileSync(resolve(__dirname, "..", "src", "routes", "tenant.ts"), "utf8");
    const m = src.match(/router\.patch\("\/api\/orgs\/:orgId\/brands\/:brandId",[\s\S]*?\n {2}\}\);/);
    expect(m).not.toBeNull();
    expect(m![0]).toContain("requireOrgMember(request, env)");
    expect(m![0]).toContain("handleSetOrgBrandPrimary(");
  });
});
