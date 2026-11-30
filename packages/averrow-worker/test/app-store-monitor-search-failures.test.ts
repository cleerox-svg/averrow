/**
 * App-store monitor: iTunes search failures must be visible and honest.
 *
 * Prod ran "success / 20 brands, 0 listings" for months while every iTunes
 * search failed from the Worker (the per-brand scanner swallowed the throw).
 * Pins:
 *   - a non-OK iTunes answer's status + body snippet reach the error text;
 *   - the batch counts attempted / failed / empty searches;
 *   - every search failing → the agent returns `degraded` + a high output;
 *   - a failed brand's schedule is NOT pushed out the full interval;
 *   - the AI review batch is skipped (no D1 read, no AI call) when
 *     app_store_monitor is not an allowed AI task.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { hasSqlite, openDerivedDb, d1FromSqlite, fakeKv, type SqliteDb } from "./sqlite-d1-harness";
import type { Env } from "../src/types";
import type { AgentContext } from "../src/lib/agentRunner";

vi.mock("../src/lib/brand-scoring", () => ({
  computeBrandExposureScore: vi.fn(async () => undefined),
}));
vi.mock("../src/lib/alerts", () => ({
  createAlert: vi.fn(async () => "alert-1"),
}));
vi.mock("../src/lib/haiku", () => ({
  checkCostGuard: vi.fn(async () => null),
}));
const callAnthropicText = vi.fn(async () => ({ text: "{}" }));
vi.mock("../src/lib/anthropic", async (importOriginal) => {
  const orig = await importOriginal<typeof import("../src/lib/anthropic")>();
  return { ...orig, callAnthropicText };
});

const { searchITunesApps, ITunesHttpError } = await import("../src/feeds/itunes");
const { runAppStoreMonitorBatch, runAppStoreAIAssessmentBatch } =
  await import("../src/scanners/app-store-monitor");
const { appStoreMonitorAgent } = await import("../src/agents/appStoreMonitor");

const PROD_AI = { AI_MODE: "enabled", AI_CLAUDE_TASKS: "observer,narrator" };

function stubFetch(handler: () => Response | Promise<Response>) {
  const f = vi.fn(async () => handler());
  vi.stubGlobal("fetch", f);
  return f;
}

afterEach(() => {
  vi.unstubAllGlobals();
  callAnthropicText.mockClear();
});

describe("iTunes client errors", () => {
  it("non-OK search carries status, statusText and a body snippet", async () => {
    const body = `<html>  Forbidden:\n  request blocked ${"x".repeat(500)}</html>`;
    stubFetch(() => new Response(body, { status: 403, statusText: "Forbidden" }));
    const err = await searchITunesApps("PayPal").catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ITunesHttpError);
    const e = err as InstanceType<typeof ITunesHttpError>;
    expect(e.status).toBe(403);
    expect(e.message).toMatch(/^iTunes search failed: 403 Forbidden — <html> Forbidden: request blocked x+/);
    expect(e.bodySnippet.length).toBe(200);
  });
});

describe.skipIf(!hasSqlite())("runAppStoreMonitorBatch search accounting (real SQLite)", () => {
  let raw: SqliteDb;
  let env: Env;

  const scheduleRow = (brandId: string) =>
    raw.prepare(
      "SELECT last_checked, next_check FROM brand_monitor_schedule WHERE brand_id = ? AND monitor_type = 'appstore'",
    ).get(brandId) as { last_checked: string | null; next_check: string };

  beforeEach(() => {
    raw = openDerivedDb(["brands", "monitored_brands", "brand_monitor_schedule", "app_store_listings"]);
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
    stubFetch(() => new Response("Too Many Requests", { status: 429, statusText: "Too Many Requests" }));

    const stats = await runAppStoreMonitorBatch(env);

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

    for (const id of ["b1", "b2"]) {
      const row = scheduleRow(id);
      expect(row.last_checked).toBeNull();
      const hoursOut = (Date.parse(`${row.next_check.replace(" ", "T")}Z`) - Date.now()) / 3_600_000;
      expect(hoursOut).toBeGreaterThan(0.5);
      expect(hoursOut).toBeLessThan(1.5); // +1h retry, not the 24h interval
    }
  });

  it("a network failure buckets as no_response; ok-but-empty counts as empty and advances", async () => {
    let n = 0;
    stubFetch(() => {
      n++;
      if (n === 1) throw new TypeError("fetch failed");
      return new Response(JSON.stringify({ resultCount: 0, results: [] }), { status: 200 });
    });

    const stats = await runAppStoreMonitorBatch(env);

    expect(stats).toMatchObject({
      brands_processed: 1,
      searches_attempted: 2,
      searches_failed: 1,
      searches_empty: 1,
      search_failure_status_counts: { no_response: 1 },
      search_first_error: "fetch failed",
    });
    const advanced = ["b1", "b2"].map(scheduleRow).find((r) => r.last_checked !== null);
    expect(advanced).toBeDefined();
    const hoursOut = (Date.parse(`${advanced!.next_check.replace(" ", "T")}Z`) - Date.now()) / 3_600_000;
    expect(hoursOut).toBeGreaterThan(23);
  });

  it("agent: every search failing → degraded + high-severity output with the error", async () => {
    stubFetch(() => new Response("blocked", { status: 403, statusText: "Forbidden" }));

    const result = await appStoreMonitorAgent.execute({ env } as unknown as AgentContext);

    expect(result.degraded?.reason).toBe(
      "all 2 iTunes searches failed: iTunes search failed: 403 Forbidden — blocked",
    );
    expect(result.agentOutputs).toHaveLength(1);
    const out = result.agentOutputs![0]!;
    expect(out.severity).toBe("high");
    expect(out.summary).toContain("0/2 brands scanned");
    expect(out.summary).toContain("2/2 searches failed");
    expect(out.summary).toContain("AI review skipped");
    expect(out.summary).not.toContain("AI-reviewed");
    expect(result.output).toMatchObject({ searches_failed: 2, search_failure_status_counts: { "403": 2 } });
  });

  it("agent: a partial failure is not degraded", async () => {
    let n = 0;
    stubFetch(() => (++n === 1
      ? new Response("x", { status: 500, statusText: "Server Error" })
      : new Response(JSON.stringify({ resultCount: 0, results: [] }), { status: 200 })));

    const result = await appStoreMonitorAgent.execute({ env } as unknown as AgentContext);

    expect(result.degraded).toBeUndefined();
    expect(result.agentOutputs![0]!.severity).toBe("medium");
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
