// urlscanio threats are never auto-enqueued for page capture
// (NO_AUTO_CAPTURE_FEEDS, lib/page-capture.ts — enforced inside
// enqueueAutoCaptureStmt, so every automatic path respects it): urlscan.io
// already holds the rendered screenshot. Every other feed's IdP-family row
// still is.
import { describe, it, expect } from "vitest";
import { bulkInsertThreats, insertThreat, NO_AUTO_CAPTURE_FEEDS } from "../src/lib/feedRunner";
import { hasSqlite, openDerivedDb, d1FromSqlite } from "./sqlite-d1-harness";
import type { ThreatRow } from "../src/feeds/types";
import { enqueueAutoCaptures } from "../src/lib/page-capture";
import { tagIdpAfterBrandMatch } from "../src/lib/brandDetect";

const row = (id: string, feed: string, host: string): ThreatRow => ({
  id, source_feed: feed, threat_type: "phishing",
  malicious_url: `https://${host}/login`, malicious_domain: host,
});

describe.skipIf(!hasSqlite())("page-capture auto-enqueue skips urlscanio rows", () => {
  it("bulk path: an IdP-family urlscanio row is inserted but not queued; the same shape from openphish is", async () => {
    expect(NO_AUTO_CAPTURE_FEEDS.has("urlscanio")).toBe(true);
    const raw = openDerivedDb(["threats", "page_captures", "page_capture_targets", "brands"]);
    const db = d1FromSqlite(raw);
    const r = await bulkInsertThreats(db, [
      row("t_us", "urlscanio", "acme-sso.okta.com"),
      row("t_op", "openphish", "globex-sso.okta.com"),
    ]);
    expect(r.itemsNew).toBe(2);
    expect(raw.prepare(`SELECT threat_id FROM page_captures ORDER BY threat_id`).all()).toEqual([{ threat_id: "t_op" }]);
  });

  it("single-row path skips it too", async () => {
    const raw = openDerivedDb(["threats", "page_captures", "page_capture_targets", "brands"]);
    const db = d1FromSqlite(raw);
    expect(await insertThreat(db, row("t_us", "urlscanio", "initech.okta.com"))).toBe(true);
    expect(raw.prepare(`SELECT COUNT(*) AS n FROM page_captures`).get()).toEqual({ n: 0 });
  });

  it("post-brand-match IdP tagging (tagIdpAfterBrandMatch) does not queue a urlscanio threat; an openphish one is", async () => {
    const raw = openDerivedDb(["threats", "page_captures", "page_capture_targets", "brands"]);
    const db = d1FromSqlite(raw);
    // Plain hosts so the insert path tags nothing; the brand match comes later.
    raw.prepare(`INSERT INTO threats (id, source_feed, threat_type, malicious_url, malicious_domain, status)
                 VALUES ('t_us', 'urlscanio', 'phishing', 'https://acme-sso.okta.com/login', 'acme-sso.okta.com', 'active'),
                        ('t_op', 'openphish', 'phishing', 'https://globex-sso.okta.com/login', 'globex-sso.okta.com', 'active')`).run();
    raw.prepare(`UPDATE threats SET impersonated_idp = NULL, technique = NULL`).run();
    for (const [id, host, brand] of [["t_us", "acme-sso.okta.com", "Acme"], ["t_op", "globex-sso.okta.com", "Globex"]] as const) {
      await tagIdpAfterBrandMatch(db,
        { id, malicious_domain: host, malicious_url: `https://${host}/login`, technique: null },
        { name: brand, canonical_domain: `${brand.toLowerCase()}.com` });
    }
    expect(raw.prepare(`SELECT threat_id FROM page_captures ORDER BY threat_id`).all()).toEqual([{ threat_id: "t_op" }]);
  });

  it("enqueueAutoCaptures itself refuses a urlscanio threat (backfill callers)", async () => {
    const raw = openDerivedDb(["threats", "page_captures", "page_capture_targets", "brands"]);
    const db = d1FromSqlite(raw);
    raw.prepare(`INSERT INTO threats (id, source_feed, threat_type, malicious_url, malicious_domain, status)
                 VALUES ('t_us', 'urlscanio', 'phishing', 'https://a.example/x', 'a.example', 'active'),
                        ('t_op', 'openphish', 'phishing', 'https://b.example/x', 'b.example', 'active')`).run();
    const queued = await enqueueAutoCaptures(db, [
      { threatId: "t_us", maliciousUrl: "https://a.example/x" },
      { threatId: "t_op", maliciousUrl: "https://b.example/x" },
    ]);
    expect(queued).toBe(1);
    expect(raw.prepare(`SELECT threat_id FROM page_captures`).all()).toEqual([{ threat_id: "t_op" }]);
    // The alias row is still written (evidence linking), for both.
    expect(raw.prepare(`SELECT COUNT(*) AS n FROM page_capture_targets`).get()).toEqual({ n: 2 });
  });

  it("a refused urlscanio item does not mask another feed's threat on the same target in one call", async () => {
    const raw = openDerivedDb(["threats", "page_captures", "page_capture_targets", "brands"]);
    const db = d1FromSqlite(raw);
    raw.prepare(`INSERT INTO threats (id, source_feed, threat_type, malicious_url, malicious_domain, status)
                 VALUES ('t_us', 'urlscanio', 'phishing', 'https://same.example/login', 'same.example', 'active'),
                        ('t_op', 'openphish', 'phishing', 'https://same.example/login', 'same.example', 'active')`).run();
    const queued = await enqueueAutoCaptures(db, [
      { threatId: "t_us", maliciousUrl: "https://same.example/login", sourceFeed: "urlscanio" },
      { threatId: "t_op", maliciousUrl: "https://same.example/login", sourceFeed: "openphish" },
    ]);
    expect(queued).toBe(1);
    expect(raw.prepare(`SELECT threat_id FROM page_captures`).all()).toEqual([{ threat_id: "t_op" }]);
    // Both are aliased to the target, so the capture's evidence still reaches both.
    expect(raw.prepare(`SELECT COUNT(*) AS n FROM page_capture_targets`).get()).toEqual({ n: 2 });
  });
});
