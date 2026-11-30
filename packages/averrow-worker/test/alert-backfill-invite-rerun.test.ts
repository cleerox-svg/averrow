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
import { hasSqlite, openDerivedDb, d1FromSqlite, type SqliteDb, type StatementLogEntry } from "./sqlite-d1-harness";
import {
  ALERT_BACKFILL_PENDING_PREFIX,
  ALERT_BACKFILL_ROW_MAX_FAILURES,
  backfillAlertsForBrand,
  drainAlertBackfillQueue,
  enqueueBrandAlertBackfill,
  scheduleBrandAlertBackfill,
  scheduleOrgAlertBackfill,
} from "../src/lib/alert-backfill";
import type { Env } from "../src/types";

/** In-memory KV with the `list({ prefix, limit })` + metadata the drain uses. */
function kv() {
  const store = new Map<string, string>();
  const meta = new Map<string, unknown>();
  return {
    store,
    meta,
    get: async (k: string) => store.get(k) ?? null,
    put: async (k: string, v: string, o?: { metadata?: unknown }) => { store.set(k, v); meta.set(k, o?.metadata); },
    delete: async (k: string) => { store.delete(k); meta.delete(k); },
    list: async ({ prefix = "", limit = 1000 }: { prefix?: string; limit?: number } = {}) => ({
      keys: [...store.keys()].filter((k) => k.startsWith(prefix)).sort().slice(0, limit)
        .map((name) => ({ name, metadata: meta.get(name) })),
      list_complete: true,
    }),
  };
}

const pendingKey = (b: string) => `${ALERT_BACKFILL_PENDING_PREFIX}${b}`;
const entryOf = (cache: ReturnType<typeof kv>, b: string) =>
  JSON.parse(cache.store.get(pendingKey(b))!) as { attempts: number; nonce: string; failed: Record<string, number> };

