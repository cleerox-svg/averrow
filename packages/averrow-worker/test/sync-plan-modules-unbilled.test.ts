/**
 * Module sync must not suspend hand-provisioned ('unbilled') orgs
 * (owner decision 2026-11-30).
 *
 * Every prod org is billing_status='unbilled' (super-admin provisioned, no
 * Stripe). syncOrgModulesToPlan maps any status other than trialing/active to
 * 'suspended', so the no-override callers — the bulk sync and the per-org
 * "sync now" with no billing_status — suspended every plan module of those
 * orgs. They now leave 'unbilled' orgs untouched; callers that pass an
 * explicit override (org create, PATCH plan change, Stripe) are unchanged.
 *
 * Runs on a database built from EVERY migration (pricing_plans is seeded).
 */

import { describe, it, expect } from "vitest";
import { hasSqlite, openMigratedDb, d1FromSqlite, fakeKv, type SqliteDb } from "./sqlite-d1-harness";
import { handleAdminBulkSyncPlanModules, handleAdminSyncPlanModules } from "../src/handlers/tenantModules";
import { handleUpdateOrg } from "../src/handlers/organizations";
import { syncOrgModulesToPlan, isHandProvisionedOrg } from "../src/lib/entitlements";
import { SYNC_SKIPPED_UNBILLED_WARNING } from "../src/handlers/tenantModules";
import type { AuthContext } from "../src/middleware/auth";
import type { Env } from "../src/types";

const SUPER_ADMIN: AuthContext = {
  userId: "u-super", email: "s@averrow.local", role: "super_admin",
  orgId: null, orgRole: null, embeddedScope: undefined,
};

function rig(): { raw: SqliteDb; env: Env } {
  const raw = openMigratedDb();
  // Migrations seed demo orgs; start from none so the bulk counts are exact.
  raw.exec("DELETE FROM org_modules; DELETE FROM organizations;");
  const auditDb = { prepare: () => ({ bind: () => ({ run: async () => ({}) }) }) };
  const env = { DB: d1FromSqlite(raw), AUDIT_DB: auditDb, CACHE: fakeKv() } as unknown as Env;
  return { raw, env };
}

function addOrg(
  raw: SqliteDb, id: number, billing: string, planId: string | null = "enterprise", stripeSub: string | null = null,
): void {
  raw.prepare(
    `INSERT INTO organizations (id, name, slug, plan, plan_id, billing_status, stripe_subscription_id)
     VALUES (?, ?, ?, 'enterprise', ?, ?, ?)`,
  ).run(id, `Org ${id}`, `org-${id}`, planId, billing, stripeSub);
}

/** Hand-provisioned state: the plan's modules active, as an operator set them. */
function activateAll(raw: SqliteDb, orgId: number): void {
  for (const m of ["domain", "social", "app_store"]) {
    raw.prepare(
      `INSERT INTO org_modules (org_id, module_key, status, activated_at) VALUES (?, ?, 'active', datetime('now'))`,
    ).run(orgId, m);
  }
}

const statuses = (raw: SqliteDb, orgId: number) =>
  Object.fromEntries((raw.prepare("SELECT module_key, status FROM org_modules WHERE org_id = ? ORDER BY module_key")
    .all(orgId) as Array<{ module_key: string; status: string }>).map((r) => [r.module_key, r.status]));

const billingOf = (raw: SqliteDb, orgId: number) =>
  (raw.prepare("SELECT billing_status FROM organizations WHERE id = ?").all(orgId)[0] as { billing_status: string }).billing_status;

const post = (body?: unknown) => new Request("https://x/api/admin/orgs/1/sync-plan-modules", {
  method: "POST", body: body === undefined ? null : JSON.stringify(body),
});

