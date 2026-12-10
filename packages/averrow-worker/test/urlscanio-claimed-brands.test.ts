// feeds/urlscanio.ts poisoning guard against a real migrated schema: the
// `brand_claimed` flag (lib/safeDomains.ts BRAND_CLAIMED_SQL) marks a brand
// held by an org (org_brands) or on the STAFF watchlist (monitored_brands,
// removed_at NULL, added_by a non-client user — never the public monitor's
// self_service rows) whatever its source, and every probe is an index seek.
import { describe, it, expect } from "vitest";
import { hasSqlite, openMigratedDb, d1FromSqlite, type SqliteDb } from "./sqlite-d1-harness";
import { BRAND_CLAIMED_SQL, loadOfficialDomainMatches } from "../src/lib/safeDomains";
import { dropBrandOwnedHosts } from "../src/feeds/urlscanio";
import type { ThreatRow } from "../src/feeds/types";

function seed(raw: SqliteDb) {
  raw.exec("PRAGMA foreign_keys = OFF");
  const b = raw.prepare(`INSERT INTO brands (id, name, canonical_domain, source, tier, tranco_rank) VALUES (?, ?, ?, ?, ?, ?)`);
  b.run("b_claimed", "Acme", "acme.test", "public_assess", "monitored", null);      // converted lead, org holds it
  b.run("b_watch", "Watched", "watched.test", "self_service", "tracked", null);     // staff watchlist
  b.run("b_removed", "Removed", "removed.test", "public_assess", "tracked", null);   // watchlist row removed
  b.run("b_assess", "Assessed", "assessed.test", "public_assess", "tracked", null); // unclaimed
  b.run("b_null", "Analyst", "icloudflnd.test", null, "tracked", null);             // NULL-source analyst brand
  b.run("b_tranco", "Cloudfare", "cloudfare.test", "tranco", "tracked", 55323);     // catalog typosquat
  b.run("b_curated", "Curated", "curated.test", "curated", "tracked", null);        // trusted
  b.run("b_selfsvc", "SelfSvc", "selfsvc.test", "self_service", "tracked", null);   // public-monitor row
  b.run("b_client", "ClientAdd", "clientadd.test", "self_service", "tracked", null); // added by a client user
  const u = raw.prepare(`INSERT INTO users (id, email, name, role, status) VALUES (?, ?, ?, ?, 'active')`);
  u.run("u1", "staff@example.test", "Staff", "super_admin");
  u.run("u2", "analyst@example.test", "Analyst", "analyst");
  u.run("u_client", "client@example.test", "Client", "client");
  raw.prepare(`INSERT INTO org_brands (org_id, brand_id) VALUES (1, 'b_claimed')`).run();
  const m = raw.prepare(`INSERT INTO monitored_brands (brand_id, tenant_id, added_by, removed_at) VALUES (?, '__internal__', 'u1', ?)`);
  m.run("b_watch", null);
  m.run("b_removed", "2026-11-01 00:00:00");
  const m2 = raw.prepare(`INSERT INTO monitored_brands (brand_id, tenant_id, added_by, removed_at) VALUES (?, '__internal__', ?, NULL)`);
  m2.run("b_selfsvc", "self_service");   // no such user: the unauthenticated public monitor's shape
  m2.run("b_client", "u_client");
}

const row = (host: string): ThreatRow => ({
  id: `t_${host}`, source_feed: "urlscanio", threat_type: "phishing",
  malicious_url: `https://${host}/login`, malicious_domain: host,
});

describe.skipIf(!hasSqlite())("urlscanio guard — claimed brands (real schema)", () => {
  it("computes brand_claimed only when asked, from org_brands / monitored_brands", async () => {
    const raw = openMigratedDb();
    seed(raw);
    const db = d1FromSqlite(raw);
    const hosts = ["acme.test", "watched.test", "removed.test", "assessed.test", "selfsvc.test", "clientadd.test"];
    const claimed = Object.fromEntries((await loadOfficialDomainMatches(db, hosts, { withClaimed: true }))
      .map((r) => [r.brand_id, Number(r.brand_claimed)]));
    expect(claimed).toEqual({ b_claimed: 1, b_watch: 1, b_removed: 0, b_assess: 0, b_selfsvc: 0, b_client: 0 });
    const plain = await loadOfficialDomainMatches(db, hosts);
    expect(plain.every((r) => Number(r.brand_claimed) === 0)).toBe(true);
  });

  it("skips claimed (any source) and trusted brands; keeps unclaimed public_assess, NULL-source and Tranco typosquat brands", async () => {
    const raw = openMigratedDb();
    seed(raw);
    const hosts = ["acme.test", "portal.acme.test", "watched.test", "removed.test", "assessed.test",
      "icloudflnd.test", "cloudfare.test", "curated.test", "selfsvc.test", "clientadd.test"];
    const { kept, skipped } = await dropBrandOwnedHosts(d1FromSqlite(raw), hosts.map(row));
    expect(kept.map((r) => r.malicious_domain).sort())
      .toEqual(["assessed.test", "clientadd.test", "cloudfare.test", "icloudflnd.test", "removed.test", "selfsvc.test"]);
    expect(skipped).toBe(4);
  });

  it("both claim probes are index seeks", () => {
    const raw = openMigratedDb();
    const plan = (raw.prepare(`EXPLAIN QUERY PLAN SELECT ${BRAND_CLAIMED_SQL} FROM brands b WHERE b.canonical_domain = ?`)
      .all("acme.test") as Array<{ detail: string }>).map((r) => r.detail).join(" | ");
    expect(plan).toMatch(/SEARCH ob USING (COVERING )?INDEX \w+ \(brand_id=\?\)/);
    expect(plan).toMatch(/SEARCH mb USING (INDEX|PRIMARY KEY|INDEX sqlite_autoindex_monitored_brands_1) .*\(brand_id=\?\)/);
    expect(plan).toMatch(/SEARCH u USING (INTEGER PRIMARY KEY|INDEX sqlite_autoindex_users_1|PRIMARY KEY) \(\w+=\?\)/);
    expect(plan).not.toMatch(/SCAN (ob|mb|u)\b/);
  });
});
