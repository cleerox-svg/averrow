/**
 * Official-app auto-fill (lib/app-store-official-autofill.ts, migration 0344):
 * selection rules, merge safety, and the internal run (dry run vs apply)
 * against the migration-derived schema.
 */

import { describe, it, expect } from "vitest";
import {
  AUTOFILL_MAX_AASA_LOOKUPS,
  AUTOFILL_MIN_OLDEST_RATINGS,
  decideOfficialCandidate,
  entryForListing,
  safeSellerUrl,
  sellerOnCanonical,
  isCandidateListing,
  isEstablishedDeveloper,
  isOnOfficialApps,
  mergeOfficialApps,
  monthsAgoMs,
  parseAutofillParams,
  parseOfficialApps,
  runOfficialAutofill,
  type CandidateListing,
  type DecisionInput,
  type AutofillDeps,
  type AutofillProgress,
  type OfficialAppEntry,
} from "../src/lib/app-store-official-autofill";
import { d1FromSqlite, hasSqlite, openDerivedDb, type SqliteDb } from "./sqlite-d1-harness";

const NOW = Date.parse("2026-12-02T12:00:00Z");
const STRICT = JSON.stringify({ developer_strict: true, publisher_anchored: true });

function listing(over: Partial<CandidateListing> = {}): CandidateListing {
  return {
    id: "l1", brand_id: "b1", store: "ios", app_id: "111", bundle_id: "com.acme.app",
    app_name: "Acme", developer_name: "Acme Inc.", developer_id: "dev1", seller_url: "https://acme.com",
    rating_count: 50_000, release_date: "2018-01-01T00:00:00Z",
    classification: "suspicious", classification_v2: "legitimate", rule_v2: "S1a", evidence_v2: STRICT,
    ...over,
  };
}

function input(over: Partial<DecisionInput> = {}): DecisionInput {
  return {
    listing: listing(),
    brandTrusted: true,
    brandCanonical: "acme.com",
    officialApps: [],
    impersonationHistory: false,
    impersonationAlert: false,
    takedownHistory: false,
    oldest: { app_id: "111", release_date: "2018-01-01T00:00:00Z", rating_count: 50_000 },
    existingStatus: null,
    nowMs: NOW,
    domainAssociation: "ABCDE12345.com.acme.app",
    ...over,
  };
}

describe("established-developer guard", () => {
  const cutoff = new Date(monthsAgoMs(NOW, 24)).toISOString();

  it("accepts an oldest listing released exactly 24 months ago with exactly 1,000 ratings", () => {
    expect(isEstablishedDeveloper({ app_id: "x", release_date: cutoff, rating_count: AUTOFILL_MIN_OLDEST_RATINGS }, NOW, undefined, DEPS)).toBe(true);
  });
  it("rejects one released a second too recently", () => {
    const late = new Date(monthsAgoMs(NOW, 24) + 1000).toISOString();
    expect(isEstablishedDeveloper({ app_id: "x", release_date: late, rating_count: 5000 }, NOW, undefined, DEPS)).toBe(false);
  });
  it("rejects 999 ratings, null ratings, an unparseable date and no listing", () => {
    expect(isEstablishedDeveloper({ app_id: "x", release_date: cutoff, rating_count: 999 }, NOW, undefined, DEPS)).toBe(false);
    expect(isEstablishedDeveloper({ app_id: "x", release_date: cutoff, rating_count: null }, NOW, undefined, DEPS)).toBe(false);
    expect(isEstablishedDeveloper({ app_id: "x", release_date: "not a date", rating_count: 5000 }, NOW, undefined, DEPS)).toBe(false);
    expect(isEstablishedDeveloper(null, NOW, undefined, DEPS)).toBe(false);
  });
});

