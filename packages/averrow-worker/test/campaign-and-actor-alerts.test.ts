/**
 * Campaign alerts are Enterprise-only with a super_admin per-org override
 * (lib/campaign-alert-entitlement.ts, migration 0348), written ORG-PRIVATE by
 * the Strategist fan-out (lib/alert-fanout.ts); and customer threat-actor
 * alerts from new threat_attributions rows (lib/threat-actor-alerts.ts).
 *
 * Real SQLite with every migration applied; `emitOrgEvent` is mocked so
 * org-event fan-out is counted, not delivered.
 */
import { describe, it, expect, beforeEach, vi } from "vitest";
import { hasSqlite, openMigratedDb, d1FromSqlite, fakeKv, type SqliteDb } from "./sqlite-d1-harness";
import { insertThreats, many } from "./nexus-fixtures";
import type { Env } from "../src/types";

const emitOrgEvent = vi.fn(async (..._args: unknown[]) => {});
vi.mock("../src/lib/org-events", () => ({
  emitOrgEvent: (...args: unknown[]) => emitOrgEvent(...args),
}));

const {
  orgHasCampaignAlerts,
  campaignAlertsReason,
  campaignAlertsEntitledSql,
  campaignAlertVisibleForOrgSql,
} = await import("../src/lib/campaign-alert-entitlement");
const { createBrandAlertsForCampaign } = await import("../src/lib/alert-fanout");
const { countTenantOpenAlerts } = await import("../src/lib/tenant-open-alerts");
const { toPublicOrg, orgReadSelectSql } = await import("../src/lib/org-public");
const {
  runThreatActorAlertSweep,
  buildThreatActorAlertContent,
  actorAlertSeverity,
  sanitizeActorName,
  customerActorName,
  mergeAttributionPages,
  groupActorAlertCandidates,
  completedRowPrefix,
  parseActorAlertCursor,
  sqliteUtc,
  ACTOR_ALERT_CURSOR_KEY,
  ACTOR_ALERT_DEDUPE_HOURS,
  ACTOR_ALERT_COUNT_CAP,
  ATTRIBUTION_PAGE_SQL,
  ACTOR_BRAND_THREATS_SQL,
  ACTOR_BRAND_THREATS_BY_ACTOR_SQL,
  ACTOR_LINKS_PROBE_SQL,
  pickActorCountSide,
  GENERIC_ACTOR_LABEL,
  actorAlertSweepOutput,
} = await import("../src/lib/threat-actor-alerts");
const { handleUpdateOrg } = await import("../src/handlers/organizations");
const { tenantDashboardCacheKey } = await import("../src/handlers/tenantData");
const { cachedValueKvKey } = await import("../src/lib/cached-value");
const { tenantOpenAlertsCountKey } = await import("../src/lib/tenant-open-alerts");
const { resolveItemSummaries, ITEM_SUMMARY_CHUNK } = await import("../src/handlers/tenantInvestigations");

// ─── Entitlement (pure) ───────────────────────────────────────────────────

describe("campaign-alert entitlement", () => {
  it.each([
    [{ plan_id: "enterprise", plan: "starter", campaign_alerts_override: null }, "plan"],
    [{ plan_id: null, plan: "enterprise", campaign_alerts_override: null }, "plan"],
    [{ plan_id: "", plan: "enterprise", campaign_alerts_override: null }, "plan"],
    [{ plan_id: "business", plan: "enterprise", campaign_alerts_override: null }, "none"],
    [{ plan_id: "business", plan: "business", campaign_alerts_override: 1 }, "override"],
    [{ plan_id: "enterprise", plan: "enterprise", campaign_alerts_override: 1 }, "plan"],
    [{ plan_id: "professional", plan: "professional", campaign_alerts_override: null }, "none"],
    [{ plan_id: null, plan: "starter", campaign_alerts_override: 0 }, "none"],
    // billing follows syncOrgModulesToPlan: trialing / active, or hand-provisioned unbilled
    [{ plan_id: "enterprise", plan: "enterprise", campaign_alerts_override: null, billing_status: "cancelled" }, "none"],
    [{ plan_id: "business", plan: "business", campaign_alerts_override: 1, billing_status: "cancelled" }, "none"],
    [{ plan_id: "enterprise", plan: "enterprise", campaign_alerts_override: null, billing_status: "past_due" }, "none"],
    [{ plan_id: "business", plan: "business", campaign_alerts_override: 1, billing_status: "past_due" }, "none"],
    [{ plan_id: "enterprise", plan: "enterprise", campaign_alerts_override: null, billing_status: "trialing" }, "plan"],
    [{ plan_id: "enterprise", plan: "enterprise", campaign_alerts_override: null, billing_status: "active", stripe_subscription_id: "sub_1" }, "plan"],
    // prod today: every org is 'unbilled' with no subscription → hand-provisioned → entitled
    [{ plan_id: "enterprise", plan: "enterprise", campaign_alerts_override: null, billing_status: "unbilled", stripe_subscription_id: null }, "plan"],
    [{ plan_id: "business", plan: "business", campaign_alerts_override: 1, billing_status: "unbilled", stripe_subscription_id: "" }, "override"],
    // Stripe 'incomplete' → 'unbilled' WITH a subscription id: not entitled, override included
    [{ plan_id: "enterprise", plan: "enterprise", campaign_alerts_override: null, billing_status: "unbilled", stripe_subscription_id: "sub_1" }, "none"],
    [{ plan_id: "business", plan: "business", campaign_alerts_override: 1, billing_status: "unbilled", stripe_subscription_id: "sub_1" }, "none"],
    // the org-public flag wins over the (absent) secret column
    [{ plan_id: "enterprise", plan: "enterprise", campaign_alerts_override: null, billing_status: "unbilled", hand_provisioned: 0 }, "none"],
    [{ plan_id: "enterprise", plan: "enterprise", campaign_alerts_override: null, billing_status: "unbilled", hand_provisioned: 1 }, "plan"],
  ] as const)("%j → %s", (org, reason) => {
    expect(campaignAlertsReason(org)).toBe(reason);
    expect(orgHasCampaignAlerts(org)).toBe(reason !== "none");
  });

  it("toPublicOrg derives campaign_alerts_enabled / _reason and keeps the override", () => {
    const out = toPublicOrg({ id: 1, plan: "business", plan_id: "business", campaign_alerts_override: 1, webhook_url: null });
    expect(out).toMatchObject({ campaign_alerts_override: 1, campaign_alerts_enabled: true, campaign_alerts_reason: "override", campaign_alerts_billing_ok: true });
    const pastDue = toPublicOrg({ id: 3, plan: "enterprise", plan_id: "enterprise", billing_status: "past_due", campaign_alerts_override: null });
    expect(pastDue).toMatchObject({ billing_status: "past_due", campaign_alerts_enabled: false, campaign_alerts_reason: "none", campaign_alerts_billing_ok: false });
    const none = toPublicOrg({ id: 2, plan: "business", plan_id: "business", campaign_alerts_override: null });
    expect(none).toMatchObject({ campaign_alerts_override: null, campaign_alerts_enabled: false, campaign_alerts_reason: "none" });
  });
});

