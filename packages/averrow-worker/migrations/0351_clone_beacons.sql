-- Clone beacon (PR 1 of the feature: schema only, nothing routed yet).
--
-- A customer puts `body{background-image:url(https://averrow.com/r/<token>.gif)}`
-- in its login page's stylesheet. When a cloned / reverse-proxied copy of the
-- page renders in a victim's browser, the image request reaches Averrow with a
-- Referer (or Origin) naming the clone's host. lib/clone-beacon.ts holds the
-- parsing, classification and statement builders.
--
-- Additive only: three new tables, no existing table touched. None of them is
-- a telemetry table, so there is no migrations-telemetry/ mirror
-- (test/telemetry-migration-guard.test.ts lists the telemetry tables).
--
-- Privacy: no raw IP is stored anywhere. clone_beacon_hits.visitor_buckets is
-- a capped count of distinct salted /24 (IPv4) or /48 (IPv6) bucket hashes.
--
-- Deleting a brand cascades to its clone_beacons rows; clone_beacon_hits and
-- clone_beacon_hosts carry no FK and are left orphaned (acceptable: hits age
-- out after 180 days, hosts rows are inert without a beacon).

-- One row per beacon. `id` IS the token (base64url, 22+ chars, from
-- crypto.getRandomValues — generateBeaconToken). allowed_hosts_json is a JSON
-- array of hosts the customer allows to load the beacon (each also covers its
-- subdomains). revoked_at set = the token answers like an unknown one.
CREATE TABLE IF NOT EXISTS clone_beacons (
  id                 TEXT PRIMARY KEY,
  org_id             INTEGER NOT NULL REFERENCES organizations(id),
  brand_id           TEXT NOT NULL REFERENCES brands(id) ON DELETE CASCADE,
  label              TEXT,
  allowed_hosts_json TEXT,
  created_at         TEXT NOT NULL DEFAULT (datetime('now')),
  created_by         TEXT,
  revoked_at         TEXT
);

CREATE INDEX IF NOT EXISTS idx_clone_beacons_org_brand ON clone_beacons(org_id, brand_id);

-- Daily per-host, per-kind hit counters. host '' = request carried no usable
-- Referer / Origin (kind 'no_referrer'). kind 'ignored' = IP literal or
-- non-public name; 'unknown' = the official-domain lookup failed, so the host
-- could not be judged (never claimed as a clone). Written by a coalesced upsert
-- (cloneBeaconHitsUpsertStmt); rows older than 180 days are purged in bounded
-- batches (purgeExpiredCloneBeaconHits).
CREATE TABLE IF NOT EXISTS clone_beacon_hits (
  beacon_id       TEXT NOT NULL,
  host            TEXT NOT NULL,
  day             TEXT NOT NULL,
  kind            TEXT NOT NULL CHECK (kind IN ('clone','official','allowlisted','benign_proxy','no_referrer','ignored','unknown')),
  hits            INTEGER NOT NULL DEFAULT 0,
  first_seen      TEXT NOT NULL,
  last_seen       TEXT NOT NULL,
  visitor_buckets INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (beacon_id, host, day, kind)
);

-- Retention sweep seeks on day.
CREATE INDEX IF NOT EXISTS idx_clone_beacon_hits_day ON clone_beacon_hits(day);

-- Dedupe anchor for "first clone hit" per (org, brand, host): the first
-- INSERT … ON CONFLICT DO NOTHING that changes a row owns the alert / threat
-- for that host (cloneBeaconHostClaimStmt, which also enforces the per-beacon
-- per-UTC-day new-host cap). threat_id / alert_id are filled in by the caller
-- once created.
CREATE TABLE IF NOT EXISTS clone_beacon_hosts (
  org_id            INTEGER NOT NULL,
  brand_id          TEXT NOT NULL,
  host              TEXT NOT NULL,
  beacon_id         TEXT NOT NULL,
  threat_id         TEXT,
  alert_id          TEXT,
  first_seen        TEXT NOT NULL,
  distinct_visitors INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (org_id, brand_id, host)
);

-- Per-beacon per-day new-host cap (COUNT over one beacon's first_seen day).
CREATE INDEX IF NOT EXISTS idx_clone_beacon_hosts_beacon_first_seen ON clone_beacon_hosts(beacon_id, first_seen);
