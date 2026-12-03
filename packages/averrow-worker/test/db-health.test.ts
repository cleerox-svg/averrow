/**
 * lib/db-health.ts — Databases page collector: status rules, growth fit,
 * label parsing, edge folding, fail-soft sections, composition.
 */

import { describe, it, expect, vi, afterEach } from "vitest";
import {
  buildDatabasesBase,
  classifyStatus,
  composePayload,
  daysToCap,
  fetchEdges,
  fitGrowth,
  noteFor,
  parseDbWindow,
  parseEndpointLabel,
  getDatabasesPayload,
  applyTelemetryRoute,
  TELEMETRY_NOT_IN_USE_NOTE,
  type DatabaseCard,
  type DatabasesPayload,
} from "../src/lib/db-health";
import { inventoryKey, sizeHistoryKey, type DbInventory } from "../src/lib/db-inventory";
import { D1_DB_CAP_BYTES } from "../src/lib/db-registry";
import type { Env } from "../src/types";

class MockKV {
  store = new Map<string, string>();
  async get(key: string): Promise<string | null> { return this.store.get(key) ?? null; }
  async put(key: string, value: string): Promise<void> { this.store.set(key, value); }
  async delete(key: string): Promise<void> { this.store.delete(key); }
}

const GB = 1024 ** 3;

describe("fitGrowth / daysToCap", () => {
  it("needs at least 3 points", () => {
    expect(fitGrowth([])).toBeNull();
    expect(fitGrowth([{ date: "2026-11-01", bytes: 1 }, { date: "2026-11-02", bytes: 2 }])).toBeNull();
  });

  it("fits a linear slope in bytes/day from the dates, not the array index", () => {
    const h = [
      { date: "2026-11-01", bytes: 1000 },
      { date: "2026-11-03", bytes: 1200 }, // gap: still 100/day
      { date: "2026-11-04", bytes: 1300 },
    ];
    expect(fitGrowth(h)).toBe(100);
  });

  it("uses only the newest 14 points", () => {
    const flat = Array.from({ length: 20 }, (_, i) => ({ date: `2026-10-${String(i + 1).padStart(2, "0")}`, bytes: i < 6 ? 0 : 5000 }));
    expect(fitGrowth(flat)).toBe(0);
  });

  it("days to cap: null when not growing or unknown", () => {
    expect(daysToCap(5 * GB, 0, 10 * GB)).toBeNull();
    expect(daysToCap(5 * GB, -10, 10 * GB)).toBeNull();
    expect(daysToCap(null, 100, 10 * GB)).toBeNull();
    expect(daysToCap(5 * GB, GB / 10, 10 * GB)).toBe(50);
  });
});

describe("classifyStatus", () => {
  const base = { store: "core" as const, size_bytes: GB, cap_bytes: 10 * GB, days_to_cap: null, overloads_24h: 0, writes_cycle: 100 };
  it("healthy", () => {
    expect(classifyStatus(base)).toEqual({ status: "healthy", reasons: [] });
  });
  it("overloaded at >= 5 overloads, regardless of anything else", () => {
    expect(classifyStatus({ ...base, overloads_24h: 5, size_bytes: null }).status).toBe("overloaded");
  });
  it("warning on size >= 50% cap, days_to_cap < 180, 1..4 overloads, or zero writes on a write-expecting store", () => {
    expect(classifyStatus({ ...base, size_bytes: 5 * GB }).status).toBe("warning");
    expect(classifyStatus({ ...base, days_to_cap: 179 }).status).toBe("warning");
    expect(classifyStatus({ ...base, days_to_cap: 180 }).status).toBe("healthy");
    expect(classifyStatus({ ...base, overloads_24h: 1 }).status).toBe("warning");
    expect(classifyStatus({ ...base, overloads_24h: 4 }).status).toBe("warning");
    expect(classifyStatus({ ...base, store: "dnsq", writes_cycle: 0 }).reasons).toEqual(["No writes this billing cycle"]);
    // audit is append-only and rarely written; geo only on a MaxMind release.
    expect(classifyStatus({ ...base, store: "audit", writes_cycle: 0 }).status).toBe("healthy");
    expect(classifyStatus({ ...base, store: "geo", writes_cycle: 0 }).status).toBe("healthy");
    // Unknown usage (null) is not "zero writes".
    expect(classifyStatus({ ...base, writes_cycle: null }).status).toBe("healthy");
  });
  it("unknown when size is null and nothing else warns", () => {
    expect(classifyStatus({ ...base, size_bytes: null, overloads_24h: null }).status).toBe("unknown");
  });
  it("no zero-write note for the rarely-written audit store; core still gets one", () => {
    expect(noteFor("audit", { writes_cycle: 0, size_bytes: 1, bound: true })).toBeNull();
    expect(noteFor("core", { writes_cycle: 0, size_bytes: 1, bound: true })).toBe("No writes this billing cycle — check its writers");
    expect(noteFor("geo", { writes_cycle: 0, size_bytes: 1, bound: false })).toBe("Not bound in this environment");
    expect(noteFor("core", { writes_cycle: 5, size_bytes: 1, bound: true })).toBeNull();
  });
});