// ─── SQLite fixtures ──────────────────────────────────────────────────────

function addOrg(
  raw: SqliteDb,
  id: number,
  opts: { plan?: string; planId?: string | null; override?: number | null; status?: string; member?: string | null; actorModule?: boolean; brands?: string[] } = {},
): void {
  raw.prepare("INSERT INTO organizations (id, name, slug, status, plan, plan_id, campaign_alerts_override) VALUES (?, ?, ?, ?, ?, ?, ?)")
    .run(id, `Org ${id}`, `org-${id}`, opts.status ?? "active", opts.plan ?? "enterprise",
      opts.planId === undefined ? (opts.plan ?? "enterprise") : opts.planId, opts.override ?? null);
  for (const b of opts.brands ?? ["b_acme"]) {
    raw.prepare("INSERT INTO org_brands (org_id, brand_id) VALUES (?, ?)").run(id, b);
  }
  if (opts.actorModule !== false) {
    raw.prepare("INSERT INTO org_modules (org_id, module_key, status) VALUES (?, 'threat_actor', 'active')").run(id);
  }
  if (opts.member !== null) {
    raw.prepare("INSERT INTO org_members (org_id, user_id, role, status) VALUES (?, ?, 'owner', 'active')")
      .run(id, opts.member ?? `user_${id}`);
  }
}

function seedBrands(raw: SqliteDb): void {
  raw.prepare("INSERT INTO brands (id, name, canonical_domain, tier) VALUES ('b_acme', 'Acme Corp', 'acme.example', 'customer')").run();
  raw.prepare("INSERT INTO brands (id, name, canonical_domain, tier) VALUES ('b_other', 'Globex', 'globex.example', 'monitored')").run();
}

