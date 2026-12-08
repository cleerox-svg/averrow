// D1 read spend, 2026-12-08 — Navigator Phase B's two biggest readers.
//
// Analytics Engine (per-target warm labels, 7 days):
//   agent:navigator:warm_B:admin_dashboard     ~23M rows/day, 7.75M / 8.2M in
//                                              the 02:00 UTC hour on 12-07/12-08
//   agent:navigator:warm_B:dashboard_overview  ~15M rows/day
//
// Pins:
//   1. The admin-dashboard composite computes threat_health from
//      systemHealthThreatSlice — never audit_log / d1_migrations (it used to
//      call handleSystemHealth, whose 120s outer key never survives the
//      15-min warm), and it accepts the shared last-24h counter up to
//      DASHBOARD_LAST_24H_TTL_S old, while /api/admin/system-health keeps 5 min.
//   2. count.geo_ip_ranges.total lives 8 days and the GeoIP refresh workflow
//      seeds it with the same key + TTL (the daily 24h lapse was the
//      ~3.8–5M-row COUNT(*) in the 02:00 spike).
//   3. count.threats.active: one shared 11h TTL constant for every caller,
//      not a multiple of the 6h count.threats.total TTL.
//   4. Dashboard overview (global): the providers DISTINCT and the campaigns
//      scan are cached, so a warm after the 300s outer key lapsed reads
//      neither; the response is unchanged; a scoped caller stays raw.

import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { hasSqlite, openMigratedDb, d1FromSqlite, fakeKv, type StatementLogEntry } from "./sqlite-d1-harness";
import { THREATS_ACTIVE_TTL_S, THREATS_TOTAL_TTL_S } from "../src/lib/cached-count";
import { GEOIP_RANGES_COUNT_KEY, GEOIP_RANGES_COUNT_TTL_S } from "../src/lib/geoip-mmdb";
import {
  DASHBOARD_LAST_24H_TTL_S,
  SYSTEM_HEALTH_LAST_24H_TTL_S,
  THREATS_LAST_24H_KEY,
  THREATS_LAST_24H_SQL,
} from "../src/handlers/admin/health";
import { handleSystemHealth } from "../src/handlers/admin";
import { handleAdminDashboard } from "../src/handlers/admin/dashboard";
import {
  handleDashboardOverview,
  DASHBOARD_CAMPAIGN_COUNTS_KEY,
  DASHBOARD_DISTINCT_PROVIDERS_KEY,
  DASHBOARD_DISTINCT_PROVIDERS_TTL_S,
} from "../src/handlers/dashboard";
import type { Env } from "../src/types";
import type { AuthContext, OrgScope } from "../src/middleware/auth";

const SRC = join(__dirname, "../src");
const read = (rel: string) => readFileSync(join(SRC, rel), "utf8");

function makeEnv() {
  const raw = openMigratedDb();
  const log: StatementLogEntry[] = [];
  const db = d1FromSqlite(raw, { log, swallow: () => true });
  const dbWithSession = Object.assign(db, {
    withSession: () => Object.assign(Object.create(db), { getBookmark: () => null }),
  });
  const auditLog: string[] = [];
  const auditDb = {
    prepare(sql: string) {
      auditLog.push(sql);
      throw new Error("AUDIT_DB must not be read");
    },
  };
  const env = { DB: dbWithSession, CACHE: fakeKv(), AUDIT_DB: auditDb } as unknown as Env;
  const now = new Date().toISOString().slice(0, 19).replace("T", " ");
  const ins = raw.prepare(
    `INSERT INTO threats (id, created_at, first_seen, status, severity, threat_type, source_feed, malicious_domain, ioc_value, hosting_provider_id)
     VALUES (?, ?, ?, 'active', 'high', 'phishing', 'phishtank', ?, ?, ?)`,
  );
  for (let i = 0; i < 12; i++) ins.run(`t${i}`, now, now, `h${i}.example`, `h${i}.example`, i % 3 === 0 ? null : `hp${i % 4}`);
  return { env, raw, log, auditLog };
}