describe("candidate selection", () => {
  it("ownership rules and v1 official are candidates; other rules are not", () => {
    for (const rule of ["S1a", "S1b", "S1c", "S1d"]) {
      expect(isCandidateListing({ classification: "suspicious", classification_v2: "legitimate", rule_v2: rule })).toBe(true);
    }
    expect(isCandidateListing({ classification: "official", classification_v2: null, rule_v2: null })).toBe(true);
    expect(isCandidateListing({ classification: "legitimate", classification_v2: null, rule_v2: null })).toBe(false);
    expect(isCandidateListing({ classification: "suspicious", classification_v2: "third_party", rule_v2: "S3e" })).toBe(false);
    expect(isCandidateListing({ classification: "suspicious", classification_v2: "suspicious", rule_v2: "S1u" })).toBe(false);
  });

  it("auto-fills an established, strict, anchored developer on a trusted brand", () => {
    expect(decideOfficialCandidate(input())).toEqual({ action: "auto", reason: "established_strict_developer" });
  });

  it("never returns auto before the domain check: undefined → needs_domain_check, null → review", () => {
    expect(decideOfficialCandidate(input({ domainAssociation: undefined }))).toEqual({ action: "needs_domain_check", reason: "needs_domain_check" });
    expect(decideOfficialCandidate(input({ domainAssociation: null }))).toEqual({ action: "review", reason: "no_domain_association" });
    // An earlier failing check still wins over the pending domain check.
    expect(decideOfficialCandidate(input({ domainAssociation: undefined, brandTrusted: false })).reason).toBe("untrusted_brand");
  });

  it("an untrusted brand goes to review even with perfect evidence", () => {
    expect(decideOfficialCandidate(input({ brandTrusted: false }))).toEqual({ action: "review", reason: "untrusted_brand" });
  });

  it("a blocking (v2 or staff) impersonation history for the developer goes to review", () => {
    expect(decideOfficialCandidate(input({ impersonationHistory: true }))).toEqual({ action: "review", reason: "impersonation_history" });
  });

  it("not strict, not anchored, no evidence or no developer id goes to review", () => {
    const cases = [
      JSON.stringify({ developer_strict: false, publisher_anchored: true }),
      JSON.stringify({ developer_strict: true, publisher_anchored: false }),
      null,
      "{not json",
    ];
    for (const ev of cases) {
      expect(decideOfficialCandidate(input({ listing: listing({ evidence_v2: ev }) }))).toEqual({ action: "review", reason: "not_strict_anchored" });
    }
    expect(decideOfficialCandidate(input({ listing: listing({ developer_id: null }) })).action).toBe("review");
    // A v1-only official row carries no v2 evidence.
    expect(decideOfficialCandidate(input({ listing: listing({ classification: "official", classification_v2: null, rule_v2: null, evidence_v2: null }) })).reason)
      .toBe("not_strict_anchored");
  });

  it("a human-touched impersonation alert or a submitted takedown for the developer goes to review", () => {
    expect(decideOfficialCandidate(input({ impersonationAlert: true }))).toEqual({ action: "review", reason: "impersonation_alert" });
    expect(decideOfficialCandidate(input({ takedownHistory: true }))).toEqual({ action: "review", reason: "takedown_history" });
  });

  it("auto-fill needs a seller URL on the brand's canonical domain (or a subdomain); otherwise review", () => {
    const seller = (seller_url: string | null, brandCanonical: string | null = "acme.com") =>
      decideOfficialCandidate(input({ listing: listing({ seller_url }), brandCanonical }));
    expect(seller("https://www.acme.com/apps").action).toBe("auto");
    expect(seller("http://apps.acme.com").action).toBe("auto");
    for (const url of [null, "https://acme.co", "https://evil-acme.com", "https://acme.com.evil.net", "acme.com",
      "javascript:alert(1)//acme.com", "ftp://acme.com"]) {
      expect(seller(url), String(url)).toEqual({ action: "review", reason: "seller_not_canonical" });
    }
    expect(seller("https://www.acme.com", null).reason).toBe("seller_not_canonical");
    expect(seller("https://acme.com", "www.acme.com").action).toBe("auto");
    // A canonical domain on shared hosting never qualifies.
    expect(seller("https://acme.github.io", "acme.github.io").reason).toBe("seller_not_canonical");
  });

  it("a young or thinly-rated developer goes to review", () => {
    expect(decideOfficialCandidate(input({ oldest: { app_id: "1", release_date: "2026-01-01T00:00:00Z", rating_count: 90_000 } })).reason)
      .toBe("developer_not_established");
    expect(decideOfficialCandidate(input({ oldest: { app_id: "1", release_date: "2015-01-01T00:00:00Z", rating_count: 10 } })).reason)
      .toBe("developer_not_established");
    expect(decideOfficialCandidate(input({ oldest: null })).reason).toBe("developer_not_established");
  });

  it("skips a listing already on official_apps (app id or bundle id, same platform)", () => {
    expect(decideOfficialCandidate(input({ officialApps: [{ platform: "ios", app_id: "111" }] })).reason).toBe("already_official");
    expect(decideOfficialCandidate(input({ officialApps: [{ platform: "IOS", bundle_id: "com.acme.app" }] })).reason).toBe("already_official");
    expect(decideOfficialCandidate(input({ officialApps: [{ platform: "android", app_id: "111" }] })).action).toBe("auto");
  });

  it("never revisits a staff decision; a pending row can still be upgraded", () => {
    expect(decideOfficialCandidate(input({ existingStatus: "rejected" })).reason).toBe("already_decided");
    expect(decideOfficialCandidate(input({ existingStatus: "approved" })).reason).toBe("already_decided");
    expect(decideOfficialCandidate(input({ existingStatus: "pending" })).action).toBe("auto");
  });
});

describe("official_apps merge", () => {
  it("never removes or rewrites existing entries, including unknown shapes", () => {
    const existing: unknown[] = [
      { platform: "ios", app_id: "1", bundle_id: "a", developer_name: "Staff typed" },
      { platform: "android", app_id: "com.x", note: "kept" },
      "odd entry",
    ];
    const add: OfficialAppEntry[] = [
      { platform: "ios", app_id: "1", developer_name: "Different" },
      { platform: "ios", app_id: "2", bundle_id: "a" },
      { platform: "ios", app_id: "3" },
      { platform: "ios", app_id: "3" },
    ];
    const { merged, added } = mergeOfficialApps(existing, add);
    expect(merged.slice(0, 3)).toEqual(existing);
    expect(added).toEqual([{ platform: "ios", app_id: "3" }]);
    expect(merged).toHaveLength(4);
  });

  it("parseOfficialApps refuses non-array JSON (so it is never overwritten)", () => {
    expect(parseOfficialApps(null)).toEqual([]);
    expect(parseOfficialApps("")).toEqual([]);
    expect(parseOfficialApps("[]")).toEqual([]);
    expect(parseOfficialApps("{}")).toBeNull();
    expect(parseOfficialApps("garbage")).toBeNull();
  });

  it("isOnOfficialApps ignores non-object entries", () => {
    expect(isOnOfficialApps([null, 3, "x"], { platform: "ios", app_id: "1" })).toBe(false);
  });

  it("isOnOfficialApps compares bundle ids case-insensitively", () => {
    expect(isOnOfficialApps([{ platform: "ios", bundle_id: "com.Acme.App" }], { platform: "ios", bundle_id: "com.acme.app" })).toBe(true);
    expect(isOnOfficialApps([{ platform: "ios", bundle_id: "com.acme.app" }], { platform: "ios", bundle_id: "COM.ACME.APP" })).toBe(true);
    expect(isOnOfficialApps([{ platform: "android", bundle_id: "com.acme.app" }], { platform: "ios", bundle_id: "com.acme.app" })).toBe(false);
  });

  it("automation writes platform + app_id + bundle_id only; developer_id only for a staff approve", () => {
    const e = entryForListing({ store: " IOS ", app_id: "111", bundle_id: "com.acme.app", developer_id: "dev1" });
    expect(e).toEqual({ platform: "ios", app_id: "111", bundle_id: "com.acme.app" });
    expect(entryForListing({ store: "ios", app_id: "111", bundle_id: null, developer_id: "dev1" }, { includeDeveloperId: true }))
      .toEqual({ platform: "ios", app_id: "111", developer_id: "dev1" });
    // Even when handed a full listing row, developer_name is never copied.
    expect(entryForListing(listing(), { includeDeveloperId: true })).not.toHaveProperty("developer_name");
  });

  it("safeSellerUrl keeps http(s) URLs only", () => {
    expect(safeSellerUrl("https://acme.com/x")).toBe("https://acme.com/x");
    expect(safeSellerUrl("http://acme.com")).toBe("http://acme.com");
    for (const bad of [null, "", "  ", "acme.com", "javascript:alert(1)", "data:text/html,x", "ftp://acme.com", "https://"]) {
      expect(safeSellerUrl(bad), String(bad)).toBeNull();
    }
    expect(sellerOnCanonical("https://ACME.com.", "acme.com")).toBe(true);
  });
});

