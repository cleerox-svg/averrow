/**
 * App-store alert cleanup (lib/app-store-alert-cleanup.ts,
 * handlers/appStoreAlertCleanup.ts, migration 0343): relink, collapse,
 * retriage (refused until v2 is promoted), undo — against a real migrated
 * SQLite schema.
 */
import { describe, it, expect, beforeEach, vi } from "vitest";

vi.mock("cloudflare:workers", () => ({ WorkflowEntrypoint: class {}, DurableObject: class {}, WorkerEntrypoint: class {} }));
vi.mock("cloudflare:workflows", () => ({ NonRetryableError: class extends Error {} }));
import { hasSqlite, openMigratedDb, d1FromSqlite, fakeKv, type SqliteDb } from "./sqlite-d1-harness";
import {
  APP_STORE_V2_PROMOTED,
  APP_V2_ALERT_CLASSIFICATIONS,
} from "../src/lib/app-store-classifier-v2";
import {
  AppStoreV2NotPromotedError,
  CLEANUP_MAX_BINDS,
  parseCleanupParams,
  runAppStoreAlertCleanup,
  type CleanupParams,
  type CleanupResult,
} from "../src/lib/app-store-alert-cleanup";
import { OPEN_ALERT_V2_SQL } from "../src/handlers/appStoreV2Shadow";
import worker from "../src/index";
import type { Env } from "../src/types";

const P = (over: Partial<CleanupParams> & Pick<CleanupParams, "step">): CleanupParams => ({
  dryRun: true, limit: 200, cursor: null, runAt: null, ...over,
});

describe("parseCleanupParams", () => {
  const p = (qs: string) => parseCleanupParams(new URLSearchParams(qs));
  it("requires a known step; dry run unless dry_run=0; clamps limit per step", () => {
    expect(p("").ok).toBe(false);
    expect(p("step=nuke").ok).toBe(false);
    const r = p("step=relink");
    expect(r.ok && r.value).toEqual({ step: "relink", dryRun: true, limit: 200, cursor: null, runAt: null });
    const c = p("step=collapse&limit=9999&dry_run=0&cursor=L9");
    expect(c.ok && c.value).toMatchObject({ step: "collapse", dryRun: false, limit: 200, cursor: "L9" });
    const d = p("step=collapse&limit=abc");
    expect(d.ok && d.value.limit).toBe(50);
    expect(p(`step=relink&cursor=${"x".repeat(129)}`).ok).toBe(false);
  });
  it("undo needs a well-formed run_at; other steps ignore it", () => {
    expect(p("step=undo").ok).toBe(false);
    expect(p("step=undo&run_at=yesterday").ok).toBe(false);
    const u = p("step=undo&run_at=2026-12-02T10:00:00.000Z");
    expect(u.ok && u.value.runAt).toBe("2026-12-02T10:00:00.000Z");
    const r = p("step=relink&run_at=2026-12-02T10:00:00.000Z");
    expect(r.ok && r.value.runAt).toBeNull();
  });
});

describe("v2 promotion flag", () => {
  it("is off: retriage is built but disabled until the owner promotes v2", () => {
    expect(APP_STORE_V2_PROMOTED).toBe(false);
    expect(APP_V2_ALERT_CLASSIFICATIONS).toEqual(["impersonation"]);
  });
});

