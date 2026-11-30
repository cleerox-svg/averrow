/**
 * Claim-time alert backfill sources vs the real schema (2026-11-30).
 *
 * Five of the seven backfill sources read columns prod never had
 * (threats.indicator, ct_certificates.common_name, social_profiles.classified_at,
 * app_store_listings.matched_brand_id, dark_web_mentions.snippet). runSource
 * caught the "no such column" and counted one error, so those sources never
 * filed a single alert. These tests run every source SELECT, and a full
 * backfill, on a database built from EVERY migration, so a phantom column
 * fails CI. The migration-built columns these queries use were checked
 * against prod `pragma_table_info` when this test was written.
 */

import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { hasSqlite, openMigratedDb, d1FromSqlite, type SqliteDb } from "./sqlite-d1-harness";
import { BACKFILL_SOURCE_SQL, backfillAlertsForBrand } from "../src/lib/alert-backfill";
import { RANSOMLOOK_ATTRIBUTION, RANSOMLOOK_LICENSE } from "../src/lib/dark-web-ransomware-ingest";
import type { Env } from "../src/types";

const src = readFileSync(resolve(__dirname, "..", "src", "lib", "alert-backfill.ts"), "utf8");

describe("alert-backfill source SQL", () => {
  it("covers all seven sources", () => {
    expect(Object.keys(BACKFILL_SOURCE_SQL).sort()).toEqual([
      "app_store_listing", "ct_certificate", "dark_web_mention", "lookalike_scanner",
      "social_profile", "spam_trap", "threat",
    ]);
  });

  it("names none of the phantom columns", () => {
    // `indicator` may appear only as the alias of the derived IOC column.
    expect(BACKFILL_SOURCE_SQL.threat.replace(/\bAS indicator\b/, "")).not.toMatch(/\bindicator\b/);
    expect(BACKFILL_SOURCE_SQL.ct_certificate).not.toMatch(/\bcommon_name\b|\bissuer_name\b/);
    expect(BACKFILL_SOURCE_SQL.social_profile).not.toMatch(/\bclassified_at\b/);
    expect(BACKFILL_SOURCE_SQL.app_store_listing).not.toMatch(/\bmatched_brand_id\b|\bimpersonation_verdict\b/);
    expect(BACKFILL_SOURCE_SQL.dark_web_mention).not.toMatch(/(?<!content_)\bsnippet\b|\bobserved_at\b/);
  });

  it("every source query goes through BACKFILL_SOURCE_SQL (no inline source SELECT left)", () => {
    for (const table of ["threats", "lookalike_domains", "ct_certificates", "social_profiles",
      "app_store_listings", "dark_web_mentions", "spam_trap_captures"]) {
      expect(src.match(new RegExp(`FROM ${table}\\b`, "g"))?.length ?? 0).toBe(1);
    }
  });

  it("every source ORDER BY ends in a unique tie-breaker (id DESC) before its LIMIT", () => {
    for (const [name, sql] of Object.entries(BACKFILL_SOURCE_SQL)) {
      expect(sql, name).toMatch(/ORDER BY \w+ DESC, id DESC\s+LIMIT \d+/);
    }
  });

  it("threats are HIGH/CRITICAL only; CT skips benign; app store is 'impersonation' only", () => {
    expect(BACKFILL_SOURCE_SQL.threat).toMatch(/severity IN \('high', 'critical'\)/);
    expect(BACKFILL_SOURCE_SQL.threat).toMatch(/LIMIT 200/);
    expect(BACKFILL_SOURCE_SQL.ct_certificate).toMatch(/status IS NULL OR status <> 'benign'/);
    expect(BACKFILL_SOURCE_SQL.app_store_listing).toMatch(/classification = 'impersonation'/);
    expect(BACKFILL_SOURCE_SQL.app_store_listing).not.toMatch(/'suspicious'/);
    expect(BACKFILL_SOURCE_SQL.app_store_listing).toMatch(/UPPER\(severity\) IN \('HIGH', 'CRITICAL'\)/);
    expect(BACKFILL_SOURCE_SQL.app_store_listing).toMatch(/last_checked >= datetime\('now', '-14 days'\)/);
  });

  it.skipIf(!hasSqlite())("every source SELECT prepares and runs on the migration-built schema", () => {
    const db = openMigratedDb();
    for (const [name, sql] of Object.entries(BACKFILL_SOURCE_SQL)) {
      expect(() => db.prepare(sql).all("b1", "-90 days"), name).not.toThrow();
    }
  });
});