describe("labels / window", () => {
  it("parses meter labels and folds :bg", () => {
    expect(parseEndpointLabel("agent:navigator")).toEqual({ kind: "agent", source: "navigator" });
    expect(parseEndpointLabel("agent:navigator:bg")).toEqual({ kind: "agent", source: "navigator" });
    expect(parseEndpointLabel("cron:7 * * * *:bg")).toEqual({ kind: "cron", source: "7 * * * *" });
    expect(parseEndpointLabel("feed:nrd_hagezi")).toEqual({ kind: "feed", source: "nrd_hagezi" });
    expect(parseEndpointLabel("workflow:nexus_run")).toEqual({ kind: "workflow", source: "nexus_run" });
    expect(parseEndpointLabel("observatory_nodes")).toEqual({ kind: "http", source: "observatory_nodes" });
    // Navigator's 31 per-target warm labels (2026-12-03) fold into ONE edge source.
    expect(parseEndpointLabel("agent:navigator:warm_B:threats_inflow_7d")).toEqual({ kind: "agent", source: "navigator:warm" });
    expect(parseEndpointLabel("agent:navigator:warm_D:brands_stats:bg")).toEqual({ kind: "agent", source: "navigator:warm" });
    expect(parseEndpointLabel("agent:navigator:warm_A2:observatory_nodes_30d")).toEqual({ kind: "agent", source: "navigator:warm" });
  });
  it("window defaults to 24h and rejects unknown values", () => {
    expect(parseDbWindow(null)).toBe("24h");
    expect(parseDbWindow("cycle")).toBe("cycle");
    expect(parseDbWindow("7d")).toBeNull();
  });
});

describe("fetchEdges", () => {
  afterEach(() => { vi.unstubAllGlobals(); });
  it("folds :bg into its source per store and drops unknown stores", async () => {
    let body = "";
    vi.stubGlobal("fetch", vi.fn(async (_u: string, init?: RequestInit) => {
      body = String(init?.body);
      return new Response(JSON.stringify({ data: [
        { endpoint: "agent:navigator", store: "core", rows_read: "100", rows_written: 1, queries: 3, overloads: 0 },
        { endpoint: "agent:navigator:bg", store: "core", rows_read: 50, rows_written: 0, queries: 1, overloads: 2 },
        { endpoint: "agent:navigator", store: "dnsq", rows_read: 7, rows_written: 7, queries: 1, overloads: 0 },
        { endpoint: "feed:x", store: "bogus", rows_read: 9, rows_written: 0, queries: 1, overloads: 0 },
      ] }), { status: 200 });
    }));
    const edges = await fetchEdges({ CF_API_TOKEN: "t", CF_ACCOUNT_ID: "a" } as unknown as Env, "1h", new Date("2026-11-22T10:30:00Z"));
    expect(body).toContain("toDateTime('2026-11-22 09:30:00')");
    expect(body).toContain("blob2 != ''");
    expect(edges).toEqual([
      { source: "navigator", kind: "agent", store: "core", rows_read: 150, rows_written: 1, queries: 4, overloads: 2 },
      { source: "navigator", kind: "agent", store: "dnsq", rows_read: 7, rows_written: 7, queries: 1, overloads: 0 },
    ]);
  });
});