describe.skipIf(!hasSqlite())("entitlement SQL twin agrees with the pure predicate", () => {
  it("every combination", () => {
    const raw = openMigratedDb();
    let id = 1000;
    const cases: Array<{ plan: string; planId: string | null; override: number | null; billing: string; sub: string | null }> = [];
    for (const plan of ["enterprise", "business", "starter"]) {
      for (const planId of [null, "", "enterprise", "business"]) {
        for (const override of [null, 0, 1]) {
          for (const billing of ["unbilled", "trialing", "active", "past_due", "cancelled"]) {
            for (const sub of [null, "", " ", "sub_1"]) cases.push({ plan, planId, override, billing, sub });
          }
        }
      }
    }
    for (const c of cases) {
      raw.prepare("INSERT INTO organizations (id, name, slug, plan, plan_id, campaign_alerts_override, billing_status, stripe_subscription_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
        .run(id, `o${id}`, `o${id}`, c.plan, c.planId, c.override, c.billing, c.sub);
      const sqlRow = raw.prepare(`SELECT CASE WHEN ${campaignAlertsEntitledSql("o")} THEN 1 ELSE 0 END AS e FROM organizations o WHERE o.id = ?`)
        .get(id) as { e: number };
      const expected = orgHasCampaignAlerts({
        plan: c.plan, plan_id: c.planId, campaign_alerts_override: c.override, billing_status: c.billing, stripe_subscription_id: c.sub,
      });
      expect(sqlRow.e === 1, JSON.stringify(c)).toBe(expected);
      // org-public path (hand_provisioned selected in SQL) agrees too.
      const pub = raw.prepare(`SELECT ${orgReadSelectSql("o")} FROM organizations o WHERE o.id = ?`).get(id) as Record<string, unknown>;
      expect(toPublicOrg(pub).campaign_alerts_enabled, JSON.stringify(c)).toBe(expected);
      expect(pub).not.toHaveProperty("stripe_subscription_id");
      id++;
    }
  });
});

// ─── Campaign fan-out ─────────────────────────────────────────────────────

describe.skipIf(!hasSqlite())("createBrandAlertsForCampaign (real SQLite)", () => {
  let raw: SqliteDb;
  let env: Env;
  const campaignAlerts = () =>
    raw.prepare("SELECT * FROM alerts WHERE alert_type = 'campaign_impacts_brand' ORDER BY org_id, brand_id").all() as Array<Record<string, unknown>>;
  const input = { campaign_id: "camp_1", campaign_name: "Op Test", threat_count: 25, reasons: ["volume" as never] };

  beforeEach(() => {
    raw = openMigratedDb();
    env = { DB: d1FromSqlite(raw), CACHE: fakeKv() } as unknown as Env;
    emitOrgEvent.mockClear();
    seedBrands(raw);
    insertThreats(raw, [
      ...many(3, (i) => ({ id: `t_acme_${i}`, brand: "b_acme", campaign: "camp_1" })),
      ...many(2, (i) => ({ id: `t_other_${i}`, brand: "b_other", campaign: "camp_1" })),
    ]);
  });

  it("enterprise org gets one ORG-PRIVATE alert per claimed brand; non-entitled org gets none", async () => {
    addOrg(raw, 101, { plan: "enterprise", brands: ["b_acme", "b_other"] });
    addOrg(raw, 102, { plan: "business" });
    const s = await createBrandAlertsForCampaign(env, input);
    expect(s).toMatchObject({ created: 2, not_entitled: 1, errors: 0, brands_resolved: 2 });
    const rows = campaignAlerts();
    expect(rows.map((r) => [r.org_id, r.brand_id])).toEqual([[101, "b_acme"], [101, "b_other"]]);
    expect(rows.every((r) => r.user_id === "user_101" && r.source_type === "campaign" && r.source_id === "camp_1")).toBe(true);
    // alert.created goes to the owning org only.
    expect(emitOrgEvent.mock.calls.map((c) => c[1])).toEqual([101, 101]);
  });

  it("the super_admin override enables a non-Enterprise org", async () => {
    addOrg(raw, 103, { plan: "business", override: 1 });
    const s = await createBrandAlertsForCampaign(env, input);
    expect(s.created).toBe(1);
    expect(campaignAlerts()[0]).toMatchObject({ org_id: 103, brand_id: "b_acme" });
  });

  it("a suspended org still gets the row (monitoring continues) but no alert.created delivery; no member → skipped; re-run is a no-op", async () => {
    addOrg(raw, 104, { status: "suspended" });
    addOrg(raw, 105, { member: null });
    addOrg(raw, 106);
    const first = await createBrandAlertsForCampaign(env, input);
    expect(first).toMatchObject({ created: 2, no_recipient: 1 });
    expect(first).not.toHaveProperty("org_inactive");
    expect(campaignAlerts().map((r) => r.org_id)).toEqual([104, 106]);
    // Outbound delivery: emitAlertCreatedEvent filters the suspended org.
    await new Promise((r) => setTimeout(r, 0));
    expect(emitOrgEvent.mock.calls.map((c) => c[1])).toEqual([106]);
    const again = await createBrandAlertsForCampaign(env, input);
    expect(again).toMatchObject({ created: 0, skipped_duplicate: 2 });
    expect(campaignAlerts()).toHaveLength(2);
  });

  it("a legacy brand-wide (org_id NULL) alert for the brand + campaign counts as already-alerted", async () => {
    addOrg(raw, 107);
    raw.prepare(
      `INSERT INTO alerts (id, brand_id, user_id, alert_type, severity, title, summary, source_type, source_id, status)
       VALUES ('legacy', 'b_acme', 'user_107', 'campaign_impacts_brand', 'high', 't', 's', 'campaign', 'camp_1', 'resolved')`,
    ).run();
    const s = await createBrandAlertsForCampaign(env, input);
    expect(s).toMatchObject({ created: 0, skipped_duplicate: 1 });
    // A different campaign is not blocked.
    insertThreats(raw, [{ id: "t_c2", brand: "b_acme", campaign: "camp_2" }]);
    const s2 = await createBrandAlertsForCampaign(env, { ...input, campaign_id: "camp_2" });
    expect(s2.created).toBe(1);
  });

  it("a caller deadline already past starts no pair (counted as budget)", async () => {
    addOrg(raw, 101);
    const s = await createBrandAlertsForCampaign(env, input, Date.now(), Date.now() - 1);
    expect(s.created).toBe(0);
    expect(s.budget).toBeGreaterThan(0);
    expect(campaignAlerts()).toHaveLength(0);
  });

  it("an existing alert for org A does not block org B on the same brand", async () => {
    addOrg(raw, 108);
    await createBrandAlertsForCampaign(env, input);
    addOrg(raw, 109);
    const s = await createBrandAlertsForCampaign(env, input);
    expect(s).toMatchObject({ created: 1, skipped_duplicate: 1 });
  });
});

// ─── Tenant visibility ────────────────────────────────────────────────────

describe.skipIf(!hasSqlite())("tenant visibility of campaign alerts", () => {
  it("open-alert count hides legacy and org-private campaign alerts from a non-entitled org", async () => {
    const raw = openMigratedDb();
    seedBrands(raw);
    addOrg(raw, 101, { plan: "enterprise" });
    addOrg(raw, 102, { plan: "business" });
    const ins = raw.prepare(
      `INSERT INTO alerts (id, brand_id, user_id, org_id, alert_type, severity, title, summary, status)
       VALUES (?, 'b_acme', 'user_101', ?, ?, 'high', 't', 's', 'new')`,
    );
    ins.run("legacy_campaign", null, "campaign_impacts_brand");
    ins.run("org2_campaign_left_over", 102, "campaign_impacts_brand");
    ins.run("phish", null, "phishing_detected");
    const db = d1FromSqlite(raw);
    expect(await countTenantOpenAlerts(db, 101)).toBe(2); // legacy campaign + phish
    expect(await countTenantOpenAlerts(db, 102)).toBe(1); // phish only
    raw.prepare("UPDATE organizations SET campaign_alerts_override = 1 WHERE id = 102").run();
    expect(await countTenantOpenAlerts(db, 102)).toBe(3);
  });

  it("the '?' form binds the org id and is a no-op for other alert types", () => {
    const raw = openMigratedDb();
    raw.prepare("INSERT INTO organizations (id, name, slug, plan, plan_id) VALUES (101, 'a', 'a', 'business', 'business')").run();
    const sql = `SELECT ${campaignAlertVisibleForOrgSql("?", "?")} AS v`;
    expect((raw.prepare(sql).get("campaign_impacts_brand", 101) as { v: number }).v).toBe(0);
    expect((raw.prepare(sql).get("phishing_detected", 101) as { v: number }).v).toBe(1);
  });
});

// ─── Threat-actor alerts: pure ────────────────────────────────────────────

describe("threat-actor alert content", () => {
  const base = {
    actorId: "ta_apt28", actorName: "APT28", brandName: "Acme Corp", source: "otx",
    confidence: "medium" as const, threatCount: 3, firstObservedAt: "2026-12-01 10:00:00",
  };

  it("does not overclaim and names the source kind", () => {
    const c = buildThreatActorAlertContent(base);
    expect(c.title).toBe("Threat activity against Acme Corp linked to APT28");
    expect(c.summary).toContain("AlienVault OTX community reporting");
    expect(c.summary).toContain("not a confirmed attribution");
    expect(c.summary).toContain("3 active threats");
    expect(Object.keys(c.details).sort()).toEqual(
      ["actor_id", "actor_name", "attribution_source", "confidence", "first_observed_at", "threat_count"],
    );
  });

  it.each([
    ["manual", "an Averrow analyst"],
    ["nexus", "Averrow infrastructure correlation"],
    ["news", "public reporting"],
    ["otx_inherited", "AlienVault OTX community reporting, extended to related infrastructure by Averrow correlation"],
  ])("source %s → %s", (source, phrase) => {
    expect(buildThreatActorAlertContent({ ...base, source }).summary).toContain(phrase);
  });

  it("an inherited row never reads as Averrow's own correlation alone", () => {
    const c = buildThreatActorAlertContent({ ...base, source: "otx_inherited" });
    expect(c.summary).toMatch(/community reporting, extended/);
    expect(c.details.attribution_source).toBe("otx_inherited");
  });

  it("severity: high for confirmed / high, low for low, else medium", () => {
    expect(actorAlertSeverity("confirmed")).toBe("high");
    expect(actorAlertSeverity("high")).toBe("high");
    expect(actorAlertSeverity("medium")).toBe("medium");
    expect(actorAlertSeverity("low")).toBe("low");
    expect(actorAlertSeverity(null)).toBe("medium");
  });

  it("an unknown actor reads as the generic label with a null actor_name", () => {
    const c = buildThreatActorAlertContent({ ...base, actorName: null });
    expect(c.title).toBe(`Threat activity against Acme Corp linked to ${GENERIC_ACTOR_LABEL}`);
    expect(c.summary).toContain(GENERIC_ACTOR_LABEL);
    expect(c.details).toMatchObject({ actor_id: "ta_apt28", actor_name: null });
  });

  it("a capped count reads N+", () => {
    const c = buildThreatActorAlertContent({ ...base, threatCount: ACTOR_ALERT_COUNT_CAP, threatCountCapped: true });
    expect(c.summary).toContain(`${ACTOR_ALERT_COUNT_CAP}+ active threats against Acme Corp have`);
    expect(c.details.threat_count).toBe(ACTOR_ALERT_COUNT_CAP);
  });

  it("customer-visible names: curated registry or curated row only, strict charset", () => {
    expect(customerActorName("fancy bear", "otx")).toBe("APT28");      // registry alias → canonical
    expect(customerActorName("APT28", "otx")).toBe("APT28");
    expect(customerActorName("Evil Pulse Author Group", "otx")).toBeNull(); // OTX free text
    expect(customerActorName("Evil Pulse Author Group", "news")).toBeNull();
    expect(customerActorName("Curated Crew (staff)", "manual")).toBe("Curated Crew (staff)");
    expect(customerActorName("Crew <script>", "manual")).toBeNull();     // outside the charset
    expect(customerActorName("Crew https://x.example/a", "manual")).toBeNull();
    expect(customerActorName("", "manual")).toBeNull();
  });

  it("sanitizes actor names", () => {
    expect(sanitizeActorName("  Fancy\u0000\nBear‮ ")).toBe("Fancy Bear");
    expect(sanitizeActorName("x".repeat(200))!.length).toBe(80);
    expect(sanitizeActorName("   ")).toBeNull();
    expect(sanitizeActorName("Bear\u202eraeB")).toBe("Bear raeB");
    expect(sanitizeActorName("O'Brien-Team_2 (v1.0)")).toBe("O'Brien-Team_2 (v1.0)");
    expect(sanitizeActorName("Bear/Wolf")).toBeNull();
    expect(sanitizeActorName("Медведь")).toBeNull();
  });

  it("groups candidates in first-row order; the strongest row's source + confidence wins", () => {
    const r = (id: string, i: number, actor: string, brand: string, confidence: string, source = "otx") =>
      ({ id, observed_at: `2026-01-01 00:00:0${i}`, actor_id: actor, actor_name: "APT28", actor_source: "manual", source, confidence, brand_id: brand });
    const claims = new Map([["b1", [{ orgId: 1 }]], ["b2", [{ orgId: 1 }, { orgId: 2 }]]]);
    const { candidates } = groupActorAlertCandidates([
      r("r0", 0, "a1", "b2", "low"),
      r("r1", 1, "a1", "b1", "medium"),
      r("r2", 2, "a1", "b2", "high", "manual"),
    ], claims);
    expect(candidates.map((c) => [c.orgId, c.brandId, c.firstIndex, c.confidence, c.source])).toEqual([
      [1, "b2", 0, "high", "manual"],
      [2, "b2", 0, "high", "manual"],
      [1, "b1", 1, "medium", "otx"],
    ]);
  });

  it("pickActorCountSide drives from the smaller side", () => {
    expect(pickActorCountSide(3, 50_000)).toBe("actor");
    expect(pickActorCountSide(51, 50)).toBe("brand");
    expect(pickActorCountSide(1, 0)).toBe("brand");
    expect(pickActorCountSide(0, 0)).toBe("actor");
  });

  it("completedRowPrefix: rows before the first unfinished candidate are done", () => {
    expect(completedRowPrefix(5, null)).toBe(5);
    expect(completedRowPrefix(5, 3)).toBe(3);
    expect(completedRowPrefix(5, 0)).toBe(0);
  });

  it("merges per-source pages by (observed_at, id) and caps", () => {
    const r = (id: string, at: string) => ({ id, observed_at: at, actor_id: "a", actor_name: "A", source: "otx", confidence: "medium", brand_id: "b" });
    const merged = mergeAttributionPages([[r("b", "2026-01-01 00:00:01"), r("d", "2026-01-01 00:00:03")], [r("a", "2026-01-01 00:00:01"), r("c", "2026-01-01 00:00:02")]], 3);
    expect(merged.map((x) => x.id)).toEqual(["a", "b", "c"]);
  });

  it("cursor parsing rejects garbage", () => {
    expect(parseActorAlertCursor(null)).toBeNull();
    expect(parseActorAlertCursor("nope")).toBeNull();
    expect(parseActorAlertCursor(JSON.stringify({ observed_at: "x", id: "y" }))).toEqual({ observed_at: "x", id: "y", failed_runs: 0 });
  });
});

// ─── Threat-actor alerts: sweep ───────────────────────────────────────────

/** env.DB whose `.first()` throws `fail(sql, binds)` when it returns an error. */
function failingFirst(db: D1Database, fail: (sql: string, args: unknown[]) => Error | null): D1Database {
  const wrapStmt = (stmt: D1PreparedStatement, sql: string, args: unknown[]): D1PreparedStatement =>
    new Proxy(stmt, {
      get(target, key) {
        const real = (target as unknown as Record<string | symbol, unknown>)[key];
        if (key === "bind") {
          return (...a: unknown[]) => wrapStmt((real as (...x: unknown[]) => D1PreparedStatement).apply(target, a), sql, a);
        }
        if (key === "first") {
          return async (...a: unknown[]) => {
            const err = fail(sql, args);
            if (err) throw err;
            return (real as (...x: unknown[]) => Promise<unknown>).apply(target, a);
          };
        }
        return typeof real === "function" ? (real as (...x: unknown[]) => unknown).bind(target) : real;
      },
    });
  return new Proxy(db, {
    get(target, key) {
      const real = (target as unknown as Record<string | symbol, unknown>)[key];
      if (key === "prepare") return (sql: string) => wrapStmt((real as (s: string) => D1PreparedStatement).call(target, sql), sql, []);
      return typeof real === "function" ? (real as (...x: unknown[]) => unknown).bind(target) : real;
    },
  });
}

describe.skipIf(!hasSqlite())("runThreatActorAlertSweep (real SQLite)", () => {
  let raw: SqliteDb;
  let env: Env;
  // Per test, not per file: the sweep's 30 s budget (ACTOR_ALERT_BUDGET_MS)
  // runs from `nowMs`, so a file-level NOW let a slow CI runner reach the
  // later tests with the deadline already past (budget stop, nothing scanned).
  let NOW = 0;
  const actorAlerts = () =>
    raw.prepare("SELECT * FROM alerts WHERE alert_type = 'threat_actor_targeting_brand' ORDER BY org_id").all() as Array<Record<string, unknown>>;

  function attribute(
    id: string,
    threatId: string,
    opts: { actor?: string; source?: string; confidence?: string; minutesAgo?: number; metadata?: string | null } = {},
  ) {
    raw.prepare(
      `INSERT INTO threat_attributions (id, threat_id, actor_id, source, source_pulse_id, source_pulse_name, confidence, observed_at, metadata)
       VALUES (?, ?, ?, ?, 'pulse_secret', 'Pulse SECRETNAME', ?, ?, ?)`,
    ).run(id, threatId, opts.actor ?? "ta_apt28", opts.source ?? "otx", opts.confidence ?? "medium",
      sqliteUtc(NOW - (opts.minutesAgo ?? 60) * 60_000), opts.metadata ?? null);
  }

  beforeEach(() => {
    NOW = Date.now();
    raw = openMigratedDb();
    env = { DB: d1FromSqlite(raw), CACHE: fakeKv() } as unknown as Env;
    emitOrgEvent.mockClear();
    seedBrands(raw);
    raw.prepare("INSERT INTO threat_actors (id, name, status) VALUES ('ta_apt28', 'APT28', 'active')").run();
    insertThreats(raw, [
      ...many(3, (i) => ({ id: `t_acme_${i}`, brand: "b_acme" })),
      { id: "t_acme_old", brand: "b_acme", status: "remediated" },
      { id: "t_other_0", brand: "b_other" },
    ]);
  });

  it("raises one org-private alert for an entitled org; skips orgs without the module and unclaimed brands", async () => {
    addOrg(raw, 101);
    addOrg(raw, 102, { actorModule: false });
    attribute("ta1", "t_acme_0");
    attribute("ta2", "t_acme_1", { confidence: "high" });
    attribute("ta3", "t_other_0");
    const s = await runThreatActorAlertSweep(env, NOW);
    expect(s.created).toBe(1);
    expect(s.skipped).toMatchObject({ not_entitled: 1, unclaimed: 1 });
    const [row] = actorAlerts();
    expect(row).toMatchObject({ org_id: 101, brand_id: "b_acme", source_type: "threat_actor", source_id: "ta_apt28", severity: "high", user_id: "user_101" });
    const details = JSON.parse(String(row!.details)) as Record<string, unknown>;
    expect(details).toMatchObject({ actor_id: "ta_apt28", actor_name: "APT28", attribution_source: "otx", confidence: "high", threat_count: 2 });
    expect(JSON.stringify(row)).not.toMatch(/pulse_secret|SECRETNAME|Globex/);
  });

  it("dedupes for 30 days per (org, brand, actor) and advances the cursor", async () => {
    addOrg(raw, 101);
    attribute("ta1", "t_acme_0");
    await runThreatActorAlertSweep(env, NOW);
    const cursor = parseActorAlertCursor(await env.CACHE.get(ACTOR_ALERT_CURSOR_KEY));
    expect(cursor?.id).toBe("ta1");
    attribute("ta4", "t_acme_2", { minutesAgo: 30 });
    const s = await runThreatActorAlertSweep(env, NOW);
    expect(s.rows_scanned).toBe(1);
    expect(s.skipped.deduped).toBe(1);
    expect(actorAlerts()).toHaveLength(1);
    expect(ACTOR_ALERT_DEDUPE_HOURS).toBe(720);
  });

  it("leaves rows younger than the settle window for the next run", async () => {
    addOrg(raw, 101);
    attribute("fresh", "t_acme_0", { minutesAgo: 0 });
    const s = await runThreatActorAlertSweep(env, NOW);
    expect(s.rows_scanned).toBe(0);
    expect(actorAlerts()).toHaveLength(0);
    const later = await runThreatActorAlertSweep(env, NOW + 5 * 60_000);
    expect(later.created).toBe(1);
  });

  it("skips an attribution whose brand has no ACTIVE threat linked to the actor", async () => {
    addOrg(raw, 101);
    attribute("old", "t_acme_old");
    const s = await runThreatActorAlertSweep(env, NOW);
    expect(s.skipped.no_active_threats).toBe(1);
    expect(actorAlerts()).toHaveLength(0);
  });

  it("a suspended org still gets the row; its alert.created delivery is filtered", async () => {
    addOrg(raw, 101, { status: "suspended" });
    attribute("ta1", "t_acme_0");
    const s = await runThreatActorAlertSweep(env, NOW);
    expect(s.created).toBe(1);
    expect(actorAlerts()[0]).toMatchObject({ org_id: 101 });
    await new Promise((r) => setTimeout(r, 0));
    expect(emitOrgEvent).not.toHaveBeenCalled();
  });

  it("first run looks back 7 days only", async () => {
    addOrg(raw, 101);
    attribute("ancient", "t_acme_0", { minutesAgo: 8 * 24 * 60 });
    const s = await runThreatActorAlertSweep(env, NOW);
    expect(s.rows_scanned).toBe(0);
  });

  it("an OTX free-text actor is never named to the customer (generic label, actor_name null, actor_id kept)", async () => {
    addOrg(raw, 101);
    raw.prepare("INSERT INTO threat_actors (id, name, status, source) VALUES ('ta_evil', 'Evil Pulse Author Group', 'active', 'otx')").run();
    attribute("ta1", "t_acme_0", { actor: "ta_evil" });
    const s = await runThreatActorAlertSweep(env, NOW);
    expect(s.created).toBe(1);
    const [row] = actorAlerts();
    expect(String(row!.title)).toBe(`Threat activity against Acme Corp linked to ${GENERIC_ACTOR_LABEL}`);
    expect(JSON.stringify(row)).not.toMatch(/Evil Pulse/);
    expect(JSON.parse(String(row!.details))).toMatchObject({ actor_id: "ta_evil", actor_name: null });
  });

  it("an inherited row reads as community reporting extended by Averrow; low confidence → low severity", async () => {
    addOrg(raw, 101, { brands: ["b_acme", "b_other"] });
    // id prefix only (metadata malformed — must not break the page read) …
    attribute("tat_otxinherit_0123", "t_acme_0", { source: "nexus", confidence: "low", metadata: "{not json" });
    // … and metadata.inherit_origin only.
    attribute("tat_nexus_x", "t_other_0", { source: "nexus", confidence: "low", metadata: JSON.stringify({ inherited: true, inherit_origin: "otx" }) });
    const s = await runThreatActorAlertSweep(env, NOW);
    expect(s.errors).toBe(0);
    expect(s.created).toBe(2);
    for (const row of actorAlerts()) {
      expect(row.severity).toBe("low");
      expect(String(row.summary)).toContain("AlienVault OTX community reporting, extended to related infrastructure by Averrow correlation");
      expect(JSON.parse(String(row.details))).toMatchObject({ attribution_source: "otx_inherited", confidence: "low" });
    }
  });

  it("a claimed tracked-tier brand is counted as tier_gated, not deduped", async () => {
    raw.prepare("INSERT INTO brands (id, name, canonical_domain, tier) VALUES ('b_tracked', 'Tracked Co', 'tracked.example', 'tracked')").run();
    insertThreats(raw, [{ id: "t_tr_0", brand: "b_tracked" }]);
    addOrg(raw, 101, { brands: ["b_tracked"] });
    attribute("ta1", "t_tr_0");
    const s = await runThreatActorAlertSweep(env, NOW);
    expect(s.skipped).toMatchObject({ tier_gated: 1 });
    expect(s.skipped.deduped).toBeUndefined();
    expect(actorAlerts()).toHaveLength(0);
  });

  it.each([
    ["brand side", 0],
    ["actor side", 1_000_000],
  ])("threat_count is exact over every link of the actor, capped at ACTOR_ALERT_COUNT_CAP (%s)", async (_label, brandActive) => {
    addOrg(raw, 101);
    raw.prepare("UPDATE brands SET active_threat_count = ? WHERE id = 'b_acme'").run(brandActive);
    const n = ACTOR_ALERT_COUNT_CAP + 2;
    insertThreats(raw, many(n, (i) => ({ id: `t_bulk_${i}`, brand: "b_acme" })));
    const ins = raw.prepare(
      "INSERT INTO threat_attributions (id, threat_id, actor_id, source, confidence, observed_at) VALUES (?, ?, 'ta_apt28', 'otx', 'medium', ?)",
    );
    // Old links (before the first-run lookback) still count; only the newest is swept.
    for (let i = 0; i < n; i++) ins.run(`old_${i}`, `t_bulk_${i}`, sqliteUtc(NOW - 30 * 86_400_000));
    attribute("new1", "t_acme_0");
    const s = await runThreatActorAlertSweep(env, NOW);
    expect(s.created).toBe(1);
    const [row] = actorAlerts();
    expect(JSON.parse(String(row!.details))).toMatchObject({ threat_count: ACTOR_ALERT_COUNT_CAP });
    expect(String(row!.summary)).toContain(`${ACTOR_ALERT_COUNT_CAP}+ active threats`);
  });

  it.each([
    ["brand side", 0],
    ["actor side", 1_000_000],
  ])("the exact count reads every link, not a window, and only ACTIVE threats (%s)", async (_label, brandActive) => {
    addOrg(raw, 101);
    raw.prepare("UPDATE brands SET active_threat_count = ? WHERE id = 'b_acme'").run(brandActive);
    attribute("old_inactive", "t_acme_old", { minutesAgo: 20 * 24 * 60 });
    attribute("old_link", "t_acme_1", { minutesAgo: 20 * 24 * 60 });
    attribute("ta1", "t_acme_0");
    await runThreatActorAlertSweep(env, NOW);
    expect(JSON.parse(String(actorAlerts()[0]!.details))).toMatchObject({ threat_count: 2 });
  });

  it("a deadline give-up mid-page is a budget stop: the finished prefix is kept, no error, no failed run", async () => {
    addOrg(raw, 101, { brands: ["b_acme", "b_other"] });
    attribute("r0", "t_acme_0", { minutesAgo: 60 });
    attribute("r1", "t_other_0", { minutesAgo: 50 });
    attribute("r2", "t_acme_1", { minutesAgo: 40 });
    let armed = true;
    const giveUp = () => {
      const e = new Error("out of time (marked as a retry deadline give-up)");
      Object.defineProperty(e, Symbol.for("averrow.d1Retry.deadlineGiveUp"), { value: true });
      return e;
    };
    const wrapped = failingFirst(env.DB, (sql, args) =>
      armed && sql.includes("SELECT name, tier") && args[0] === "b_other" ? giveUp() : null);
    const s = await runThreatActorAlertSweep({ ...env, DB: wrapped } as Env, NOW);
    expect(s).toMatchObject({ created: 1, errors: 0, budget_stop: true, cursor_forced: false });
    const cursor = parseActorAlertCursor(await env.CACHE.get(ACTOR_ALERT_CURSOR_KEY));
    expect(cursor).toMatchObject({ id: "r0", failed_runs: 0 });

    armed = false;
    const next = await runThreatActorAlertSweep(env, NOW);
    expect(next.rows_scanned).toBe(2); // r1, r2
    expect(next.created).toBe(1);      // b_other
    expect(next.skipped.deduped).toBe(1); // r2 → (101, b_acme) already alerted
    expect(actorAlerts().map((r) => r.brand_id).sort()).toEqual(["b_acme", "b_other"]);
  });

  it("a non-deadline error at the head counts a failed run and keeps the cursor", async () => {
    addOrg(raw, 101);
    attribute("r0", "t_acme_0");
    const wrapped = failingFirst(env.DB, (sql) => (sql.includes("SELECT name, tier") ? new Error("boom") : null));
    const s = await runThreatActorAlertSweep({ ...env, DB: wrapped } as Env, NOW);
    expect(s).toMatchObject({ errors: 1, budget_stop: false });
    const cursor = parseActorAlertCursor(await env.CACHE.get(ACTOR_ALERT_CURSOR_KEY));
    expect(cursor?.failed_runs).toBe(1);
    expect(cursor?.id).toBe("");
  });

  it("a head row failing 3 runs in a row is skipped alone; the rest of the page is processed next run", async () => {
    addOrg(raw, 101, { brands: ["b_acme", "b_other"] });
    attribute("r0", "t_acme_0", { minutesAgo: 60 });
    attribute("r1", "t_other_0", { minutesAgo: 50 });
    const broken = failingFirst(env.DB, (sql, args) =>
      sql.includes("SELECT name, tier") && args[0] === "b_acme" ? new Error("boom") : null);
    for (let run = 1; run <= 3; run++) {
      const s = await runThreatActorAlertSweep({ ...env, DB: broken } as Env, NOW);
      expect(s.cursor_forced).toBe(run === 3);
    }
    // r1 (b_other) was created on each failing run already (processing continues
    // past an error); the cursor stopped at r0 and now moves past r0 only.
    expect(parseActorAlertCursor(await env.CACHE.get(ACTOR_ALERT_CURSOR_KEY))).toMatchObject({ id: "r0", failed_runs: 0 });
    const next = await runThreatActorAlertSweep(env, NOW);
    expect(next.rows_scanned).toBe(1); // r1 re-read, not skipped
    expect(next.skipped.deduped).toBe(1);
    expect(actorAlerts().map((r) => r.brand_id)).toEqual(["b_other"]);
  });

  it("query plans: the page is one range seek on idx_attribution_source; the count probes idx_attribution_threat", () => {
    const plan = (sql: string) => {
      const n = (sql.match(/\?/g) ?? []).length;
      return (raw.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...Array(n).fill("x")) as Array<{ detail: string }>).map((r) => r.detail);
    };
    const page = plan(ATTRIBUTION_PAGE_SQL);
    expect(page[0]).toBe("SEARCH ta USING INDEX idx_attribution_source (source=? AND observed_at>? AND observed_at<?)");
    expect(page.join("|")).not.toMatch(/SCAN ta/);
    expect(plan(ACTOR_LINKS_PROBE_SQL)).toContain("SEARCH threat_attributions USING COVERING INDEX idx_attribution_actor (actor_id=?)");
    const byActor = plan(ACTOR_BRAND_THREATS_BY_ACTOR_SQL);
    expect(byActor).toContain("SEARCH ta USING INDEX idx_attribution_actor (actor_id=?)");
    expect(byActor).toContain("SEARCH t USING INDEX sqlite_autoindex_threats_1 (id=?)");
    expect(byActor.join("|")).not.toMatch(/idx_threats_brand_status/);
    const count = plan(ACTOR_BRAND_THREATS_SQL);
    expect(count).toContain("SEARCH t USING INDEX idx_threats_brand_status (target_brand_id=? AND status=?)");
    expect(count).toContain("SEARCH te EXISTS USING INDEX idx_attribution_threat (threat_id=?)");
    expect(count).toContain("SEARCH tf USING INDEX idx_attribution_threat (threat_id=?)");
    expect(count.join("|")).not.toMatch(/idx_attribution_actor/);
  });

  it("an unknown actor (no threat_actors row) is skipped", async () => {
    addOrg(raw, 101);
    raw.exec("PRAGMA foreign_keys = OFF");
    attribute("ghost", "t_acme_0", { actor: "ta_missing" });
    const s = await runThreatActorAlertSweep(env, NOW);
    expect(s.skipped.no_actor).toBe(1);
    expect(actorAlerts()).toHaveLength(0);
  });
});