// ─── End-to-end: one eligible + ineligible rows per source ─────────

function seed(raw: SqliteDb): void {
  raw.exec(`INSERT INTO brands (id, name, canonical_domain, tier, official_apps) VALUES
    ('b1', 'Acme', 'acme.example', 'customer',
     '[{"platform":"ios","app_id":"111","bundle_id":"com.acme.app","developer_name":"Acme Inc.","developer_id":"900"}]')`);
  raw.exec("INSERT INTO org_brands (org_id, brand_id, is_primary) VALUES (7, 'b1', 1)");
  raw.exec("INSERT INTO org_members (org_id, user_id, role, status) VALUES (7, 'u1', 'owner', 'active')");

  // threats: one active in-window (no `indicator` column: IOC columns)
  raw.exec(`INSERT INTO threats (id, source_feed, threat_type, malicious_domain, target_brand_id, status, severity, created_at)
    VALUES ('t1', 'phishtank', 'phishing', 'acme-login.example', 'b1', 'active', 'high', datetime('now', '-1 day')),
           ('t_med', 'phishtank', 'phishing', 'acme-med.example', 'b1', 'active', 'medium', datetime('now', '-1 day')),
           ('t_low', 'urlhaus', 'malware_distribution', 'acme-low.example', 'b1', 'active', 'low', datetime('now', '-1 day')),
           ('t_old', 'phishtank', 'phishing', 'old.example', 'b1', 'active', 'high', datetime('now', '-200 days'))`);

  // ct: suspicious one files; non-suspicious does not; a suspicious cert
  // staff marked benign does not
  raw.exec(`INSERT INTO ct_certificates (id, brand_id, domain, issuer, subject_cn, san_domains, not_before, suspicious, status, created_at)
    VALUES ('c1', 'b1', 'acme-secure.example', 'R3', 'acme-secure.example', '["acme-secure.example"]', '2026-11-01T00:00:00', 1, 'new', datetime('now', '-2 days')),
           ('c2', 'b1', 'www.acme.example', 'R3', 'www.acme.example', '[]', '2026-11-01T00:00:00', 0, 'new', datetime('now', '-2 days')),
           ('c_benign', 'b1', 'acme-ok.example', 'R3', 'acme-ok.example', '[]', '2026-11-01T00:00:00', 1, 'benign', datetime('now', '-2 days'))`);

  // social: evidence + HIGH files; a bare permutation (no followers/bio/
  // account_created) does not; MEDIUM does not; 'official' does not
  raw.exec(`INSERT INTO social_profiles (id, brand_id, platform, handle, classification, impersonation_score, impersonation_signals, severity, status, followers_count, bio, account_created, created_at)
    VALUES ('s1', 'b1', 'twitter', 'acme_support', 'impersonation', 0.9, '["name_match"]', 'HIGH', 'active', 120, NULL, NULL, datetime('now', '-3 days')),
           ('s_bare', 'b1', 'twitter', 'acme_hq', 'impersonation', 0.9, '[]', 'HIGH', 'active', NULL, '', NULL, datetime('now', '-3 days')),
           ('s_med', 'b1', 'twitter', 'acme_x', 'suspicious', 0.6, '[]', 'MEDIUM', 'active', 10, 'hi', NULL, datetime('now', '-3 days')),
           ('s_off', 'b1', 'twitter', 'acme', 'official', 0, '[]', 'LOW', 'active', 5000, 'official', '2010-01-01', datetime('now', '-3 days'))`);

  // app store: impostor files; the brand's own official app does not; a
  // HIGH 'suspicious' verdict is not alerted live, so not backfilled; a
  // MEDIUM impersonation is not either; nor is a listing not re-checked in
  // 14 days (last_checked stored 'YYYY-MM-DD HH:MM:SS', as in prod)
  raw.exec(`INSERT INTO app_store_listings (id, brand_id, store, app_id, bundle_id, app_name, developer_name, developer_id, classification, impersonation_score, severity, status, first_seen, last_checked)
    VALUES ('a1', 'b1', 'ios', '222', 'com.evil.acme', 'Acme Wallet', 'Evil Dev', '901', 'impersonation', 0.8, 'HIGH', 'active', datetime('now', '-4 days'), datetime('now', '-1 day')),
           ('a_off', 'b1', 'ios', '111', 'com.acme.app', 'Acme', 'Acme Inc.', '900', 'impersonation', 0.8, 'HIGH', 'active', datetime('now', '-4 days'), datetime('now', '-1 day')),
           ('a_susp', 'b1', 'ios', '333', 'com.maybe.acme', 'Acme Tools', 'Some Dev', '902', 'suspicious', 0.7, 'HIGH', 'active', datetime('now', '-4 days'), datetime('now', '-1 day')),
           ('a_med', 'b1', 'ios', '444', 'com.med.acme', 'Acme Lite', 'Med Dev', '903', 'impersonation', 0.6, 'MEDIUM', 'active', datetime('now', '-4 days'), datetime('now', '-1 day')),
           ('a_stale', 'b1', 'ios', '555', 'com.stale.acme', 'Acme Pay', 'Stale Dev', '904', 'impersonation', 0.9, 'CRITICAL', 'active', datetime('now', '-30 days'), '2026-06-10 12:15:23')`);

  // dark web: confirmed RansomLook + retired-source leak rows file;
  // false_positive does not
  raw.exec(`INSERT INTO dark_web_mentions (id, brand_id, source, source_url, source_channel, source_author, content_snippet, classification, severity, status, first_seen)
    VALUES ('d1', 'b1', 'ransomware_leak', 'https://leak.example/acme', 'LockBit', 'ransomlook', 'acme listed', 'confirmed', 'CRITICAL', 'active', datetime('now', '-5 days')),
           ('d_legacy', 'b1', 'ransomware_leak', 'https://old.example/acme', 'Akira', 'ransomware_live', 'acme listed', 'confirmed', 'CRITICAL', 'active', datetime('now', '-6 days')),
           ('d_fp', 'b1', 'pastebin', 'https://pastebin.example/x', 'x', NULL, 'acme', 'false_positive', 'LOW', 'false_positive', datetime('now', '-5 days'))`);
}

