// New urlscanio rows are never auto-enqueued for page capture
// (NO_AUTO_CAPTURE_FEEDS, lib/feedRunner.ts): urlscan.io already holds the
// rendered screenshot. Every other feed's new IdP-family row still is.
import { describe, it, expect } from "vitest";
import { bulkInsertThreats, insertThreat, NO_AUTO_CAPTURE_FEEDS } from "../src/lib/feedRunner";
import { hasSqlite, openDerivedDb, d1FromSqlite } from "./sqlite-d1-harness";
import type { ThreatRow } from "../src/feeds/types";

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
});