// ─── Strategist ordering: new-campaign fan-out runs after the threat link ──

describe.skipIf(!hasSqlite())("strategist new-campaign fan-out sees the linked brands", () => {
  it("IP and registrar clusters: the new campaign's alerts reach the org that owns the targeted brand", async () => {
    const { strategistAgent } = await import("../src/agents/strategist");
    const raw = openMigratedDb();
    raw.exec("DELETE FROM campaigns"); // migration 0062 seeds one
    seedBrands(raw);
    addOrg(raw, 101, { brands: ["b_acme"] });
    addOrg(raw, 102, { brands: ["b_other"] });
    // ≥ 20 threats → significant on first detection (volume branch).
    insertThreats(raw, [
      ...many(22, (i) => ({ id: `ipc_${i}`, brand: "b_acme", ip: "203.0.113.50" })),
      ...many(22, (i) => ({ id: `reg_${i}`, brand: "b_other", registrar: "Evil Registrar LLC" })),
    ]);
    emitOrgEvent.mockClear();
    const env = {
      DB: d1FromSqlite(raw, { swallow: (_s, e) => /no such table/.test(e.message) }),
      CACHE: fakeKv(),
      AI_MODE: "rules_only",
    } as unknown as Env;

    await strategistAgent.execute({ env, runId: "r", agentName: "strategist", input: {}, triggeredBy: null } as never);

    const linked = raw.prepare(
      "SELECT target_brand_id AS b, COUNT(DISTINCT campaign_id) AS c, SUM(campaign_id IS NULL) AS unlinked FROM threats GROUP BY target_brand_id ORDER BY b",
    ).all() as Array<{ b: string; c: number; unlinked: number }>;
    expect(linked).toEqual([
      { b: "b_acme", c: 1, unlinked: 0 },
      { b: "b_other", c: 1, unlinked: 0 },
    ]);
    const alerts = raw.prepare(
      "SELECT org_id, brand_id, source_type, source_id FROM alerts WHERE alert_type = 'campaign_impacts_brand' ORDER BY org_id",
    ).all() as Array<{ org_id: number; brand_id: string; source_type: string; source_id: string }>;
    expect(alerts.map((a) => [a.org_id, a.brand_id, a.source_type])).toEqual([
      [101, "b_acme", "campaign"],
      [102, "b_other", "campaign"],
    ]);
    const campaignOf = (b: string) =>
      (raw.prepare("SELECT campaign_id AS c FROM threats WHERE target_brand_id = ? LIMIT 1").get(b) as { c: string }).c;
    expect(alerts[0]!.source_id).toBe(campaignOf("b_acme"));
    expect(alerts[1]!.source_id).toBe(campaignOf("b_other"));
  });
});