describe("buildDatabasesBase — fail-soft", () => {
  afterEach(() => { vi.unstubAllGlobals(); });

  function pragmaDb(pageCount: number): D1Database {
    return {
      prepare: (sql: string) => ({
        bind() { return this; },
        first: async () => {
          if (sql === "PRAGMA page_size") return { page_size: 4096 };
          if (sql === "PRAGMA page_count") return { page_count: pageCount };
          if (sql.includes("sqlite_master")) return { n: 12 };
          return null;
        },
        all: async () => ({ results: [] }),
      }),
    } as unknown as D1Database;
  }

  it("without CF credentials: sizes from PRAGMA, usage / overloads sections error, history + inventory from KV", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => { throw new Error("no network expected"); }));
    const kv = new MockKV();
    kv.store.set(sizeHistoryKey("core"), JSON.stringify([
      { date: "2026-11-19", bytes: 1000 }, { date: "2026-11-20", bytes: 2000 }, { date: "2026-11-21", bytes: 3000 },
    ]));
    const inv: DbInventory = {
      store: "core", date: "2026-11-22", generated_at: "x", size_bytes: 1, size_source: "pragma", table_count: 2,
      tables: [
        { name: "threats", rows_estimate: 1_600_000, rows_exact: false, bytes: null, estimate_divergent: true },
        { name: "brands", rows_estimate: 114_000, rows_exact: false, bytes: null, estimate_divergent: false },
      ],
      dbstat: "skipped_large", read_errors: 0,
    };
    kv.store.set(inventoryKey("core"), JSON.stringify(inv));
    const env = { DB: pragmaDb(1000), AUDIT_DB: pragmaDb(10), CACHE: kv, ENVIRONMENT: "production" } as unknown as Env;
    const base = await buildDatabasesBase(env, new Date("2026-11-22T10:30:00Z"));

    expect(base.usage_6h_error).toMatch(/setup_required/);
    expect(base.usage_cycle_error).toMatch(/setup_required/);
    expect(base.hourly_error).toMatch(/setup_required/);
    expect(base.overloads_error).toMatch(/setup_required/);
    expect(base.sizes_error).toBeUndefined();

    const core = base.databases.find((d) => d.store === "core")!;
    expect(core.name).toBe("trust-radar-v2");
    expect(core.label).toBe("CORE");
    expect(core.size_bytes).toBe(4096 * 1000);
    expect(core.size_source).toBe("pragma");
    expect(core.cap_bytes).toBe(D1_DB_CAP_BYTES);
    expect(core.growth_bytes_per_day).toBe(1000);
    expect(core.size_history).toHaveLength(3);
    expect(core.reads_24h).toBeNull();
    expect(core.writes_cycle).toBeNull();
    expect(core.overloads_24h).toBeNull();
    expect(core.hourly).toEqual([]);
    expect(core.top_tables).toEqual([
      { name: "threats", rows_estimate: 1_600_000, bytes: null, estimate_divergent: true },
      { name: "brands", rows_estimate: 114_000, bytes: null },
    ]);
    expect(core.status).toBe("healthy");

    const geo = base.databases.find((d) => d.store === "geo")!;
    expect(geo.size_bytes).toBeNull();
    expect(geo.status).toBe("unknown");
    expect(geo.note).toBe("Not bound in this environment");

    expect(base.summary.live).toBe(2); // only DB + AUDIT_DB are bound
    expect(base.summary.overloads_scope).toBe("metered_jobs");
    expect(base.summary.thresholds).toEqual({ warn_size_fraction: 0.5, critical_size_fraction: 0.8, warn_days_to_cap: 180, overloaded_min: 5 });
    expect(base.summary.proposed).toBe(0);
    expect(base.summary.total_bytes).toBe(4096 * 1010);
    expect(base.summary.overloads_24h).toBeNull();
    expect(base.summary.cycle_rows_read).toBeNull();
    // The cycle window doesn't depend on the CF GraphQL call, so it is there without credentials.
    expect(base.summary.cycle).toEqual({ start: "2026-11-18T00:00:00.000Z", end: expect.stringMatching(/^2026-12-17T23:59:59/), days_total: 30 });
    expect(base.proposed).toEqual([]); // telemetry + archive are live stores now
    const telemetry = base.databases.find((d) => d.store === "telemetry")!;
    expect(telemetry.label).toBe("TELEMETRY");
    expect(telemetry.note).toBe("Not bound in this environment");
    expect(base.databases.find((d) => d.store === "archive")!.label).toBe("ARCHIVE");
  });

  it("with CF data: per-database usage maps to stores, overloads drive status", async () => {
    const now = new Date("2026-11-22T10:30:00Z");
    const coreId = "a3776a5f-c07c-4e20-9f3b-8d7f8c7f90c6";
    const auditId = "55d58eff-47f3-4533-afa4-e52d494376e0";
    const stagingCoreId = "7709322c-7020-41f9-ad96-aa797cf585de";
    vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
      const body = String(init?.body ?? "");
      if (String(url).includes("/d1/database")) {
        return new Response(JSON.stringify({ success: true, result: [
          { uuid: coreId, file_size: 6 * GB, num_tables: 300 },
          { uuid: auditId, file_size: GB / 10, num_tables: 3 },
        ] }), { status: 200 });
      }
      if (String(url).includes("analytics_engine")) {
        return new Response(JSON.stringify({ data: [
          { hour: "2026-11-22 09:00:00", store: "core", overloads: 3 },
          { hour: "2026-11-22 10:00:00", store: "core", overloads: 3 },
        ] }), { status: 200 });
      }
      // GraphQL: hourly query groups by datetimeHour; the others by databaseId.
      const hourly = body.includes("datetimeHour databaseId");
      // The staging core database shares the account: its usage must NOT
      // land on the prod core card (M1), but stays in the account-wide cycle.
      const rowsFor = (id: string) => (id === coreId ? [1000, 10] : id === stagingCoreId ? [5000, 50] : [0, 0]);
      const groups = [coreId, auditId, stagingCoreId].map((id) => ({
        sum: { rowsRead: rowsFor(id)[0], rowsWritten: rowsFor(id)[1], readQueries: 1, writeQueries: 1 },
        dimensions: hourly ? { datetimeHour: "2026-11-22T10:00:00Z", databaseId: id } : { databaseId: id },
      }));
      return new Response(JSON.stringify({ data: { viewer: { accounts: [{ d1AnalyticsAdaptiveGroups: groups }] } } }), { status: 200 });
    }));
    const env = {
      DB: pragmaDb(1), AUDIT_DB: pragmaDb(1), CACHE: new MockKV(), ENVIRONMENT: "production",
      CF_API_TOKEN: "t", CF_ACCOUNT_ID: "a",
    } as unknown as Env;
    const base = await buildDatabasesBase(env, now);
    const core = base.databases.find((d) => d.store === "core")!;
    const audit = base.databases.find((d) => d.store === "audit")!;
    expect(core.size_source).toBe("cf_api");
    expect(core.reads_24h).toBe(1000);
    expect(core.writes_cycle).toBe(10);
    expect(core.overloads_24h).toBe(6);
    expect(core.status).toBe("overloaded");
    expect(core.hourly).toHaveLength(24);
    expect(core.hourly[23]).toEqual({ hour: "2026-11-22T10:00:00Z", rows_read: 1000, rows_written: 10, overloads: 3 });
    expect(audit.writes_cycle).toBe(0);
    expect(audit.overloads_24h).toBe(0);
    // audit is append-only and rarely written: a quiet cycle is not a warning.
    expect(audit.status).not.toBe("overloaded");
    expect(audit.status_reasons).not.toContain("No writes this billing cycle");
    expect(audit.note).toBeNull();
    expect(base.summary.overloads_24h).toBe(6);
    expect(base.summary.largest_share_pct).toBeCloseTo(98.4, 1);
    expect(base.summary.cycle_rows_read).toBe(6000); // account-wide, staging included
    expect(core.reads_cycle).toBe(1000);
  });
});

