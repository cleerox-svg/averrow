/**
 * Off-platform app-store search endpoints, driven end to end through the
 * Worker's fetch handler (index.ts routing → OIDC → validation →
 * executeAgent → scanner) against a fully migrated real SQLite DB.
 *
 *   GET  /api/internal/app-store/due
 *   POST /api/internal/app-store/ingest
 *
 * Pins: OIDC is the only credential (AVERROW_INTERNAL_SECRET is NOT
 * accepted); body caps; unknown / unmonitored / not-due brands refused;
 * an ok result upserts + advances the schedule and writes agent_runs; a
 * failed result follows the backoff ladder.
 */
import { describe, it, expect, beforeAll, beforeEach, afterEach, vi } from "vitest";

vi.mock("cloudflare:workers", () => ({ WorkflowEntrypoint: class {}, DurableObject: class {}, WorkerEntrypoint: class {} }));
vi.mock("cloudflare:workflows", () => ({ NonRetryableError: class extends Error {} }));
vi.mock("../src/lib/brand-scoring", () => ({ computeBrandExposureScore: vi.fn(async () => undefined) }));
// The mock writes a real (open) alert row, so the scanner's open-alert dedupe sees it.
vi.mock("../src/lib/alerts", () => ({
  createAlert: vi.fn(async (db: D1Database, p: { brandId: string; userId: string; alertType: string; severity: string; sourceType?: string; sourceId?: string }) => {
    const id = `alert-${crypto.randomUUID()}`;
    await db.prepare(`INSERT INTO alerts (id, brand_id, user_id, alert_type, severity, title, summary, source_type, source_id, status)
      VALUES (?, ?, ?, ?, ?, 't', 's', ?, ?, 'new')`)
      .bind(id, p.brandId, p.userId, p.alertType, p.severity.toLowerCase(), p.sourceType ?? null, p.sourceId ?? null).run();
    return id;
  }),
}));

import worker from "../src/index";
import { hasSqlite, openMigratedDb, d1FromSqlite, fakeKv, type SqliteDb } from "./sqlite-d1-harness";
import { makeSigner, validClaims, type TestSigner } from "./helpers/github-oidc-signer";
import { GITHUB_OIDC_JWKS_URL } from "../src/lib/github-oidc";
import { parseAppStoreIngestBody } from "../src/handlers/appStoreSearchIngest";
import { APPSTORE_LAST_INGEST_KV_KEY } from "../src/scanners/app-store-monitor";
import type { Env } from "../src/types";

const SECRET = "test-internal-secret";
const execCtx = { waitUntil() {}, passThroughOnException() {} } as unknown as ExecutionContext;

let signer: TestSigner;
beforeAll(async () => {
  signer = await makeSigner("kid-1");
});

const rawApp = (over: Record<string, unknown> = {}) => ({
  wrapperType: "software", kind: "software", trackId: 111, trackName: "Acme Wallet", bundleId: "com.evil.acme",
  sellerName: "Totally Acme Ltd", artistId: 9, trackViewUrl: "https://apps.apple.com/app/id111",
  price: 0, currency: "USD", averageUserRating: 1, userRatingCount: 3, genres: ["Finance"],
  description: "Acme wallet", version: "1.0", ...over,
});

describe("parseAppStoreIngestBody", () => {
  const ok = (results: unknown[]) => parseAppStoreIngestBody({ run_id: "123.1", results });
  it("accepts a well-formed body and normalises apps (non-software dropped)", () => {
    const r = ok([
      { brand_id: "b1", term: "Acme", status: "ok", apps: [rawApp(), rawApp({ wrapperType: "track", trackId: 2 })] },
      { brand_id: "b2", term: "Globex", status: "failed", http_status: 429, error: "iTunes search failed: 429" },
    ]);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.value.results[0]!.search).toMatchObject({ status: "ok", apps: [{ app_id: "111", app_name: "Acme Wallet", country: "US" }] });
    expect(r.value.results[1]!.search).toEqual({ status: "failed", http_status: 429, error: "iTunes search failed: 429" });
  });

  const bad: Array<[string, unknown]> = [
    ["not an object", []],
    ["bad run_id", { run_id: "a b", results: [] }],
    ["long run_id", { run_id: "x".repeat(101), results: [] }],
    ["results not array", { run_id: "1", results: {} }],
    ["> 50 brands", { run_id: "1", results: Array.from({ length: 51 }, (_, i) => ({ brand_id: `b${i}`, term: "t", status: "ok", apps: [] })) }],
    ["duplicate brand", { run_id: "1", results: [{ brand_id: "b", term: "t", status: "ok", apps: [] }, { brand_id: "b", term: "t", status: "ok", apps: [] }] }],
    ["long brand_id", { run_id: "1", results: [{ brand_id: "b".repeat(65), term: "t", status: "ok", apps: [] }] }],
    ["long term", { run_id: "1", results: [{ brand_id: "b", term: "t".repeat(201), status: "ok", apps: [] }] }],
    ["bad status", { run_id: "1", results: [{ brand_id: "b", term: "t", status: "maybe" }] }],
    ["bad http_status", { run_id: "1", results: [{ brand_id: "b", term: "t", status: "failed", http_status: 42 }] }],
    ["long error", { run_id: "1", results: [{ brand_id: "b", term: "t", status: "failed", error: "e".repeat(501) }] }],
    ["failed with apps", { run_id: "1", results: [{ brand_id: "b", term: "t", status: "failed", apps: [rawApp()] }] }],
    ["ok without apps", { run_id: "1", results: [{ brand_id: "b", term: "t", status: "ok" }] }],
    ["> 60 apps", { run_id: "1", results: [{ brand_id: "b", term: "t", status: "ok", apps: Array.from({ length: 61 }, () => rawApp()) }] }],
    ["app not object", { run_id: "1", results: [{ brand_id: "b", term: "t", status: "ok", apps: ["x"] }] }],
    ["trackName not string", { run_id: "1", results: [{ brand_id: "b", term: "t", status: "ok", apps: [rawApp({ trackName: { x: 1 } })] }] }],
    ["trackId not integer", { run_id: "1", results: [{ brand_id: "b", term: "t", status: "ok", apps: [rawApp({ trackId: "111" })] }] }],
    ["description over cap", { run_id: "1", results: [{ brand_id: "b", term: "t", status: "ok", apps: [rawApp({ description: "d".repeat(1501) })] }] }],
    ["too many genres", { run_id: "1", results: [{ brand_id: "b", term: "t", status: "ok", apps: [rawApp({ genres: Array.from({ length: 31 }, () => "g") })] }] }],
  ];
  for (const [name, body] of bad) {
    it(`rejects ${name}`, () => {
      expect(parseAppStoreIngestBody(body).ok).toBe(false);
    });
  }
});

