/**
 * Claim-time alert backfill (2026-11-30 + review M2/L1/L2):
 *   - a full backfill (~700 rows × several statements) is never run inline;
 *     claim paths and invite acceptance queue the brand in KV and Navigator
 *     drains ONE brand per tick under a createAlert budget, keeping the key
 *     until a run finishes;
 *   - a budgeted run is resumable (bulk dedup read per source, so re-runs
 *     spend the budget on NEW alerts only);
 *   - only an ACTIVE owner/admin/analyst owns backfilled alerts, otherwise
 *     `skipped_reason: 'no_org_owner'`;
 *   - invite acceptance re-queues only when the org had no such member.
 */

import { describe, it, expect, vi, afterEach } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { hasSqlite, openDerivedDb, d1FromSqlite, type SqliteDb } from "./sqlite-d1-harness";
import {
  ALERT_BACKFILL_PENDING_PREFIX,
  backfillAlertsForBrand,
  drainAlertBackfillQueue,
  enqueueBrandAlertBackfill,
  scheduleBrandAlertBackfill,
  scheduleOrgAlertBackfill,
} from "../src/lib/alert-backfill";
import type { Env } from "../src/types";

/** In-memory KV with the `list({ prefix, limit })` the drain uses. */
function kv() {
  const store = new Map<string, string>();
  return {
    store,
    get: async (k: string) => store.get(k) ?? null,
    put: async (k: string, v: string) => { store.set(k, v); },
    delete: async (k: string) => { store.delete(k); },
    list: async ({ prefix = "", limit = 1000 }: { prefix?: string; limit?: number } = {}) => ({
      keys: [...store.keys()].filter((k) => k.startsWith(prefix)).sort().slice(0, limit).map((name) => ({ name })),
      list_complete: true,
    }),
  };
}

function rig(threats = 0, owner: { role: string; status: string } | null = { role: "owner", status: "active" }) {
  // spam_trap_captures is the source used here: its backfill query matches
  // the schema (several other sources' queries do not — see the report).
  const raw = openDerivedDb(["org_brands", "org_members", "alerts", "brands", "spam_trap_captures"]);
  raw.exec("INSERT INTO brands (id, name, canonical_domain, tier) VALUES ('b1', 'Acme', 'acme.example', 'customer'), ('b2', 'Beta', 'beta.example', 'customer')");
  raw.exec("INSERT INTO org_brands (org_id, brand_id, is_primary) VALUES (7, 'b1', 1), (7, 'b2', 0), (8, 'other', 1)");
  if (owner) {
    raw.prepare("INSERT INTO org_members (org_id, user_id, role, status) VALUES (7, 'u1', ?, ?)").run(owner.role, owner.status);
  }
  for (let i = 0; i < threats; i++) {
    raw.prepare(
      `INSERT INTO spam_trap_captures (trap_address, trap_domain, from_address, spoofed_domain, spoofed_brand_id, severity, captured_at)
       VALUES ('trap@t.example', 't.example', ?, 'acme.example', 'b1', 'high', datetime('now', '-1 day'))`,
    ).run(`x${i}@evil.example`);
  }
  const cache = kv();
  const env = { DB: d1FromSqlite(raw, { swallow: () => false }), CACHE: cache } as unknown as Env;
  return { raw, env, cache };
}

const alertCount = (raw: SqliteDb) =>
  (raw.prepare("SELECT COUNT(*) AS n FROM alerts WHERE brand_id = 'b1' AND source_type = 'spam_trap'").all()[0] as { n: number }).n;

afterEach(() => vi.restoreAllMocks());

describe.skipIf(!hasSqlite())("backfillAlertsForBrand — owner + budget", () => {
  it("no owner → skipped_reason no_org_owner (and warns)", async () => {
    const { env } = rig(0, { role: "viewer", status: "active" });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const s = await backfillAlertsForBrand(env, "b1");
    expect(s.skipped_reason).toBe("no_org_owner");
    expect(warn).toHaveBeenCalled();
  });

  it("a REMOVED owner never owns backfilled alerts (L1)", async () => {
    const { env } = rig(2, { role: "owner", status: "removed" });
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const s = await backfillAlertsForBrand(env, "b1");
    expect(s.skipped_reason).toBe("no_org_owner");
    expect(s.created).toBe(0);
  });

  it("a budgeted run stops incomplete and the next run continues to completion", async () => {
    const { raw, env } = rig(5);
    vi.spyOn(console, "error").mockImplementation(() => {});
    const r1 = await backfillAlertsForBrand(env, "b1", 90, { maxCreates: 2 });
    expect(r1.incomplete).toBe(true);
    expect(alertCount(raw)).toBe(2);
    const r2 = await backfillAlertsForBrand(env, "b1", 90, { maxCreates: 2 });
    expect(r2.incomplete).toBe(true);
    expect(r2.skipped_duplicate).toBe(2);
    expect(alertCount(raw)).toBe(4);
    const r3 = await backfillAlertsForBrand(env, "b1", 90, { maxCreates: 2 });
    expect(r3.incomplete).toBeFalsy();
    expect(alertCount(raw)).toBe(5);
    const r4 = await backfillAlertsForBrand(env, "b1");
    expect(r4.created).toBe(0);
    expect(alertCount(raw)).toBe(5);
  });
});