function rig() {
  const raw = openMigratedDb();
  seed(raw);
  const env = { DB: d1FromSqlite(raw, { swallow: () => false }) } as unknown as Env;
  return { raw, env };
}

const alertsBySource = (raw: SqliteDb) =>
  raw.prepare("SELECT source_type, source_id, alert_type, severity, title, status, details FROM alerts WHERE brand_id = 'b1' ORDER BY source_type")
    .all() as Array<{ source_type: string; source_id: string; alert_type: string; severity: string; title: string; status: string; details: string }>;

describe.skipIf(!hasSqlite())("backfillAlertsForBrand on the migration-built schema", () => {
  it("every source runs without error and files only eligible rows, under the live source_type", async () => {
    const { raw, env } = rig();
    const s = await backfillAlertsForBrand(env, "b1", 90);
    expect(s.errors).toBe(0);
    for (const [name, b] of Object.entries(s.by_source)) expect(b.errors, name).toBe(0);

    expect(s.by_source.threat!.scanned).toBe(1); // medium / low not read
    expect(s.by_source.threat!.created).toBe(1);
    expect(s.by_source.ct_certificate!.scanned).toBe(1); // benign not read
    expect(s.by_source.ct_certificate!.created).toBe(1);
    expect(s.by_source.social_profile!.scanned).toBe(1);
    expect(s.by_source.social_profile!.created).toBe(1);
    expect(s.by_source.app_store_listing!.scanned).toBe(2);
    expect(s.by_source.app_store_listing!.created).toBe(1);
    expect(s.by_source.app_store_listing!.skipped).toBe(1);
    // The official-app skip is policy, not a duplicate.
    expect(s.skipped_policy).toBe(1);
    expect(s.skipped_duplicate).toBe(0);
    expect(s.by_source.dark_web_mention!.created).toBe(2);

    const rows = alertsBySource(raw);
    const by = Object.fromEntries(rows.filter((r) => r.source_id !== "d_legacy").map((r) => [r.source_type, r]));
    expect(rows.map((r) => r.source_id).sort()).toEqual(["a1", "c1", "d1", "d_legacy", "s1", "t1"]);
    expect(by.threat!.title).toBe("Phishing: acme-login.example");
    expect(by.ct_certificate!.title).toBe("Suspicious certificate issued for: acme-secure.example");
    expect(by.social_monitor!.alert_type).toBe("social_impersonation");
    expect(by.social_monitor!.title).toBe("Possible impersonation on twitter: @acme_support");
    expect(JSON.parse(by.social_monitor!.details)).toMatchObject({ platform: "twitter", handle: "acme_support", score: 0.9 });
    expect(by.app_store_monitor!.alert_type).toBe("app_store_impersonation");
    expect(JSON.parse(by.app_store_monitor!.details)).toMatchObject({ store: "ios", app_id: "222", impersonation_score: 0.8 });
    expect(by.dark_web_monitor!.severity).toBe("critical");
    expect(by.dark_web_monitor!.title).toBe("Ransomware leak: Acme listed by LockBit");
    // RansomLook rows carry the same attribution + licence as the live alert.
    expect(JSON.parse(by.dark_web_monitor!.details)).toMatchObject({
      attribution: RANSOMLOOK_ATTRIBUTION, license: RANSOMLOOK_LICENSE,
    });
    // CT back-link stamped like the live writer.
    expect((raw.prepare("SELECT alert_id FROM ct_certificates WHERE id = 'c1'").all()[0] as { alert_id: string | null }).alert_id)
      .toBeTruthy();
    expect((raw.prepare("SELECT alert_id FROM ct_certificates WHERE id = 'c_benign'").all()[0] as { alert_id: string | null }).alert_id)
      .toBeNull();
    // Kept open by createAlert's own triage (high score, not official).
    expect(by.social_monitor!.status).toBe("new");
    expect(by.app_store_monitor!.status).toBe("new");
  });

  it("a retired-source ransomware row gets neutral wording and no RansomLook attribution", async () => {
    const { raw, env } = rig();
    await backfillAlertsForBrand(env, "b1", 90);
    const row = alertsBySource(raw).find((r) => r.source_id === "d_legacy")!;
    expect(row.title).toBe("Ransomware leak: Acme listed by Akira");
    const summary = (raw.prepare("SELECT summary FROM alerts WHERE source_id = 'd_legacy'").all()[0] as { summary: string }).summary;
    expect(summary).not.toMatch(/RansomLook/);
    expect(summary).toBe("Acme was listed on the Akira leak site.");
    const details = JSON.parse(row.details) as Record<string, unknown>;
    expect(details).not.toHaveProperty("attribution");
    expect(details).not.toHaveProperty("license");
    expect(details.source_name).toBe("ransomware_live");
  });

  it("is idempotent: a re-run files nothing new", async () => {
    const { raw, env } = rig();
    await backfillAlertsForBrand(env, "b1", 90);
    const before = alertsBySource(raw).length;
    const again = await backfillAlertsForBrand(env, "b1", 90);
    expect(again.created).toBe(0);
    expect(again.errors).toBe(0);
    expect(alertsBySource(raw).length).toBe(before);
  });

  it("dedups against a LIVE alert already filed for the same source row", async () => {
    const { raw, env } = rig();
    raw.exec(`INSERT INTO alerts (id, brand_id, user_id, alert_type, severity, title, summary, source_type, source_id)
      VALUES ('live1', 'b1', 'system', 'social_impersonation', 'high', 'x', 'x', 'social_monitor', 's1')`);
    const s = await backfillAlertsForBrand(env, "b1", 90);
    expect(s.by_source.social_profile!.created).toBe(0);
    expect(s.by_source.social_profile!.skipped).toBe(1);
  });
});