describe.skipIf(!hasSqlite())("app-store search endpoints (index.ts → real SQLite)", () => {
  let raw: SqliteDb;
  let env: Env;
  let jwksFetches = 0;

  const token = async (patch: Record<string, unknown> = {}) => `Bearer ${await signer.sign({ ...validClaims(), ...patch })}`;
  const call = (method: "GET" | "POST", path: string, auth: string | null, body?: string, extraHeaders: Record<string, string> = {}) => {
    const headers = new Headers(extraHeaders);
    if (auth !== null) headers.set("Authorization", auth);
    if (body !== undefined) headers.set("Content-Type", "application/json");
    return worker.fetch(new Request(`https://averrow.com${path}`, { method, headers, body }), env, execCtx);
  };
  const ingest = async (results: unknown[], auth?: string | null) =>
    call("POST", "/api/internal/app-store/ingest", auth === undefined ? await token() : auth, JSON.stringify({ run_id: "999.1", results }));
  const scheduleRow = (brandId: string) =>
    raw.prepare("SELECT last_checked, next_check FROM brand_monitor_schedule WHERE brand_id = ? AND monitor_type = 'appstore'")
      .get(brandId) as { last_checked: string | null; next_check: string };
  const hoursUntil = (ts: string) => (Date.parse(`${ts.replace(" ", "T")}Z`) - Date.now()) / 3_600_000;

  beforeEach(() => {
    raw = openMigratedDb();
    env = { AVERROW_INTERNAL_SECRET: SECRET, DB: d1FromSqlite(raw), CACHE: fakeKv(), AI_MODE: "rules_only" } as unknown as Env;
    jwksFetches = 0;
    // The migrations seed a demo watchlist; start from an empty one.
    raw.exec("DELETE FROM monitored_brands; DELETE FROM brand_monitor_schedule;");
    vi.stubGlobal("fetch", vi.fn(async (url: string | URL | Request) => {
      const u = typeof url === "string" ? url : url instanceof URL ? url.toString() : url.url;
      if (u === GITHUB_OIDC_JWKS_URL) {
        jwksFetches++;
        return new Response(JSON.stringify(signer.jwks), { status: 200 });
      }
      throw new Error(`unexpected fetch ${u}`);
    }));
    for (const [id, name] of [["b1", "Acme"], ["b2", "Globex"], ["b3", "Initech"]]) {
      raw.prepare("INSERT INTO brands (id, name, canonical_domain, tier) VALUES (?, ?, ?, 'monitored')")
        .run(id, name, `${name.toLowerCase()}.example`);
    }
    for (const id of ["b1", "b2"]) {
      raw.prepare("INSERT INTO monitored_brands (brand_id, added_by) VALUES (?, 'u1')").run(id);
      raw.prepare(
        `INSERT INTO brand_monitor_schedule (id, brand_id, monitor_type, platform, check_interval_hours, enabled, next_check)
         VALUES (?, ?, 'appstore', 'ios', 24, 1, '2026-01-01 00:00:00')`,
      ).run(`s-${id}`, id);
    }
  });
  afterEach(() => vi.unstubAllGlobals());

  describe("auth", () => {
    for (const [method, path] of [["GET", "/api/internal/app-store/due"], ["POST", "/api/internal/app-store/ingest"]] as const) {
      it(`${method} ${path}: missing / internal secret / garbage → 401; wrong repo or event → 403`, async () => {
        expect((await call(method, path, null, method === "POST" ? "{}" : undefined)).status).toBe(401);
        expect((await call(method, path, `Bearer ${SECRET}`, method === "POST" ? "{}" : undefined)).status).toBe(401);
        expect((await call(method, path, "Bearer a.b.c", method === "POST" ? "{}" : undefined)).status).toBe(401);
        expect((await call(method, path, await token({ repository: "evil/averrow" }), method === "POST" ? "{}" : undefined)).status).toBe(403);
        expect((await call(method, path, await token({ event_name: "push" }), method === "POST" ? "{}" : undefined)).status).toBe(403);
        expect((await call(method, path, await token({ aud: "other" }), method === "POST" ? "{}" : undefined)).status).toBe(401);
      }, 60_000);
    }

    it("other paths under the prefix are 404 and never reach a secret-gated route", async () => {
      expect((await call("GET", "/api/internal/app-store/anything", `Bearer ${SECRET}`)).status).toBe(404);
    });

    it("caches the JWKS across requests", async () => {
      await call("GET", "/api/internal/app-store/due", await token());
      await call("GET", "/api/internal/app-store/due", await token());
      expect(jwksFetches).toBe(1);
    });
  });

  describe("GET due", () => {
    it("returns only brand_id + server-derived terms for due monitored brands, seeding missing schedules", async () => {
      raw.prepare("INSERT INTO monitored_brands (brand_id, added_by) VALUES ('b3', 'u1')").run(); // no schedule yet
      raw.prepare("UPDATE brand_monitor_schedule SET next_check = '2099-01-01 00:00:00' WHERE brand_id = 'b2'").run();
      const res = await call("GET", "/api/internal/app-store/due?limit=10", await token());
      expect(res.status).toBe(200);
      const body = await res.json() as { success: boolean; data: { brands: Array<Record<string, unknown>> } };
      expect(body.success).toBe(true);
      expect(body.data.brands).toEqual([
        { brand_id: "b1", term: "Acme", terms: ["Acme"] },
        { brand_id: "b3", term: "Initech", terms: ["Initech"] },
      ]);
    });

    it("validates limit", async () => {
      for (const q of ["0", "301", "abc", "-1"]) {
        expect((await call("GET", `/api/internal/app-store/due?limit=${q}`, await token())).status).toBe(400);
      }
      expect((await call("GET", "/api/internal/app-store/due?limit=300", await token())).status).toBe(200);
    });
  });

  describe("POST ingest", () => {
    it("ok result upserts, advances the schedule, writes agent_runs + the health marker", async () => {
      const res = await ingest([
        { brand_id: "b1", term: "Acme", status: "ok", apps: [rawApp()] },
        { brand_id: "b2", term: "Globex", status: "ok", apps: [] },
      ]);
      expect(res.status).toBe(200);
      const body = await res.json() as { success: boolean; data: Record<string, unknown> };
      expect(body.data).toMatchObject({
        status: "success",
        mode: "ingest",
        runner_run_id: "999.1",
        brands_processed: 2,
        rows_upserted: 1,
        searches_empty: 1,
        outcomes: [
          { brand_id: "b1", outcome: "scanned", rows_upserted: 1, alerts_created: 1 },
          { brand_id: "b2", outcome: "empty", rows_upserted: 0, alerts_created: 0 },
        ],
      });
      expect(raw.prepare("SELECT app_id, classification FROM app_store_listings WHERE brand_id = 'b1'").all())
        .toEqual([{ app_id: "111", classification: "impersonation" }]);
      expect(scheduleRow("b1").last_checked).not.toBeNull();
      expect(hoursUntil(scheduleRow("b1").next_check)).toBeGreaterThan(23);

      const run = raw.prepare("SELECT agent_id, status, records_processed, completed_at FROM agent_runs WHERE id = ?")
        .get(body.data.agent_run_id as string) as Record<string, unknown>;
      expect(run).toMatchObject({ agent_id: "app_store_monitor", status: "success", records_processed: 2 });
      expect(run.completed_at).not.toBeNull();
      expect((env.CACHE as unknown as { store: Map<string, string> }).store.has(APPSTORE_LAST_INGEST_KV_KEY)).toBe(true);

      // Now not due any more → a replay of the same batch is refused.
      expect((await ingest([{ brand_id: "b1", term: "Acme", status: "ok", apps: [rawApp()] }])).status).toBe(422);
    }, 60_000);

    it("failed results follow the backoff ladder; all-failed run is partial (degraded)", async () => {
      const res = await ingest([{ brand_id: "b1", term: "Acme", status: "failed", http_status: 429, error: "iTunes search failed: 429 Too Many Requests" }]);
      expect(res.status).toBe(200);
      const body = await res.json() as { data: Record<string, unknown> };
      expect(body.data).toMatchObject({
        status: "partial",
        searches_failed: 1,
        outcomes: [{ brand_id: "b1", outcome: "search_failed", consecutive_failures: 1, retry_hours: 1 }],
      });
      expect(scheduleRow("b1").last_checked).toBeNull();
      expect(hoursUntil(scheduleRow("b1").next_check)).toBeLessThan(1.5);
      expect((env.CACHE as unknown as { store: Map<string, string> }).store.has(APPSTORE_LAST_INGEST_KV_KEY)).toBe(false);

      raw.prepare("UPDATE brand_monitor_schedule SET next_check = '2026-01-01 00:00:00' WHERE brand_id = 'b1'").run();
      const second = await (await ingest([{ brand_id: "b1", term: "Acme", status: "failed", error: "fetch failed" }])).json() as { data: Record<string, unknown> };
      expect(second.data).toMatchObject({ outcomes: [{ consecutive_failures: 2, retry_hours: 24 }], search_failure_status_counts: { no_response: 1 } });
      expect(hoursUntil(scheduleRow("b1").next_check)).toBeGreaterThan(23);
    }, 60_000);

    it("a batch where EVERY brand is unknown / unmonitored / not due / misnamed is refused (422, nothing written)", async () => {
      raw.prepare("UPDATE brand_monitor_schedule SET next_check = '2099-01-01 00:00:00' WHERE brand_id = 'b2'").run();
      for (const results of [
        [{ brand_id: "nope", term: "Nope", status: "ok", apps: [] }],
        [{ brand_id: "b3", term: "Initech", status: "ok", apps: [] }], // not monitored
        [{ brand_id: "b2", term: "Globex", status: "ok", apps: [] }], // not due
        [{ brand_id: "b1", term: "Acme Corp", status: "ok", apps: [] }], // term mismatch
      ]) {
        const res = await ingest(results);
        expect(res.status).toBe(422);
        const body = await res.json() as { rejected: unknown[] };
        expect(body.rejected.length).toBeGreaterThan(0);
      }
      expect(raw.prepare("SELECT COUNT(*) AS n FROM app_store_listings").get()).toEqual({ n: 0 });
      expect(raw.prepare("SELECT COUNT(*) AS n FROM agent_runs").get()).toEqual({ n: 0 });
      expect(scheduleRow("b1").next_check).toBe("2026-01-01 00:00:00");
    });

    it("mismatched brands are skipped and listed; the rest is processed (200)", async () => {
      const res = await ingest([
        { brand_id: "b1", term: "Acme", status: "ok", apps: [rawApp()] },
        { brand_id: "nope", term: "x", status: "ok", apps: [] },
        { brand_id: "b2", term: "Globex Inc", status: "ok", apps: [] },
      ]);
      expect(res.status).toBe(200);
      const body = await res.json() as { data: Record<string, unknown> };
      expect(body.data).toMatchObject({
        brands_processed: 1,
        rejected: [
          { brand_id: "nope", reason: "unknown, not monitored, or not due" },
          { brand_id: "b2", reason: "term is not one the server derived for this brand" },
        ],
      });
      expect(raw.prepare("SELECT COUNT(*) AS n FROM app_store_listings").get()).toEqual({ n: 1 });
      expect(scheduleRow("b2").next_check).toBe("2026-01-01 00:00:00");
    }, 60_000);

    it("body caps: declared or actual > 2 MB → 413; bad JSON / bad shape → 400", async () => {
      const big = JSON.stringify({ run_id: "1", results: [], pad: "x".repeat(2 * 1024 * 1024) });
      expect((await call("POST", "/api/internal/app-store/ingest", await token(), big)).status).toBe(413);
      expect((await call("POST", "/api/internal/app-store/ingest", await token(), "{}", { "Content-Length": String(3 * 1024 * 1024) })).status).toBe(413);
      expect((await call("POST", "/api/internal/app-store/ingest", await token(), "{not json")).status).toBe(400);
      expect((await call("POST", "/api/internal/app-store/ingest", await token(), JSON.stringify({ run_id: "1" }))).status).toBe(400);
    });

    it("an empty heartbeat stamps the health marker only when the server agrees nothing is due", async () => {
      const store = (env.CACHE as unknown as { store: Map<string, string> }).store;
      const due = await ingest([]);
      expect(due.status).toBe(200);
      expect(((await due.json()) as { data: Record<string, unknown> }).data).toMatchObject({ heartbeat_counted: false });
      expect(store.has(APPSTORE_LAST_INGEST_KV_KEY)).toBe(false);

      raw.prepare("UPDATE brand_monitor_schedule SET next_check = '2099-01-01 00:00:00'").run();
      expect((await ingest([])).status).toBe(200);
      expect(store.has(APPSTORE_LAST_INGEST_KV_KEY)).toBe(true);
    });
  });

  describe("server-derived terms and same-name groups (2026-12-02)", () => {
    const watch = (id: string, name: string, domain: string,
      extra: { tier?: string; tranco?: number | null; sector?: string | null; source?: string | null; enabled?: 0 | 1; schedule?: boolean } = {}) => {
      raw.prepare("INSERT INTO brands (id, name, canonical_domain, tier, tranco_rank, sector, source) VALUES (?, ?, ?, ?, ?, ?, ?)")
        .run(id, name, domain, extra.tier ?? "monitored", extra.tranco ?? null, extra.sector ?? null, extra.source ?? "curated");
      raw.prepare("INSERT INTO monitored_brands (brand_id, added_by) VALUES (?, 'u1')").run(id);
      if (extra.schedule === false) return;
      raw.prepare(`INSERT INTO brand_monitor_schedule (id, brand_id, monitor_type, platform, check_interval_hours, enabled, next_check)
        VALUES (?, ?, 'appstore', 'ios', 24, ?, '2026-01-01 00:00:00')`).run(`s-${id}`, id, extra.enabled ?? 1);
    };
    /** Aged, unrelated listings by distinct developers across categories: makes a dictionary-word brand generic. */
    const disperse = (brandId: string, word: string, n = 6) => {
      const cats = ["Games", "Finance", "Music", "Travel", "Education", "Health & Fitness"];
      for (let i = 0; i < n; i++) {
        raw.prepare(`INSERT INTO app_store_listings (id, brand_id, store, app_id, app_name, developer_name, developer_id, categories,
            rating_count, release_date, classification, classified_by, severity, first_seen)
          VALUES (?, ?, 'ios', ?, ?, ?, ?, ?, 10, '2020-01-01T00:00:00Z', 'unrelated', 'system', 'LOW', '2026-01-01 00:00:00')`)
          .run(`${brandId}-d${i}`, brandId, `${brandId}-a${i}`, `${word} ${["Run", "Budget", "Beats", "Trips", "Class", "Fit"][i]}`,
            `Studio ${i} LLC`, `${brandId}-dev${i}`, JSON.stringify([cats[i % cats.length]]));
      }
    };
    const due = async (limit = 10) => {
      const res = await call("GET", `/api/internal/app-store/due?limit=${limit}`, await token());
      return (await res.json() as { data: { brands: Array<{ brand_id: string; terms: string[] }>; searches: number } }).data;
    };
    const quiet = () => raw.exec("UPDATE brand_monitor_schedule SET next_check = '2099-01-01 00:00:00'");

    it("every brand keeps its bare name; a generic one adds one context term; ingest allows exactly those", async () => {
      quiet();
      watch("c1", "Compound", "compound.finance", { sector: "crypto" });        // dictionary word + dispersion → generic
      disperse("c1", "Compound");
      raw.prepare("UPDATE brand_monitor_schedule SET next_check = '2099-01-01 00:00:00' WHERE brand_id = 'c1'").run();
      raw.prepare("UPDATE brand_monitor_schedule SET next_check = '2026-01-01 00:00:00' WHERE brand_id = 'c1'").run();
      watch("c2", "State Street", "statestreet.com", { sector: "banking" });    // common phrase, no dispersion: distinctive
      watch("c3", "Checkpoint", "checkpoint.com");                             // a dictionary word ALONE is not generic
      watch("c4", "Crave", "crave.ca", { sector: "entertainment" });
      const d = await due();
      expect(Object.fromEntries(d.brands.map((b) => [b.brand_id, b.terms]))).toEqual({
        c1: ["Compound", "Compound crypto"], c2: ["State Street"], c3: ["Checkpoint"], c4: ["Crave"],
      });
      expect(d.searches).toBe(5);
      const res = await ingest([
        { brand_id: "c1", searches: [{ term: "Compound", status: "ok", apps: [] }, { term: "Compound crypto", status: "ok", apps: [] }] },
        { brand_id: "c2", searches: [{ term: "State Street", status: "ok", apps: [] }, { term: "State Street bank", status: "ok", apps: [] }] },
        { brand_id: "c3", term: "Checkpoint", status: "ok", apps: [] },
        { brand_id: "c4", searches: [{ term: "Crave", status: "ok", apps: [] }, { term: "crave casino free spins", status: "ok", apps: [] }] },
      ]);
      expect(res.status).toBe(200);
      const body = await res.json() as { data: Record<string, unknown> };
      expect(body.data).toMatchObject({
        brands_processed: 2,
        rejected: [
          // A distinctive brand's would-be generic term is not one /due hands out.
          { brand_id: "c2", reason: "term is not one the server derived for this brand" },
          { brand_id: "c4", reason: "term is not one the server derived for this brand" },
        ],
      });
    }, 60_000);

    it("limit counts searches: a two-term brand that no longer fits is skipped", async () => {
      quiet();
      watch("g1", "Lemonade", "lemonade.com", { sector: "insurance" });
      disperse("g1", "Lemonade");
      watch("g2", "Zentrix", "zentrix.example");
      const all = await due(10);
      expect(all.brands.find((b) => b.brand_id === "g1")!.terms).toEqual(["Lemonade", "Lemonade insurance"]);
      const d = await due(1);
      expect(d.searches).toBe(1);
      expect(d.brands.map((b) => b.brand_id)).toEqual(["g2"]);
    });

    it("same-name TRUSTED, unclaimed brands are one search on the primary row; siblings advance with it", async () => {
      quiet();
      watch("a2", "Acme", "acme.org", { tier: "tracked", tranco: 50 });
      watch("a3", "ACME ", "acme.net", { tier: "monitored", tranco: 900 });
      raw.prepare("UPDATE brand_monitor_schedule SET next_check = '2026-01-01 00:00:00' WHERE brand_id IN ('a2', 'a3')").run();
      const d = await due();
      expect(d.brands.map((b) => b.brand_id)).toEqual(["a3"]);
      const refused = await ingest([{ brand_id: "a2", term: "Acme", status: "ok", apps: [] }]);
      expect(refused.status).toBe(422);
      expect(await refused.json()).toMatchObject({ rejected: [{ brand_id: "a2", reason: "not the primary brand of its name group" }] });
      const ok = await ingest([{ brand_id: "a3", term: "ACME ", status: "ok", apps: [rawApp()] }]);
      expect(ok.status).toBe(200);
      expect(raw.prepare("SELECT brand_id FROM app_store_listings").all()).toEqual([{ brand_id: "a3" }]);
      for (const id of ["a2", "a3"]) expect(hoursUntil(scheduleRow(id).next_check), id).toBeGreaterThan(23);
      expect(await due()).toMatchObject({ brands: [], searches: 0 });
    }, 60_000);

    it("an untrusted or org-claimed row is never grouped: it is searched (and ingested) on its own", async () => {
      quiet();
      watch("brand_mozilla_org", "Mozilla", "mozilla.org", { tranco: 91 });
      watch("brand_mozilla_com", "Mozilla", "mozilla.com", { tier: "tracked", tranco: 284 });
      // Created by the anonymous public monitor: sorts first by id, must not become primary.
      watch("brand_aaa", "Mozilla", "mozllla-login.example", { source: "public_assess" });
      // An untrusted-by-rank row (no curated source, no rank) and an org-claimed row.
      watch("brand_zzz", "Mozilla", "mozilla-fan.example", { source: "tranco", tranco: 900_000 });
      watch("brand_org", "Mozilla", "mozilla-partner.example", { tier: "customer" });
      raw.exec("INSERT INTO organizations (id, name, slug) VALUES (9001, 'Org', 'org-9001')");
      raw.prepare("INSERT INTO org_brands (org_id, brand_id) VALUES (9001, 'brand_org')").run();
      raw.exec(`UPDATE brand_monitor_schedule SET next_check = '2026-01-01 00:00:00'
        WHERE brand_id IN ('brand_mozilla_org', 'brand_mozilla_com', 'brand_aaa', 'brand_zzz', 'brand_org')`);
      const d = await due();
      expect(d.brands.map((b) => b.brand_id).sort()).toEqual(["brand_aaa", "brand_mozilla_org", "brand_org", "brand_zzz"]);
      const res = await ingest([
        { brand_id: "brand_aaa", term: "Mozilla", status: "ok", apps: [] },
        { brand_id: "brand_org", term: "Mozilla", status: "ok", apps: [] },
        { brand_id: "brand_mozilla_com", term: "Mozilla", status: "ok", apps: [] },
      ]);
      expect(await res.json()).toMatchObject({
        data: { brands_processed: 2, rejected: [{ brand_id: "brand_mozilla_com", reason: "not the primary brand of its name group" }] },
      });
    }, 60_000);

    it("groups by a Unicode-aware JS key (ÖBB / öbb, NBSP), never SQLite lower() / trim()", async () => {
      quiet();
      watch("o1", "ÖBB", "oebb.at", { tranco: 4000 });
      watch("o2", "öbb\u00a0", "oebb.example", { tier: "tracked", tranco: 9000 });
      raw.exec("UPDATE brand_monitor_schedule SET next_check = '2026-01-01 00:00:00' WHERE brand_id IN ('o1', 'o2')");
      expect((await due()).brands.map((b) => b.brand_id)).toEqual(["o1"]);
      const res = await ingest([{ brand_id: "o1", term: "ÖBB", status: "ok", apps: [] }]);
      expect(res.status).toBe(200);
      expect(hoursUntil(scheduleRow("o2").next_check)).toBeGreaterThan(23);
    }, 60_000);

    it("a disabled schedule, or none, never receives listings", async () => {
      quiet();
      watch("d1", "Disabled Co", "disabled.example", { enabled: 0 });
      watch("d2", "Unscheduled Co", "unscheduled.example", { schedule: false });
      raw.exec("UPDATE brand_monitor_schedule SET next_check = '2026-01-01 00:00:00' WHERE brand_id = 'd1'");
      const res = await ingest([
        { brand_id: "d1", term: "Disabled Co", status: "ok", apps: [rawApp()] },
        { brand_id: "d2", term: "Unscheduled Co", status: "ok", apps: [rawApp()] },
      ]);
      expect(res.status).toBe(422);
      expect(raw.prepare("SELECT COUNT(*) AS n FROM app_store_listings").get()).toEqual({ n: 0 });
    });

    it("one term failing beside one that answered: listings written, on the failure ladder (next run → 24h → interval)", async () => {
      quiet();
      watch("p1", "Compound", "compound.finance", { sector: "crypto" });
      disperse("p1", "Compound");
      raw.exec("UPDATE brand_monitor_schedule SET next_check = '2026-01-01 00:00:00' WHERE brand_id = 'p1'");
      const kvStore = (env.CACHE as unknown as { store: Map<string, string> }).store;
      // The partial ladder has its OWN counter (review round 3); a bare-name success clears the full one.
      kvStore.set("appstore:partial_fail:p1", "1");
      kvStore.set("appstore:search_fail:p1", "2");
      const res = await ingest([{ brand_id: "p1", searches: [
        { term: "Compound", status: "ok", apps: [rawApp({ trackName: "Compound Wallet" })] },
        { term: "Compound crypto", status: "failed", http_status: 429, error: "iTunes search failed: 429" },
      ] }]);
      expect(res.status).toBe(200);
      const body = await res.json() as { data: Record<string, unknown> };
      // A second consecutive partial: the ladder's 24h, not a fixed retry.
      expect(body.data).toMatchObject({
        brands_processed: 1, searches_partial: 1, searches_failed: 0,
        outcomes: [{ brand_id: "p1", outcome: "scanned", partial_failure: "iTunes search failed: 429", retry_hours: 24 }],
      });
      expect(kvStore.get("appstore:partial_fail:p1")).toBe("2");
      expect(kvStore.has("appstore:search_fail:p1")).toBe(false);
      const h = hoursUntil(scheduleRow("p1").next_check);
      expect(h).toBeGreaterThan(23);
      expect(h).toBeLessThan(25);
      // A third: the brand's normal interval — a permanently failing context term cannot rescan it every run.
      raw.exec("UPDATE brand_monitor_schedule SET next_check = '2026-01-01 00:00:00' WHERE brand_id = 'p1'");
      const again = await ingest([{ brand_id: "p1", searches: [
        { term: "Compound", status: "ok", apps: [] },
        { term: "Compound crypto", status: "failed", http_status: 429, error: "iTunes search failed: 429" },
      ] }]);
      expect(await again.json()).toMatchObject({ data: { outcomes: [{ brand_id: "p1", retry_hours: null }] } });
      expect(kvStore.get("appstore:partial_fail:p1")).toBe("3");
      // Both terms answering clears it.
      raw.exec("UPDATE brand_monitor_schedule SET next_check = '2026-01-01 00:00:00' WHERE brand_id = 'p1'");
      await ingest([{ brand_id: "p1", searches: [{ term: "Compound", status: "ok", apps: [] }, { term: "Compound crypto", status: "ok", apps: [] }] }]);
      expect(kvStore.has("appstore:partial_fail:p1")).toBe(false);
    }, 60_000);

    it("the BARE-NAME term failing while a context term answered is a search failure (nothing written, full ladder)", async () => {
      quiet();
      watch("bf", "Compound", "compound.finance", { sector: "crypto" });
      disperse("bf", "Compound");
      raw.exec("UPDATE brand_monitor_schedule SET next_check = '2026-01-01 00:00:00' WHERE brand_id = 'bf'");
      const kvStore = (env.CACHE as unknown as { store: Map<string, string> }).store;
      const res = await ingest([{ brand_id: "bf", searches: [
        { term: "Compound", status: "failed", http_status: 503, error: "iTunes search failed: 503" },
        { term: "Compound crypto", status: "ok", apps: [rawApp({ trackId: 777, trackName: "Compound Wallet" })] },
      ] }]);
      expect(await res.json()).toMatchObject({
        data: { brands_processed: 0, searches_failed: 1, searches_partial: 0, outcomes: [{ brand_id: "bf", outcome: "search_failed", consecutive_failures: 1, retry_hours: 1 }] },
      });
      expect(raw.prepare("SELECT COUNT(*) AS n FROM app_store_listings WHERE brand_id = 'bf' AND app_id = '777'").get()).toEqual({ n: 0 });
      expect(scheduleRow("bf").last_checked).toBeNull();
      expect(kvStore.get("appstore:search_fail:bf")).toBe("1");
      expect(kvStore.has("appstore:partial_fail:bf")).toBe(false);
    }, 60_000);

    it("alerts are capped at 10 per brand per ingest; every listing still upserts", async () => {
      const apps = Array.from({ length: 14 }, (_, i) => rawApp({ trackId: 1000 + i, bundleId: `com.evil.acme${i}`, trackName: "Acme Wallet" }));
      const res = await ingest([{ brand_id: "b1", term: "Acme", status: "ok", apps }]);
      expect(res.status).toBe(200);
      const body = await res.json() as { data: Record<string, unknown> };
      expect(body.data).toMatchObject({ rows_upserted: 14, alerts_created: 10, alerts_capped: 4 });
      expect(raw.prepare("SELECT COUNT(*) AS n FROM app_store_listings WHERE brand_id = 'b1'").get()).toEqual({ n: 14 });
    }, 60_000);
  });

  describe("v1 sees bare-name results only; alert dedupe; self-service rows (review round 2)", () => {
    const watch = (id: string, name: string, domain: string, extra: { sector?: string | null; tranco?: number | null; addedBy?: string } = {}) => {
      raw.prepare("INSERT INTO brands (id, name, canonical_domain, tier, tranco_rank, sector, source) VALUES (?, ?, ?, 'monitored', ?, ?, 'curated')")
        .run(id, name, domain, extra.tranco ?? null, extra.sector ?? null);
      raw.prepare("INSERT INTO monitored_brands (brand_id, added_by) VALUES (?, ?)").run(id, extra.addedBy ?? "u1");
      raw.prepare(`INSERT INTO brand_monitor_schedule (id, brand_id, monitor_type, platform, check_interval_hours, enabled, next_check)
        VALUES (?, ?, 'appstore', 'ios', 24, 1, '2026-01-01 00:00:00')`).run(`s-${id}`, id);
    };
    const makeDue = (id: string) => raw.prepare("UPDATE brand_monitor_schedule SET next_check = '2026-01-01 00:00:00' WHERE brand_id = ?").run(id);
    const data = async (res: Response) => ((await res.json()) as { data: Record<string, unknown> }).data;
    const disperse = (brandId: string, word: string) => {
      const cats = ["Games", "Finance", "Music", "Travel", "Education", "Health & Fitness"];
      for (let i = 0; i < 6; i++) {
        raw.prepare(`INSERT INTO app_store_listings (id, brand_id, store, app_id, app_name, developer_name, developer_id, categories,
            rating_count, release_date, classification, classified_by, severity, first_seen)
          VALUES (?, ?, 'ios', ?, ?, ?, ?, ?, 10, '2020-01-01T00:00:00Z', 'unrelated', 'system', 'LOW', '2026-01-01 00:00:00')`)
          .run(`${brandId}-d${i}`, brandId, `${brandId}-a${i}`, `${word} ${["Run", "Budget", "Beats", "Trips", "Class", "Fit"][i]}`,
            `Studio ${i} LLC`, `${brandId}-dev${i}`, JSON.stringify([cats[i]]));
      }
    };

    it("a still-open alert for the listing is never duplicated; once closed, a later scan alerts again", async () => {
      expect(await data(await ingest([{ brand_id: "b1", term: "Acme", status: "ok", apps: [rawApp()] }]))).toMatchObject({ alerts_created: 1 });
      makeDue("b1");
      expect(await data(await ingest([{ brand_id: "b1", term: "Acme", status: "ok", apps: [rawApp()] }])))
        .toMatchObject({ alerts_created: 0, alerts_deduped: 1 });
      for (const status of ["acknowledged", "investigating"]) {
        raw.prepare("UPDATE alerts SET status = ?").run(status);
        makeDue("b1");
        expect(await data(await ingest([{ brand_id: "b1", term: "Acme", status: "ok", apps: [rawApp()] }])), status)
          .toMatchObject({ alerts_created: 0, alerts_deduped: 1 });
      }
      raw.prepare("UPDATE alerts SET status = 'resolved'").run();
      makeDue("b1");
      expect(await data(await ingest([{ brand_id: "b1", term: "Acme", status: "ok", apps: [rawApp()] }])))
        .toMatchObject({ alerts_created: 1, alerts_deduped: 0 });
      expect(raw.prepare("SELECT COUNT(*) AS n FROM alerts WHERE status = 'new'").get()).toEqual({ n: 1 });
    }, 60_000);

    it("the 10-alert cap counts only NEW alerts: listings 11+ alert on a later scan", async () => {
      const apps = Array.from({ length: 14 }, (_, i) => rawApp({ trackId: 1000 + i, bundleId: `com.evil.acme${i}` }));
      expect(await data(await ingest([{ brand_id: "b1", term: "Acme", status: "ok", apps }])))
        .toMatchObject({ rows_upserted: 14, alerts_created: 10, alerts_capped: 4, alerts_deduped: 0 });
      makeDue("b1");
      expect(await data(await ingest([{ brand_id: "b1", term: "Acme", status: "ok", apps }])))
        .toMatchObject({ alerts_created: 4, alerts_capped: 0, alerts_deduped: 10 });
      expect(raw.prepare("SELECT COUNT(DISTINCT source_id) AS n FROM alerts").get()).toEqual({ n: 14 });
    }, 60_000);

    it("live v1 classifies only the bare-name search's apps; context-term-only apps are stored for v2 only", async () => {
      raw.exec("UPDATE brand_monitor_schedule SET next_check = '2099-01-01 00:00:00'");
      watch("cx", "Compound", "compound.finance", { sector: "crypto" });
      disperse("cx", "Compound");
      const res = await ingest([{ brand_id: "cx", searches: [
        { term: "Compound", status: "ok", apps: [rawApp({ trackId: 501, trackName: "Compound Wallet", bundleId: "com.x.501" })] },
        { term: "Compound crypto", status: "ok", apps: [
          rawApp({ trackId: 501, trackName: "Compound Wallet", bundleId: "com.x.501" }),   // also from the bare name: v1 sees it
          rawApp({ trackId: 502, trackName: "Compound Wallet Pro", bundleId: "com.x.502" }), // context term only: v2 shadow only
        ] },
      ] }]);
      expect(await data(res)).toMatchObject({ rows_upserted: 1, shadow_only_listings: 1 });
      const rows = raw.prepare("SELECT app_id, classification, severity, classification_v2 FROM app_store_listings WHERE brand_id = 'cx' AND app_id IN ('501', '502') ORDER BY app_id")
        .all() as Array<Record<string, string | null>>;
      expect(rows).toHaveLength(2);
      const [bare, contextOnly] = rows as [Record<string, string | null>, Record<string, string | null>];
      expect(bare.classification).not.toBe("unknown"); // v1 classified the bare-name app
      expect([contextOnly.classification, contextOnly.severity]).toEqual(["unknown", "LOW"]); // v1 never saw this one
      expect(rows.every((r) => r.classification_v2 !== null)).toBe(true); // both are in the v2 shadow
      const contextOnlyId = (raw.prepare("SELECT id FROM app_store_listings WHERE brand_id = 'cx' AND app_id = '502'").get() as { id: string }).id;
      expect(raw.prepare("SELECT COUNT(*) AS n FROM alerts WHERE source_id = ?").get(contextOnlyId)).toEqual({ n: 0 });
      // A later context-only sighting of a v1-classified listing leaves its v1 columns alone.
      makeDue("cx");
      await ingest([{ brand_id: "cx", searches: [
        { term: "Compound", status: "ok", apps: [] },
        { term: "Compound crypto", status: "ok", apps: [rawApp({ trackId: 501, trackName: "Compound Wallet", bundleId: "com.x.501" })] },
      ] }]);
      expect(raw.prepare("SELECT classification, severity FROM app_store_listings WHERE brand_id = 'cx' AND app_id = '501'").get())
        .toEqual({ classification: bare.classification, severity: bare.severity });
    }, 60_000);

    it("false_positive / dismissed alerts are handled (only resolved re-alerts); 10 marked false_positive → the next scan alerts the remaining 2", async () => {
      const apps = Array.from({ length: 12 }, (_, i) => rawApp({ trackId: 2000 + i, bundleId: `com.evil.fp${i}` }));
      expect(await data(await ingest([{ brand_id: "b1", term: "Acme", status: "ok", apps }])))
        .toMatchObject({ alerts_created: 10, alerts_capped: 2 });
      raw.prepare("UPDATE alerts SET status = 'false_positive'").run();
      makeDue("b1");
      expect(await data(await ingest([{ brand_id: "b1", term: "Acme", status: "ok", apps }])))
        .toMatchObject({ alerts_created: 2, alerts_deduped: 10, alerts_capped: 0 });
      raw.prepare("UPDATE alerts SET status = 'dismissed' WHERE status = 'new'").run();
      makeDue("b1");
      expect(await data(await ingest([{ brand_id: "b1", term: "Acme", status: "ok", apps }])))
        .toMatchObject({ alerts_created: 0, alerts_deduped: 12 });
    }, 60_000);

    it("a listing staff classified (classified_by manual) never alerts", async () => {
      expect(await data(await ingest([{ brand_id: "b1", term: "Acme", status: "ok", apps: [rawApp()] }]))).toMatchObject({ alerts_created: 1 });
      raw.prepare("UPDATE alerts SET status = 'resolved'").run();
      raw.prepare("UPDATE app_store_listings SET classified_by = 'manual', classification = 'impersonation' WHERE brand_id = 'b1'").run();
      makeDue("b1");
      expect(await data(await ingest([{ brand_id: "b1", term: "Acme", status: "ok", apps: [rawApp()] }])))
        .toMatchObject({ alerts_created: 0 });
      expect(raw.prepare("SELECT classified_by FROM app_store_listings WHERE brand_id = 'b1'").get()).toEqual({ classified_by: "manual" });
    }, 60_000);

    it("context-only rows are marked v2_shadow and left out of human-facing counts (app-store brand summary)", async () => {
      raw.exec("UPDATE brand_monitor_schedule SET next_check = '2099-01-01 00:00:00'");
      watch("hx", "Compound", "compound.finance", { sector: "crypto" });
      disperse("hx", "Compound");
      raw.exec("UPDATE app_store_listings SET status = 'resolved' WHERE brand_id = 'hx'"); // only this ingest's rows are active
      await ingest([{ brand_id: "hx", searches: [
        { term: "Compound", status: "ok", apps: [rawApp({ trackId: 601, trackName: "Compound Wallet", bundleId: "com.x.601" })] },
        { term: "Compound crypto", status: "ok", apps: [rawApp({ trackId: 602, trackName: "Compound Wallet Pro", bundleId: "com.x.602" })] },
      ] }]);
      expect(raw.prepare("SELECT app_id, classified_by FROM app_store_listings WHERE brand_id = 'hx' AND app_id IN ('601', '602') ORDER BY app_id").all())
        .toEqual([{ app_id: "601", classified_by: "system" }, { app_id: "602", classified_by: "v2_shadow" }]);
      const { buildAppStoreBrandSummary } = await import("../src/lib/cube-builder");
      await buildAppStoreBrandSummary(env);
      expect(raw.prepare("SELECT total_active FROM app_store_brand_summary WHERE brand_id = 'hx'").get()).toEqual({ total_active: 1 });
      // Once the bare-name search returns it, v1 owns the row and it is visible.
      makeDue("hx");
      await ingest([{ brand_id: "hx", term: "Compound", status: "ok", apps: [rawApp({ trackId: 602, trackName: "Compound Wallet Pro", bundleId: "com.x.602" })] }]);
      expect(raw.prepare("SELECT classified_by FROM app_store_listings WHERE brand_id = 'hx' AND app_id = '602'").get())
        .toEqual({ classified_by: "system" });
    }, 60_000);

    it("a listing whose stored status is not active never alerts, even after its alert is resolved", async () => {
      expect(await data(await ingest([{ brand_id: "b1", term: "Acme", status: "ok", apps: [rawApp()] }]))).toMatchObject({ alerts_created: 1 });
      raw.prepare("UPDATE alerts SET status = 'resolved'").run();
      raw.prepare("UPDATE app_store_listings SET status = 'false_positive' WHERE brand_id = 'b1'").run();
      makeDue("b1");
      expect(await data(await ingest([{ brand_id: "b1", term: "Acme", status: "ok", apps: [rawApp()] }])))
        .toMatchObject({ alerts_created: 0, alerts_deduped: 0 });
      expect(raw.prepare("SELECT COUNT(*) AS n FROM alerts").get()).toEqual({ n: 1 });
      expect(raw.prepare("SELECT status FROM app_store_listings WHERE brand_id = 'b1'").get()).toEqual({ status: "false_positive" }); // upsert keeps it
    }, 60_000);

    it("v1 takes over a v2_shadow row: classified_by becomes system, v1 columns are written and the row is visible; the v2 backfill covers both", async () => {
      raw.exec("UPDATE brand_monitor_schedule SET next_check = '2099-01-01 00:00:00'");
      watch("tx", "Compound", "compound.finance", { sector: "crypto" });
      disperse("tx", "Compound");
      raw.exec("UPDATE app_store_listings SET status = 'resolved' WHERE brand_id = 'tx'");
      await ingest([{ brand_id: "tx", searches: [
        { term: "Compound", status: "ok", apps: [] },
        { term: "Compound crypto", status: "ok", apps: [rawApp({ trackId: 702, trackName: "Compound Wallet Pro", bundleId: "com.x.702" })] },
      ] }]);
      const before = raw.prepare("SELECT id, classified_by, classification, severity FROM app_store_listings WHERE brand_id = 'tx' AND app_id = '702'")
        .get() as { id: string; classified_by: string; classification: string; severity: string };
      expect([before.classified_by, before.classification, before.severity]).toEqual(["v2_shadow", "unknown", "LOW"]);

      // The v2 shadow backfill reaches context-only rows too (dry run: nothing written).
      const { runAppStoreV2ShadowBackfill } = await import("../src/handlers/appStoreV2Shadow");
      const page = await runAppStoreV2ShadowBackfill(env, { limit: 500, cursor: null, dryRun: true });
      const eligible = raw.prepare("SELECT COUNT(*) AS n FROM app_store_listings WHERE classified_by IN ('system', 'v2_shadow')").get() as { n: number };
      expect(page.scanned).toBe(eligible.n);
      expect(page.scanned).toBeGreaterThan(
        (raw.prepare("SELECT COUNT(*) AS n FROM app_store_listings WHERE classified_by = 'system'").get() as { n: number }).n);

      const { buildAppStoreBrandSummary } = await import("../src/lib/cube-builder");
      await buildAppStoreBrandSummary(env);
      expect(raw.prepare("SELECT total_active FROM app_store_brand_summary WHERE brand_id = 'tx'").get() ?? { total_active: 0 }).toEqual({ total_active: 0 });

      makeDue("tx");
      await ingest([{ brand_id: "tx", term: "Compound", status: "ok", apps: [rawApp({ trackId: 702, trackName: "Compound Wallet Pro", bundleId: "com.x.702" })] }]);
      const after = raw.prepare("SELECT id, classified_by, classification, classification_reason FROM app_store_listings WHERE brand_id = 'tx' AND app_id = '702'")
        .get() as { id: string; classified_by: string; classification: string; classification_reason: string | null };
      expect(after.id).toBe(before.id); // same row, taken over in place
      expect(after.classified_by).toBe("system");
      expect(after.classification_reason).not.toBe("Context-term search result: stored for the v2 shadow classifier only.");
      await buildAppStoreBrandSummary(env);
      expect(raw.prepare("SELECT total_active FROM app_store_brand_summary WHERE brand_id = 'tx'").get()).toEqual({ total_active: 1 });
    }, 60_000);

    it("the bare-name search must be in every post (a context-only post is refused)", async () => {
      raw.exec("UPDATE brand_monitor_schedule SET next_check = '2099-01-01 00:00:00'");
      watch("cb", "Compound", "compound.finance", { sector: "crypto" });
      disperse("cb", "Compound");
      const res = await ingest([{ brand_id: "cb", searches: [{ term: "Compound crypto", status: "ok", apps: [rawApp()] }] }]);
      expect(res.status).toBe(422);
      expect(await res.json()).toMatchObject({ rejected: [{ brand_id: "cb", reason: "the bare brand-name search is missing" }] });
      expect(raw.prepare("SELECT COUNT(*) AS n FROM app_store_listings WHERE brand_id = 'cb' AND app_id = '111'").get()).toEqual({ n: 0 });
      expect(scheduleRow("cb").next_check).toBe("2026-01-01 00:00:00");
      // The legacy single-term shape must be the bare name too.
      const legacy = await ingest([{ brand_id: "cb", term: "Compound crypto", status: "ok", apps: [] }]);
      expect(legacy.status).toBe(422);
      expect((await ingest([{ brand_id: "cb", term: "Compound", status: "ok", apps: [] }])).status).toBe(200);
    }, 60_000);

    it("a brand the anonymous public monitor added (added_by self_service) never groups", async () => {
      raw.exec("UPDATE brand_monitor_schedule SET next_check = '2099-01-01 00:00:00'");
      raw.prepare("INSERT OR IGNORE INTO users (id, email, name, role) VALUES ('self_service', 'self-service@example.invalid', 'Self service', 'client')").run();
      watch("s_real", "Zentrix", "zentrix.com", { tranco: 500 });
      watch("s_anon", "Zentrix", "zentrix-app.com", { tranco: 100, addedBy: "self_service" }); // better rank: would otherwise be primary
      const res = await call("GET", "/api/internal/app-store/due?limit=10", await token());
      const d = (await res.json() as { data: { brands: Array<{ brand_id: string }> } }).data;
      expect(d.brands.map((b) => b.brand_id).sort()).toEqual(["s_anon", "s_real"]);
    }, 60_000);

    it("a self_service row does not ungroup a brand staff also put on the watchlist (a staff row wins)", async () => {
      raw.exec("UPDATE brand_monitor_schedule SET next_check = '2099-01-01 00:00:00'");
      raw.prepare("INSERT OR IGNORE INTO users (id, email, name, role) VALUES ('self_service', 'self-service@example.invalid', 'Self service', 'client')").run();
      watch("m_real", "Quorvex", "quorvex.com", { tranco: 500 });
      watch("m_both", "Quorvex", "quorvex-app.com", { tranco: 100, addedBy: "self_service" });
      // Staff also watch m_both (another watchlist row: PK is brand_id + tenant_id).
      raw.prepare("INSERT INTO monitored_brands (brand_id, tenant_id, added_by) VALUES ('m_both', 'staff_tenant', 'u1')").run();
      const res = await call("GET", "/api/internal/app-store/due?limit=10", await token());
      const d = (await res.json() as { data: { brands: Array<{ brand_id: string }> } }).data;
      // Grouped: one entry, on the better-ranked primary.
      expect(d.brands.map((b) => b.brand_id)).toEqual(["m_both"]);
    }, 60_000);

    it("loadAppStoreScheduleMembers: ungroupable only when EVERY watchlist row is self_service", async () => {
      const { loadAppStoreScheduleMembers } = await import("../src/scanners/app-store-monitor");
      raw.exec("UPDATE brand_monitor_schedule SET next_check = '2099-01-01 00:00:00'");
      raw.prepare("INSERT OR IGNORE INTO users (id, email, name, role) VALUES ('self_service', 'self-service@example.invalid', 'Self service', 'client')").run();
      watch("g_anon", "Pellmora", "pellmora.com", { addedBy: "self_service" });
      watch("g_mixed", "Brivane", "brivane.com", { addedBy: "self_service" });
      raw.prepare("INSERT INTO monitored_brands (brand_id, tenant_id, added_by) VALUES ('g_mixed', 'staff_tenant', 'u1')").run();
      watch("g_staff", "Ostrelle", "ostrelle.com");
      const members = await loadAppStoreScheduleMembers(env, new Date().toISOString());
      const groupable = Object.fromEntries(members.filter((m) => m.id.startsWith("g_")).map((m) => [m.id, m.groupable]));
      expect(groupable).toEqual({ g_anon: false, g_mixed: true, g_staff: true });
    }, 60_000);
  });

  describe("admin agent trigger cannot ingest (H1)", () => {
    it("POST /api/agents/app_store_monitor/trigger with a forged ingest body runs the health check only", async () => {
      const { handleTriggerAgent } = await import("../src/handlers/agents");
      raw.prepare("INSERT INTO users (id, email, name, role) VALUES ('u_admin', 'a@x.local', 'a', 'admin')").run();
      const forgedBrand = { id: "b1", name: "Acme", domain: null, aliases: null, brand_keywords: null, official_apps: "[]" };
      const app = { app_id: "666", bundle_id: "x", app_name: "Acme Wallet", developer_name: "Evil", developer_id: "1",
        seller_url: null, app_url: "javascript:alert(1)", icon_url: null, price: 0, currency: null, rating: null,
        rating_count: 0, release_date: null, store_updated_at: null, version: null, categories: [], description: null, country: "US" };
      for (const input of [
        { mode: "ingest", run_id: "x", items: [{ brand: forgedBrand, search: { status: "ok", apps: [app] } }] },
        { mode: "ingest", run_id: "x", results: [{ brand_id: "b1", term: "Acme", search: { status: "ok", apps: [app] } }], _app_store_ingest_token: {} },
      ]) {
        const res = await handleTriggerAgent(
          new Request("https://averrow.com/api/agents/app_store_monitor/trigger", {
            method: "POST", body: JSON.stringify({ input }), headers: { "Content-Type": "application/json" },
          }), env, "app_store_monitor", "u_admin");
        expect(res.status).toBe(200);
        const body = await res.json() as { data: { result: { output: Record<string, unknown> } } };
        expect(body.data.result.output).toMatchObject({ mode: "health_check" });
      }
      expect(raw.prepare("SELECT COUNT(*) AS n FROM app_store_listings").get()).toEqual({ n: 0 });
      expect(scheduleRow("b1").next_check).toBe("2026-01-01 00:00:00");
    }, 60_000);
  });
});