describe("params", () => {
  it("defaults to a dry run and clamps the limit", () => {
    const p = parseAutofillParams(new URLSearchParams(""));
    expect(p).toEqual({ ok: true, value: { limit: 50, cursor: null, dryRun: true } });
    const q = parseAutofillParams(new URLSearchParams("limit=9999&dry_run=0&cursor=b9"));
    expect(q).toEqual({ ok: true, value: { limit: 200, cursor: "b9", dryRun: false } });
    expect(parseAutofillParams(new URLSearchParams(`cursor=${"x".repeat(129)}`)).ok).toBe(false);
  });
});

// ─── Run against the migration-derived schema ───────────────────

/** AASA stub: every seeded bundle id is vouched for by its brand's domain. */
const AASA_IDS = ["com.acme.main", "com.acme.pay", "com.acme.app", "com.imp", "com.phish", "com.acmegroup"].map((b) => `ABCDE12345.${b}`);
const DEPS: AutofillDeps = { aasa: async () => ({ ok: true, appIds: AASA_IDS, url: "https://acme.com/.well-known/apple-app-site-association" }) };

const TABLES = ["brands", "app_store_listings", "app_store_official_candidates", "alerts", "takedown_requests"];

function seed(db: SqliteDb): void {
  const brand = db.prepare(
    "INSERT INTO brands (id, name, canonical_domain, tier, source, tranco_rank, official_apps) VALUES (?, ?, ?, ?, ?, ?, ?)",
  );
  brand.run("b_acme", "Acme", "acme.com", "monitored", "manual", null,
    JSON.stringify([{ platform: "ios", app_id: "900", bundle_id: "com.acme.old", developer_name: "Acme" }]));
  brand.run("b_phish", "Phishco", "phishco.com", "monitored", "ai_attributed", null, null);
  brand.run("b_tracked", "Tracked", "tracked.com", "tracked", "manual", null, null);
  brand.run("b_imp", "Impco", "impco.com", "monitored", "curated", null, "[]");

  const l0 = db.prepare(`INSERT INTO app_store_listings
    (id, brand_id, store, app_id, bundle_id, app_name, developer_name, developer_id, rating_count, release_date,
     classification, classification_v2, rule_v2, evidence_v2, seller_url)
    VALUES (?, ?, 'ios', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  // Every listing sells from its brand's own site unless a test changes it.
  const sites: Record<string, string> = { b_acme: "https://apps.acme.com/", b_phish: "https://phishco.com",
    b_tracked: "https://tracked.com", b_imp: "https://www.impco.com" };
  const l = { run: (...a: Array<string | number | null>) => l0.run(...a, sites[a[1] as string] ?? null) };
  // Acme: established developer (oldest 2015, 20K ratings) → auto.
  l.run("a1", "b_acme", "101", "com.acme.main", "Acme", "Acme Inc.", "devA", 20_000, "2015-01-01T00:00:00Z", "suspicious", "legitimate", "S1a", STRICT);
  l.run("a2", "b_acme", "102", "com.acme.pay", "Acme Pay", "Acme Inc.", "devA", 5, "2026-10-01T00:00:00Z", "suspicious", "legitimate", "S1c", STRICT);
  // Acme: seller-domain-only S1b, not strict → review.
  l.run("a3", "b_acme", "103", "com.acmegroup", "Acme Group", "Acme Group Holdings", "devB", 30_000, "2014-01-01T00:00:00Z", "suspicious", "legitimate", "S1b",
    JSON.stringify({ developer_strict: false, publisher_anchored: true }));
  // Acme: already on official_apps → skip.
  l.run("a4", "b_acme", "900", "com.acme.old", "Acme Old", "Acme Inc.", "devA", 100, "2016-01-01T00:00:00Z", "official", "official", "S1o", null);
  // Acme: not a candidate (third party).
  l.run("a5", "b_acme", "104", "com.fan", "Acme fan", "Fan", "devF", 1, "2026-01-01T00:00:00Z", "suspicious", "third_party", "S3t", null);
  // Untrusted brand → review.
  l.run("p1", "b_phish", "201", "com.phish", "Phishco", "Phishco Ltd", "devP", 90_000, "2012-01-01T00:00:00Z", "suspicious", "legitimate", "S1a", STRICT);
  // Tracked tier → out of scope.
  l.run("t1", "b_tracked", "301", "com.tracked", "Tracked", "Tracked Inc", "devT", 90_000, "2012-01-01T00:00:00Z", "suspicious", "legitimate", "S1a", STRICT);
  // Impco: the developer has a v2 impersonation verdict for this brand → review.
  l.run("i1", "b_imp", "401", "com.imp", "Impco", "Impco Inc", "devI", 90_000, "2012-01-01T00:00:00Z", "suspicious", "legitimate", "S1a", STRICT);
  l.run("i2", "b_imp", "402", "com.imp.x", "Impco X", "Impco Inc", "devI", 2, "2026-11-01T00:00:00Z", "suspicious", "impersonation", "S3u", null);
}

function alert(db: SqliteDb, id: string, listingId: string, over: Record<string, string | null> = {}): void {
  const cols = { status: "new", assigned_to: null, staff_assigned_to: null, resolution_notes: null, staff_notes: null, ...over };
  db.prepare(`INSERT INTO alerts (id, user_id, brand_id, alert_type, severity, title, summary, source_type, source_id,
      status, assigned_to, staff_assigned_to, resolution_notes, staff_notes)
    SELECT ?, 'u1', brand_id, 'app_store_impersonation', 'high', 't', 's', 'app_store_monitor', id, ?, ?, ?, ?, ?
    FROM app_store_listings WHERE id = ?`)
    .run(id, cols.status, cols.assigned_to, cols.staff_assigned_to, cols.resolution_notes, cols.staff_notes, listingId);
}

function officialApps(db: SqliteDb, id: string): unknown[] {
  const r = db.prepare("SELECT official_apps FROM brands WHERE id = ?").all(id)[0] as { official_apps: string | null };
  return r.official_apps ? (JSON.parse(r.official_apps) as unknown[]) : [];
}

describe.skipIf(!hasSqlite())("runOfficialAutofill", () => {
  it("dry run classifies every candidate and writes nothing", async () => {
    const raw = openDerivedDb(TABLES);
    seed(raw);
    const reclassified: string[] = [];
    const res = await runOfficialAutofill(d1FromSqlite(raw), { limit: 50, cursor: null, dryRun: true },
      async (b) => { reclassified.push(b); }, NOW, undefined, DEPS);
    expect(res.brands_scanned).toBe(3); // b_acme, b_imp, b_phish (tracked excluded)
    expect(res.auto_fill).toBe(2); // a1, a2 (developer established through a1)
    expect(res.review).toBe(3); // a3, p1, i1
    expect(res.skipped_already_official).toBe(1);
    expect(res.by_reason).toMatchObject({
      established_strict_developer: 2, not_strict_anchored: 1, untrusted_brand: 1, impersonation_history: 1, already_official: 1,
    });
    expect(res.candidates_written).toBe(0);
    expect(reclassified).toEqual([]);
    expect(raw.prepare("SELECT COUNT(*) AS n FROM app_store_official_candidates").all()[0]).toEqual({ n: 0 });
    expect(officialApps(raw, "b_acme")).toHaveLength(1);
  });

  it("apply merges auto-fills (keeping existing entries), queues the rest, and is idempotent", async () => {
    const raw = openDerivedDb(TABLES);
    seed(raw);
    const db = d1FromSqlite(raw);
    const reclassified: Array<[string, number]> = [];
    const res = await runOfficialAutofill(db, { limit: 50, cursor: null, dryRun: false },
      async (b, e) => { reclassified.push([b, e.length]); }, NOW, undefined, DEPS);
    expect(res.official_apps_added).toBe(2);
    expect(res.brands_updated).toBe(1);
    expect(res.candidates_written).toBe(5);
    expect(reclassified).toEqual([["b_acme", 2]]);

    const apps = officialApps(raw, "b_acme") as Array<Record<string, string>>;
    expect(apps[0]).toEqual({ platform: "ios", app_id: "900", bundle_id: "com.acme.old", developer_name: "Acme" });
    expect(apps.map((a) => a.app_id)).toEqual(["900", "101", "102"]);
    expect(officialApps(raw, "b_phish")).toEqual([]);
    expect(officialApps(raw, "b_imp")).toEqual([]);

    const rows = raw.prepare("SELECT brand_id, app_id, status, reason FROM app_store_official_candidates ORDER BY app_id").all();
    expect(rows).toEqual([
      { brand_id: "b_acme", app_id: "101", status: "auto_filled", reason: "established_strict_developer" },
      { brand_id: "b_acme", app_id: "102", status: "auto_filled", reason: "established_strict_developer" },
      { brand_id: "b_acme", app_id: "103", status: "pending", reason: "not_strict_anchored" },
      { brand_id: "b_phish", app_id: "201", status: "pending", reason: "untrusted_brand" },
      { brand_id: "b_imp", app_id: "401", status: "pending", reason: "impersonation_history" },
    ].sort((a, b) => a.app_id.localeCompare(b.app_id)));

    // A staff rejection survives a re-run, and nothing is added twice.
    raw.exec("UPDATE app_store_official_candidates SET status = 'rejected' WHERE app_id = '103'");
    const again = await runOfficialAutofill(db, { limit: 50, cursor: null, dryRun: false }, async () => {}, NOW, undefined, DEPS);
    expect(again.official_apps_added).toBe(0);
    expect(again.candidates_written).toBe(0);
    expect(raw.prepare("SELECT status FROM app_store_official_candidates WHERE app_id = '103'").all()[0]).toEqual({ status: "rejected" });
    expect(officialApps(raw, "b_acme")).toHaveLength(3);
  });

  it("only a v2 or staff impersonation verdict blocks; a scanner v1 verdict does not (owner decision 2026-12-02)", async () => {
    const decisionFor401 = async (raw: SqliteDb): Promise<string | undefined> => {
      const res = await runOfficialAutofill(d1FromSqlite(raw), { limit: 50, cursor: null, dryRun: true }, async () => {}, NOW, undefined, DEPS);
      return res.sample.find((x) => x.app_id === "401")?.reason;
    };
    // v1-only impersonation written by the scanner (classified_by 'ai'), v2 not impersonation → auto.
    const v1Only = openDerivedDb(TABLES);
    seed(v1Only);
    v1Only.exec("UPDATE app_store_listings SET classification = 'impersonation', classified_by = 'ai', classification_v2 = 'suspicious' WHERE id = 'i2'");
    expect(await decisionFor401(v1Only)).toBe("established_strict_developer");
    // v1 verdict with no classified_by at all → still not blocking.
    v1Only.exec("UPDATE app_store_listings SET classified_by = NULL WHERE id = 'i2'");
    expect(await decisionFor401(v1Only)).toBe("established_strict_developer");
    // The same verdict set by staff (classified_by 'manual') → review.
    const manual = openDerivedDb(TABLES);
    seed(manual);
    manual.exec("UPDATE app_store_listings SET classification = 'impersonation', classified_by = 'manual', classification_v2 = 'suspicious' WHERE id = 'i2'");
    expect(await decisionFor401(manual)).toBe("impersonation_history");
    // A staff classification of something else does not block.
    manual.exec("UPDATE app_store_listings SET classification = 'suspicious' WHERE id = 'i2'");
    expect(await decisionFor401(manual)).toBe("established_strict_developer");
  });

  it("writes store-issued ids only (no developer_name) to official_apps", async () => {
    const raw = openDerivedDb(TABLES);
    seed(raw);
    await runOfficialAutofill(d1FromSqlite(raw), { limit: 50, cursor: null, dryRun: false }, async () => {}, NOW, undefined, DEPS);
    const added = (officialApps(raw, "b_acme") as Array<Record<string, string>>).slice(1);
    expect(added).toEqual([
      { platform: "ios", app_id: "101", bundle_id: "com.acme.main" },
      { platform: "ios", app_id: "102", bundle_id: "com.acme.pay" },
    ]);
  });

  it("a seller URL off the canonical domain (or not http(s)) is held for review and not stored in evidence", async () => {
    const raw = openDerivedDb(TABLES);
    seed(raw);
    raw.exec("UPDATE app_store_listings SET seller_url = 'https://acme-apps.net' WHERE id = 'a1'");
    raw.exec("UPDATE app_store_listings SET seller_url = 'javascript:alert(1)' WHERE id = 'a2'");
    const res = await runOfficialAutofill(d1FromSqlite(raw), { limit: 50, cursor: null, dryRun: false }, async () => {}, NOW, undefined, DEPS);
    expect(res.official_apps_added).toBe(0);
    const rows = raw.prepare("SELECT app_id, status, reason, evidence FROM app_store_official_candidates WHERE app_id IN ('101','102') ORDER BY app_id")
      .all() as Array<{ app_id: string; status: string; reason: string; evidence: string }>;
    expect(rows.map((r) => [r.app_id, r.status, r.reason])).toEqual([
      ["101", "pending", "seller_not_canonical"], ["102", "pending", "seller_not_canonical"],
    ]);
    expect(JSON.parse(rows[0]!.evidence).seller_url).toBe("https://acme-apps.net");
    expect(JSON.parse(rows[1]!.evidence).seller_url).toBeNull();
  });

  it("only a human-touched impersonation alert, or a human-requested / submitted takedown, on the developer's listings blocks auto-fill", async () => {
    const reasonFor101 = async (mutate: (raw: SqliteDb) => void): Promise<string | undefined> => {
      const raw = openDerivedDb(TABLES);
      seed(raw);
      // A second devA listing for Acme (not itself a candidate) carries the signal.
      raw.prepare(`INSERT INTO app_store_listings (id, brand_id, store, app_id, app_name, developer_name, developer_id, classification)
        VALUES ('a9', 'b_acme', 'ios', '109', 'Acme Lite', 'Acme Inc.', 'devA', 'suspicious')`).run();
      mutate(raw);
      const res = await runOfficialAutofill(d1FromSqlite(raw), { limit: 50, cursor: null, dryRun: true }, async () => {}, NOW, undefined, DEPS);
      return res.sample.find((x) => x.app_id === "101")?.reason;
    };
    const AUTO = "established_strict_developer";
    expect(await reasonFor101(() => {})).toBe(AUTO);
    // Untouched v1 alerts: still 'new', or closed by automation (an `auto:` note).
    expect(await reasonFor101((r) => alert(r, "al1", "a9", { status: "new" }))).toBe(AUTO);
    for (const status of ["false_positive", "resolved"]) {
      expect(await reasonFor101((r) => alert(r, "al1", "a9", { status, resolution_notes: "auto: matches the brand's own app" })), status)
        .toBe(AUTO);
    }
    // A status moved off 'new' without an `auto:` note was a human.
    for (const status of ["acknowledged", "investigating", "dismissed", "resolved"]) {
      expect(await reasonFor101((r) => alert(r, "al1", "a9", { status })), status).toBe("impersonation_alert");
    }
    // acknowledged_at is set only by the staff / tenant alert routes.
    expect(await reasonFor101((r) => {
      alert(r, "al1", "a9", { status: "false_positive", resolution_notes: "auto: x" });
      r.exec("UPDATE alerts SET acknowledged_at = '2026-11-01 00:00:00' WHERE id = 'al1'");
    })).toBe("impersonation_alert");
    // Touched by a human, whatever the status.
    expect(await reasonFor101((r) => alert(r, "al1", "a9", { status: "resolved", resolution_notes: "Confirmed fake, reported" })))
      .toBe("impersonation_alert");
    expect(await reasonFor101((r) => alert(r, "al1", "a9", { status: "new", staff_assigned_to: "u_staff" }))).toBe("impersonation_alert");
    expect(await reasonFor101((r) => alert(r, "al1", "a9", { status: "dismissed", assigned_to: "u_cust" }))).toBe("impersonation_alert");
    expect(await reasonFor101((r) => alert(r, "al1", "a9", { status: "new", staff_notes: "looks real" }))).toBe("impersonation_alert");
    // A touched alert whose source_id is stale still resolves through details (brand, store, app_id).
    expect(await reasonFor101((r) => {
      alert(r, "al1", "a9", { staff_notes: "check" });
      r.exec(`UPDATE alerts SET source_id = 'gone', details = '{"store":"ios","app_id":109}' WHERE id = 'al1'`);
    })).toBe("impersonation_alert");
    // Takedowns block only once actually submitted (submitted_at, or a post-submission status).
    const takedown = (r: SqliteDb, sourceType: string, sourceId: string, status: string, submittedAt: string | null = null) =>
      r.prepare(`INSERT INTO takedown_requests (id, brand_id, target_type, target_value, evidence_summary, source_type, source_id, status, submitted_at)
        VALUES ('td1', 'b_acme', 'mobile_app', 'x', 'e', ?, ?, ?, ?)`).run(sourceType, sourceId, status, submittedAt);
    // A Sparrow draft nobody requested, or a never-submitted failed / expired row: not blocking.
    for (const status of ["draft", "failed", "expired"]) {
      expect(await reasonFor101((r) => takedown(r, "app_store", "a9", status)), status).toBe(AUTO);
    }
    // Requested by a human (status or requested_by), or submitted and beyond.
    for (const status of ["requested", "submitted", "pending_response", "taken_down"]) {
      expect(await reasonFor101((r) => takedown(r, "app_store", "a9", status)), status).toBe("takedown_history");
    }
    expect(await reasonFor101((r) => {
      takedown(r, "app_store", "a9", "draft");
      r.exec("UPDATE takedown_requests SET requested_by = 'u_cust' WHERE id = 'td1'");
    })).toBe("takedown_history");
    expect(await reasonFor101((r) => takedown(r, "app_store_listing", "a9", "failed", "2026-11-01 10:00:00"))).toBe("takedown_history");
    expect(await reasonFor101((r) => {
      alert(r, "al1", "a9", { status: "resolved", resolution_notes: "auto: x" });
      takedown(r, "alert", "al1", "submitted", "2026-11-01 10:00:00");
    })).toBe("takedown_history");
    expect(await reasonFor101((r) => { alert(r, "al1", "a9"); takedown(r, "alert", "al1", "draft"); })).toBe(AUTO);
    // Another developer's touched alert / submitted takedown does not block devA.
    expect(await reasonFor101((r) => { alert(r, "al1", "a5", { staff_notes: "x" }); takedown(r, "app_store", "a5", "submitted", "2026-11-01"); }))
      .toBe(AUTO);
  });

  it("auto-fill needs the bundle id in the canonical domain's AASA file; the matched appID goes in evidence", async () => {
    const run = async (deps: AutofillDeps, dryRun = false) => {
      const raw = openDerivedDb(TABLES);
      seed(raw);
      const res = await runOfficialAutofill(d1FromSqlite(raw), { limit: 50, cursor: null, dryRun }, async () => {}, NOW, undefined, deps);
      return { raw, res };
    };
    // No lookup wired, a failed fetch, a lookup that throws, or a file not naming the bundle → review.
    for (const deps of [{}, { aasa: async () => ({ ok: false as const, reason: "http_404" }) },
      { aasa: async () => { throw new Error("boom"); } },
      { aasa: async () => ({ ok: true as const, appIds: ["ABCDE12345.com.acme.other", "com.acme.main"], url: "u" }) }] as AutofillDeps[]) {
      const { res } = await run(deps, true);
      expect(res.by_reason.no_domain_association).toBe(2);
      expect(res.auto_fill).toBe(0);
    }
    // Case-insensitive bundle compare; only 101's bundle is vouched for.
    const calls: string[] = [];
    const { raw, res } = await run({ aasa: async (c) => { calls.push(c); return { ok: true, appIds: ["ABCDE12345.COM.ACME.MAIN"], url: "u" }; } });
    expect(res.auto_fill).toBe(1);
    expect(res.by_reason.no_domain_association).toBe(1);
    expect(calls).toEqual(["acme.com"]); // once per brand, only for brands with a would-be auto-fill
    const ev = JSON.parse((raw.prepare("SELECT evidence FROM app_store_official_candidates WHERE app_id = '101'").all()[0] as { evidence: string }).evidence);
    expect(ev.domain_association).toBe("ABCDE12345.COM.ACME.MAIN");
    const r102 = raw.prepare("SELECT status, reason FROM app_store_official_candidates WHERE app_id = '102'").all();
    expect(r102).toEqual([{ status: "pending", reason: "no_domain_association" }]);
  });

  it("the domain check applies to iOS only (another store → review, no lookup) and is bounded per run", async () => {
    const raw = openDerivedDb(TABLES);
    seed(raw);
    raw.exec("UPDATE app_store_listings SET store = 'android', rating_count = 50000, release_date = '2015-01-01' WHERE id = 'a2'");
    const calls: string[] = [];
    const deps: AutofillDeps = { aasa: async (c) => { calls.push(c); return { ok: true, appIds: AASA_IDS, url: "u" }; } };
    const res = await runOfficialAutofill(d1FromSqlite(raw), { limit: 50, cursor: null, dryRun: false }, async () => {}, NOW, undefined, deps);
    expect(res.auto_fill).toBe(1);
    const ev = raw.prepare("SELECT app_id, reason, evidence FROM app_store_official_candidates WHERE app_id = '102'").all() as Array<{ reason: string; evidence: string }>;
    expect(ev[0]!.reason).toBe("no_domain_association");
    expect(JSON.parse(ev[0]!.evidence).domain_check).toBe("not_ios");

    // Bound: AUTOFILL_MAX_AASA_LOOKUPS brands per run; the rest are deferred to review.
    const big = openDerivedDb(TABLES);
    const n = AUTOFILL_MAX_AASA_LOOKUPS + 3;
    for (let i = 0; i < n; i++) {
      const id = `b${String(i).padStart(3, "0")}`;
      big.prepare("INSERT INTO brands (id, name, canonical_domain, tier, source) VALUES (?, ?, ?, 'monitored', 'manual')").run(id, id, `${id}.com`);
      big.prepare(`INSERT INTO app_store_listings (id, brand_id, store, app_id, bundle_id, app_name, developer_name, developer_id, rating_count,
          release_date, classification, classification_v2, rule_v2, evidence_v2, seller_url)
        VALUES (?, ?, 'ios', ?, ?, 'App', 'Dev', ?, 9000, '2015-01-01', 'suspicious', 'legitimate', 'S1a', ?, ?)`)
        .run(`l${i}`, id, `${i}`, `com.x${i}`, `dev${i}`, STRICT, `https://${id}.com`);
    }
    let lookups = 0;
    const res2 = await runOfficialAutofill(d1FromSqlite(big), { limit: 200, cursor: null, dryRun: true }, async () => {}, NOW, undefined,
      { aasa: async () => { lookups++; return { ok: false, reason: "http_404" }; } });
    expect(lookups).toBe(AUTOFILL_MAX_AASA_LOOKUPS);
    expect(res2.by_reason.no_domain_association).toBe(n);
  });

  it("a release that fails after a failed merge is recorded with the claim id", async () => {
    const raw = openDerivedDb(TABLES);
    seed(raw);
    raw.exec(`UPDATE brands SET official_apps = '{"legacy":true}' WHERE id = 'b_acme'`);
    const inner = d1FromSqlite(raw);
    const db = new Proxy(inner, {
      get(target, prop, recv) {
        if (prop === "prepare") return (sql: string) => {
          if (/SET status = 'pending', decided_by = NULL/.test(sql)) throw new Error("no such table: release_boom");
          return target.prepare(sql);
        };
        return Reflect.get(target, prop, recv) as unknown;
      },
    });
    const progress: AutofillProgress = { added: [], errors: [] };
    const res = await runOfficialAutofill(db, { limit: 50, cursor: null, dryRun: false }, async () => {}, NOW, progress, DEPS);
    expect(res.brand_errors).toEqual([{ brand_id: "b_acme", error: "invalid_json" }]);
    expect(progress.errors).toHaveLength(1);
    expect(progress.errors[0]!.error).toMatch(/^claims left auto_filled \(claim [0-9a-f-]+\): release failed: no such table: release_boom$/);
  });

  it("a rejected / removed app's developer sends the developer's other apps for the brand to review", async () => {
    const raw = openDerivedDb(TABLES);
    seed(raw);
    raw.exec(`INSERT INTO app_store_official_candidates (id, brand_id, platform, app_id, developer_id, reason, status)
              VALUES ('cx', 'b_acme', 'ios', '777', 'devA', 'removed_from_official_apps', 'rejected')`);
    const res = await runOfficialAutofill(d1FromSqlite(raw), { limit: 50, cursor: null, dryRun: true }, async () => {}, NOW, undefined, DEPS);
    expect(res.sample.filter((x) => x.brand_id === "b_acme" && ["101", "102"].includes(x.app_id)).map((x) => x.reason))
      .toEqual(["developer_rejected", "developer_rejected"]);
    // Another brand, or another developer, is unaffected.
    raw.exec("UPDATE app_store_official_candidates SET developer_id = 'devZ' WHERE id = 'cx'");
    const res2 = await runOfficialAutofill(d1FromSqlite(raw), { limit: 50, cursor: null, dryRun: true }, async () => {}, NOW, undefined, DEPS);
    expect(res2.auto_fill).toBe(2);
  });

  it("a merge that throws releases the claims and records the error; the run continues", async () => {
    const raw = openDerivedDb(TABLES);
    seed(raw);
    const inner = d1FromSqlite(raw);
    const db = new Proxy(inner, {
      get(target, prop, recv) {
        if (prop === "prepare") {
          return (sql: string) => {
            if (/^\s*UPDATE brands SET official_apps/.test(sql)) throw new Error("D1_ERROR: no such table: boom");
            return target.prepare(sql);
          };
        }
        return Reflect.get(target, prop, recv) as unknown;
      },
    });
    const progress: AutofillProgress = { added: [], errors: [] };
    const res = await runOfficialAutofill(db, { limit: 50, cursor: null, dryRun: false }, async () => {}, NOW, progress, DEPS);
    expect(progress.errors).toEqual([{ brand_id: "b_acme", error: "D1_ERROR: no such table: boom" }]);
    expect(res.brand_errors).toEqual([{ brand_id: "b_acme", error: "merge_threw" }]);
    expect(raw.prepare("SELECT app_id, status FROM app_store_official_candidates WHERE app_id IN ('101','102') ORDER BY app_id").all())
      .toEqual([{ app_id: "101", status: "pending" }, { app_id: "102", status: "pending" }]);
    expect(progress.added).toEqual([]);
  });

  it("a lost-response merge (committed, then retried) still audits and reclassifies its entries", async () => {
    const raw = openDerivedDb(TABLES);
    seed(raw);
    const inner = d1FromSqlite(raw);
    let lost = false;
    const db = new Proxy(inner, {
      get(target, prop, recv) {
        if (prop === "prepare") {
          return (sql: string) => {
            const stmt = target.prepare(sql);
            if (!/^\s*UPDATE brands SET official_apps/.test(sql)) return stmt;
            const wrap = (s: D1PreparedStatement): D1PreparedStatement => new Proxy(s, {
              get(t, p2, r2) {
                if (p2 === "bind") return (...a: unknown[]) => wrap(t.bind(...a));
                if (p2 === "run") return async () => {
                  const out = await t.run();
                  if (!lost) { lost = true; throw new Error("Network connection lost"); }
                  return out;
                };
                return Reflect.get(t, p2, r2) as unknown;
              },
            });
            return wrap(stmt);
          };
        }
        return Reflect.get(target, prop, recv) as unknown;
      },
    });
    const progress: AutofillProgress = { added: [], errors: [] };
    const reclassified: string[] = [];
    await runOfficialAutofill(db, { limit: 50, cursor: null, dryRun: false }, async (_b, e) => { reclassified.push(...e.map((x) => x.app_id ?? "")); },
      NOW, progress, DEPS);
    expect(lost).toBe(true);
    expect(progress.added.map((a) => a.app_id)).toEqual(["101", "102"]);
    expect(reclassified).toEqual(["101", "102"]);
    expect((officialApps(raw, "b_acme") as Array<Record<string, string>>).map((a) => a.app_id)).toEqual(["900", "101", "102"]);
  });

  it("claim-then-merge: a concurrent staff reject wins; only claimed rows are merged", async () => {
    const raw = openDerivedDb(TABLES);
    seed(raw);
    raw.exec(`INSERT INTO app_store_official_candidates (id, brand_id, platform, app_id, reason, status)
              VALUES ('c101', 'b_acme', 'ios', '101', 'developer_not_established', 'pending')`);
    const inner = d1FromSqlite(raw);
    let rejected = false;
    // Staff reject c101 between the run's read and its claim.
    const db = new Proxy(inner, {
      get(target, prop, recv) {
        if (prop === "batch") {
          return async (stmts: D1PreparedStatement[]) => {
            if (!rejected) { rejected = true; raw.exec("UPDATE app_store_official_candidates SET status = 'rejected', decided_by = 'u_staff' WHERE id = 'c101'"); }
            return target.batch(stmts);
          };
        }
        return Reflect.get(target, prop, recv) as unknown;
      },
    });
    const progress: AutofillProgress = { added: [], errors: [] };
    const res = await runOfficialAutofill(db, { limit: 50, cursor: null, dryRun: false }, async () => {}, NOW, progress, DEPS);
    expect(res.claims_lost).toBe(1);
    expect(res.official_apps_added).toBe(1);
    expect((officialApps(raw, "b_acme") as Array<Record<string, string>>).map((a) => a.app_id)).toEqual(["900", "102"]);
    expect(raw.prepare("SELECT status, decided_by FROM app_store_official_candidates WHERE id = 'c101'").all())
      .toEqual([{ status: "rejected", decided_by: "u_staff" }]);
    expect(progress.added).toEqual([{ brand_id: "b_acme", platform: "ios", app_id: "102" }]);
  });

  it("a failed merge releases the claims back to pending", async () => {
    const raw = openDerivedDb(TABLES);
    seed(raw);
    raw.exec(`UPDATE brands SET official_apps = '{"legacy":true}' WHERE id = 'b_acme'`);
    await runOfficialAutofill(d1FromSqlite(raw), { limit: 50, cursor: null, dryRun: false }, async () => {}, NOW, undefined, DEPS);
    expect(raw.prepare("SELECT app_id, status, decided_by FROM app_store_official_candidates WHERE app_id IN ('101','102') ORDER BY app_id").all())
      .toEqual([{ app_id: "101", status: "pending", decided_by: null }, { app_id: "102", status: "pending", decided_by: null }]);
  });

  it("a run that throws part-way leaves what it added in progress", async () => {
    const raw = openDerivedDb(TABLES);
    seed(raw);
    const progress: AutofillProgress = { added: [], errors: [] };
    await expect(runOfficialAutofill(d1FromSqlite(raw), { limit: 50, cursor: null, dryRun: false },
      async () => { throw new Error("reclassify failed"); }, NOW, progress, DEPS)).rejects.toThrow("reclassify failed");
    expect(progress.added.map((a) => a.app_id)).toEqual(["101", "102"]);
  });

  it("upgrades a pending candidate to auto_filled once the developer qualifies", async () => {
    const raw = openDerivedDb(TABLES);
    seed(raw);
    raw.exec(`INSERT INTO app_store_official_candidates (id, brand_id, platform, app_id, reason, status)
              VALUES ('c0', 'b_acme', 'ios', '101', 'developer_not_established', 'pending')`);
    await runOfficialAutofill(d1FromSqlite(raw), { limit: 50, cursor: null, dryRun: false }, async () => {}, NOW, undefined, DEPS);
    expect(raw.prepare("SELECT id, status, decided_by FROM app_store_official_candidates WHERE app_id = '101'").all())
      .toEqual([{ id: "c0", status: "auto_filled", decided_by: "system:autofill" }]);
  });

  it("a re-run upgrades a pending no_domain_association candidate once the AASA file names it (via the www hop)", async () => {
    const raw = openDerivedDb(TABLES);
    seed(raw);
    const db = d1FromSqlite(raw);
    // First run: the canonical domain had no file → both held for review.
    await runOfficialAutofill(db, { limit: 50, cursor: null, dryRun: false }, async () => {}, NOW, undefined,
      { aasa: async () => ({ ok: false, reason: "http_404,http_404" }) });
    expect(raw.prepare("SELECT app_id, status, reason FROM app_store_official_candidates WHERE app_id IN ('101','102') ORDER BY app_id").all())
      .toEqual([
        { app_id: "101", status: "pending", reason: "no_domain_association" },
        { app_id: "102", status: "pending", reason: "no_domain_association" },
      ]);
    // Second run: the file is now found through the canonical -> www hop.
    const progress: AutofillProgress = { added: [], errors: [] };
    const res = await runOfficialAutofill(db, { limit: 50, cursor: null, dryRun: false }, async () => {}, NOW, progress, {
      aasa: async () => ({
        ok: true, appIds: AASA_IDS,
        url: "https://www.acme.com/.well-known/apple-app-site-association",
        redirectedFrom: "https://acme.com/.well-known/apple-app-site-association",
      }),
    });
    expect(res.auto_fill).toBe(2);
    expect(progress.added.map((a) => a.app_id)).toEqual(["101", "102"]);
    const rows = raw.prepare("SELECT app_id, status, reason, evidence FROM app_store_official_candidates WHERE app_id IN ('101','102') ORDER BY app_id")
      .all() as Array<{ app_id: string; status: string; reason: string; evidence: string }>;
    expect(rows.map((r) => [r.app_id, r.status, r.reason])).toEqual([
      ["101", "auto_filled", "established_strict_developer"],
      ["102", "auto_filled", "established_strict_developer"],
    ]);
    expect(JSON.parse(rows[0]!.evidence).aasa_source).toEqual({
      url: "https://www.acme.com/.well-known/apple-app-site-association",
      redirected_from: "https://acme.com/.well-known/apple-app-site-association",
    });
  });

  it("audit progress lists only entries actually new on this run; already-present ones are counted apart", async () => {
    const raw = openDerivedDb(TABLES);
    seed(raw);
    const inner = d1FromSqlite(raw);
    let raced = false;
    // A concurrent staff edit adds 101 between the run's read and its merge.
    const db = new Proxy(inner, {
      get(target, prop, recv) {
        if (prop === "prepare") {
          return (sql: string) => {
            if (!raced && /^\s*SELECT official_apps FROM brands WHERE id = \?/.test(sql)) {
              raced = true;
              raw.exec(`UPDATE brands SET official_apps = json_insert(official_apps, '$[#]', json('{"platform":"ios","app_id":"101"}')) WHERE id = 'b_acme'`);
            }
            return target.prepare(sql);
          };
        }
        return Reflect.get(target, prop, recv) as unknown;
      },
    });
    const progress: AutofillProgress = { added: [], errors: [] };
    const reclassified: string[] = [];
    const res = await runOfficialAutofill(db, { limit: 50, cursor: null, dryRun: false },
      async (_b, e) => { reclassified.push(...e.map((x) => x.app_id ?? "")); }, NOW, progress, DEPS);
    expect(raced).toBe(true);
    expect(progress.added).toEqual([{ brand_id: "b_acme", platform: "ios", app_id: "102" }]);
    expect(progress.alreadyPresent).toBe(1);
    expect(res.official_apps_added).toBe(1);
    expect(res.already_present).toBe(1);
    expect(reclassified).toEqual(["101", "102"]);
    expect((officialApps(raw, "b_acme") as Array<Record<string, string>>).map((a) => a.app_id)).toEqual(["900", "101", "102"]);
  });

  it("leaves a brand with non-array official_apps untouched and reports it", async () => {
    const raw = openDerivedDb(TABLES);
    seed(raw);
    raw.exec(`UPDATE brands SET official_apps = '{"legacy":true}' WHERE id = 'b_acme'`);
    const res = await runOfficialAutofill(d1FromSqlite(raw), { limit: 50, cursor: null, dryRun: false }, async () => {}, NOW, undefined, DEPS);
    expect(res.brand_errors).toEqual([{ brand_id: "b_acme", error: "invalid_json" }]);
    const row = raw.prepare("SELECT official_apps FROM brands WHERE id = 'b_acme'").all()[0];
    expect(row).toEqual({ official_apps: '{"legacy":true}' });
    expect(raw.prepare("SELECT COUNT(*) AS n FROM app_store_official_candidates WHERE status = 'auto_filled'").all()[0]).toEqual({ n: 0 });
  });

  it("pages by brand id", async () => {
    const raw = openDerivedDb(TABLES);
    seed(raw);
    const db = d1FromSqlite(raw);
    const p1 = await runOfficialAutofill(db, { limit: 2, cursor: null, dryRun: true }, async () => {}, NOW, undefined, DEPS);
    expect(p1.brands_scanned).toBe(2);
    expect(p1.next_cursor).toBe("b_imp");
    expect(p1.done).toBe(false);
    const p2 = await runOfficialAutofill(db, { limit: 2, cursor: p1.next_cursor, dryRun: true }, async () => {}, NOW, undefined, DEPS);
    expect(p2.brands_scanned).toBe(1);
    expect(p2.done).toBe(true);
    expect(p2.next_cursor).toBeNull();
  });
});