describe.skipIf(!hasSqlite())("POST /api/admin/orgs/:orgId/sync-plan-modules — unbilled orgs", () => {
  it("no body on an 'unbilled' org is a no-op: nothing suspended, skipped: 'unbilled'", async () => {
    const { raw, env } = rig();
    addOrg(raw, 1, "unbilled");
    activateAll(raw, 1);
    const before = statuses(raw, 1);
    const res = await handleAdminSyncPlanModules(post(), env, "1", SUPER_ADMIN);
    expect(res.status).toBe(200);
    const body = await res.json() as { data: { skipped?: string; modules_active: string[]; billing_status: string }; warning?: string };
    expect(body.data.skipped).toBe("unbilled");
    expect(body.warning).toBe(SYNC_SKIPPED_UNBILLED_WARNING);
    expect(body.data.modules_active).toEqual([]);
    expect(body.data.billing_status).toBe("unbilled");
    expect(statuses(raw, 1)).toEqual(before);
    expect(Object.values(statuses(raw, 1)).every((s) => s === "active")).toBe(true);
  });

  it("a body with plan_id but no billing_status on an 'unbilled' org is also a no-op", async () => {
    const { raw, env } = rig();
    addOrg(raw, 1, "unbilled");
    activateAll(raw, 1);
    const before = statuses(raw, 1);
    const res = await handleAdminSyncPlanModules(post({ plan_id: "professional" }), env, "1", SUPER_ADMIN);
    const body = await res.json() as { data: { skipped?: string }; warning?: string };
    expect(body.data.skipped).toBe("unbilled");
    expect(body.warning).toMatch(/Modules were not changed/);
    expect(body.warning).toContain('{"billing_status":"active"}');
    expect(statuses(raw, 1)).toEqual(before);
  });

  it("billing_status: null counts as no override (still skipped, not a suspend)", async () => {
    const { raw, env } = rig();
    addOrg(raw, 1, "unbilled");
    activateAll(raw, 1);
    const before = statuses(raw, 1);
    const res = await handleAdminSyncPlanModules(post({ billing_status: null }), env, "1", SUPER_ADMIN);
    expect(res.status).toBe(200);
    const body = await res.json() as { data: { skipped?: string }; warning?: string };
    expect(body.data.skipped).toBe("unbilled");
    expect(body.warning).toBeDefined();
    expect(statuses(raw, 1)).toEqual(before);
  });

  it.each([["bogus"], [""], [1], [true], [{}]])("billing_status %j (not an enum value) is a 400 and writes nothing", async (v) => {
    const { raw, env } = rig();
    addOrg(raw, 1, "unbilled");
    activateAll(raw, 1);
    const before = statuses(raw, 1);
    const res = await handleAdminSyncPlanModules(post({ billing_status: v }), env, "1", SUPER_ADMIN);
    expect(res.status).toBe(400);
    expect(statuses(raw, 1)).toEqual(before);
  });

  it("a non-object JSON body is a 400", async () => {
    const { raw, env } = rig();
    addOrg(raw, 1, "unbilled");
    const res = await handleAdminSyncPlanModules(post([1]), env, "1", SUPER_ADMIN);
    expect(res.status).toBe(400);
  });

  it("an 'unbilled' org WITH a Stripe subscription id (checkout incomplete) syncs as before: suspended", async () => {
    const { raw, env } = rig();
    addOrg(raw, 1, "unbilled", "enterprise", "sub_123");
    activateAll(raw, 1);
    const res = await handleAdminSyncPlanModules(post(), env, "1", SUPER_ADMIN);
    const body = await res.json() as { data: { skipped?: string }; warning?: string };
    expect(body.data.skipped).toBeUndefined();
    expect(body.warning).toBeUndefined();
    expect(Object.values(statuses(raw, 1)).every((s) => s === "suspended")).toBe(true);
  });

  it("an explicit billing_status 'active' provisions an 'unbilled' org (stored billing_status unchanged)", async () => {
    const { raw, env } = rig();
    addOrg(raw, 1, "unbilled");
    const res = await handleAdminSyncPlanModules(post({ billing_status: "active" }), env, "1", SUPER_ADMIN);
    const body = await res.json() as { data: { skipped?: string; modules_active: string[] }; warning?: string };
    expect(body.data.skipped).toBeUndefined();
    expect(body.warning).toBeUndefined();
    expect(body.data.modules_active.length).toBeGreaterThan(0);
    const st = statuses(raw, 1);
    expect(Object.keys(st).length).toBeGreaterThan(0);
    expect(Object.values(st).every((s) => s === "active")).toBe(true);
    expect(billingOf(raw, 1)).toBe("unbilled");
  });

  it("no body on an 'active' (Stripe-billed) org still syncs as before", async () => {
    const { raw, env } = rig();
    addOrg(raw, 1, "active");
    const res = await handleAdminSyncPlanModules(post(), env, "1", SUPER_ADMIN);
    const body = await res.json() as { data: { skipped?: string; modules_active: string[] } };
    expect(body.data.skipped).toBeUndefined();
    expect(Object.values(statuses(raw, 1)).every((s) => s === "active")).toBe(true);
    expect(Object.keys(statuses(raw, 1)).length).toBe(body.data.modules_active.length);
  });

  it("no body on a 'past_due' org still suspends, as before", async () => {
    const { raw, env } = rig();
    addOrg(raw, 1, "past_due");
    activateAll(raw, 1);
    await handleAdminSyncPlanModules(post(), env, "1", SUPER_ADMIN);
    expect(Object.values(statuses(raw, 1)).every((s) => s === "suspended")).toBe(true);
  });
});

