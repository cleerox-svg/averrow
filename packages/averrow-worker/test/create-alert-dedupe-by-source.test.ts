/**
 * createAlert's opt-in `dedupeBySource`: the existence check and the insert
 * are ONE statement (INSERT … SELECT … WHERE NOT EXISTS), so two overlapping
 * app-store ingests for the same listing cannot both create an alert — the
 * old pre-read (handledAppStoreAlertSourceIds) then createAlert left a window
 * in which both passed (prod held 187 duplicate open pairs on 2026-12-02).
 *
 * Real createAlert against a fully migrated node:sqlite DB (so the plan pin
 * sees the real index set); `emitOrgEvent` mocked to count fan-out.
 */
import { describe, it, expect, beforeEach, vi } from "vitest";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { hasSqlite, openMigratedDb, d1FromSqlite, fakeKv, type SqliteDb, type StatementLogEntry } from "./sqlite-d1-harness";
import type { Env } from "../src/types";

const emitOrgEvent = vi.fn(async (..._args: unknown[]) => {});
vi.mock("../src/lib/org-events", () => ({
  emitOrgEvent: (...args: unknown[]) => emitOrgEvent(...args),
}));

const { createAlert } = await import("../src/lib/alerts");
const { APP_STORE_ALERT_REALERT_STATUSES } = await import("../src/scanners/app-store-monitor");

const srcRoot = fileURLToPath(new URL("../src", import.meta.url));
const walk = (dir: string): string[] =>
  readdirSync(dir).flatMap((f) => {
    const p = join(dir, f);
    return statSync(p).isDirectory() ? walk(p) : p.endsWith(".ts") ? [p] : [];
  });

describe("dedupeBySource is opt-in and used by the app-store scanner + org-private alert writers only", () => {
  it("only the app-store scanner, operation-movement, campaign fan-out, threat-actor and clone-beacon alerts pass dedupeBySource", () => {
    const users = walk(srcRoot)
      .filter((p) => !p.endsWith(join("lib", "alerts.ts")))
      .filter((p) => readFileSync(p, "utf8").includes("dedupeBySource"))
      .map((p) => p.slice(srcRoot.length + 1));
    expect(users.sort()).toEqual([
      join("handlers", "cloneBeaconHit.ts"),
      join("lib", "alert-fanout.ts"),
      join("lib", "clone-beacon-alerts.ts"), // capture-state re-alert (round 2)
      join("lib", "operation-movement-alerts.ts"),
      join("lib", "threat-actor-alerts.ts"),
      join("scanners", "app-store-monitor.ts"),
    ].sort());
  });

  it("the app-store scanner re-alerts only after `resolved` (same rule as its pre-read)", () => {
    expect(APP_STORE_ALERT_REALERT_STATUSES).toEqual(["resolved"]);
    const s = readFileSync(join(srcRoot, "scanners", "app-store-monitor.ts"), "utf8");
    expect(s).toContain("dedupeBySource: { excludeStatuses: APP_STORE_ALERT_REALERT_STATUSES }");
  });
});

