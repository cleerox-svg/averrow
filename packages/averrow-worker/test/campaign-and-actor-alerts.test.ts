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
const { toPublicOrg } = await import("../src/lib/org-public");
const {
  runThreatActorAlertSweep,
  buildThreatActorAlertContent,
  actorAlertSeverity,
  sanitizeActorName,
  mergeAttributionPages,
  parseActorAlertCursor,
  sqliteUtc,
  ACTOR_ALERT_CURSOR_KEY,
  ACTOR_ALERT_DEDUPE_HOURS,
} = await import("../src/lib/threat-actor-alerts");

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
  ] as const)("%j → %s", (org, reason) => {
    expect(campaignAlertsReason(org)).toBe(reason);
    expect(orgHasCampaignAlerts(org)).toBe(reason !== "none");
  });

  it("toPublicOrg derives campaign_alerts_enabled / _reason and keeps the override", () => {
    const out = toPublicOrg({ id: 1, plan: "business", plan_id: "business", campaign_alerts_override: 1, webhook_url: null });
    expect(out).toMatchObject({ campaign_alerts_override: 1, campaign_alerts_enabled: true, campaign_alerts_reason: "override" });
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
    const cases: Array<{ plan: string; planId: string | null; override: number | null }> = [];
    for (const plan of ["enterprise", "business", "starter"]) {
      for (const planId of [null, "", "enterprise", "business"]) {
        for (const override of [null, 0, 1]) cases.push({ plan, planId, override });
      }
    }
    for (const c of cases) {
      raw.prepare("INSERT INTO organizations (id, name, slug, plan, plan_id, campaign_alerts_override) VALUES (?, ?, ?, ?, ?, ?)")
        .run(id, `o${id}`, `o${id}`, c.plan, c.planId, c.override);
      const sqlRow = raw.prepare(`SELECT CASE WHEN ${campaignAlertsEntitledSql("o")} THEN 1 ELSE 0 END AS e FROM organizations o WHERE o.id = ?`)
        .get(id) as { e: number };
      expect(sqlRow.e === 1, JSON.stringify(c)).toBe(orgHasCampaignAlerts({ plan: c.plan, plan_id: c.planId, campaign_alerts_override: c.override }));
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
    expect(c.title).toBe("Threat activity linked to APT28 targeting Acme Corp");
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
  ])("source %s → %s", (source, phrase) => {
    expect(buildThreatActorAlertContent({ ...base, source }).summary).toContain(phrase);
  });

  it("severity is high only for confirmed / high confidence", () => {
    expect(actorAlertSeverity("confirmed")).toBe("high");
    expect(actorAlertSeverity("high")).toBe("high");
    expect(actorAlertSeverity("medium")).toBe("medium");
    expect(actorAlertSeverity("low")).toBe("medium");
    expect(actorAlertSeverity(null)).toBe("medium");
  });

  it("sanitizes actor names", () => {
    expect(sanitizeActorName("  Fancy\u0000\nBear‮ ")).toBe("Fancy Bear");
    expect(sanitizeActorName("x".repeat(200))!.length).toBe(80);
    expect(sanitizeActorName("   ")).toBeNull();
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

describe.skipIf(!hasSqlite())("runThreatActorAlertSweep (real SQLite)", () => {
  let raw: SqliteDb;
  let env: Env;
  const NOW = Date.now();
  const actorAlerts = () =>
    raw.prepare("SELECT * FROM alerts WHERE alert_type = 'threat_actor_targeting_brand' ORDER BY org_id").all() as Array<Record<string, unknown>>;

  function attribute(id: string, threatId: string, opts: { actor?: string; source?: string; confidence?: string; minutesAgo?: number } = {}) {
    raw.prepare(
      `INSERT INTO threat_attributions (id, threat_id, actor_id, source, source_pulse_id, source_pulse_name, confidence, observed_at)
       VALUES (?, ?, ?, ?, 'pulse_secret', 'Pulse SECRETNAME', ?, ?)`,
    ).run(id, threatId, opts.actor ?? "ta_apt28", opts.source ?? "otx", opts.confidence ?? "medium",
      sqliteUtc(NOW - (opts.minutesAgo ?? 60) * 60_000));
  }

  beforeEach(() => {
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