describe.skipIf(!hasSqlite())("pending queue + Navigator drain", () => {
  it("claim path enqueues (deferred) instead of running the backfill", async () => {
    const { raw, env, cache } = rig(3);
    const pending: Promise<unknown>[] = [];
    await scheduleBrandAlertBackfill(env, { waitUntil: (p) => { pending.push(p); } }, "b1", "assign_org_brand");
    await Promise.all(pending);
    expect([...cache.store.keys()]).toEqual([`${ALERT_BACKFILL_PENDING_PREFIX}b1`]);
    expect(alertCount(raw)).toBe(0);
  });

  it("scheduleOrgAlertBackfill queues every brand of the org only", async () => {
    const { env, cache } = rig();
    await scheduleOrgAlertBackfill(env, undefined, 7, "invite_accept");
    expect([...cache.store.keys()].sort()).toEqual([`${ALERT_BACKFILL_PENDING_PREFIX}b1`, `${ALERT_BACKFILL_PENDING_PREFIX}b2`]);
  });

  it("drain processes one brand, removes it when finished, and is a no-op when empty", async () => {
    const { raw, env, cache } = rig(3);
    vi.spyOn(console, "error").mockImplementation(() => {});
    await enqueueBrandAlertBackfill(env, "b1", "test");
    const r = await drainAlertBackfillQueue(env, { softCapMs: 10_000 });
    expect(r.brand_id).toBe("b1");
    expect(r.created).toBe(3);
    expect(r.incomplete).toBe(false);
    expect(r.removed).toBe(true);
    expect(cache.store.size).toBe(0);
    expect(alertCount(raw)).toBe(3);
    const idle = await drainAlertBackfillQueue(env, { softCapMs: 10_000 });
    expect(idle).toMatchObject({ brand_id: null, removed: false });
  });

  it("drain keeps an unfinished brand queued and bumps its attempts", async () => {
    const { env, cache } = rig(3);
    vi.spyOn(console, "error").mockImplementation(() => {});
    await enqueueBrandAlertBackfill(env, "b1", "test");
    // A zero soft cap leaves no time to file anything: incomplete, kept.
    const r = await drainAlertBackfillQueue(env, { softCapMs: 0 });
    expect(r.incomplete).toBe(true);
    expect(r.removed).toBe(false);
    const entry = JSON.parse(cache.store.get(`${ALERT_BACKFILL_PENDING_PREFIX}b1`)!) as { attempts: number };
    expect(entry.attempts).toBe(1);
  });

  it("drain drops a brand whose org has no owner yet (invite acceptance re-queues it)", async () => {
    const { env, cache } = rig(3, null);
    vi.spyOn(console, "warn").mockImplementation(() => {});
    await enqueueBrandAlertBackfill(env, "b1", "test");
    const r = await drainAlertBackfillQueue(env, { softCapMs: 10_000 });
    expect(r.removed).toBe(true);
    expect(cache.store.size).toBe(0);
  });

  it("drain never throws when KV fails", async () => {
    const env = { CACHE: { list: async () => { throw new Error("kv down"); } } } as unknown as Env;
    vi.spyOn(console, "error").mockImplementation(() => {});
    const r = await drainAlertBackfillQueue(env, { softCapMs: 10_000 });
    expect(r.error).toBe("kv down");
  });
});

describe("wiring", () => {
  const read = (p: string) => readFileSync(resolve(__dirname, "..", p), "utf8");
  const auth = read("src/handlers/auth.ts");

  it("invite acceptance re-queues only for an org's FIRST active alert owner (L2)", () => {
    expect(auth).toMatch(/ALERT_OWNER_ORG_ROLES[^\n]*new Set\(\["owner", "admin", "analyst"\]\)/);
    const read1 = auth.indexOf("const orgHadAlertOwner");
    const insert = auth.indexOf("INSERT OR IGNORE INTO org_members (org_id, user_id, role, status, invited_by");
    expect(read1).toBeGreaterThan(0);
    expect(read1).toBeLessThan(insert);
    expect(auth).toMatch(/&& !orgHadAlertOwner;/);
    expect(auth).toMatch(/await scheduleOrgAlertBackfill\(env, workerCtx, invite\.org_id, "invite_accept"\)/);
    expect(read("src/routes/auth.ts")).toMatch(/handleOAuthCallback\(request, env, workerCtx\)/);
  });

  it("no claim path runs backfillAlertsForBrand inline any more", () => {
    for (const f of ["src/handlers/organizations.ts", "src/handlers/leadConversion.ts"]) {
      const src = read(f);
      expect(src).not.toMatch(/backfillAlertsForBrand\(/);
      expect(src).toMatch(/scheduleBrandAlertBackfill\(env, workerCtx,/);
    }
  });

  it("Navigator drains the queue every tick with no time gate", () => {
    const nav = read("src/cron/navigator.ts");
    const i = nav.indexOf("alertBackfillDrainResult = await drainAlertBackfillQueue(env");
    expect(i).toBeGreaterThan(0);
    const guard = nav.lastIndexOf("if (", i);
    expect(nav.slice(guard, i)).toMatch(/^if \(!isOverCap\(\)\) \{\s*$/);
  });
});
