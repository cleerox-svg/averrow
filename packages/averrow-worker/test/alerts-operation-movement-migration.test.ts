/**
 * Migration 0347 — rebuild of `alerts` to add `operation_movement` to the
 * alert_type CHECK. Applied statement-by-statement on top of a DB built from
 * every earlier migration, with seed rows (incl. org_id and staff_* columns)
 * inserted BEFORE the rebuild.
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, it, expect } from "vitest";
import { splitStatements } from "./migration-schema";
import { hasSqlite, openMigratedDb, type SqliteDb } from "./sqlite-d1-harness";

const FILE = "0347_alerts_operation_movement.sql";
const MIGRATION = readFileSync(resolve(__dirname, "..", "migrations", FILE), "utf8");

const EXPECTED_INDEXES = [
  "idx_alerts_user_status",
  "idx_alerts_brand",
  "idx_alerts_severity",
  "idx_alerts_created",
  "idx_alerts_org",
  "idx_alerts_source",
];

function preMigrationDb(): SqliteDb {
  return openMigratedDb({ exclude: [FILE] });
}
function apply(db: SqliteDb): void {
  for (const stmt of splitStatements(MIGRATION)) db.exec(`${stmt};`);
}
const cols = (db: SqliteDb) =>
  (db.prepare("PRAGMA table_info(alerts)").all() as Array<{ name: string; type: string; notnull: number; dflt_value: unknown; pk: number }>)
    .map(({ name, type, notnull, dflt_value, pk }) => ({ name, type, notnull, dflt_value, pk }));
const indexes = (db: SqliteDb) =>
  (db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'alerts' AND name NOT LIKE 'sqlite_%' ORDER BY name").all() as Array<{ name: string }>)
    .map((r) => r.name);

function insertAlert(db: SqliteDb, row: Record<string, unknown>): void {
  const keys = Object.keys(row);
  db.prepare(`INSERT INTO alerts (${keys.join(",")}) VALUES (${keys.map(() => "?").join(",")})`).run(...(keys.map((k) => row[k]) as never[]));
}

describe.skipIf(!hasSqlite())("migration 0347_alerts_operation_movement", () => {
  it("the pre-migration schema rejects operation_movement (the test is meaningful)", () => {
    const db = preMigrationDb();
    expect(() => insertAlert(db, { id: "x", brand_id: "b", user_id: "u", alert_type: "operation_movement", title: "t", summary: "s" })).toThrow(/CHECK/i);
  });

  it("preserves every row and column through the rebuild (org_id and staff_* included)", () => {
    const db = preMigrationDb();
    insertAlert(db, {
      id: "a1", brand_id: "b1", user_id: "u1", alert_type: "phishing_detected", severity: "high",
      title: "T1", summary: "S1", details: '{"k":1}', source_type: "threat", source_id: "t1",
      ai_assessment: "ai", ai_recommendations: "rec", status: "acknowledged",
      acknowledged_at: "2026-01-01 00:00:00", resolved_at: null, resolution_notes: "note",
      email_sent: 1, webhook_sent: 1, created_at: "2026-01-01 00:00:00", updated_at: "2026-01-02 00:00:00",
      assigned_to: "u2", assigned_at: "2026-01-01 01:00:00", org_id: 7,
      staff_assigned_to: "staff1", staff_assigned_at: "2026-01-01 02:00:00", staff_notes: "internal",
    });
    insertAlert(db, {
      id: "a2", brand_id: "b2", user_id: "u2", alert_type: "executive_impersonation", severity: "critical",
      title: "T2", summary: "S2", org_id: null,
    });
    insertAlert(db, {
      id: "a3", brand_id: "b3", user_id: "u3", alert_type: "unknown", severity: "low", title: "T3", summary: "S3", status: "new",
    });

    const colsBefore = cols(db);
    const before = db.prepare("SELECT * FROM alerts ORDER BY id").all();
    expect(before).toHaveLength(3);

    apply(db);

    expect(cols(db)).toEqual(colsBefore); // names, order, types, NOT NULLs, defaults, pk
    expect(db.prepare("SELECT * FROM alerts ORDER BY id").all()).toEqual(before);
    const a1 = db.prepare("SELECT org_id, staff_assigned_to, staff_notes, staff_assigned_at FROM alerts WHERE id = 'a1'").get();
    expect(a1).toEqual({ org_id: 7, staff_assigned_to: "staff1", staff_notes: "internal", staff_assigned_at: "2026-01-01 02:00:00" });
  });

  it("every previously allowed alert_type is still accepted, and operation_movement now is", () => {
    const db = preMigrationDb();
    const sql = (db.prepare("SELECT sql FROM sqlite_master WHERE name = 'alerts'").get() as { sql: string }).sql;
    const oldTypes = [...sql.slice(sql.indexOf("alert_type IN"), sql.indexOf("severity")).matchAll(/'([a-z_]+)'/g)].map((m) => m[1]!);
    expect(oldTypes.length).toBeGreaterThan(10);

    apply(db);
    for (const t of [...oldTypes, "operation_movement"]) {
      expect(() => insertAlert(db, { id: `n_${t}`, brand_id: "b", user_id: "u", alert_type: t, title: "t", summary: "s" }), t).not.toThrow();
    }
    const row = db.prepare("SELECT org_id, severity, status FROM alerts WHERE id = 'n_operation_movement'").get();
    expect(row).toEqual({ org_id: null, severity: "medium", status: "new" });
  });

  it("an org-private operation_movement row inserts", () => {
    const db = preMigrationDb();
    apply(db);
    insertAlert(db, { id: "om", brand_id: "b", user_id: "u", alert_type: "operation_movement", title: "t", summary: "s", org_id: 5, source_type: "infrastructure_cluster", source_id: "c" });
    expect(db.prepare("SELECT org_id FROM alerts WHERE id = 'om'").get()).toEqual({ org_id: 5 });
  });

  it("a bogus alert_type and a bogus severity are still rejected", () => {
    const db = preMigrationDb();
    apply(db);
    expect(() => insertAlert(db, { id: "bad1", brand_id: "b", user_id: "u", alert_type: "operation_movements", title: "t", summary: "s" })).toThrow(/CHECK/i);
    expect(() => insertAlert(db, { id: "bad2", brand_id: "b", user_id: "u", alert_type: "totally_bogus", title: "t", summary: "s" })).toThrow(/CHECK/i);
    expect(() => insertAlert(db, { id: "bad3", brand_id: "b", user_id: "u", alert_type: "operation_movement", severity: "urgent", title: "t", summary: "s" })).toThrow(/CHECK/i);
  });

  it("all six indexes exist before and after, with the same definitions (partial WHERE clauses kept)", () => {
    const db = preMigrationDb();
    const defs = (d: SqliteDb) =>
      d.prepare("SELECT name, sql FROM sqlite_master WHERE type = 'index' AND tbl_name = 'alerts' AND sql IS NOT NULL ORDER BY name").all() as Array<{ name: string; sql: string }>;
    const norm = (s: string) => s.replace(/\s+/g, " ").replace(/IF NOT EXISTS /i, "");
    const before = defs(db).map((d) => ({ name: d.name, sql: norm(d.sql) }));
    expect(indexes(db)).toEqual([...EXPECTED_INDEXES].sort());
    apply(db);
    expect(indexes(db)).toEqual([...EXPECTED_INDEXES].sort());
    expect(defs(db).map((d) => ({ name: d.name, sql: norm(d.sql) }))).toEqual(before);
  });

  it("leaves no stray alerts_new table and the alerts table still has its id primary key", () => {
    const db = preMigrationDb();
    apply(db);
    const names = (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'alerts%'").all() as Array<{ name: string }>).map((r) => r.name);
    expect(names).toEqual(["alerts"]);
    expect(() => insertAlert(db, { id: "dup", brand_id: "b", user_id: "u", alert_type: "unknown", title: "t", summary: "s" })).not.toThrow();
    expect(() => insertAlert(db, { id: "dup", brand_id: "b", user_id: "u", alert_type: "unknown", title: "t", summary: "s" })).toThrow(/UNIQUE|PRIMARY/i);
  });

  it("is applied exactly once in the fresh-DB chain: the migrated DB accepts operation_movement", () => {
    const db = openMigratedDb();
    expect(() => insertAlert(db, { id: "f", brand_id: "b", user_id: "u", alert_type: "operation_movement", title: "t", summary: "s" })).not.toThrow();
  });
});