describe.skipIf(!hasSqlite())("strategist escalation fan-out runs after the threat link", () => {
  it("brands of the newly linked threats are alerted on the escalation run", async () => {
    const { strategistAgent } = await import("../src/agents/strategist");
    const raw = openMigratedDb();
    raw.exec("DELETE FROM campaigns");
    seedBrands(raw);
    raw.prepare("INSERT INTO brands (id, name, canonical_domain, tier) VALUES ('b_new', 'Initech', 'initech.example', 'monitored')").run();
    addOrg(raw, 101, { brands: ["b_acme"] });
    addOrg(raw, 103, { brands: ["b_new"] });
    // Existing campaign with a stale threat_count (5 vs 25 linked) → escalation.
    raw.prepare(
      `INSERT INTO campaigns (id, name, threat_count, attack_pattern, status, brand_count_at_first_detection)
       VALUES ('camp_esc', 'Op Escalate', 5, ?, 'active', 1)`,
    ).run(JSON.stringify({ type: "shared_ip", ip: "203.0.113.60" }));
    insertThreats(raw, [
      ...many(25, (i) => ({ id: `esc_old_${i}`, brand: "b_acme", ip: "203.0.113.60", campaign: "camp_esc" })),
      // Three new unlinked threats on the same IP, against a brand only org 103 claims.
      ...many(3, (i) => ({ id: `esc_new_${i}`, brand: "b_new", ip: "203.0.113.60" })),
    ]);
    const env = {
      DB: d1FromSqlite(raw, { swallow: (_s, e) => /no such table/.test(e.message) }),
      CACHE: fakeKv(),
      AI_MODE: "rules_only",
    } as unknown as Env;

    await strategistAgent.execute({ env, runId: "r", agentName: "strategist", input: {}, triggeredBy: null } as never);

    expect((raw.prepare("SELECT COUNT(*) AS n FROM threats WHERE campaign_id = 'camp_esc'").get() as { n: number }).n).toBe(28);
    const alerts = raw.prepare(
      "SELECT org_id, brand_id, source_id FROM alerts WHERE alert_type = 'campaign_impacts_brand' ORDER BY org_id",
    ).all() as Array<{ org_id: number; brand_id: string; source_id: string }>;
    expect(alerts).toEqual([
      { org_id: 101, brand_id: "b_acme", source_id: "camp_esc" },
      { org_id: 103, brand_id: "b_new", source_id: "camp_esc" },
    ]);
  });
});