describe.skipIf(!hasSqlite())("POST /api/admin/orgs/sync-all-plan-modules — unbilled orgs", () => {
  it("skips 'unbilled' and 'cancelled' orgs, syncs the rest", async () => {
    const { raw, env } = rig();
    addOrg(raw, 1, "unbilled");
    activateAll(raw, 1);
    addOrg(raw, 2, "cancelled");
    addOrg(raw, 3, "active");
    addOrg(raw, 4, "unbilled", null); // no plan_id → not even scanned
    addOrg(raw, 5, "unbilled", "enterprise", "sub_5"); // Stripe-incomplete → synced as before
    activateAll(raw, 5);
    const before = statuses(raw, 1);

    const res = await handleAdminBulkSyncPlanModules(
      new Request("https://x/api/admin/orgs/sync-all-plan-modules", { method: "POST" }), env, SUPER_ADMIN,
    );
    const body = await res.json() as { data: { scanned: number; synced: number; skipped: number; failures: unknown[] } };
    expect(body.data).toEqual({ scanned: 4, synced: 2, skipped: 2, failures: [] });
    expect(statuses(raw, 1)).toEqual(before);
    expect(Object.values(statuses(raw, 5)).every((s) => s === "suspended")).toBe(true);
    expect(Object.values(statuses(raw, 3)).every((s) => s === "active")).toBe(true);
    expect(Object.keys(statuses(raw, 3)).length).toBeGreaterThan(0);
  });
});

describe("isHandProvisionedOrg", () => {
  it("is 'unbilled' with no Stripe subscription only", () => {
    expect(isHandProvisionedOrg({ billing_status: "unbilled", stripe_subscription_id: null })).toBe(true);
    expect(isHandProvisionedOrg({ billing_status: "unbilled", stripe_subscription_id: "" })).toBe(true);
    expect(isHandProvisionedOrg({ billing_status: "unbilled", stripe_subscription_id: "sub_1" })).toBe(false);
    expect(isHandProvisionedOrg({ billing_status: "active", stripe_subscription_id: null })).toBe(false);
    expect(isHandProvisionedOrg({ billing_status: "past_due", stripe_subscription_id: null })).toBe(false);
  });
});

describe.skipIf(!hasSqlite())("explicit-override callers are unchanged", () => {
  it("syncOrgModulesToPlan with an explicit 'unbilled' override still suspends (no skip)", async () => {
    const { raw, env } = rig();
    addOrg(raw, 1, "unbilled");
    activateAll(raw, 1);
    const r = await syncOrgModulesToPlan(env, 1, { billingStatusOverride: "unbilled" });
    expect(r.skipped).toBeUndefined();
    expect(Object.values(statuses(raw, 1)).every((s) => s === "suspended")).toBe(true);
  });

  it("syncOrgModulesToPlan with planId + override (the Stripe shape) does not read the org row", async () => {
    const { raw, env } = rig();
    addOrg(raw, 1, "unbilled");
    const r = await syncOrgModulesToPlan(env, 1, {
      planId: "professional", billingStatusOverride: "trialing", planModulesOverride: ["domain"],
    });
    expect(r.skipped).toBeUndefined();
    expect(statuses(raw, 1)).toEqual({ domain: "trial" });
  });

  it("PATCH /api/admin/organizations/:id plan change on an 'unbilled' org provisions active modules", async () => {
    const { raw, env } = rig();
    addOrg(raw, 1, "unbilled", null);
    const res = await handleUpdateOrg(
      new Request("https://x/api/admin/organizations/1", { method: "PATCH", body: JSON.stringify({ plan: "business" }) }),
      env, "1",
      // ctx is required (the plan change is audited with ctx.userId).
      { userId: "root", email: "root@averrow.com", role: "super_admin", orgId: null, orgRole: null } as never,
    );
    expect(res.status).toBe(200);
    const st = statuses(raw, 1);
    expect(Object.keys(st).length).toBeGreaterThan(0);
    expect(Object.values(st).every((s) => s === "active")).toBe(true);
    expect(billingOf(raw, 1)).toBe("unbilled");
  });
});
