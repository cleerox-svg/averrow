/**
 * App-store monitor: off-platform search ingest must be visible and honest.
 *
 * The iTunes search runs on GitHub Actions (Apple 429s the shared Cloudflare
 * egress IPs); the Worker ingests the results. Pins:
 *   - the ingest counts attempted / failed / empty searches;
 *   - every search failing → the agent returns `degraded` + a high output;
 *   - a failed brand's schedule is NOT pushed out the full interval;
 *   - consecutive failures back off: next run → 24h → normal interval;
 *     a success resets the counter;
 *   - a failing backoff write never falls into the full 24h advance;
 *   - due selection: seeds, order, datetime-normalised next_check compare;
 *   - the Worker cron is a health check: degraded with no ingest in 13h;
 *   - manual "scan now" queues the brand (202), never searches;
 *   - the AI review batch is skipped when app_store_monitor is not allowed.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { hasSqlite, openDerivedDb, d1FromSqlite, fakeKv, type SqliteDb } from "./sqlite-d1-harness";
import type { Env } from "../src/types";
import type { AgentContext } from "../src/lib/agentRunner";
import type { BrandRow, PrefetchedAppStoreSearch } from "../src/scanners/app-store-monitor";
import type { ITunesApp } from "../src/feeds/itunes";

vi.mock("../src/lib/brand-scoring", () => ({
  computeBrandExposureScore: vi.fn(async () => undefined),
}));
vi.mock("../src/lib/alerts", () => ({
  createAlert: vi.fn(async () => "alert-1"),
}));
// executeAgent's bookkeeping is covered by the route test; here it only
// needs to hand the module its context (input is what the ingest channel uses).
vi.mock("../src/lib/agentRunner", () => ({
  executeAgent: vi.fn(async (env: unknown, mod: { execute: (c: unknown) => Promise<unknown> }, input: Record<string, unknown>) => ({
    runId: "run-1", status: "success", result: await mod.execute({ env, runId: "run-1", agentName: "app_store_monitor", input, triggeredBy: null }),
  })),
}));
vi.mock("../src/lib/audit", () => ({ audit: vi.fn(async () => undefined) }));
vi.mock("../src/lib/haiku", () => ({
  checkCostGuard: vi.fn(async () => null),
}));
const callAnthropicText = vi.fn(async () => ({ text: "{}" }));
vi.mock("../src/lib/anthropic", async (importOriginal) => {
  const orig = await importOriginal<typeof import("../src/lib/anthropic")>();
  return { ...orig, callAnthropicText };
});

const {
  ingestAppStoreSearchResults,
  runAppStoreAIAssessmentBatch,
  selectDueAppStoreBrands,
  loadIngestableAppStoreBrands,
  APPSTORE_LAST_INGEST_KV_KEY,
} = await import("../src/scanners/app-store-monitor");
const { appStoreMonitorAgent, runAppStoreIngestAgent } = await import("../src/agents/appStoreMonitor");
const { handleTriggerAppStoreScan } = await import("../src/handlers/appStoreMonitor");

const PROD_AI = { AI_MODE: "enabled", AI_CLAUDE_TASKS: "observer,narrator" };
const FAIL_429: PrefetchedAppStoreSearch = {
  status: "failed", http_status: 429, error: "iTunes search failed: 429 Too Many Requests — Too Many Requests",
};
const FAIL_403: PrefetchedAppStoreSearch = { status: "failed", http_status: 403, error: "iTunes search failed: 403 Forbidden — nope" };
const EMPTY: PrefetchedAppStoreSearch = { status: "ok", apps: [] };

function app(over: Partial<ITunesApp> = {}): ITunesApp {
  return {
    app_id: "111", bundle_id: "com.evil.acme", app_name: "Acme Wallet", developer_name: "Totally Acme Ltd",
    developer_id: "9", seller_url: null, app_url: "https://apps.apple.com/app/id111", icon_url: null,
    price: 0, currency: "USD", rating: 1, rating_count: 3, release_date: null, store_updated_at: null,
    version: "1.0", categories: ["Finance"], description: "Acme wallet", country: "US", ...over,
  };
}

afterEach(() => {
  callAnthropicText.mockClear();
});

describe.skipIf(!hasSqlite())("app-store ingest accounting (real SQLite)", () => {
  let raw: SqliteDb;
  let env: Env;

  const scheduleRow = (brandId: string) =>
    raw.prepare(
      "SELECT last_checked, next_check FROM brand_monitor_schedule WHERE brand_id = ? AND monitor_type = 'appstore'",
    ).get(brandId) as { last_checked: string | null; next_check: string };
  const brandRow = (id: string): BrandRow =>
    raw.prepare("SELECT id, name, canonical_domain AS domain, aliases, brand_keywords, official_apps FROM brands WHERE id = ?")
      .get(id) as BrandRow;
  const items = (search: PrefetchedAppStoreSearch, ids = ["b1", "b2"]) => ids.map((id) => ({ brand: brandRow(id), search }));
  const NAMES: Record<string, string> = { b1: "Acme", b2: "Globex" };
  const results = (search: PrefetchedAppStoreSearch, ids = ["b1", "b2"]) =>
    ids.map((id) => ({ brand_id: id, terms: [NAMES[id]!], search }));
  const ingestRun = async (batchResults: ReturnType<typeof results>) =>
    (await runAppStoreIngestAgent(env, { run_id: "gh.1", results: batchResults })).result!;
  const hoursUntil = (sqliteTs: string) =>
    (Date.parse(`${sqliteTs.replace(" ", "T")}Z`) - Date.now()) / 3_600_000;
  const makeDue = () =>
    raw.prepare("UPDATE brand_monitor_schedule SET next_check = '2026-01-01 00:00:00'").run();
  const kv = () => (env as unknown as { CACHE: { store: Map<string, string> } }).CACHE.store;

  beforeEach(() => {
    raw = openDerivedDb(
      ["brands", "monitored_brands", "brand_monitor_schedule", "app_store_listings", "users", "org_brands", "alerts"],
      { indexes: ["idx_app_store_listings_uniq", "idx_brand_schedule_type"] },
    );
    env = { DB: d1FromSqlite(raw), CACHE: fakeKv(), ...PROD_AI } as unknown as Env;
    for (const [id, name] of [["b1", "Acme"], ["b2", "Globex"]]) {
      raw.prepare("INSERT INTO brands (id, name, canonical_domain, tier) VALUES (?, ?, ?, 'monitored')")
        .run(id, name, `${name.toLowerCase()}.example`);
      raw.prepare("INSERT INTO monitored_brands (brand_id, added_by) VALUES (?, 'u1')").run(id);
      raw.prepare(
        `INSERT INTO brand_monitor_schedule (id, brand_id, monitor_type, platform, check_interval_hours, enabled, next_check)
         VALUES (?, ?, 'appstore', 'ios', 24, 1, '2026-01-01 00:00:00')`,
      ).run(`s-${id}`, id);
    }
  });

  it("all searches failing → counted, histogrammed, schedule retried not advanced", async () => {
    const { stats, outcomes } = await ingestAppStoreSearchResults(env, items(FAIL_429));

    expect(stats).toMatchObject({
      brands_processed: 0,
      rows_upserted: 0,
      searches_attempted: 2,
      searches_failed: 2,
      searches_empty: 0,
      search_failure_status_counts: { "429": 2 },
      ai_skipped_disabled: true,
      ai_processed: 0,
    });
    expect(stats.search_first_error).toBe("iTunes search failed: 429 Too Many Requests — Too Many Requests");
    expect(outcomes).toEqual([
      { brand_id: "b1", outcome: "search_failed", rows_upserted: 0, alerts_created: 0, consecutive_failures: 1, retry_hours: 1 },
      { brand_id: "b2", outcome: "search_failed", rows_upserted: 0, alerts_created: 0, consecutive_failures: 1, retry_hours: 1 },
    ]);
    for (const id of ["b1", "b2"]) {
      const row = scheduleRow(id);
      expect(row.last_checked).toBeNull();
      expect(hoursUntil(row.next_check)).toBeGreaterThan(0.5);
      expect(hoursUntil(row.next_check)).toBeLessThan(1.5); // +1h retry, not the 24h interval
    }
  });

  it("consecutive failures back off: next run → 24h → normal interval; success resets", async () => {
    raw.prepare("UPDATE brand_monitor_schedule SET check_interval_hours = 72 WHERE brand_id = 'b1'").run();

    const expected = [1, 24, 72, 72];
    for (const [i, hours] of expected.entries()) {
      if (i > 0) makeDue();
      await ingestAppStoreSearchResults(env, items(FAIL_403, ["b1"]));
      const row = scheduleRow("b1");
      expect(row.last_checked).toBeNull();
      expect(hoursUntil(row.next_check)).toBeGreaterThan(hours - 0.5);
      expect(hoursUntil(row.next_check)).toBeLessThan(hours + 0.5);
      expect(kv().get("appstore:search_fail:b1")).toBe(String(i + 1));
    }

    makeDue();
    await ingestAppStoreSearchResults(env, items(EMPTY, ["b1"]));
    expect(kv().has("appstore:search_fail:b1")).toBe(false);
    expect(scheduleRow("b1").last_checked).not.toBeNull();

    makeDue();
    await ingestAppStoreSearchResults(env, items(FAIL_403, ["b1"]));
    expect(hoursUntil(scheduleRow("b1").next_check)).toBeLessThan(1.5);
  });

  it("a failing backoff write leaves the brand due — never the full stamped advance", async () => {
    const realDb = env.DB;
    const scheduleUpdates: string[] = [];
    const db = {
      ...realDb,
      prepare: (sql: string) => {
        if (/UPDATE\s+brand_monitor_schedule/.test(sql)) {
          scheduleUpdates.push(sql);
          throw new Error("D1_ERROR: overloaded");
        }
        return realDb.prepare(sql);
      },
      batch: realDb.batch.bind(realDb),
    } as unknown as D1Database;
    const b = items(FAIL_429);
    env = { ...env, DB: db } as Env;

    const { stats } = await ingestAppStoreSearchResults(env, b);

    expect(stats.searches_failed).toBe(2);
    expect(scheduleUpdates).toHaveLength(2);
    for (const id of ["b1", "b2"]) {
      const row = scheduleRow(id);
      expect(row.last_checked).toBeNull();
      expect(row.next_check).toBe("2026-01-01 00:00:00");
    }
  });

  it("an ok search upserts listings, raises an alert, advances the schedule", async () => {
    const { stats, outcomes } = await ingestAppStoreSearchResults(env, [
      { brand: brandRow("b1"), search: { status: "ok", apps: [app(), app({ app_id: "222", app_name: "Unrelated", developer_name: "Other" })] } },
      { brand: brandRow("b2"), search: EMPTY },
    ]);
    expect(stats).toMatchObject({ brands_processed: 2, searches_empty: 1, rows_upserted: 1, alerts_created: 1 });
    expect(outcomes).toEqual([
      { brand_id: "b1", outcome: "scanned", rows_upserted: 1, alerts_created: 1 },
      { brand_id: "b2", outcome: "empty", rows_upserted: 0, alerts_created: 0 },
    ]);
    const listing = raw.prepare("SELECT app_id, classification, severity FROM app_store_listings WHERE brand_id = 'b1'").all();
    expect(listing).toEqual([{ app_id: "111", classification: "impersonation", severity: expect.any(String) }]);
    expect(hoursUntil(scheduleRow("b1").next_check)).toBeGreaterThan(23);

    // Upsert is idempotent on (brand_id, store, app_id).
    makeDue();
    await ingestAppStoreSearchResults(env, [{ brand: brandRow("b1"), search: { status: "ok", apps: [app({ app_name: "Acme Wallet Pro" })] } }]);
    expect(raw.prepare("SELECT COUNT(*) AS n FROM app_store_listings").get()).toEqual({ n: 1 });
  });

  it("due selection seeds missing schedules, orders NULL/oldest first, compares datetimes correctly", async () => {
    raw.prepare("INSERT INTO brands (id, name, canonical_domain, tier) VALUES ('b3', 'Initech', 'initech.example', 'monitored')").run();
    raw.prepare("INSERT INTO monitored_brands (brand_id, added_by) VALUES ('b3', 'u1')").run();
    raw.prepare("INSERT INTO brands (id, name, canonical_domain, tier) VALUES ('b4', 'Hooli', 'hooli.example', 'tracked')").run();
    // b2 is due later TODAY: a raw string compare against an ISO 'now' would call it due.
    const later = new Date(Date.now() + 2 * 3_600_000);
    const sameDayLater = later.toISOString().slice(0, 19).replace("T", " ");
    raw.prepare("UPDATE brand_monitor_schedule SET next_check = ? WHERE brand_id = 'b2'").run(sameDayLater);

    const nowIso = new Date().toISOString();
    const due = await selectDueAppStoreBrands(env, nowIso, 200);
    // b3 seeded with next_check = now → due; b4 not monitored → never.
    expect(due.map((b) => b.id).sort()).toEqual(["b1", "b3"]);
    expect(due[0]!.id).toBe("b1"); // 2026-01-01 is the oldest
    expect(await selectDueAppStoreBrands(env, nowIso, 1)).toHaveLength(1);

    const ingestable = await loadIngestableAppStoreBrands(env, ["b1", "b2", "b4", "nope"], nowIso);
    expect(ingestable.map((b) => b.id)).toEqual(["b1"]);
  });

  it("agent ingest mode: all failing → degraded + high output; marker not stamped", async () => {
    const result = await ingestRun(results(FAIL_403));

    expect(result.degraded?.reason).toBe("all 2 iTunes searches failed: iTunes search failed: 403 Forbidden — nope");
    const out = result.agentOutputs![0]!;
    expect(out.severity).toBe("high");
    expect(out.summary).toContain("0/2 brands scanned");
    expect(out.summary).toContain("2/2 searches failed");
    expect(out.summary).toContain("AI review skipped");
    expect(kv().has(APPSTORE_LAST_INGEST_KV_KEY)).toBe(false);
  });

  it("agent ingest mode: every brand erroring in processing is degraded too, marker not stamped", async () => {
    const realDb = env.DB;
    env = {
      ...env,
      DB: {
        ...realDb,
        prepare: (sql: string) => {
          if (/INSERT INTO app_store_listings/.test(sql)) throw new Error("D1_ERROR: boom");
          return realDb.prepare(sql);
        },
        batch: realDb.batch.bind(realDb),
      } as unknown as D1Database,
    } as Env;
    const result = await ingestRun([
      { brand_id: "b1", terms: ["Acme"], search: { status: "ok", apps: [app()] } },
      { brand_id: "b2", terms: ["Globex"], search: FAIL_429 },
    ]);
    expect(result.degraded?.reason).toBe("no brand scanned: 1 searches failed, 1 brands errored in processing");
    expect(result.output).toMatchObject({ brands_errored: 1, searches_failed: 1 });
    expect(kv().has(APPSTORE_LAST_INGEST_KV_KEY)).toBe(false);
  });

  it("agent ingest mode: a partial failure is not degraded and stamps the marker", async () => {
    const result = await ingestRun([
      { brand_id: "b1", terms: ["Acme"], search: FAIL_429 },
      { brand_id: "b2", terms: ["Globex"], search: EMPTY },
    ]);
    expect(result.degraded).toBeUndefined();
    expect(result.agentOutputs![0]!.severity).toBe("medium");
    expect(kv().has(APPSTORE_LAST_INGEST_KV_KEY)).toBe(true);
  });

  it("agent ingest mode: re-checks brands from D1 — a no-longer-due or misnamed brand is rejected, not written", async () => {
    raw.prepare("UPDATE brand_monitor_schedule SET next_check = '2099-01-01 00:00:00' WHERE brand_id = 'b2'").run();
    const result = await ingestRun([
      { brand_id: "b1", terms: ["Not Acme"], search: { status: "ok", apps: [app()] } },
      { brand_id: "b2", terms: ["Globex"], search: { status: "ok", apps: [app()] } },
    ]);
    expect((result.output as { outcomes: unknown[] }).outcomes).toEqual([
      { brand_id: "b1", outcome: "rejected", rows_upserted: 0, alerts_created: 0, reason: "term is not one the server derived for this brand" },
      { brand_id: "b2", outcome: "rejected", rows_upserted: 0, alerts_created: 0, reason: "unknown, not monitored, or not due" },
    ]);
    expect(raw.prepare("SELECT COUNT(*) AS n FROM app_store_listings").get()).toEqual({ n: 0 });
  });

  it("an empty heartbeat stamps the marker only when nothing is due", async () => {
    const due = await ingestRun([]);
    expect(due.agentOutputs).toEqual([]);
    expect(due.output).toMatchObject({ heartbeat_counted: false });
    expect(kv().has(APPSTORE_LAST_INGEST_KV_KEY)).toBe(false);

    raw.prepare("UPDATE brand_monitor_schedule SET next_check = '2099-01-01 00:00:00'").run();
    const idle = await ingestRun([]);
    expect(idle.output).toMatchObject({ heartbeat_counted: true });
    expect(kv().has(APPSTORE_LAST_INGEST_KV_KEY)).toBe(true);
  });

  it("caller-controlled input never reaches the ingest path (forged batch → health check, nothing written)", async () => {
    const forgedBrand = { ...brandRow("b1"), official_apps: "[]" };
    for (const input of [
      { mode: "ingest", run_id: "x", items: [{ brand: forgedBrand, search: { status: "ok", apps: [app()] } }] },
      { _app_store_ingest_token: {}, mode: "ingest", run_id: "x", results: results({ status: "ok", apps: [app()] }, ["b1"]) },
    ]) {
      const r = await appStoreMonitorAgent.execute({ env, runId: "r1", input } as unknown as AgentContext);
      expect(r.output).toMatchObject({ mode: "health_check" });
    }
    expect(raw.prepare("SELECT COUNT(*) AS n FROM app_store_listings").get()).toEqual({ n: 0 });
    expect(scheduleRow("b1").next_check).toBe("2026-01-01 00:00:00");
  });

  it("cron health check: no searches, degraded with no ingest marker / a stale one, healthy with a fresh one", async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);
    try {
      const run = () => appStoreMonitorAgent.execute({ env, runId: "r1", input: {} } as unknown as AgentContext);

      const none = await run();
      expect(none.degraded?.reason).toMatch(/no successful off-platform app-store search ingest recorded/);
      expect(none.agentOutputs![0]!.severity).toBe("high");

      kv().set(APPSTORE_LAST_INGEST_KV_KEY, new Date(Date.now() - 14 * 3_600_000).toISOString());
      const stale = await run();
      expect(stale.degraded?.reason).toMatch(/in the last 13h \(last .*, 14h ago\)/);

      kv().set(APPSTORE_LAST_INGEST_KV_KEY, new Date(Date.now() - 5 * 3_600_000).toISOString());
      const fresh = await run();
      expect(fresh.degraded).toBeUndefined();
      expect(fresh.agentOutputs![0]!).toMatchObject({ severity: "info" });
      expect(fresh.agentOutputs![0]!.summary).toContain("5h ago");
      expect(fresh.output).toMatchObject({ mode: "health_check", stale: false, ai_skipped_disabled: true });

      expect(fetchSpy).not.toHaveBeenCalled();
      expect(raw.prepare("SELECT COUNT(*) AS n FROM app_store_listings").get()).toEqual({ n: 0 });
      expect(scheduleRow("b1").next_check).toBe("2026-01-01 00:00:00");
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("cron health check: an unreadable marker is degraded, not silently healthy", async () => {
    const cache = { get: vi.fn(async () => { throw new Error("kv down"); }) } as unknown as KVNamespace;
    const result = await appStoreMonitorAgent.execute({
      env: { ...env, CACHE: cache }, runId: "r1", input: {},
    } as unknown as AgentContext);
    expect(result.degraded?.reason).toMatch(/ingest marker unreadable \(kv down\)/);
  });

  describe("manual scan now", () => {
    const scan = (brandId: string) => handleTriggerAppStoreScan(
      new Request(`https://x/api/appstore/scan/${brandId}`, { method: "POST" }), env, brandId, "u_sa");

    beforeEach(() => {
      raw.prepare("INSERT INTO users (id, email, name, role) VALUES ('u_sa', 'sa@averrow.local', 'sa', 'super_admin')").run();
    });

    it("queues the brand (202) without searching", async () => {
      const fetchSpy = vi.fn();
      vi.stubGlobal("fetch", fetchSpy);
      try {
        raw.prepare("UPDATE brand_monitor_schedule SET next_check = '2030-01-01 00:00:00' WHERE brand_id = 'b1'").run();
        const res = await scan("b1");
        expect(res.status).toBe(202);
        const body = await res.json() as { success: boolean; data: Record<string, unknown> };
        expect(body).toMatchObject({ success: true, data: { brand_id: "b1", queued: true, search_runs: "off_platform" } });
        expect(scheduleRow("b1").next_check).toBeNull();
        expect(scheduleRow("b1").last_checked).toBeNull();
        expect(fetchSpy).not.toHaveBeenCalled();
        // NULL sorts first, ahead of b2's long-overdue 2026-01-01.
        const due = await selectDueAppStoreBrands(env, new Date().toISOString(), 200);
        expect(due.map((b) => b.id)).toEqual(["b1", "b2"]);
      } finally {
        vi.unstubAllGlobals();
      }
    });

    it("seeds a missing schedule row", async () => {
      raw.prepare("DELETE FROM brand_monitor_schedule WHERE brand_id = 'b1'").run();
      expect((await scan("b1")).status).toBe(202);
      expect(scheduleRow("b1")).toBeDefined();
    });

    it("409 when the brand is not on the watchlist or its schedule is disabled", async () => {
      raw.prepare("DELETE FROM monitored_brands WHERE brand_id = 'b1'").run();
      expect((await scan("b1")).status).toBe(409);
      raw.prepare("UPDATE brand_monitor_schedule SET enabled = 0 WHERE brand_id = 'b2'").run();
      expect((await scan("b2")).status).toBe(409);
    });
  });
});

describe("runAppStoreAIAssessmentBatch allowlist pre-check", () => {
  it("skips the batch with no D1 read and no AI call when the task is not allowed", async () => {
    const prepare = vi.fn();
    const env = { DB: { prepare }, ...PROD_AI } as unknown as Env;

    const ai = await runAppStoreAIAssessmentBatch(env, { limit: 15 });

    expect(ai).toEqual({ processed: 0, upgraded: 0, errors: 0, skipped_disabled: true });
    expect(prepare).not.toHaveBeenCalled();
    expect(callAnthropicText).not.toHaveBeenCalled();
  });

  it("rules_only also skips", async () => {
    const env = { DB: { prepare: vi.fn() }, AI_MODE: "rules_only" } as unknown as Env;
    const ai = await runAppStoreAIAssessmentBatch(env);
    expect(ai.skipped_disabled).toBe(true);
  });

  it("runs when the task is on the allowlist", async () => {
    const all = vi.fn(async () => ({ results: [] }));
    const env = {
      DB: { prepare: vi.fn(() => ({ bind: () => ({ all }) })) },
      AI_MODE: "enabled",
      AI_CLAUDE_TASKS: "observer,app_store_monitor",
    } as unknown as Env;
    const ai = await runAppStoreAIAssessmentBatch(env);
    expect(ai).toEqual({ processed: 0, upgraded: 0, errors: 0, skipped_disabled: false });
    expect(all).toHaveBeenCalledOnce();
  });
});