describe.skipIf(!hasSqlite())("PATCH /api/admin/organizations/:orgId — plan / override audit + cache invalidation", () => {
  interface AuditRow { action: string; details: Record<string, unknown> | null }
  function rig() {
    const raw = openMigratedDb();
    seedBrands(raw);
    addOrg(raw, 101, { plan: "business" });
    const audits: AuditRow[] = [];
    const auditDb = {
      prepare() {
        return {
          bind(...args: unknown[]) {
            return {
              async run() {
                audits.push({ action: String(args[2]), details: args[5] ? JSON.parse(String(args[5])) as Record<string, unknown> : null });
                return { success: true };
              },
            };
          },
        };
      },
    };
    const kv = fakeKv();
    const env = { DB: d1FromSqlite(raw), AUDIT_DB: auditDb, CACHE: kv } as unknown as Env;
    return { raw, env, kv, audits };
  }
  const ctx = { userId: "root", email: "r@averrow.com", role: "super_admin", orgId: null, orgRole: null } as never;
  const patch = (env: Env, body: unknown) => handleUpdateOrg(new Request("https://averrow.com/api/admin/organizations/101", {
    method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
  }), env, "101", ctx);
  async function seedCaches(kv: ReturnType<typeof fakeKv>): Promise<{ dash: string; count: string }> {
    const dash = cachedValueKvKey(await tenantDashboardCacheKey("101", ["b_acme"]));
    const count = `cc:${tenantOpenAlertsCountKey(101)}`;
    await kv.put(dash, "{}");
    await kv.put(count, "{}");
    return { dash, count };
  }

  it("override: audited only on a change; an entitlement flip drops the tenant caches", async () => {
    const { env, kv, audits } = rig();
    let keys = await seedCaches(kv);
    expect((await patch(env, { campaign_alerts_override: true })).status).toBe(200);
    expect(audits.map((a) => a.action)).toEqual(["org_campaign_alerts_override_set"]);
    expect(await kv.get(keys.dash)).toBeNull();
    expect(await kv.get(keys.count)).toBeNull();

    keys = await seedCaches(kv);
    expect((await patch(env, { campaign_alerts_override: true })).status).toBe(200);
    expect(audits).toHaveLength(1); // unchanged → no row
    expect(await kv.get(keys.dash)).not.toBeNull(); // no flip → kept
  });

  it("plan: audited on an actual change; caches dropped only when entitlement flips", async () => {
    const { env, kv, audits } = rig();
    let keys = await seedCaches(kv);
    expect((await patch(env, { plan: "enterprise" })).status).toBe(200);
    expect(audits.find((a) => a.action === "org_plan_changed")?.details).toMatchObject({
      previous_plan: "business", new_plan: "enterprise", new_plan_id: "enterprise",
    });
    expect(await kv.get(keys.dash)).toBeNull();

    keys = await seedCaches(kv);
    const before = audits.length;
    expect((await patch(env, { plan: "enterprise" })).status).toBe(200);
    expect(audits.length).toBe(before); // same plan → no audit
    expect(await kv.get(keys.count)).not.toBeNull();

    expect((await patch(env, { campaign_alerts_override: true })).status).toBe(200);
    keys = await seedCaches(kv);
    expect((await patch(env, { plan: "business" })).status).toBe(200); // override keeps it on
    expect(await kv.get(keys.dash)).not.toBeNull();
    expect((await patch(env, { campaign_alerts_override: null })).status).toBe(200); // now off
    expect(await kv.get(keys.dash)).toBeNull();
    const body = await (await patch(env, { name: "Org 101" })).json() as { data: Record<string, unknown> };
    expect(body.data).toMatchObject({ campaign_alerts_override: null, campaign_alerts_enabled: false, campaign_alerts_reason: "none" });
  });

  it.each([
    ["cancelled", null, false],
    ["past_due", "sub_1", false],
    ["unbilled", "sub_1", false],  // incomplete Stripe checkout
    ["unbilled", null, true],      // hand-provisioned (every prod org today)
    ["active", "sub_1", true],
  ])("billing %s / subscription %s → entitled %s, even with the override; the GET explains it", async (billing, sub, entitled) => {
    const { raw, env } = rig();
    raw.prepare("UPDATE organizations SET billing_status = ?, stripe_subscription_id = ?, campaign_alerts_override = 1 WHERE id = 101").run(billing, sub);
    const body = await (await patch(env, { name: "x" })).json() as { data: Record<string, unknown> };
    expect(body.data).toMatchObject({
      billing_status: billing,
      campaign_alerts_enabled: entitled,
      campaign_alerts_reason: entitled ? "override" : "none",
      campaign_alerts_billing_ok: entitled,
    });
    expect(body.data).not.toHaveProperty("stripe_subscription_id");
    expect(body.data).not.toHaveProperty("hand_provisioned");
  });
});