describe.skipIf(!hasSqlite())("D1: app-store alert cleanup", () => {
  let raw: SqliteDb;
  let audit: SqliteDb;
  let env: Env;
  let db: D1Database;
  let maxBinds: number;

  const listing = (id: string, appId: string, over: Record<string, unknown> = {}) => {
    const row = { id, brand_id: "b1", store: "ios", app_id: appId, app_name: "Acme", classification: "impersonation",
      classified_by: "system", classification_v2: "suspicious", rule_v2: "S2o", ...over };
    const cols = Object.keys(row);
    raw.prepare(`INSERT INTO app_store_listings (${cols.join(", ")}) VALUES (${cols.map(() => "?").join(", ")})`)
      .run(...(Object.values(row) as Array<string | number | null>));
  };
  const alert = (id: string, sourceId: string | null, details: unknown, over: Record<string, unknown> = {}) => {
    const row = { id, brand_id: "b1", user_id: "u1", alert_type: "app_store_impersonation", severity: "high", title: "t",
      summary: "s", details: typeof details === "string" ? details : JSON.stringify(details), source_type: "app_store_monitor",
      source_id: sourceId, status: "new", created_at: `2026-01-01 00:00:${id.slice(-2).padStart(2, "0")}`,
      updated_at: "2026-01-02 00:00:00", ...over };
    const cols = Object.keys(row);
    raw.prepare(`INSERT INTO alerts (${cols.join(", ")}) VALUES (${cols.map(() => "?").join(", ")})`)
      .run(...(Object.values(row) as Array<string | number | null>));
  };
  const get = (id: string) => raw.prepare("SELECT * FROM alerts WHERE id = ?").get(id) as Record<string, string | null>;
  const logRows = () => raw.prepare("SELECT * FROM app_store_alert_cleanup_log ORDER BY run_at, alert_id").all() as Array<Record<string, string | null>>;
  const run = (params: CleanupParams, opts: { nowMs?: number; v2Promoted?: boolean } = {}) =>
    runAppStoreAlertCleanup(db as unknown as D1Database, params, opts);
  const d = (appId: string, store: string | null = "ios") => (store ? { store, app_id: appId } : { app_id: appId });

  beforeEach(async () => {
    raw = openMigratedDb();
    const { DatabaseSync } = await import("node:sqlite");
    audit = new DatabaseSync(":memory:") as unknown as SqliteDb;
    audit.exec(`CREATE TABLE audit_log (id TEXT PRIMARY KEY, timestamp TEXT DEFAULT (datetime('now')), user_id TEXT,
      action TEXT NOT NULL, resource_type TEXT, resource_id TEXT, details TEXT, ip_address TEXT, user_agent TEXT,
      outcome TEXT NOT NULL DEFAULT 'success')`);
    const base = d1FromSqlite(raw);
    maxBinds = 0;
    // Record the largest bind count of any statement the module prepares.
    db = {
      prepare: (sql: string) => {
        const s = base.prepare(sql);
        return { ...s, bind: (...a: unknown[]) => { maxBinds = Math.max(maxBinds, a.length); return s.bind(...a); } };
      },
      batch: base.batch.bind(base),
    } as unknown as D1Database;
    env = { AVERROW_INTERNAL_SECRET: "s3cret", DB: db, AUDIT_DB: d1FromSqlite(audit), CACHE: fakeKv() } as unknown as Env;
    raw.prepare("INSERT INTO brands (id, name, canonical_domain, tier) VALUES ('b1', 'Acme', 'acme.example', 'monitored')").run();
  });

  it("relink: dry run counts; apply re-points unambiguous orphans only; logs old → new; undo restores", async () => {
    listing("L1", "a1");
    listing("L2", "a2");
    listing("L2a", "a2", { store: "android" });  // same app_id in two stores
    alert("A01", "L1", d("a1"));                  // already linked
    alert("A02", "ghost-2", d("a1"));             // orphan → L1
    alert("A03", "ghost-3", d("a2", null));       // no store, a2 in two stores → ambiguous
    alert("A04", "ghost-4", d("a2"), { status: "false_positive" }); // orphan, any status → L2
    alert("A05", "ghost-5", d("zz"));             // no listing
    alert("A06", "ghost-6", "not json");          // no details app_id
    alert("A07", null, d("a1", null));            // null source, store-less but unique (a1 only in ios) → L1

    const dry = await run(P({ step: "relink" }));
    expect(dry).toMatchObject({ dry_run: true, run_at: null, scanned: 7, eligible: 3, applied: 0, done: true,
      skipped: { already_linked: 1, ambiguous_store: 1, no_listing: 1, no_details_app_id: 1 } });
    expect(get("A02").source_id).toBe("ghost-2");
    expect(logRows()).toHaveLength(0);

    const nowMs = Date.parse("2026-12-02T10:00:00.000Z");
    const applied = await run(P({ step: "relink", dryRun: false }), { nowMs });
    expect(applied).toMatchObject({ run_at: "2026-12-02T10:00:00.000Z", eligible: 3, applied: 3 });
    expect([get("A02").source_id, get("A03").source_id, get("A04").source_id, get("A07").source_id])
      .toEqual(["L1", "ghost-3", "L2", "L1"]);
    expect(get("A04").status).toBe("false_positive"); // status untouched
    expect(logRows().map((r) => [r.alert_id, r.step, r.old_source_id, r.new_source_id]))
      .toEqual([["A02", "relink", "ghost-2", "L1"], ["A04", "relink", "ghost-4", "L2"], ["A07", "relink", null, "L1"]]);

    // Idempotent: a re-run finds nothing to relink.
    expect(await run(P({ step: "relink", dryRun: false }))).toMatchObject({ eligible: 0, applied: 0 });

    // Undo: dry run first, then apply; a row changed since is left alone.
    raw.prepare("UPDATE alerts SET source_id = 'L2' WHERE id = 'A07'").run();
    const runAt = "2026-12-02T10:00:00.000Z";
    expect(await run(P({ step: "undo", runAt }))).toMatchObject({ eligible: 2, applied: 0, skipped: { changed_since: 1 } });
    expect(get("A02").source_id).toBe("L1");
    const undone = await run(P({ step: "undo", runAt, dryRun: false }));
    expect(undone).toMatchObject({ run_at: runAt, eligible: 2, applied: 2, skipped: { changed_since: 1 } });
    expect([get("A02").source_id, get("A04").source_id, get("A07").source_id]).toEqual(["ghost-2", "ghost-4", "L2"]);
    expect(logRows().filter((r) => r.undone_at).map((r) => r.alert_id)).toEqual(["A02", "A04"]);
    // Undo is idempotent.
    expect(await run(P({ step: "undo", runAt, dryRun: false }))).toMatchObject({ eligible: 0, applied: 0, scanned: 1 });
  });

  it("relink pages by alert id", async () => {
    listing("L1", "a1");
    for (const i of [1, 2, 3, 4, 5]) alert(`A0${i}`, `ghost-${i}`, d("a1"));
    const p1 = await run(P({ step: "relink", limit: 2, dryRun: false }));
    expect(p1).toMatchObject({ scanned: 2, applied: 2, next_cursor: "A02", done: false });
    const p2 = await run(P({ step: "relink", limit: 2, cursor: "A02", dryRun: false }), { nowMs: Date.now() + 1 });
    expect(p2).toMatchObject({ scanned: 2, applied: 2, next_cursor: "A04" });
    const p3 = await run(P({ step: "relink", limit: 2, cursor: "A04", dryRun: false }), { nowMs: Date.now() + 2 });
    expect(p3).toMatchObject({ scanned: 1, applied: 1, next_cursor: null, done: true });
    expect((raw.prepare("SELECT COUNT(*) n FROM alerts WHERE source_id = 'L1'").get() as { n: number }).n).toBe(5);
  });

  it("collapse: keeps the oldest open alert per listing, closes untouched duplicates as resolved, undo restores", async () => {
    listing("L1", "a1");
    listing("L2", "a2");
    listing("L3", "a3");
    alert("A01", "ghost-1", d("a1"));                           // oldest, orphan (resolved via details) → kept
    alert("A02", "L1", d("a1"));                                // duplicate → resolved
    alert("A03", "L1", d("a1"), { status: "acknowledged" });    // human touched → skipped
    alert("A04", "L1", d("a1"), { staff_assigned_to: "s1" });   // human touched → skipped
    alert("A05", "L1", d("a1"), { status: "false_positive" });  // closed → not in the group
    alert("A06", "L2", d("a2"));                                // single open alert → no group
    alert("A07", "L3", d("a3"));
    alert("A08", "L3", d("a3"));
    alert("A09", "L3", d("a3"), { resolution_notes: "customer note" }); // touched → skipped

    const dry = await run(P({ step: "collapse" }));
    expect(dry).toMatchObject({ scanned: 2, alerts_scanned: 7, eligible: 2, applied: 0, skipped: { human_touched: 3 } });
    expect(dry.sample).toEqual([
      { listing_id: "L1", alert_id: "A02", kept_alert_id: "A01" },
      { listing_id: "L3", alert_id: "A08", kept_alert_id: "A07" },
    ]);
    expect(get("A02").status).toBe("new");

    const runAt = "2026-12-02T11:00:00.000Z";
    const applied = await run(P({ step: "collapse", dryRun: false }), { nowMs: Date.parse(runAt) });
    expect(applied).toMatchObject({ eligible: 2, applied: 2 });
    expect(get("A02")).toMatchObject({ status: "resolved", resolution_notes: "auto: duplicate of A01" });
    expect(get("A02").resolved_at).toBeTruthy();
    expect(get("A08")).toMatchObject({ status: "resolved", resolution_notes: "auto: duplicate of A07" });
    for (const id of ["A01", "A03", "A04", "A06", "A07", "A09"]) expect(get(id).status).not.toBe("resolved");
    expect(logRows().map((r) => [r.alert_id, r.step, r.old_status, r.new_status, r.kept_alert_id]))
      .toEqual([["A02", "collapse", "new", "resolved", "A01"], ["A08", "collapse", "new", "resolved", "A07"]]);

    // Re-run: the remaining groups hold only touched duplicates.
    expect(await run(P({ step: "collapse", dryRun: false }), { nowMs: Date.parse(runAt) + 1 }))
      .toMatchObject({ eligible: 0, applied: 0 });

    const undone = await run(P({ step: "undo", runAt, dryRun: false }));
    expect(undone).toMatchObject({ eligible: 2, applied: 2 });
    expect(get("A02")).toMatchObject({ status: "new", resolution_notes: null, resolved_at: null, updated_at: "2026-01-02 00:00:00" });
    expect(get("A08").status).toBe("new");
  });

  it("collapse never closes a duplicate once its kept alert is no longer open", async () => {
    listing("L1", "a1");
    alert("A01", "L1", d("a1"));
    alert("A02", "L1", d("a1"));
    // Simulate a human closing the keeper between the read and the write: wrap batch.
    const base = db;
    db = {
      prepare: base.prepare.bind(base),
      batch: async (stmts: D1PreparedStatement[]) => {
        raw.prepare("UPDATE alerts SET status = 'resolved' WHERE id = 'A01'").run();
        return base.batch(stmts);
      },
    } as unknown as D1Database;
    expect(await run(P({ step: "collapse", dryRun: false }))).toMatchObject({ eligible: 1, applied: 0 });
    expect(get("A02").status).toBe("new");
    expect(logRows()).toHaveLength(0);
  });

  it("collapse pages by listing id", async () => {
    for (const n of [1, 2, 3]) {
      listing(`L${n}`, `a${n}`);
      alert(`A${n}1`, `L${n}`, d(`a${n}`));
      alert(`A${n}2`, `L${n}`, d(`a${n}`));
    }
    const p1 = await run(P({ step: "collapse", limit: 2 }));
    expect(p1).toMatchObject({ scanned: 2, eligible: 2, next_cursor: "L2", done: false });
    const p2 = await run(P({ step: "collapse", limit: 2, cursor: "L2" }));
    expect(p2).toMatchObject({ scanned: 1, eligible: 1, next_cursor: null, done: true });
  });

  it("retriage: refused while v2 is not promoted (lib and route); when promoted, dismisses non-impersonation verdicts; undo", async () => {
    listing("L1", "a1", { classification_v2: "third_party", rule_v2: "S3e" });
    listing("L2", "a2", { classification_v2: "impersonation", rule_v2: "S3u" });
    listing("L3", "a3", { classification_v2: null, rule_v2: null });
    alert("A01", "L1", d("a1"));                                // → false_positive, 'auto: v2 S3e'
    alert("A02", "ghost-2", d("a1"));                           // via details → dismissed too
    alert("A03", "L2", d("a2"));                                // v2 impersonation → kept
    alert("A04", "L3", d("a3"));                                // v2 not computed
    alert("A05", "ghost-5", d("zz"));                           // no listing
    alert("A06", "L1", d("a1"), { assigned_to: "cust-1" });     // human touched
    alert("A07", "L1", d("a1"), { status: "resolved" });        // closed: not scanned

    await expect(run(P({ step: "retriage" }))).rejects.toBeInstanceOf(AppStoreV2NotPromotedError);
    await expect(run(P({ step: "retriage", dryRun: false }))).rejects.toBeInstanceOf(AppStoreV2NotPromotedError);

    const dry = await run(P({ step: "retriage" }), { v2Promoted: true });
    expect(dry).toMatchObject({ scanned: 6, eligible: 2, applied: 0,
      skipped: { v2_keeps: 1, v2_not_computed: 1, no_listing: 1, human_touched: 1 } });

    const runAt = "2026-12-02T12:00:00.000Z";
    const applied = await run(P({ step: "retriage", dryRun: false }), { v2Promoted: true, nowMs: Date.parse(runAt) });
    expect(applied).toMatchObject({ eligible: 2, applied: 2 });
    expect(get("A01")).toMatchObject({ status: "false_positive", resolution_notes: "auto: v2 S3e" });
    expect(get("A02")).toMatchObject({ status: "false_positive", resolution_notes: "auto: v2 S3e" });
    expect([get("A03").status, get("A04").status, get("A05").status, get("A06").status]).toEqual(["new", "new", "new", "new"]);

    expect(await run(P({ step: "undo", runAt, dryRun: false }))).toMatchObject({ applied: 2 });
    expect([get("A01").status, get("A02").status]).toEqual(["new", "new"]);
    expect(get("A01").resolution_notes).toBeNull();
  });

  it("retriage skips an alert whose listing verdict changed after the read", async () => {
    listing("L1", "a1", { classification_v2: "third_party", rule_v2: "S3e" });
    alert("A01", "L1", d("a1"));
    const base = db;
    db = {
      prepare: base.prepare.bind(base),
      batch: async (stmts: D1PreparedStatement[]) => {
        raw.prepare("UPDATE app_store_listings SET classification_v2 = 'impersonation', rule_v2 = 'S3u' WHERE id = 'L1'").run();
        return base.batch(stmts);
      },
    } as unknown as D1Database;
    expect(await run(P({ step: "retriage", dryRun: false }), { v2Promoted: true })).toMatchObject({ eligible: 1, applied: 0 });
    expect(get("A01").status).toBe("new");
  });

  it("every statement binds ≤ 90 values, also at the largest page sizes", async () => {
    for (let n = 0; n < 60; n++) {
      listing(`L${n}`, `a${n}`, { classification_v2: "unrelated", rule_v2: "S2a" });
      alert(`A${String(n).padStart(3, "0")}0`, `ghost-${n}`, d(`a${n}`));
      alert(`A${String(n).padStart(3, "0")}1`, `L${n}`, d(`a${n}`));
    }
    const t = Date.parse("2026-12-02T13:00:00.000Z");
    const r1 = await run(P({ step: "relink", limit: 500, dryRun: false }), { nowMs: t });
    const r2 = await run(P({ step: "collapse", limit: 200, dryRun: false }), { nowMs: t + 1 });
    const r3 = await run(P({ step: "retriage", limit: 500, dryRun: false }), { nowMs: t + 2, v2Promoted: true });
    expect([r1.applied, r2.applied, r3.applied]).toEqual([60, 60, 60]);
    const r4 = await run(P({ step: "undo", runAt: new Date(t + 2).toISOString(), limit: 500, dryRun: false }));
    expect(r4.applied).toBe(60);
    expect(maxBinds).toBeGreaterThan(0);
    expect(maxBinds).toBeLessThanOrEqual(CLEANUP_MAX_BINDS);
  });

  it("the shared matcher keeps the shadow report's open-alert match unchanged", async () => {
    listing("L1", "a1", { classification_v2: "suspicious", rule_v2: "S1u" });
    alert("A01", "L1", d("a1"));
    alert("A02", "ghost", d("a1"));
    alert("A03", "ghost", d("zz"));
    const rows = raw.prepare(OPEN_ALERT_V2_SQL).all() as Array<{ via: string; n: number }>;
    expect(Object.fromEntries(rows.map((r) => [r.via, r.n]))).toEqual({ source_id: 1, details: 1, unmatched: 1 });
  });

  describe("route", () => {
    const execCtx = { waitUntil() {}, passThroughOnException() {} } as unknown as ExecutionContext;
    const call = (qs: string, auth: string | null = "Bearer s3cret", method = "POST") =>
      worker.fetch(new Request(`https://averrow.com/api/internal/app-store-classifier-v2/alert-cleanup${qs}`,
        { method, headers: auth ? { Authorization: auth } : {} }), env, execCtx);
    const data = async (r: Response) => ((await r.json()) as { data: CleanupResult }).data;
    const audits = () => audit.prepare("SELECT action, details FROM audit_log").all() as Array<{ action: string; details: string }>;

    it("needs the internal secret; 400 on bad params; dry run by default writes no audit row", async () => {
      expect((await call("?step=relink", null)).status).toBe(401);
      expect((await call("?step=relink", "Bearer nope")).status).toBe(401);
      expect((await call("?step=bogus")).status).toBe(400);
      expect((await call("?step=undo")).status).toBe(400);
      const r = await call("?step=relink");
      expect(r.status).toBe(200);
      expect((await data(r)).dry_run).toBe(true);
      expect(audits()).toHaveLength(0);
    });

    it("retriage is 409 while v2 is not promoted, dry run included", async () => {
      const r = await call("?step=retriage");
      expect(r.status).toBe(409);
      expect(((await r.json()) as { error: string }).error).toMatch(/not promoted/);
      expect((await call("?step=retriage&dry_run=0")).status).toBe(409);
      expect(audits()).toHaveLength(0);
    });

    it("an applied call writes one audit_log row carrying its run_at", async () => {
      listing("L1", "a1");
      alert("A01", "ghost", d("a1"));
      const res = await data(await call("?step=relink&dry_run=0"));
      expect(res).toMatchObject({ applied: 1 });
      const rows = audits();
      expect(rows).toHaveLength(1);
      expect(rows[0]!.action).toBe("app_store_alert_cleanup");
      expect(JSON.parse(rows[0]!.details)).toMatchObject({ step: "relink", run_at: res.run_at, applied: 1 });
      const undo = await data(await call(`?step=undo&run_at=${res.run_at}&dry_run=0`));
      expect(undo.applied).toBe(1);
      expect(audits()).toHaveLength(2);
      expect(get("A01").source_id).toBe("ghost");
    });

    it("is not reachable under the OIDC-only /api/internal/app-store/ prefix", async () => {
      expect((await worker.fetch(new Request("https://averrow.com/api/internal/app-store/alert-cleanup?step=relink",
        { method: "POST", headers: { Authorization: "Bearer s3cret" } }), env, execCtx)).status).toBe(404);
    });
  });
});
