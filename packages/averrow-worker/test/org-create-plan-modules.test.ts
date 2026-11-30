/**
 * POST /api/admin/organizations provisioned no modules (2026-11-30): the
 * create path stored `plan` but never `plan_id` and never synced
 * org_modules, so every tenant module route 403'd. It now mirrors the PATCH
 * path (resolve plan_id from pricing_plans, syncOrgModulesToPlan).
 *
 * Runs on a database built from EVERY migration so pricing_plans carries
 * its seeded rows.
 */

import { describe, it, expect } from "vitest";
import { hasSqlite, openMigratedDb, d1FromSqlite, fakeKv, type SqliteDb } from "./sqlite-d1-harness";
import { handleAssignOrgBrand, handleCreateOrg } from "../src/handlers/organizations";
import type { AuthContext } from "../src/middleware/auth";
import { vi } from "vitest";
import type { Env } from "../src/types";

function rig(): { raw: SqliteDb; env: Env } {
  const raw = openMigratedDb();
  const auditDb = { prepare: () => ({ bind: () => ({ run: async () => ({}) }) }) };
  const env = { DB: d1FromSqlite(raw), AUDIT_DB: auditDb, CACHE: fakeKv() } as unknown as Env;
  return { raw, env };
}

const create = (env: Env, body: Record<string, unknown>) =>
  handleCreateOrg(
    new Request("https://x/api/admin/organizations", { method: "POST", body: JSON.stringify(body) }),
    env,
    "admin_1",
  );

const orgRow = (raw: SqliteDb, name: string) =>
  raw.prepare("SELECT id, plan, plan_id FROM organizations WHERE name = ?").all(name)[0] as
    { id: number; plan: string; plan_id: string | null };

const activeModules = (raw: SqliteDb, orgId: number) =>
  (raw.prepare("SELECT module_key FROM org_modules WHERE org_id = ? AND status = 'active'").all(orgId) as unknown[]).length;

describe.skipIf(!hasSqlite())("handleCreateOrg — plan + modules", () => {
  it("a pricing_plans id (the UI default 'professional') sets plan_id and provisions modules", async () => {
    const { raw, env } = rig();
    const res = await create(env, { name: "Demo Pro", plan: "professional" });
    expect(res.status).toBeLessThan(300);
    const org = orgRow(raw, "Demo Pro");
    expect(org.plan).toBe("professional");
    expect(org.plan_id).toBe("professional");
    expect(activeModules(raw, org.id)).toBeGreaterThan(0);
  });

  it("the 'starter' default (no pricing_plans row) keeps plan_id NULL and provisions nothing", async () => {
    const { raw, env } = rig();
    const res = await create(env, { name: "Demo Starter" });
    expect(res.status).toBeLessThan(300);
    const org = orgRow(raw, "Demo Starter");
    expect(org.plan).toBe("starter");
    expect(org.plan_id).toBeNull();
    expect(activeModules(raw, org.id)).toBe(0);
  });

  it("a module-sync failure is logged and reported as module_sync_failed, never a failed create (M1)", async () => {
    const { raw, env } = rig();
    raw.exec("DROP TABLE org_modules");
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    const res = await create(env, { name: "Demo Broken", plan: "professional" });
    expect(res.status).toBe(201);
    const body = await res.json() as { data: Record<string, unknown> };
    expect(body.data.module_sync_failed).toBe(true);
    expect(err).toHaveBeenCalled();
    err.mockRestore();
  });

  it("a successful create carries no module_sync_failed key", async () => {
    const { env } = rig();
    const res = await create(env, { name: "Demo Ok", plan: "professional" });
    const body = await res.json() as { data: Record<string, unknown> };
    expect("module_sync_failed" in body.data).toBe(false);
  });
});

describe.skipIf(!hasSqlite())("single primary per org on insert (L3) + claim queueing (M2)", () => {
  const seedBrands = (raw: SqliteDb) =>
    raw.exec(`INSERT INTO brands (id, name, canonical_domain) VALUES
      ('ba', 'A', 'a.example'), ('bb', 'B', 'b.example'), ('bc', 'C', 'c.example')`);
  const primaries = (raw: SqliteDb, orgId: number) =>
    (raw.prepare("SELECT brand_id FROM org_brands WHERE org_id = ? AND is_primary = 1 ORDER BY brand_id").all(orgId) as Array<{ brand_id: string }>)
      .map((r) => r.brand_id);

  it("create with two primaries keeps only the last one; every brand is queued", async () => {
    const { raw, env } = rig();
    seedBrands(raw);
    await create(env, {
      name: "Demo Brands",
      brands: [{ brand_id: "ba", is_primary: true }, { brand_id: "bb", is_primary: true }, { brand_id: "bc" }],
    });
    const org = orgRow(raw, "Demo Brands");
    expect(primaries(raw, org.id)).toEqual(["bb"]);
    const keys = [...(env.CACHE as unknown as { store: Map<string, string> }).store.keys()].filter((k) => k.startsWith("alert_backfill:pending:"));
    expect(keys.sort()).toEqual(["alert_backfill:pending:ba", "alert_backfill:pending:bb", "alert_backfill:pending:bc"]);
  });

  it("assigning a brand with is_primary: true clears the org's other primary", async () => {
    const { raw, env } = rig();
    seedBrands(raw);
    await create(env, { name: "Demo Assign", max_brands: 5, brands: [{ brand_id: "ba", is_primary: true }] });
    const org = orgRow(raw, "Demo Assign");
    const ctx = { userId: "sa", email: "sa@x", role: "super_admin" } as unknown as AuthContext;
    const res = await handleAssignOrgBrand(
      new Request(`https://x/api/orgs/${org.id}/brands`, { method: "POST", body: JSON.stringify({ brand_id: "bb", is_primary: true }) }),
      env, String(org.id), ctx,
    );
    expect(res.status).toBe(201);
    expect(primaries(raw, org.id)).toEqual(["bb"]);
  });
});

