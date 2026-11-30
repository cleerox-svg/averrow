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
import { handleCreateOrg } from "../src/handlers/organizations";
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
});