describe("composePayload / getDatabasesPayload", () => {
  afterEach(() => { vi.unstubAllGlobals(); });

  it("fills top_jobs per store (top 8) and reports an edges failure in-band", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => { throw new Error("offline"); }));
    const env = { DB: { prepare: () => ({ bind() { return this; }, first: async () => null, all: async () => ({ results: [] }) }) }, CACHE: new MockKV() } as unknown as Env;
    const p = await getDatabasesPayload(env, "1h");
    expect(p.window).toBe("1h");
    expect(p.edges).toEqual([]);
    expect(p.edges_error).toMatch(/setup_required/);
    expect(p.databases).toHaveLength(6);
    // Telemetry card carries the live route; unbound here, so route core and the unbound note.
    const tel = p.databases.find((d) => d.store === "telemetry")!;
    expect(tel.route).toBe("core");
    expect(tel.note).toBe("Not bound in this environment");

    const edges = Array.from({ length: 10 }, (_, i) => ({
      source: `s${i}`, kind: "agent" as const, store: "core" as const, rows_read: i, rows_written: 0, queries: 1, overloads: 0,
    }));
    const composed = composePayload(p, "24h", edges);
    const core = composed.databases.find((d) => d.store === "core")!;
    expect(core.top_jobs.map((j) => j.source)).toEqual(["s9", "s8", "s7", "s6", "s5", "s4", "s3", "s2"]);
    expect(composed.databases.find((d) => d.store === "audit")!.top_jobs).toEqual([]);
    expect(composed.edges).toHaveLength(10);
  });
});