function rig(threats = 0, owner: { role: string; status: string } | null = { role: "owner", status: "active" }) {
  // spam_trap_captures is the source used here (the other sources' tables
  // are not materialised, so they record a schema error each run; every
  // source's query is checked in alert-backfill-source-schema.test.ts).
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

function rigWithLog(n: number) {
  const r = rig(n);
  const log: StatementLogEntry[] = [];
  return { ...r, log, env: { ...r.env, DB: d1FromSqlite(r.raw, { log }) } as Env };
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
    const read1 = auth.indexOf("let orgHadAlertOwner");
    const insert = auth.indexOf("INSERT OR IGNORE INTO org_members (org_id, user_id, role, status, invited_by");
    expect(read1).toBeGreaterThan(0);
    expect(read1).toBeLessThan(insert);
    expect(auth).toMatch(/&& !orgHadAlertOwner;/);
    // A failed read defaults to "no owner yet" and never fails sign-in.
    expect(auth.slice(read1, insert)).toMatch(/catch \(err\) \{\s*orgHadAlertOwner = false;/);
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

/** Wrap a D1 so statements matching `re` throw `message`. */
function failing(db: D1Database, re: RegExp, message: string): D1Database {
  return {
    ...db,
    prepare: (sql: string) => {
      const st = db.prepare(sql);
      if (!re.test(sql)) return st;
      const boom = async () => { throw new Error(message); };
      const wrap = { bind: () => wrap, all: boom, first: boom, run: boom };
      return wrap as unknown as D1PreparedStatement;
    },
    batch: db.batch.bind(db),
  } as unknown as D1Database;
}

describe.skipIf(!hasSqlite())("review round 2 — transient errors, bounded dedup, stuck rows, nonce", () => {
  it("a transient error keeps the brand queued (M1a); a schema error does not", async () => {
    const { env, cache } = rig(3);
    vi.spyOn(console, "error").mockImplementation(() => {});
    const overloaded = { ...env, DB: failing(env.DB, /FROM spam_trap_captures/, "D1 DB is overloaded") } as Env;
    await enqueueBrandAlertBackfill(overloaded, "b1", "test");
    const r = await drainAlertBackfillQueue(overloaded, { softCapMs: 10_000 });
    expect(r.transient_errors).toBeGreaterThan(0);
    expect(r.removed).toBe(false);
    expect(entryOf(cache, "b1").attempts).toBe(1);
    // The missing source tables in this rig are schema errors: they alone
    // never keep a brand queued.
    const ok = await drainAlertBackfillQueue(env, { softCapMs: 10_000 });
    expect(ok.errors).toBeGreaterThan(0);
    expect(ok.transient_errors).toBe(0);
    expect(ok.removed).toBe(true);
  });

  it("a failed dedup read is recorded once and stops that source (M1b)", async () => {
    const { raw, env } = rig(5);
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    const broken = { ...env, DB: failing(env.DB, /FROM alerts\s+WHERE source_type = \?/, "D1 DB is overloaded") } as Env;
    const s1 = await backfillAlertsForBrand(broken, "b1");
    expect(s1.by_source.spam_trap!.errors).toBe(1);
    expect(s1.by_source.spam_trap!.created).toBe(0);
    expect(alertCount(raw)).toBe(0);
    expect(err.mock.calls.filter((c) => String(c[0]).includes("source=spam_trap")).length).toBe(1);
  });

  it("dedup reads only this source's ids and checks brand_id in code (M2)", async () => {
    const { raw, env, log } = rigWithLog(3);
    // Same source_type + source_id, OTHER brand: must not count as a dup.
    raw.exec(`INSERT INTO alerts (id, user_id, brand_id, alert_type, severity, title, summary, source_type, source_id)
      VALUES ('x', 'u9', 'b2', 'phishing_detected', 'high', 't', 's', 'spam_trap', '1')`);
    vi.spyOn(console, "error").mockImplementation(() => {});
    const s1 = await backfillAlertsForBrand(env, "b1");
    expect(s1.by_source.spam_trap!.created).toBe(3);
    const dedup = log.filter((e) => /FROM alerts\s+WHERE source_type = \? AND source_id IN/.test(e.sql));
    expect(dedup).toHaveLength(1);
    // Rows share captured_at, so the `id DESC` tie-breaker fixes the order.
    expect(dedup[0]!.binds).toEqual(["spam_trap", "3", "2", "1"]);
    expect(log.some((e) => /FROM alerts WHERE brand_id = \? AND source_type = \?/.test(e.sql))).toBe(false);
  });

  it("a row whose createAlert keeps throwing is skipped after N failures; progress resets attempts (L1)", async () => {
    const { raw, env, cache } = rig(2);
    vi.spyOn(console, "error").mockImplementation(() => {});
    // Row 1's insert always fails transiently; row 2 files.
    let calls = 0;
    const flaky = {
      ...env,
      DB: {
        ...env.DB,
        prepare: (sql: string) => {
          const st = env.DB.prepare(sql);
          if (!/INSERT INTO alerts/i.test(sql)) return st;
          return {
            bind: (...args: unknown[]) => {
              const bound = st.bind(...args);
              return {
                ...bound,
                run: async () => {
                  calls++;
                  if (args.includes("1")) throw new Error("D1 DB is overloaded");
                  return bound.run();
                },
              };
            },
          } as unknown as D1PreparedStatement;
        },
        batch: env.DB.batch.bind(env.DB),
      },
    } as unknown as Env;
    await enqueueBrandAlertBackfill(flaky, "b1", "test");
    const r1 = await drainAlertBackfillQueue(flaky, { softCapMs: 10_000 });
    expect(r1.created).toBe(1);
    expect(r1.removed).toBe(false);
    expect(entryOf(cache, "b1").attempts).toBe(0); // progress → no attempt counted
    for (let i = 0; i < ALERT_BACKFILL_ROW_MAX_FAILURES - 1; i++) {
      await drainAlertBackfillQueue(flaky, { softCapMs: 10_000 });
    }
    expect(Object.values(entryOf(cache, "b1").failed)).toEqual([ALERT_BACKFILL_ROW_MAX_FAILURES]);
    const before = calls;
    const last = await drainAlertBackfillQueue(flaky, { softCapMs: 10_000 });
    expect(calls).toBe(before); // the stuck row is no longer attempted
    expect(last.removed).toBe(true);
    expect(alertCount(raw)).toBe(1);
  });

  it("the least recently tried brand runs first, so one stuck brand never blocks the queue", async () => {
    const { env } = rig(0);
    await enqueueBrandAlertBackfill(env, "b1", "test");
    await enqueueBrandAlertBackfill(env, "b2", "test");
    const overloaded = { ...env, DB: failing(env.DB, /FROM spam_trap_captures/, "D1 DB is overloaded") } as Env;
    vi.spyOn(console, "error").mockImplementation(() => {});
    const t = { v: 1_000 };
    const a = await drainAlertBackfillQueue(overloaded, { softCapMs: 10_000, now: () => t.v++ });
    const b = await drainAlertBackfillQueue(overloaded, { softCapMs: 10_000, now: () => t.v++ });
    const c = await drainAlertBackfillQueue(overloaded, { softCapMs: 10_000, now: () => t.v++ });
    expect([a.brand_id, b.brand_id, c.brand_id]).toEqual(["b1", "b2", "b1"]);
  });

  it("a re-enqueue during a run is never clobbered (L3)", async () => {
    const { env, cache } = rig(1);
    vi.spyOn(console, "error").mockImplementation(() => {});
    await enqueueBrandAlertBackfill(env, "b1", "first");
    // Re-enqueue as soon as the run reads its source rows.
    const racing = {
      ...env,
      DB: {
        ...env.DB,
        prepare: (sql: string) => {
          if (/FROM spam_trap_captures/.test(sql)) void enqueueBrandAlertBackfill(env, "b1", "second");
          return env.DB.prepare(sql);
        },
        batch: env.DB.batch.bind(env.DB),
      },
    } as unknown as Env;
    const r = await drainAlertBackfillQueue(racing, { softCapMs: 10_000 });
    expect(r.superseded).toBe(true);
    expect(r.removed).toBe(false);
    expect(JSON.parse(cache.store.get(pendingKey("b1"))!).reason).toBe("second");
  });
});