describe.skipIf(!hasSqlite())("tenant investigation item summaries", () => {
  it(`chunk alert ids at ${ITEM_SUMMARY_CHUNK} so a statement never exceeds 100 binds`, async () => {
    const raw = openMigratedDb();
    seedBrands(raw);
    addOrg(raw, 101);
    const ins = raw.prepare(
      "INSERT INTO alerts (id, user_id, brand_id, org_id, alert_type, severity, title, summary, status) VALUES (?, 'u', 'b_acme', 101, 'phishing_detected', 'high', ?, 's', 'new')",
    );
    const n = 150;
    for (let i = 0; i < n; i++) ins.run(`al_${i}`, `Alert ${i}`);
    let maxBinds = 0;
    const db = d1FromSqlite(raw);
    const env = {
      DB: new Proxy(db, {
        get(target, key) {
          const real = (target as unknown as Record<string | symbol, unknown>)[key];
          if (key !== "prepare") return typeof real === "function" ? (real as (...a: unknown[]) => unknown).bind(target) : real;
          return (sql: string) => {
            const stmt = (real as (s: string) => D1PreparedStatement).call(target, sql);
            return new Proxy(stmt, {
              get(t, k) {
                const r = (t as unknown as Record<string | symbol, unknown>)[k];
                if (k === "bind") return (...a: unknown[]) => { maxBinds = Math.max(maxBinds, a.length); return (r as (...x: unknown[]) => unknown).apply(t, a); };
                return typeof r === "function" ? (r as (...x: unknown[]) => unknown).bind(t) : r;
              },
            });
          };
        },
      }),
    } as unknown as Env;
    const rows = Array.from({ length: n }, (_, i) => ({ id: `ii_${i}`, item_type: "alert", item_id: `al_${i}` }));
    const items = await resolveItemSummaries(env, "101", rows);
    expect(items.filter((it) => it.label !== null)).toHaveLength(n);
    expect(maxBinds).toBeLessThanOrEqual(100);
  });
});