describe("applyTelemetryRoute", () => {
  const card = (store: "telemetry" | "core", note: string | null) => ({ store, note }) as unknown as DatabaseCard;
  const payload = (note: string | null) =>
    ({ databases: [card("core", null), card("telemetry", note)] }) as unknown as DatabasesPayload;

  it("bound + routed to core: says it is not in use yet", () => {
    const out = applyTelemetryRoute(payload(null), { route: "core", requested: null, bound: true });
    const tel = out.databases.find((d) => d.store === "telemetry")!;
    expect(tel.route).toBe("core");
    expect(tel.note).toBe(TELEMETRY_NOT_IN_USE_NOTE);
    expect(out.databases.find((d) => d.store === "core")!.route).toBeUndefined();
  });

  it("routed to telemetry: keeps the computed note", () => {
    const out = applyTelemetryRoute(payload(null), { route: "telemetry", requested: "telemetry", bound: true });
    expect(out.databases.find((d) => d.store === "telemetry")).toMatchObject({ route: "telemetry", note: null });
  });

  it("unbound: keeps the unbound note", () => {
    const out = applyTelemetryRoute(payload("Not bound in this environment"), { route: "core", requested: "telemetry", bound: false });
    expect(out.databases.find((d) => d.store === "telemetry")!.note).toBe("Not bound in this environment");
  });
});

describe("section errors are classified, never upstream text (AppSec)", () => {
  afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

  it("GraphQL HTTP bodies and errors[].message never reach the payload", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
      if (String(url).includes("/d1/database")) return new Response("{}", { status: 403 });
      if (String(url).includes("analytics_engine")) return new Response("secret-ae-body", { status: 500 });
      const body = String(init?.body ?? "");
      if (body.includes("datetimeHour databaseId")) {
        return new Response(JSON.stringify({ errors: [{ message: "internal: account acct-123 token scope leak" }] }), { status: 200 });
      }
      return new Response("upstream body with SECRET-ish detail", { status: 502 });
    }));
    const env = { DB: { prepare: () => ({ bind() { return this; }, first: async () => null, all: async () => ({ results: [] }) }) },
      CACHE: new MockKV(), ENVIRONMENT: "production", CF_API_TOKEN: "t", CF_ACCOUNT_ID: "a" } as unknown as Env;
    const base = await buildDatabasesBase(env, new Date("2026-11-22T10:30:00Z"));
    expect(base.usage_6h_error).toBe("cf_graphql_http_502");
    expect(base.usage_cycle_error).toBe("cf_graphql_http_502");
    expect(base.hourly_error).toBe("cf_graphql_error");
    expect(base.overloads_error).toBe("ae_sql_http_500");
    const text = JSON.stringify(base);
    expect(text).not.toContain("SECRET");
    expect(text).not.toContain("acct-123");
    expect(warn).toHaveBeenCalled();
  });

  it("the handler's 500 path returns a generic message", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.resetModules();
    vi.doMock("../src/lib/db-health", async (orig) => ({
      ...(await orig<typeof import("../src/lib/db-health")>()),
      getDatabasesPayload: async () => { throw new Error("KV internal detail xyz"); },
    }));
    const { handleDatabases } = await import("../src/handlers/databases");
    const res = await handleDatabases(new Request("https://averrow.com/api/databases"), {} as Env);
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ success: false, error: "databases payload unavailable" });
    vi.doUnmock("../src/lib/db-health");
    vi.resetModules();
  });
});