describe("raw app URL checks (M1)", () => {
  const parse = (over: Record<string, unknown>) => {
    const r = parseAppStoreIngestBody({ run_id: "1", results: [{ brand_id: "b", term: "t", status: "ok", apps: [rawApp(over)] }] });
    if (!r.ok || r.value.results[0]!.search.status !== "ok") throw new Error("expected ok");
    return r.value.results[0]!.search.apps[0]!;
  };

  it("keeps Apple store-page / artwork URLs and https seller URLs", () => {
    const a = parse({
      trackViewUrl: "https://apps.apple.com/us/app/x/id1",
      artworkUrl512: "https://is1-ssl.mzstatic.com/image/thumb/a.jpg",
      sellerUrl: "https://acme.example/",
    });
    expect(a).toMatchObject({ app_url: "https://apps.apple.com/us/app/x/id1", icon_url: "https://is1-ssl.mzstatic.com/image/thumb/a.jpg", seller_url: "https://acme.example/" });
    expect(parse({ trackViewUrl: "https://itunes.apple.com/app/id1" }).app_url).toBe("https://itunes.apple.com/app/id1");
  });

  it("drops bad URLs to null but keeps the app", () => {
    const cases: Array<[string, string, keyof ReturnType<typeof parse>]> = [
      ["trackViewUrl", "javascript:alert(1)", "app_url"],
      ["trackViewUrl", "http://apps.apple.com/app/id1", "app_url"],
      ["trackViewUrl", "https://apps.apple.com.evil.example/app", "app_url"],
      ["trackViewUrl", "https://user:pw@apps.apple.com/app", "app_url"],
      ["trackViewUrl", "not a url", "app_url"],
      ["sellerUrl", "http://acme.example/", "seller_url"],
      ["sellerUrl", "data:text/html,x", "seller_url"],
    ];
    for (const [field, value, out] of cases) {
      const a = parse({ [field]: value });
      expect(a[out], `${field}=${value}`).toBeNull();
      expect(a.app_id).toBe("111");
    }
    // Artwork: a bad 512 falls back to a good 100.
    const art = parse({ artworkUrl512: "https://evil.example/x.jpg", artworkUrl100: "https://is2-ssl.mzstatic.com/b.jpg" });
    expect(art.icon_url).toBe("https://is2-ssl.mzstatic.com/b.jpg");
    expect(parse({ artworkUrl512: "https://mzstatic.com.evil.example/x.jpg" }).icon_url).toBeNull();
  });
});
