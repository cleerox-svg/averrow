/**
 * Claim-time alert backfill for an org created without an owner/admin/
 * analyst member (2026-11-30): the run silently returned an empty summary
 * and nothing ever re-ran it. Now
 *   - the skip is observable (`skipped_reason: 'no_org_owner'` + warn), and
 *   - accepting an owner/admin/analyst org invite re-runs it for every org
 *     brand via waitUntil (`scheduleOrgAlertBackfill`).
 */

import { describe, it, expect, vi } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { hasSqlite, openDerivedDb, d1FromSqlite, type StatementLogEntry } from "./sqlite-d1-harness";
import { backfillAlertsForBrand, scheduleOrgAlertBackfill } from "../src/lib/alert-backfill";
import type { Env } from "../src/types";

describe.skipIf(!hasSqlite())("alert backfill — no owner yet", () => {
  it("returns skipped_reason no_org_owner and warns", async () => {
    const raw = openDerivedDb(["org_brands", "org_members"]);
    raw.exec("INSERT INTO org_brands (org_id, brand_id, is_primary) VALUES (7, 'b1', 1)");
    raw.exec("INSERT INTO org_members (org_id, user_id, role, status) VALUES (7, 'u_view', 'viewer', 'active')");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const summary = await backfillAlertsForBrand({ DB: d1FromSqlite(raw) } as unknown as Env, "b1");
    expect(summary.skipped_reason).toBe("no_org_owner");
    expect(summary.created).toBe(0);
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
  });

  it("scheduleOrgAlertBackfill runs the backfill for every brand of the org, deferred", async () => {
    const raw = openDerivedDb(["org_brands", "org_members"]);
    raw.exec(`INSERT INTO org_brands (org_id, brand_id, is_primary) VALUES
      (7, 'b1', 1), (7, 'b2', 0), (8, 'other', 1)`);
    const log: StatementLogEntry[] = [];
    const env = { DB: d1FromSqlite(raw, { log }) } as unknown as Env;
    const pending: Promise<unknown>[] = [];
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    scheduleOrgAlertBackfill(env, { waitUntil: (p) => { pending.push(p); } }, 7, "test");
    expect(pending).toHaveLength(1);
    await Promise.all(pending);
    const ownerLookups = log.filter((e) => /FROM org_brands ob\s+JOIN org_members/.test(e.sql));
    expect(ownerLookups.map((e) => e.binds?.[0])).toEqual(["b1", "b2"]);
    warn.mockRestore();
  });

  it("scheduleOrgAlertBackfill is a no-op without an execution context", () => {
    const prepare = vi.fn();
    scheduleOrgAlertBackfill({ DB: { prepare } } as unknown as Env, undefined, 7, "test");
    expect(prepare).not.toHaveBeenCalled();
  });
});

describe("invite acceptance wiring", () => {
  const src = readFileSync(resolve(__dirname, "..", "src", "handlers", "auth.ts"), "utf8");
  const routes = readFileSync(resolve(__dirname, "..", "src", "routes", "auth.ts"), "utf8");

  it("schedules the org backfill after a successful owner/admin/analyst membership insert", () => {
    expect(src).toMatch(/ALERT_OWNER_ORG_ROLES[^\n]*new Set\(\["owner", "admin", "analyst"\]\)/);
    expect(src).toMatch(/joinedOrgAsAlertOwner = Number\(inserted\.meta\?\.changes \?\? 0\) > 0/);
    expect(src).toMatch(/scheduleOrgAlertBackfill\(env, workerCtx, invite\.org_id, "invite_accept"\)/);
  });

  it("the OAuth callback route passes the execution context through", () => {
    expect(routes).toMatch(/handleOAuthCallback\(request, env, workerCtx\)/);
    expect(src).toMatch(/handleInviteAcceptance\(request, env, googleUser, inviteToken, CANONICAL_ORIGIN, workerCtx\)/);
  });
});