describe("actor alert sweep diagnostic output", () => {
  const base = {
    rows_scanned: 0, pages: 0, candidates: 0, created: 0, skipped: {}, errors: 0,
    cursor_forced: false, budget_stop: false, cursor: null,
  };

  it("records an idle sweep at info severity", () => {
    const o = actorAlertSweepOutput(base);
    expect(o.type).toBe("diagnostic");
    expect(o.severity).toBe("info");
    expect(o.summary).toBe("Actor alert sweep: 0 new attribution rows read; 0 candidates; 0 alerts created");
    expect(o.details).toMatchObject({ kind: "actor_alert_sweep", created: 0, cursor: null });
  });

  it("lists skip reasons in a stable order and flags errors", () => {
    const o = actorAlertSweepOutput({
      ...base, rows_scanned: 1, candidates: 1, created: 1, errors: 2, budget_stop: true,
      skipped: { unclaimed: 4, deduped: 1 },
    });
    expect(o.severity).toBe("medium");
    expect(o.summary).toBe(
      "Actor alert sweep: 1 new attribution row read; 1 candidate; 1 alert created; "
      + "skipped: deduped 1, unclaimed 4; 2 errors; stopped on budget, resumes next run",
    );
  });

  it("flags a forced cursor skip", () => {
    const o = actorAlertSweepOutput({ ...base, cursor_forced: true });
    expect(o.severity).toBe("medium");
    expect(o.summary).toContain("; failing head row skipped");
  });

  it("keeps a budget stop without errors at info", () => {
    const o = actorAlertSweepOutput({ ...base, budget_stop: true });
    expect(o.severity).toBe("info");
    expect(o.summary).toContain("stopped on budget, resumes next run");
  });
});