const superAdmin = {
  userId: "usr_test", email: "t@averrow.com", role: "super_admin", orgId: null, orgRole: null,
  embeddedScope: undefined, enrollOnly: false,
} as unknown as AuthContext;
const req = (path: string) => new Request(`https://averrow.test${path}`);
const last24hReads = (log: StatementLogEntry[]) =>
  log.filter((e) => e.sql.includes("FROM threats") && e.sql.includes("-1 day") && e.sql.includes("COUNT(*)"));

describe.skipIf(!hasSqlite())("admin dashboard composite — threat_health without handleSystemHealth", () => {
  it("never reads audit_log / d1_migrations, and still populates threat_health", async () => {
    const { env, log, auditLog } = makeEnv();
    const res = await handleAdminDashboard(req("/api/admin/dashboard"), env, superAdmin);
    const body = await res.json() as { data: { threat_health: { threats: { total: number; today: number; week: number } } | null } };
    expect(body.data.threat_health).not.toBeNull();
    expect(body.data.threat_health!.threats).toEqual({ total: 12, today: 12, week: 12 });
    expect(auditLog).toHaveLength(0);
    expect(log.some((e) => /d1_migrations/.test(e.sql))).toBe(false);
    // The 7-day count is the split range read, not one 7-day statement.
    expect(log.some((e) => /-7 days/.test(e.sql) && /FROM threats/.test(e.sql))).toBe(false);
  });

  it("accepts a last-24h count up to 30 min old; system health still recomputes past 5 min", async () => {
    expect(SYSTEM_HEALTH_LAST_24H_TTL_S).toBe(300);
    expect(DASHBOARD_LAST_24H_TTL_S).toBe(1800);
    const { env, log } = makeEnv();
    // Written 20 min ago (as by the overview / the previous warm).
    await env.CACHE.put(`cc:${THREATS_LAST_24H_KEY}`, JSON.stringify({ v: 7, t: Date.now() - 20 * 60_000 }));
    const body = await (await handleAdminDashboard(req("/api/admin/dashboard"), env, superAdmin)).json() as
      { data: { threat_health: { threats: { today: number } } } };
    expect(body.data.threat_health.threats.today).toBe(7);
    expect(last24hReads(log)).toHaveLength(0);

    // /api/admin/system-health (5-min freshness) recomputes the same entry.
    const sh = makeEnv();
    await sh.env.CACHE.put(`cc:${THREATS_LAST_24H_KEY}`, JSON.stringify({ v: 7, t: Date.now() - 20 * 60_000 }));
    (sh.env as unknown as { AUDIT_DB: unknown }).AUDIT_DB = { prepare: () => ({ first: async () => ({ count: 1 }) }) };
    const shBody = await (await handleSystemHealth(req("/api/admin/system-health"), sh.env)).json() as
      { data: { threats: { today: number } } };
    expect(shBody.data.threats.today).toBe(12);
    expect(last24hReads(sh.log)).toHaveLength(1);
  });

  it("system health and the dashboard overview share one last-24h counter (same SQL, same key)", () => {
    expect(THREATS_LAST_24H_KEY).toBe("count.threats.last_24h");
    const dash = read("handlers/dashboard.ts");
    // The overview imports the key, SQL and TTL from admin/health.ts, so
    // the two callers cannot drift apart.
    expect(dash).toContain("cachedCount(env, THREATS_LAST_24H_KEY, DASHBOARD_LAST_24H_TTL_S,");
    expect(dash).toContain("session.prepare(THREATS_LAST_24H_SQL)");
    expect(dash).not.toContain("'count.threats.last_24h'");
    expect(read("handlers/admin/health.ts")).not.toContain('"count.threats.today"');
  });
});

