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
  APP_RULES_V2,
  APP_STORE_V2_PROMOTED,
  APP_V2_ALERT_CLASSIFICATIONS,
} from "../src/lib/app-store-classifier-v2";
import {
  AppStoreAlertCleanupApplyError,
  AppStoreV2NotPromotedError,
  CLEANUP_MAX_BINDS,
  RETRIAGE_NOTE_DEFAULT,
  parseCleanupParams,
  pickKeptAlert,
  retriageNoteFor,
  runAppStoreAlertCleanup,
  runStamp,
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

describe("retriage notes (customer-visible resolution_notes)", () => {
  it("are short plain sentences, never a rule code", () => {
    expect(retriageNoteFor("S1o")).toBe("auto: matches the brand's own app");
    expect(retriageNoteFor("S2a")).toBe("auto: unrelated app with a similar name");
    expect(retriageNoteFor(null)).toBe(RETRIAGE_NOTE_DEFAULT);
    expect(retriageNoteFor("S9z")).toBe(RETRIAGE_NOTE_DEFAULT);
    for (const rule of APP_RULES_V2) {
      const note = retriageNoteFor(rule);
      expect(note.startsWith("auto: ")).toBe(true);
      expect(note).not.toMatch(/\bS\d|v2|classifier/i);
      expect(note.length).toBeLessThanOrEqual(80);
    }
  });
});

describe("pickKeptAlert", () => {
  const a = (id: string, over: Record<string, string | null> = {}) => ({
    id, source_id: "L1", severity: "high", created_at: `2026-01-01 00:00:${id.slice(-2)}`, status: "new",
    assigned_to: null, staff_assigned_to: null, resolution_notes: null, ...over,
  });
  it("human-touched first, then source_id = listing, then highest severity, then oldest, then id", () => {
    // Touched beats everything else.
    expect(pickKeptAlert([a("A01", { severity: "critical" }), a("A02", { status: "acknowledged", source_id: "ghost", severity: "low" })], "L1").id).toBe("A02");
    expect(pickKeptAlert([a("A01"), a("A02", { staff_assigned_to: "s1" })], "L1").id).toBe("A02");
    // Linked by source_id beats severity and age.
    expect(pickKeptAlert([a("A01", { source_id: "ghost", severity: "critical" }), a("A02", { severity: "low" })], "L1").id).toBe("A02");
    // Severity beats age (case-insensitive; unknown ranks last).
    expect(pickKeptAlert([a("A01", { severity: "medium" }), a("A02", { severity: "CRITICAL" })], "L1").id).toBe("A02");
    expect(pickKeptAlert([a("A01", { severity: null }), a("A02", { severity: "low" })], "L1").id).toBe("A02");
    // Then oldest, then smallest id.
    expect(pickKeptAlert([a("A02"), a("A01")], "L1").id).toBe("A01");
    expect(pickKeptAlert([a("A02", { created_at: "x" }), a("A01", { created_at: "x" })], "L1").id).toBe("A01");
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
    raw.prepare("INSERT INTO brands (id, name, canonical_domain, tier) VALUES ('b2', 'Globex', 'globex.example', 'monitored')").run();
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
    listing("LX", "a1", { brand_id: "b2" });      // another brand's listing with the same app_id
    alert("A08", "LX", d("a1"));                  // source names ANOTHER brand's listing → not linked → L1

    const dry = await run(P({ step: "relink" }));
    expect(dry).toMatchObject({ dry_run: true, run_at: null, scanned: 8, eligible: 4, applied: 0, done: true,
      skipped: { already_linked: 1, ambiguous_store: 1, no_listing: 1, no_details_app_id: 1 } });
    expect(get("A02").source_id).toBe("ghost-2");
    expect(logRows()).toHaveLength(0);

    const nowMs = Date.parse("2026-12-02T10:00:00.000Z");
    const applied = await run(P({ step: "relink", dryRun: false }), { nowMs });
    expect(applied).toMatchObject({ run_at: "2026-12-02T10:00:00.000Z", eligible: 4, applied: 4 });
    expect([get("A02").source_id, get("A03").source_id, get("A04").source_id, get("A07").source_id, get("A08").source_id])
      .toEqual(["L1", "ghost-3", "L2", "L1", "L1"]);
    expect(get("A04").status).toBe("false_positive"); // status untouched
    expect(logRows().map((r) => [r.alert_id, r.step, r.old_source_id, r.new_source_id]))
      .toEqual([["A02", "relink", "ghost-2", "L1"], ["A04", "relink", "ghost-4", "L2"], ["A07", "relink", null, "L1"],
        ["A08", "relink", "LX", "L1"]]);

    // Idempotent: a re-run finds nothing to relink.
    expect(await run(P({ step: "relink", dryRun: false }))).toMatchObject({ eligible: 0, applied: 0 });

    // Undo: dry run first, then apply; a row changed since is left alone.
    raw.prepare("UPDATE alerts SET source_id = 'L2' WHERE id = 'A07'").run();
    const runAt = "2026-12-02T10:00:00.000Z";
    expect(await run(P({ step: "undo", runAt }))).toMatchObject({ eligible: 3, applied: 0, undone_at: null, skipped: { changed_since: 1 } });
    expect(get("A02").source_id).toBe("L1");
    const undoAt = "2026-12-02T10:30:00.000Z";
    const undone = await run(P({ step: "undo", runAt, dryRun: false }), { nowMs: Date.parse(undoAt) });
    expect(undone).toMatchObject({ run_at: runAt, undone_at: undoAt, eligible: 3, applied: 3, skipped: { changed_since: 1 } });
    expect([get("A02").source_id, get("A04").source_id, get("A07").source_id, get("A08").source_id]).toEqual(["ghost-2", "ghost-4", "L2", "LX"]);
    expect(logRows().filter((r) => r.undone_at).map((r) => [r.alert_id, r.undone_at]))
      .toEqual([["A02", undoAt], ["A04", undoAt], ["A08", undoAt]]);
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

  it("collapse: keeps one open alert per listing (touched > linked > severity > oldest), closes untouched duplicates, undo restores", async () => {
    listing("L1", "a1");
    listing("L3", "a3");
    listing("L4", "a4");
    listing("L4a", "a4", { store: "android" });                     // a4 in two stores
    alert("A01", "ghost-1", d("a1"));                                // oldest, orphan (via details) → closed
    alert("A02", "L1", d("a1"));                                     // duplicate → closed
    alert("A03", "L1", d("a1"), { status: "acknowledged" });         // human touched → KEPT (touched first)
    alert("A04", "L1", d("a1"), { staff_assigned_to: "s1" });        // human touched, not kept → skipped
    alert("A05", "L1", d("a1"), { status: "false_positive" });       // closed → not in the group
    alert("A07", "ghost-7", d("a3"), { severity: "critical" });      // oldest + critical but not linked → closed
    alert("A08", "L3", d("a3"));                                     // linked, high → closed
    alert("A09", "L3", d("a3"), { severity: "critical" });           // linked + critical → KEPT
    alert("A10", "L4", d("a4"));                                     // L4's only unambiguous alert
    alert("A11", "ghost-11", d("a4", null));                         // store-less, a4 in two stores → excluded (no group)

    const dry = await run(P({ step: "collapse" }));
    expect(dry).toMatchObject({ scanned: 2, alerts_scanned: 7, eligible: 4, applied: 0, skipped: { human_touched: 1 } });
    expect(dry.sample).toEqual([
      { listing_id: "L1", alert_id: "A01", kept_alert_id: "A03" },
      { listing_id: "L1", alert_id: "A02", kept_alert_id: "A03" },
      { listing_id: "L3", alert_id: "A07", kept_alert_id: "A09" },
      { listing_id: "L3", alert_id: "A08", kept_alert_id: "A09" },
    ]);
    expect(get("A02").status).toBe("new");

    const runAt = "2026-12-02T11:00:00.000Z";
    const stamp = "2026-12-02 11:00:00.000";
    expect(runStamp(runAt)).toBe(stamp);
    const applied = await run(P({ step: "collapse", dryRun: false }), { nowMs: Date.parse(runAt) });
    expect(applied).toMatchObject({ eligible: 4, applied: 4 });
    expect(get("A02")).toMatchObject({ status: "resolved", resolution_notes: "auto: duplicate of A03", resolved_at: stamp, updated_at: stamp });
    expect(get("A01")).toMatchObject({ status: "resolved", resolution_notes: "auto: duplicate of A03" });
    expect(get("A07")).toMatchObject({ status: "resolved", resolution_notes: "auto: duplicate of A09" });
    expect(get("A08")).toMatchObject({ status: "resolved", resolution_notes: "auto: duplicate of A09" });
    for (const id of ["A03", "A04", "A09", "A10", "A11"]) expect(get(id).status).not.toBe("resolved");
    expect(logRows().map((r) => [r.alert_id, r.step, r.old_status, r.new_status, r.kept_alert_id, r.new_updated_at]))
      .toEqual([
        ["A01", "collapse", "new", "resolved", "A03", stamp], ["A02", "collapse", "new", "resolved", "A03", stamp],
        ["A07", "collapse", "new", "resolved", "A09", stamp], ["A08", "collapse", "new", "resolved", "A09", stamp],
      ]);

    // Re-run: the remaining groups hold only touched duplicates.
    expect(await run(P({ step: "collapse", dryRun: false }), { nowMs: Date.parse(runAt) + 1 }))
      .toMatchObject({ eligible: 0, applied: 0 });

    // A later edit that keeps status and notes (a staff note) still moves updated_at: undo leaves that alert alone.
    raw.prepare("UPDATE alerts SET staff_notes = 'checked', updated_at = '2026-12-03 09:00:00' WHERE id = 'A08'").run();
    const undone = await run(P({ step: "undo", runAt, dryRun: false }));
    expect(undone).toMatchObject({ eligible: 3, applied: 3, skipped: { changed_since: 1 } });
    expect(get("A02")).toMatchObject({ status: "new", resolution_notes: null, resolved_at: null, updated_at: "2026-01-02 00:00:00" });
    expect([get("A01").status, get("A07").status, get("A08").status]).toEqual(["new", "new", "resolved"]);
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
    alert("A01", "L1", d("a1"));                                // → false_positive, S3e note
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
    const note = "auto: app by an established organisation with a similar name";
    expect(get("A01")).toMatchObject({ status: "false_positive", resolution_notes: note, updated_at: runStamp(runAt) });
    expect(get("A02")).toMatchObject({ status: "false_positive", resolution_notes: note });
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
    listing("LX", "zz", { brand_id: "b2" });
    alert("A04", "LX", d("zz"));   // source_id names another brand's listing: not a source match
    const rows = raw.prepare(OPEN_ALERT_V2_SQL).all() as Array<{ via: string; n: number }>;
    expect(Object.fromEntries(rows.map((r) => [r.via, r.n]))).toEqual({ source_id: 1, details: 1, unmatched: 2 });
  });

  it("a write batch that fails part-way keeps what landed and reports run_at + applied; undo reverses it", async () => {
    listing("L1", "a1");
    for (let n = 0; n < 30; n++) alert(`A${String(n).padStart(3, "0")}`, `ghost-${n}`, d("a1"));
    const base = db;
    let calls = 0;
    db = {
      prepare: base.prepare.bind(base),
      batch: async (stmts: D1PreparedStatement[]) => {
        if (++calls === 2) throw new Error("D1_ERROR: SQLITE_CONSTRAINT: boom");
        return base.batch(stmts);
      },
    } as unknown as D1Database;
    const runAt = "2026-12-02T14:00:00.000Z";
    const err = await run(P({ step: "relink", limit: 500, dryRun: false }), { nowMs: Date.parse(runAt) }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(AppStoreAlertCleanupApplyError);
    const partial = (err as AppStoreAlertCleanupApplyError).result;
    expect(partial).toMatchObject({ run_at: runAt, eligible: 30, applied: 25 });
    expect((err as Error).message).toMatch(/run_at 2026-12-02T14:00:00.000Z/);
    expect(logRows()).toHaveLength(25);
    db = base;
    expect(await run(P({ step: "undo", runAt, dryRun: false }))).toMatchObject({ applied: 25 });
    expect((raw.prepare("SELECT COUNT(*) n FROM alerts WHERE source_id = 'L1'").get() as { n: number }).n).toBe(0);
  });

  it("a transient batch error is retried and the call completes", async () => {
    listing("L1", "a1");
    alert("A01", "ghost", d("a1"));
    const base = db;
    let calls = 0;
    db = {
      prepare: base.prepare.bind(base),
      batch: async (stmts: D1PreparedStatement[]) => {
        if (++calls === 1) throw new Error("D1_ERROR: Network connection lost.");
        return base.batch(stmts);
      },
    } as unknown as D1Database;
    expect(await run(P({ step: "relink", dryRun: false }))).toMatchObject({ applied: 1 });
    expect(calls).toBe(2);
    expect(get("A01").source_id).toBe("L1");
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
      expect(undo.undone_at).toBeTruthy();
      expect(audits()).toHaveLength(2);
      expect(JSON.parse(audits()[1]!.details)).toMatchObject({ step: "undo", run_at: res.run_at, undone_at: undo.undone_at, applied: 1 });
      expect(logRows()[0]!.undone_at).toBe(undo.undone_at);
      expect(get("A01").source_id).toBe("ghost");
    });

    it("a partial failure still writes the audit row (outcome failure, run_at, applied, error) and returns 500 with the partial result", async () => {
      listing("L1", "a1");
      for (let n = 0; n < 30; n++) alert(`A${String(n).padStart(3, "0")}`, `ghost-${n}`, d("a1"));
      const base = d1FromSqlite(raw);
      let calls = 0;
      env = { ...env, DB: { prepare: base.prepare.bind(base), batch: async (stmts: D1PreparedStatement[]) => {
        if (++calls === 2) throw new Error("D1_ERROR: SQLITE_CONSTRAINT: boom");
        return base.batch(stmts);
      } } } as unknown as Env;
      const r = await call("?step=relink&limit=500&dry_run=0");
      expect(r.status).toBe(500);
      const body = (await r.json()) as { success: boolean; error: string; data: CleanupResult };
      expect(body.success).toBe(false);
      expect(body.data).toMatchObject({ applied: 25, eligible: 30 });
      expect(body.data.run_at).toMatch(/^\d{4}-\d{2}-\d{2}T/);
      const rows = audit.prepare("SELECT action, details, outcome FROM audit_log").all() as Array<{ action: string; details: string; outcome: string }>;
      expect(rows).toHaveLength(1);
      expect(rows[0]!.outcome).toBe("failure");
      expect(JSON.parse(rows[0]!.details)).toMatchObject({ step: "relink", run_at: body.data.run_at, applied: 25 });
      expect(JSON.parse(rows[0]!.details).error).toMatch(/boom/);
    });

    it("is not reachable under the OIDC-only /api/internal/app-store/ prefix", async () => {
      expect((await worker.fetch(new Request("https://averrow.com/api/internal/app-store/alert-cleanup?step=relink",
        { method: "POST", headers: { Authorization: "Bearer s3cret" } }), env, execCtx)).status).toBe(404);
    });
  });
});