describe.skipIf(!hasSqlite())("createAlert dedupeBySource (real SQLite)", () => {
  let raw: SqliteDb;
  let env: Env;
  let log: StatementLogEntry[];
  let pending: Promise<unknown>[];
  const emitCtx = () => ({ env, waitUntil: (p: Promise<unknown>) => { pending.push(p); } });
  const flush = async () => { await Promise.all(pending); };

  const params = (over: Record<string, unknown> = {}) => ({
    brandId: "b1",
    userId: "u1",
    alertType: "app_store_impersonation" as const,
    severity: "HIGH" as const,
    title: "Possible impersonation app",
    summary: "s",
    details: { store: "ios", app_id: "111", impersonation_score: 0.9 },
    sourceType: "app_store_monitor",
    sourceId: "listing-1",
    dedupeBySource: { excludeStatuses: ["resolved"] },
    ...over,
  });
  const alertCount = () =>
    (raw.prepare("SELECT COUNT(*) AS n FROM alerts WHERE source_id = 'listing-1'").get() as { n: number }).n;

  beforeEach(() => {
    raw = openMigratedDb();
    log = [];
    env = { DB: d1FromSqlite(raw, { log }), CACHE: fakeKv() } as unknown as Env;
    pending = [];
    emitOrgEvent.mockClear();
    raw.prepare("INSERT INTO brands (id, name, canonical_domain, tier) VALUES ('b1', 'Acme', 'acme.example', 'customer')").run();
    raw.prepare("INSERT OR IGNORE INTO organizations (id, name, slug, status) VALUES (1, 'Org 1', 'org-1-dedupe', 'active')").run();
    raw.prepare("INSERT INTO org_brands (org_id, brand_id) VALUES (1, 'b1')").run();
  });

  it("two concurrent creates for the same listing: one id, one null, one row, one alert.created", async () => {
    const [a, b] = await Promise.all([
      createAlert(env.DB, params(), emitCtx()),
      createAlert(env.DB, params(), emitCtx()),
    ]);
    await flush();
    expect([a, b].filter((x) => x !== null)).toHaveLength(1);
    expect([a, b].filter((x) => x === null)).toHaveLength(1);
    expect(alertCount()).toBe(1);
    expect(emitOrgEvent).toHaveBeenCalledTimes(1);
  });

  it("a second create while the first is open / acknowledged / false_positive / dismissed returns null", async () => {
    const first = await createAlert(env.DB, params(), emitCtx());
    expect(first).toBeTypeOf("string");
    for (const status of ["new", "acknowledged", "investigating", "false_positive", "dismissed"]) {
      raw.prepare("UPDATE alerts SET status = ? WHERE id = ?").run(status, first);
      expect(await createAlert(env.DB, params(), emitCtx()), status).toBeNull();
    }
    await flush();
    expect(alertCount()).toBe(1);
    expect(emitOrgEvent).toHaveBeenCalledTimes(1); // the null creates skipped fan-out
  });

  it("after the existing alert is resolved, a new alert is created", async () => {
    const first = await createAlert(env.DB, params());
    raw.prepare("UPDATE alerts SET status = 'resolved' WHERE id = ?").run(first);
    const second = await createAlert(env.DB, params());
    expect(second).toBeTypeOf("string");
    expect(second).not.toBe(first);
    expect(alertCount()).toBe(2);
  });

  it("a null (deduped) create runs no triage statement", async () => {
    await createAlert(env.DB, params());
    log.length = 0;
    expect(await createAlert(env.DB, params())).toBeNull();
    expect(log.map((e) => e.sql).some((s) => /official_apps|UPDATE alerts/i.test(s))).toBe(false);
  });

  it("dedupe is keyed on source_type + source_id + alert_type", async () => {
    await createAlert(env.DB, params());
    expect(await createAlert(env.DB, params({ sourceId: "listing-2" }))).toBeTypeOf("string");
    expect(await createAlert(env.DB, params({ sourceType: "other_source" }))).toBeTypeOf("string");
    expect(await createAlert(env.DB, params({ alertType: "social_impersonation", details: { score: 0.9 } }))).toBeTypeOf("string");
  });

  it("without dedupeBySource (every other caller) duplicates still insert, unchanged", async () => {
    const a = await createAlert(env.DB, params({ dedupeBySource: undefined }));
    const b = await createAlert(env.DB, params({ dedupeBySource: undefined }));
    expect(a).toBeTypeOf("string");
    expect(b).toBeTypeOf("string");
    expect(alertCount()).toBe(2);
    expect(log.filter((e) => /INSERT INTO alerts/.test(e.sql)).every((e) => /VALUES \(/.test(e.sql) && !/NOT EXISTS/.test(e.sql))).toBe(true);
  });

  it("the tracked-tier gate still returns null before any insert", async () => {
    raw.prepare("UPDATE brands SET tier = 'tracked' WHERE id = 'b1'").run();
    expect(await createAlert(env.DB, params())).toBeNull();
    expect(alertCount()).toBe(0);
  });

  it("the NOT EXISTS probe seeks idx_alerts_source", async () => {
    await createAlert(env.DB, params());
    const insert = log.find((e) => /NOT EXISTS/.test(e.sql));
    expect(insert).toBeDefined();
    const plan = raw.prepare(`EXPLAIN QUERY PLAN ${insert!.sql}`)
      .all(...Array.from({ length: 17 }, () => "x")) as Array<{ detail: string }>;
    const details = plan.map((p) => p.detail).join("\n");
    expect(details).toMatch(/SEARCH a USING INDEX idx_alerts_source \(source_type=\? AND source_id=\?\)/);
    expect(details).not.toMatch(/SCAN a\b/);
  });
});