describe("long-TTL counters behind the 02:00 UTC warm_B:admin_dashboard spike", () => {
  it("count.geo_ip_ranges.total lives 8 days and the refresh workflow seeds it with the same key + TTL", () => {
    expect(GEOIP_RANGES_COUNT_KEY).toBe("count.geo_ip_ranges.total");
    expect(GEOIP_RANGES_COUNT_TTL_S).toBe(8 * 86_400);
    expect(read("lib/geoip-mmdb.ts")).toContain("cachedCount(env, GEOIP_RANGES_COUNT_KEY, GEOIP_RANGES_COUNT_TTL_S,");
    const wf = read("workflows/geoipRefresh.ts");
    expect(wf).toContain("seedCount(this.env, GEOIP_RANGES_COUNT_KEY, liveRowCount, GEOIP_RANGES_COUNT_TTL_S)");
    expect(wf).not.toMatch(/'count\.geo_ip_ranges\.total'/);
  });

  it("count.threats.active: one 11h constant for every caller, not a multiple of the 6h total TTL", () => {
    expect(THREATS_ACTIVE_TTL_S).toBe(39_600);
    expect(THREATS_ACTIVE_TTL_S % THREATS_TOTAL_TTL_S).not.toBe(0);
    expect(read("handlers/dashboard.ts")).toContain("cachedCount(env, 'count.threats.active', THREATS_ACTIVE_TTL_S,");
    expect(read("handlers/admin/stats.ts")).toContain("adminCachedCount('count.threats.active', THREATS_ACTIVE_TTL_S,");
    expect(read("agents/cartographer.ts")).toContain("peekCount(env, 'count.threats.active', THREATS_ACTIVE_TTL_S)");
    for (const f of ["handlers/dashboard.ts", "handlers/admin/stats.ts", "agents/cartographer.ts"]) {
      expect(read(f)).not.toMatch(/'count\.threats\.active', (21600|DIAG_COUNT_TTL)/);
    }
  });
});

describe.skipIf(!hasSqlite())("dashboard overview — cached providers + campaign tiles", () => {
  const distinctReads = (log: StatementLogEntry[]) => log.filter((e) => /COUNT\(DISTINCT hosting_provider_id\)/.test(e.sql));
  const campaignReads = (log: StatementLogEntry[]) => log.filter((e) => /FROM campaigns/.test(e.sql));

  it("a warm after the 300s outer key lapsed reads neither; the response is unchanged", async () => {
    const { env, raw, log } = makeEnv();
    const legacyProviders = (raw.prepare(
      "SELECT COUNT(DISTINCT hosting_provider_id) AS tracked FROM threats WHERE hosting_provider_id IS NOT NULL",
    ).get() as { tracked: number }).tracked;
    expect(legacyProviders).toBe(4);

    const first = await (await handleDashboardOverview(req("/api/dashboard/overview"), env, null)).json() as { data: Record<string, unknown> };
    expect(first.data.providers_tracked).toBe(legacyProviders);
    expect(distinctReads(log)).toHaveLength(1);
    expect(campaignReads(log)).toHaveLength(1);

    await env.CACHE.delete("dashboard_overview:global"); // the outer 300s key lapses
    const before = log.length;
    const second = await (await handleDashboardOverview(req("/api/dashboard/overview"), env, null)).json() as { data: Record<string, unknown> };
    expect(second).toEqual(first);
    expect(distinctReads(log.slice(before))).toHaveLength(0);
    expect(campaignReads(log.slice(before))).toHaveLength(0);
  });

  it("an entry older than the TTL recomputes; the keys are the documented ones", async () => {
    const { env, log } = makeEnv();
    await env.CACHE.put(`cc:${DASHBOARD_DISTINCT_PROVIDERS_KEY}`,
      JSON.stringify({ v: 99, t: Date.now() - (DASHBOARD_DISTINCT_PROVIDERS_TTL_S + 5) * 1000 }));
    const body = await (await handleDashboardOverview(req("/api/dashboard/overview"), env, null)).json() as { data: { providers_tracked: number } };
    expect(body.data.providers_tracked).toBe(4);
    expect(distinctReads(log)).toHaveLength(1);
    expect(DASHBOARD_CAMPAIGN_COUNTS_KEY).toBe("dashboard.campaign_counts");
  });

  it("a scoped caller keeps the raw, brand-bounded DISTINCT (never the global counter)", async () => {
    const { env, raw, log } = makeEnv();
    raw.prepare("UPDATE threats SET target_brand_id = 'b1' WHERE id IN ('t1', 't2')").run();
    await env.CACHE.put(`cc:${DASHBOARD_DISTINCT_PROVIDERS_KEY}`, JSON.stringify({ v: 99, t: Date.now() }));
    const scope = { org_id: "o1", brand_ids: ["b1"] } as unknown as OrgScope;
    const body = await (await handleDashboardOverview(req("/api/dashboard/overview"), env, scope)).json() as { data: { providers_tracked: number } };
    expect(body.data.providers_tracked).toBe(2);
    expect(distinctReads(log)).toHaveLength(1);
  });
});
