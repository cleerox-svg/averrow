# Threat Feed Integrations

Averrow ingests threat intelligence from ~56 external feeds split across three categories: **ingest feeds** (42) that create new threat records (three of these — CISA KEV, NVD CVE, and EPSS — write aggregated insight digests to `agent_outputs` instead, see below), **social feeds** (4) that populate `social_mentions`, and **enrichment feeds** (10) that annotate existing threats. This document covers the feed architecture, individual feed integrations, and operational patterns.

## Source Files

- **Feed modules:** `packages/averrow-worker/src/feeds/`
- **Feed runner:** `packages/averrow-worker/src/lib/feedRunner.ts`
- **Feed types:** `packages/averrow-worker/src/feeds/types.ts`
- **Feed handlers (API):** `packages/averrow-worker/src/handlers/feeds.ts`
- **Legacy adapters:** `packages/averrow-worker/src/threat-feeds.ts`
- **Scoring logic:** `packages/averrow-worker/src/lib/threatScoring.ts`

## Feed Module Interface

Every feed implements the `FeedModule` interface defined in `packages/averrow-worker/src/feeds/types.ts`:

```typescript
interface FeedModule {
  ingest(ctx: FeedContext): Promise<FeedResult>;
}

interface FeedContext {
  env: Env;
  feedName: string;
  feedUrl: string;
}

interface FeedResult {
  itemsFetched: number;
  itemsNew: number;
  itemsDuplicate: number;
  itemsError: number;
}
```

## Feed Ingestion Pipeline

### Execution Flow

1. **Cron trigger** — Ingest, social, and enrichment feeds run from the hourly orchestrator tick (`7 * * * *`) inside `runThreatFeedScan()`. The `*/5 * * * *` Navigator cron does not ingest feeds — it only owns DNS resolution, cube refresh, and KV cache warming. See `CLAUDE.md §6` for the full agent mesh schedule.
2. **Feed selection** — `runAllFeeds()` reads `feed_configs` from D1 to determine which feeds are due based on their configured interval
3. **Per-feed execution** — Each feed module's `ingest()` function is called, at most `FEED_CONCURRENCY` (4) at a time. Every pull is wall-clock capped (`lib/feedRunner.ts`, 2026-11-09): `FEED_RUN_TIMEOUT_MS` = 120 s by default, with per-feed overrides in `FEED_RUN_TIMEOUT_OVERRIDES_MS` for the feeds whose normal pulls run longer (`taxii_otx` 600 s, `sslbl` 480 s, `typosquat_scanner` 270 s, `c2_intel_feeds` 240 s, `ct_logs` / `otx_alienvault` 180 s; sized from 14 days of successful `feed_pull_history` durations). On timeout the slot is freed, the pull is abandoned (it keeps running in the background — feed modules take no abort signal) and its `feed_pull_history` row is finalized `failed` with `timed out after Ns — pull abandoned`, and the breaker gets the same penalty as a thrown failure (a feed that has never succeeded has no `feed_status` row yet; the penalty creates it, as the reaper's does, and — the row being born `healthy` — sends the usual "Feed degraded" notification). The whole pool also has a hard budget, `FEED_POOL_BUDGET_MS` = 10 min from dispatch start: feeds start longest-timeout first, a feed's timeout is clipped to what is left of the budget (a clipped timeout finalizes the row with `… at the feed-pool deadline …` but does **not** penalize the breaker, unless the clipped allowance was meaningful — at least `hangEvidenceMinMs` = min(the feed's own timeout, 120 s) — AND the feed's previous pull also timed out with such an allowance (read back from its `timed out after Ns` error text): a clipped allowance is always short of the feed's own timeout, so two meaningful timeouts in a row are what show a real hang, and a feed clipped on every tick that hangs every time still backs off and reaches auto-pause, while a short squeeze — e.g. `surbl` (normal pulls up to 300 s) left ~60 s by the tick deadline after a slow ingest — never penalizes, however often it repeats; a shortfall of at most `FEED_TIMEOUT_CLIP_TOLERANCE_MS` (5 s) is not a clip, so `taxii_otx`, whose 600 s override equals the pool budget, keeps its full allowance once the clock has moved), and a due feed is not started with less than `FEED_POOL_MIN_START_MS` (30 s) left — it stays due for the next tick (`feedsDeferred`). So `runAllFeeds` always returns and Sentinel / enrichment always get a chance to run. The sequential enrichment loop (`runAllEnrichmentFeeds`, which runs after the pool in the same `:07` invocation) uses the same per-pull cap, reusing `runFeedWithTimeout`, with enrichment overrides in the same map: `surbl` 300 s, `virustotal` 270 s (its module also has a 4-min `PULL_BUDGET_MS`), `google_safe_browsing` 150 s; `spamhaus_dbl`, `abuseipdb` and `circl_pdns` stay on the 120 s default. The loop has its own budget, `ENRICHMENT_LOOP_BUDGET_MS` = 6 min, and the orchestrator also caps it at `event.scheduledTime + ENRICHMENT_TICK_DEADLINE_MS` (12 min, `enrichmentDeadlineForTick`). The invocation has a 15-min wall limit and the pool can end as late as ~12.5 min, so after a slow ingest it is enrichment that gets deferred to the next tick, not the rest of the tick. The same clip, defer and penalty rules apply, with `… at the enrichment deadline …` in the error. The sequential social loop (`runAllSocialFeeds`, right after enrichment) is capped the same way: every pull on the 120 s default (14-day max: github 69 s, mastodon 44 s, telegram 9 s), its own `SOCIAL_LOOP_BUDGET_MS` = 3 min, and the same `scheduledTime + 12 min` tick deadline, so after a slow ingest or enrichment the social feeds are deferred and the rest of the tick (enrichment pipeline, brand match, Sentinel, agent dispatch) always gets a chance to run in the last ~3 min (`… at the social deadline …`). The orchestrator logs `feedsTimedOut` / `feedsDeferred` for all three loops (`threat_feed_scan_feeds`, `threat_feed_scan_enrichment_feeds`, `threat_feed_scan_social_feeds`). GreyNoise / SecLookup / Pulsedive never enter this loop (`DEDICATED_ENRICHMENT_FEEDS`; their dedicated crons call `dispatchEnrichmentFeed` → `runFeed` and keep their own per-run budget guards). `runFeed`'s own finalizes are guarded (`status <> 'failed'` on success, `status = 'partial'` on failure), so a late outcome of an abandoned (or reaped) pull never overwrites the row or touches `feed_status`. **Finalizes ride out D1 overload (2026-11-22).** D1 rejects every statement for the rest of a rolling 10 s window once its budget is spent ("D1 DB is overloaded"). The success finalize used to retry at 50/100/200 ms (inside that window) and the failure finalize and the timeout upsert not at all, so a pull that ended during an overload stayed `partial` and was later reaped as "worker terminated" (the wrong diagnosis, penalty ~15 min late). All three, plus the breaker penalty's `feed_status` read/insert/update, now go through `withD1Retry` with the overload backoff (`D1_OVERLOAD_RETRY_BASE_MS`: 3 s / 6 s / 12 s) with the pull-history write capped at `FEED_FINALIZE_RETRY_BUDGET_MS` (30 s, `feedFinalizeRetry`) and the breaker penalty given its own `FEED_PENALTY_RETRY_FLOOR_MS` (15 s) floor so a slow finalize cannot starve it. The failure UPDATE and the timeout upsert also match a row already `failed` with their own error text + duration, so a re-send after an attempt that applied but reported an error still penalizes exactly once. Only an ingest error takes the failure path: if the success finalize fails, the pull is left `partial` and the reaper penalizes it once (~15 min later); if the breaker reset after a success fails (retried on overload only, since `records_ingested_today + ?` is not idempotent), it is logged and the pull stays a success. The failure path always rejects with `Feed <name> failed: <ingest error>`, never a raw D1 error. A slot is therefore held at most ~45 s past its timeout; enrichment and social size themselves from the time actually left, so this only shrinks them, and the worst case stays inside the 15-min invocation wall. The manual `POST /api/feeds/:id/trigger` (awaited in-request) keeps the short backoff (`runFeed(…, { overloadBackoff: false })`).
4. **IOC deduplication** — Before inserting a threat, the runner checks KV (`dedup:{type}:{value}`) with 24-hour TTL
5. **Threat insertion** — New threats are inserted via `INSERT OR IGNORE` for database-level dedup
6. **Brand matching** — Rule-based brand detection runs on each new threat
7. **Scoring** — Confidence scores and severity are calculated via heuristics in `packages/averrow-worker/src/lib/threatScoring.ts`
8. **History logging** — Results recorded in `feed_pull_history`
9. **Status update** — `feed_status` updated with health information

### IOC Deduplication

Two-layer deduplication prevents duplicate threat records:

1. **KV cache** — `dedup:{iocType}:{iocValue}` keys with 24-hour TTL for fast lookups
2. **Database** — `INSERT OR IGNORE` on the `threats` table using deterministic IDs generated by `threatId()`:

```typescript
function threatId(source: string, iocType: string, iocValue: string): string {
  // Deterministic hash from source + IOC type + IOC value
  return `thr-${source}-${hash}`;
}
```

#### Bulk insert path (list feeds) — `bulkInsertThreats`

The DB layer (deterministic PK + `INSERT OR IGNORE`) is **authoritative**;
the KV layer is only a fast pre-check. Large plain-list feeds should skip
the KV pre-check entirely and use `bulkInsertThreats(db, rows, chunkSize=50)`
(`lib/feedRunner.ts`), which flushes chunked `db.batch(INSERT OR IGNORE)`
transactions. This replaces the per-row
`isDuplicate`(KV GET)→`insertThreat`(D1)→`markSeen`(KV PUT) loop — 3
sequential round-trips per IOC — that got the worker reaped on large or
cold-cache pulls (e.g. `scam_blocklist` at 5k domains × 3 = 15k
subrequests). For N rows it is `ceil(N/50)` round-trips instead of `3N`,
and there is no cold-cache cliff (the DB always knows what exists).
`bulkInsertThreats` shares `insertThreat`'s exact column list + scoring via
one internal statement builder, so the single-row and bulk paths can't
diverge. **Routing through the shared `bulkInsertThreats` helper:**
`scam_blocklist`, `phishing_database`, `openphish`, `ipsum`, `urlhaus`,
`threatfox`, `feodo`, `tweetfeed`, `nrd_hagezi` (its brand-matched
typosquat rows: the domain × brand match runs in memory through a needle
index, one row per distinct domain, first brand wins — then one bulk flush
per 20K-new-domain chunk; a busy NRD day with thousands of matches was
thousands of serial KV+D1 round-trips).
**Already on a chunked `db.batch`
pattern via their own inline builders** (candidates to consolidate onto the
shared helper): `phishdestroy.ts`, `spamhausDrop.ts`, `blocklistde.ts`,
`cins_army.ts`, `dataplane.ts`, `emergingThreats.ts`, `torExitNodes.ts`,
`disposableEmail.ts`.

**Intentionally NOT bulk-migrated** (kept on the per-row path for a
reason): `dshield` / `sslbl` do a per-row `SELECT` + conditional `UPDATE`
to *enrich* existing threats (bulk insert would lose that, and both pull
≤100 rows so there's no reap risk); `otx_alienvault` also writes
`threat_actors` / `threat_attributions`; `typosquat_scanner` is an internal generator, not
a list fetch; `certstream` carries CT cert columns + a paired Durable
Object. Disabled/dead feeds (`digitalside_osint`) are
skipped; `phishtank`, `phishstats`, `cryptoscamdb` and `talos_ips` were
retired 2026-10-30 and `urlscanio` was deleted 2026-12-01 (see "Retired
feeds" below).

> **Cross-feed note:** the KV dedup key (`dedup:{iocType}:{iocValue}`) is
> NOT feed-scoped, so the old per-row path let one feed's `markSeen`
> suppress *another* feed's distinct (feed-scoped) row for the same
> domain. Dropping the KV pre-check restores per-source corroboration —
> a domain on two feeds now records one row per feed. Expect a one-time
> step-up in threats-per-domain counts for overlapping IOCs after a feed
> migrates. The outbound direction changes too: a migrated feed no longer
> *writes* `dedup:*` keys either, so e.g. `nrd_hagezi` no longer sets
> `dedup:domain:*` and `ct_logs` (`feeds/certstream.ts`, which still checks
> those keys) will now add its own `ct_logs` row (with cert columns) for a
> domain `nrd_hagezi` already inserted the same day, bumping
> `brands.threat_count` once per source — consistent with one row per source.

### Threat Classification

Each ingested threat is classified into one of these types:

- `phishing` — Phishing pages targeting brands
- `typosquatting` — Lookalike domain registrations
- `impersonation` — Brand impersonation sites
- `malware_distribution` — Malware hosting/distribution
- `credential_harvesting` — Credential theft pages
- `c2` — Command and control infrastructure
- `scanning` — Malicious network scanning
- `malicious_ip` — Known malicious IP addresses
- `botnet` — Botnet infrastructure
- `malicious_ssl` — Suspicious SSL certificates

## Feed Registry

All feeds are registered in `packages/averrow-worker/src/feeds/index.ts` into one of three maps: `feedModules` (ingest — 37 entries), `socialModules` (4 entries), or `enrichmentModules` (10 entries). The `feed_name` key must match the `feed_configs.feed_name` column.

**Cadence:** every ingest/social feed except `nrd_hagezi` and 7 of the 10 enrichment feeds run inside the hourly orchestrator tick (`7 * * * *` in `wrangler.toml`) via `runAllFeeds` / `runAllSocialFeeds` / `runAllEnrichmentFeeds` — each feed's actual per-tick eligibility is decided by `shouldRunNow` (`lib/feedRunner.ts:940`), not by a per-feed cron trigger in `wrangler.toml`. That check is: skip while `feed_status.next_retry_at` is still in the future (the circuit breaker, see `CLAUDE.md §6`); otherwise run when the elapsed time since `feed_status.last_successful_pull` has reached the interval `parseCronIntervalMs` derives from that feed's own `feed_configs.schedule_cron` string, less a proportional tolerance (`dueToleranceMs`: 20% of the interval, floor 60 s, cap 20 min — so 5-min feeds keep 60 s, hourly feeds get 12 min, 2h+ feeds 20 min). The tolerance exists because `last_successful_pull` is stamped at pull *completion* while the check runs at the *start* of the next tick; with the old fixed 60 s, any feed finishing a few minutes after the tick (slow upstream, concurrency-pool queuing, late slot in the social/enrichment chain) was skipped one tick and ran at interval + 1h (fixed 2026-10-22). A feed with no `feed_status` row, or none with a successful pull yet, always runs. Three enrichment feeds are the exception: **GreyNoise** (`19 */4 * * *`, every 4h), **SecLookup** (`21 * * * *`, hourly), and **Pulsedive** (`27 */4 * * *`, every 4h) run on dedicated crons (`DEDICATED_ENRICHMENT_FEEDS` in `lib/feedRunner.ts`, skipped by `runAllEnrichmentFeeds` inside the orchestrator tick) because their per-IOC rate-limit sleeps would starve the shared enrichment chain — see `CLAUDE.md §6` for the full rationale and cron table. One ingest feed is the exception too: **NRD Hagezi** (`29 */2 * * *`, every 2h) runs on a dedicated cron (`DEDICATED_INGEST_FEEDS`, skipped by `runAllFeeds`; dispatched by `dispatchDedicatedIngestFeed`, which applies the enabled flag, the circuit breaker and the feed's per-pull timeout but not the interval check — the cron is the schedule) because its daily diff was reaped mid-run inside the shared hourly invocation on 2026-11-09.

### Ingest Feeds — Phishing

| Feed | File | Source | Description |
|------|------|--------|-------------|
| **OpenPhish** | `openphish.ts` | Automated detection | Machine-detected phishing URLs |
| **PhishDestroy** | `phishdestroy.ts` | phishdestroy/destroylist (`raw.githubusercontent.com/.../main/list.json`) | Curated phishing/scam domain list: a JSON array (~218K entries), sorted alphabetically, no timestamps. **Diff ingestion:** each run compares the list against the previous run's snapshot (sorted 64-bit domain hashes in KV `feed:phishdestroy:snapshot:v1`) and inserts only domains that are new and not already in `threats`, at most 1,000 per run; the remainder carries to the next run. The first run records a baseline and inserts nothing, so the back-catalog is never bulk-ingested. If `feed_configs.source_url` returns 404, the feed falls back to the canonical URL and writes a WARNING to that pull's `feed_pull_history.error_message`. Rows are IdP-tagged at ingest |
| **Phishing.Database** | `phishing_database.ts` | Phishing-Database/Phishing.Database | PyFunceble-validated phishing DOMAINS — the NEW-today (freshly-added) list; domain-level signal complementing the URL feeds (migration 0248) |
| **Scam-Blocklist** | `scam_blocklist.ts` | jarelllama/Scam-Blocklist | Newly-created scam/fraud domains (fake stores, crypto drainers, brand-impersonation shops) (migration 0248) |
| **phishunt.io** | `phishunt.ts` | phishunt.io (`https://phishunt.io/feed.json`) | Brand-labelled phishing URLs currently active (~700-record rolling window, ~0.85 MB, regenerated hourly; polled hourly, migration 0330). Each record carries the URL, targeted-brand slug, hosting IP/ASN and phishunt's verdict band: `critical`/`high` → severity high (confidence 85/80), `medium` → medium/70, `low` → low/55, `noise` skipped. IPv4 and `AS<digits>` are stored; country (a full name) and the brand slug are not (brand match runs downstream). Dedup is a per-feed SHA-256 id (`threatId64`) + `INSERT OR IGNORE`, so the repeated window costs no writes and `itemsNew` counts only new URLs (~25-60/day). Body capped at 8 MB, ≤ 2,000 rows/pull. HTTP error, non-JSON, non-array, empty array, or no record with a usable `url` fails the pull. An unknown verdict (not one of the five bands, or missing) is counted apart from `noise`: the pull fails when it produced no rows and any verdict was unknown, or when more than half the records carry one (upstream renamed the bands); fewer unknowns are skipped with a pull warning. An all-`noise` window is an empty success |
| **CERT Polska Warning List** | `certPolska.ts` | CSIRT NASK (`https://hole.cert.pl/domains/v2/domains.json`) | Human-curated dangerous domains aimed at Polish users (SMS / marketplace / parcel / bank lures). The file is the full 6-month list (~124K records, ~22 MB, regenerated ~every 5 min), newest first by a strictly increasing `RegisterPositionId`, with `InsertDate` / `DeleteDate`. **Watermark diff** (polled hourly, migration 0331): the module streams the file head and stops at the last settled id (KV `feed:cert_polska:watermark:v1`), so a pull reads a few KB. First pull = baseline: only the last 24h of additions. Inserts go oldest-first, ≤ 500/pull in chunks of 50; the watermark advances only over a fully settled prefix, so leftovers and a failed chunk carry to the next pull; a pull where a chunk failed and nothing was settled fails (so the breaker backs off). Deleted entries are skipped. Unicode (IDN) domains are converted to punycode; any that still fail validation are counted in the pull warning. An `InsertDate` without an offset is read as UTC. The watermark is stored as `<id>:<ms of the run that wrote it>`; if the first record at or below the watermark (the only one the head-only stream reads) has an `InsertDate` newer than that run, the pull warns that an entry may have been added below the watermark and missed (older records are not read, so a deeper back-dated insert is not detected). A backlog over 5,000 records ingests the newest slice and skips the gap (pull warning); a top id below the watermark (renumbered upstream) re-baselines without ingesting. Non-array / malformed object / truncated / empty list fails the pull and leaves the watermark. ~300-900 new domains/day. Severity high, confidence 80 |

> **PhishStats, PhishTank and CryptoScamDB were retired 2026-10-30** — see "Retired feeds" below.

### Ingest Feeds — Malware

| Feed | File | Source | Description |
|------|------|--------|-------------|
| **URLhaus** | `urlhaus.ts` | abuse.ch | Malware distribution URLs |
| **ThreatFox** | `threatfox.ts` | abuse.ch | IOCs (URLs, domains, IPs; hashes skipped). Stores the malware family in `threats.malware_family` (migration 0295: `malware_printable`, else `malware`; "Unknown malware" → NULL; a re-reported IOC fills a NULL value) |
| **Feodo** | `feodo.ts` | abuse.ch | Botnet C2 server tracking |
| **MalwareBazaar** | `malwarebazaar.ts` | abuse.ch | Malware sample metadata |
| **SSL Blacklist** | `sslbl.ts` | abuse.ch | Malicious SSL certificates |

> **abuse.ch Auth-Key:** all five abuse.ch feeds send the shared `env.ABUSECH_AUTH_KEY` header. ThreatFox and MalwareBazaar (JSON API POSTs) always required it; `urlhaus`, `feodo`, and `sslbl` pull download endpoints and had it added defensively (0248 branch) because abuse.ch is deprecating anonymous access — the header is harmless while still optional and keeps those pulls working once anonymous access is cut off.

### Ingest Feeds — IP Reputation / Infrastructure

| Feed | File | Source | Description |
|------|------|--------|-------------|
| **DShield** | `dshield.ts` | SANS ISC | Top attacking IP addresses. **Disabled** (migration 0326, 2026-11-14): ISC API data is CC BY-NC-SA 4.0; re-enable only with written SANS permission |
| **CINS Army** | `cins_army.ts` | Sentinel IPS | Malicious IP blocklist |
| **Blocklist.de** | `blocklistde.ts` | Blocklist.de | IPs attacking SSH/FTP/Web services |
| **C2 Intel Feeds** | `c2intelfeeds.ts` | drb-ra | Aggregated C2 intel from multiple sources |
| **Spamhaus DROP** | `spamhausDrop.ts` | Spamhaus | Bulk hijacked / criminal netblocks, from `drop_v4.json` (IPv4 only; eDROP was merged into DROP 2024-04-10 and is no longer fetched; migration 0327). Daily. Credit The Spamhaus Project in-product; the Spamhaus name must not be used in marketing material |
| **Spamhaus ASN-DROP** | `spamhausAsnDrop.ts` | Spamhaus | Context only, **not IOCs**: daily `asndrop.json` upsert into `spamhaus_asn_drop` (migration 0327; one row per ASN keyed by `asnKey`, `first_seen` / `last_seen` / `removed_at`, list date + © text per row). Writes no threats, `itemsNew` always 0 (never wakes Sentinel). `removed_at` is stamped on ASNs missing from a pull only when the pull is complete (metadata record count matched, no malformed lines, every batch landed). Only reader: `spamhaus_asn_drop` on `GET /api/providers/:id`. Same credit rule as DROP |
| **MISP Galaxy threat actors** | `actorReference.ts` | MISP Project | Context only, **not IOCs**: daily `clusters/threat-actor.json` (raw GitHub, ~1.5 MB, 1,118 actors on 2026-11-15) into `actor_reference` + `actor_reference_aliases` (migration 0334; id `misp:<uuid>`, canonical name + `meta.synonyms` as aliases normalised by `normalizeActorName`, ISO country, CFR suspected state sponsor, description capped at 1,000 chars; `meta.name-attribution` is not read). Writes no threats, `itemsNew` always 0. Change-guarded per actor by `content_hash` (unchanged file = one read, no writes). Fails the pull on HTTP error, body > 8 MB, non-JSON, wrong galaxy uuid/type, or < 500 valid actors. `removed_at` only on a complete pull (no malformed entries, every batch landed, >= 80% of live rows present). Reference only: never renames, merges or attributes an actor; only reader is `reference` on staff `GET /api/threat-actors/:id` (`lookupActorReference`, ambiguous aliases resolve to nothing) |
| **Infoblox threat-intel reference** | `infobloxReference.ts` | Infoblox Threat Intel | Context only, **not IOCs**: daily (`0 5 * * *` interval) read of the per-publication CSVs in `infobloxopen/threat-intelligence/indicators/csv/` (raw GitHub; 49 files in `INFOBLOX_FILES`, `lib/infoblox-reference.ts`, each with Infoblox's actor / campaign label such as VexTrio, Prolific Puma, Vane Viper, Help TDS) into `infoblox_reference` + `infoblox_reference_files` (migration 0336). Domain and IP rows only (refanged, lowercased), `legitimate` / `unavailable` / `other` rows and the two all-legitimate files skipped; newest 10,000 rows per file, 120,000 total (~103K on 2026-11-15). Writes no threats, `itemsNew` always 0. Change guard per file: conditional GET on the stored ETag, then sha256 of the body; an unchanged upstream costs ~49 conditional GETs, one D1 read and no writes. Per-run budget 75 s / 50,000 row writes (checked before each 560-row batch), a file cut short is re-read and resumed next run (first load: 3 runs). Body cap 8 MB per file. Redirects are not followed (a 3xx fails the file). A transiently failed file (HTTP error, 3xx, network, every write batch failing) fails the pull after the other files ran; a permanently failing file (oversize, changed header) is a pull warning instead, but the run is then not complete; more than half the files failing (either kind) fails the pull. Removal of a file's stale rows only when its writes all landed, the body was read whole and it holds >= 50% of the file's live rows (counted before the row caps, so rows the per-file / total cap no longer keeps are removed, with a warning when the total cap squeezes a file); when that guard blocks removal the file gets no ETag / sha stamp, so every run re-checks it, and the shrink is accepted once the same body (sha, `pending_sha256` / `pending_seen`) was seen on 3 consecutive runs. `rows_loaded` is the file's live stored row count. Whole-file removal (404 or dropped from the list) only on a complete pull, never when most files 404. New README publications are reported as a pull warning (README fetch skipped when the run is out of budget). Lookup: exact domain / IP, plus parent domains up to the registrable domain (never a public suffix such as `co.uk`; stops at shared hosting); `www.x` hitting `x` is an exact match. Only reader: `infoblox_reference` on staff `GET /api/threats/:id`. Labels are Infoblox's, never an Averrow attribution |
| **Tor Exit Nodes** | `torExitNodes.ts` | Tor Project | Current exit node list (tagged, not inherently malicious) |
| **Emerging Threats** | `emergingThreats.ts` | Proofpoint ET | Compromised IPs rule set |
| **DataPlane** | `dataplane.ts` | dataplane.org | First-party honeypot mesh; rotates 1 of 6 attack-category lists per hourly tick (`hour % 6`) |
| **IPsum** | `ipsum.ts` | stamparm/ipsum | Daily union of 30+ IP blocklists WITH a per-IP score (number of lists flagging it); ingested at score>=3 for tunable confidence. The score is the value-add over the individual blocklists above; overlap is absorbed by the `threatId` PK dedup (migration 0248) |

### Ingest Feeds — Vulnerability / Campaign Intelligence

| Feed | File | Source | Description |
|------|------|--------|-------------|
| **CISA KEV** | `cisa_kev.ts` | US CISA | Known exploited vulnerabilities — writes an insight digest to `agent_outputs`, not `threats` |
| **NVD CVE** | `nvd_cve.ts` | NIST NVD | Full CVE 2.0 catalog, pulled from a KV cursor so it catches up after outages (see [NVD CVE details](#nvd-cve-details)) — writes one insight digest per run to `agent_outputs`, not `threats` (a CVE isn't an IP/URL/domain IOC) |
| **CISA Iran IOCs** | `cisa_iran_iocs.ts` | US CISA | Iran-related campaign IOCs |
| **EPSS** | `epss.ts` | FIRST.org | Exploit Prediction Scoring System — top CVEs by 30-day exploitation probability; writes an insight digest to `agent_outputs`, not `threats`. Prioritizes the vuln signal class alongside CISA KEV / NVD (migration 0248) |

#### NVD CVE details

`feeds/nvd_cve.ts` (rewritten 2026-10-22 after it missed PHP2Shell, CVE-2026-109618/109619, while auto-paused).

- **Two lanes, one KV cursor.** State lives in `env.CACHE` under `nvd_cve:cursor:v1` (JSON: per lane `cursor` + in-flight `window {start, end, nextIndex}`), the same KV-cursor convention as `circl_osint`.
  - `pub` (runs first): CVEs by **published** date from the cursor (minus a 15-min overlap for NVD indexing lag). Each window is fixed and at most 120 days (NVD's limit), paginated with `startIndex`/`totalResults` at 500 results per page. The cursor moves to the window end only after every page is in; if the run stops part-way, the next run resumes at the stored index (re-reading 25 results for safety).
  - `mod` (runs only when `pub` has caught up): CVEs by **lastModified** date, looking back at most 30 days. NVD scoring often lags publication, so a CVE published unscored can turn critical days later. This lane reports CVEs published in the last 30 days, modified at least 6h after publication, that are now high or critical. They appear as `kind: "updated"` and never count as new. An updated entry is emitted only when it is newly reportable: the CVE was never named in a digest, or its severity tier rose since (unscored → critical, high → critical, …). NVD modifies a CVE for reference additions, CPE passes and status changes too; those, and the lane's own 15-minute overlap re-read, don't re-report it. The cursor object keeps this record as `reported` (`[id, tier rank]` pairs for the high/critical CVEs a digest named in `details`, least recently reported first, at most 5,000 ids ≈ 110 KB; the oldest are evicted, which still covers the 30-day lookback).
  - **Cold start** (no KV cursor): `feed_status.last_successful_pull` minus 25h. That re-reads the old module's last 24h window (which may have been cut off at 2000 results) plus the whole outage gap. With no history it goes back 7 days.
- **Budget and rate limits.** The feed holds one of the 4 `runAllFeeds` pool slots, which the hourly orchestrator awaits inline before Sentinel and agent dispatch, so a run is held to about 60s: no new page starts at or after 40s, and no request starts unless it can time out by 60s. What's left resumes next run and the pull succeeds with a `warning`. Requests are spaced 6.5s apart without a key (NVD allows 5 per 30s), so a run makes at most about 7 requests, and 0.7s apart with one (50 per 30s), where NVD's response time is the limit. The timeout is 18s per request, with 3 attempts on timeout/network/403/429/5xx (NVD has historically rate-limited with 403, and Worker egress IPs are shared) (1s, then 3s extra backoff), so three timeouts in a row still fit in 60s; the page size halves after a timeout, down to 100. A 4xx other than 403/429 fails at once. The pull fails, which feeds the circuit breaker, when the first page of the run can't be fetched, or when page 1 lands but the `pub` cursor hasn't moved for 3 runs in a row (`stalledRuns` in the KV cursor, reset by any forward progress). The stall detector only catches that specific no-progress case (typically a resume page lands and every later page fails); a lane that keeps advancing, however slowly, is never "stalled", and a run whose first page fails is a failed pull on its own. If saving the cursor fails while the pull is being failed, the KV error is logged as a feed diagnostic and the NVD / stall error is the one thrown. Otherwise, pages already fetched are digested and the cursor is saved. Each page is cut to the fields the digest uses as soon as it is parsed (id, dates, status, scored CVSS entries, English description up to 500 chars, first 5 reference URLs); CPE configurations and the other references are never held in memory. Follow-ups: the digest assumes NVD returns a window's results in a stable order across pages (the 25-result resume overlap absorbs small shifts); and see the stall-detector limit above.
- **Catch-up time.** At 500 CVEs per page, a no-key run reads up to ~3,500 results; with a key, roughly 5–12 pages, depending on NVD latency. A 2–3 day outage (2–4k published CVEs) clears the `pub` lane in 1–2 hourly runs without a key and in 1 run with one. The `mod` lane then needs a few more runs, because NVD modifies far more CVEs than it publishes.
- **Optional API key.** Set the `NVD_API_KEY` Worker secret (`wrangler secret put NVD_API_KEY`) and it is sent as the `apiKey` header, never in the URL. Without it the feed still works, just slower to catch up.
- **CVSS.** The score shown is from the preferred metric: v4.0 first, then v3.1, v3.0, v2. Within a version, NVD's `Primary` metric comes first, then the CNA's `Secondary` one, because new CVEs often carry only the CNA's v4 score. A CVE is **critical** when any version or source scores it 9.0 or higher.
- **Digest** (`agent_outputs`, `agent_id='sentinel'`, `type='insight'`, summary prefix `NVD CVE Update:`). The Observer reads only `summary`, so the summary names up to 15 critical CVE ids with their scores: newly published criticals take the slots first (`CRITICAL (CVSS >= 9.0): …`), and `updated` criticals only fill what is left, in a separate `UPDATED to CRITICAL (re-scored, published earlier): …` sentence, so a burst of re-scored CVEs can't push a new critical into `[+N more]`. `details` is sorted by severity tier, then new before updated, then score, before it is cut: every critical is kept (up to 150), then the list is filled to 50 entries. Each entry has the original keys (`cve`, `cvss`, `severity_band`, `published`, `description`, `references`) plus `severity`, `cvss_version`, `cvss_source_type`, `cvss_source`, `max_cvss`, `last_modified` and `kind`. A run with nothing new writes no row. The cursor object also stores `pubTail`, the ids (at most 500) that the next run will re-read through the 15-minute overlap or the 25-result resume overlap. They are fetched again but not counted as new, so a CVE isn't reported in two consecutive digests. The `mod` lane's `updated` entries are deduplicated by the `reported` record instead (see above).

### Ingest Feeds — Domains / Certificates

| Feed | File | Source | Description |
|------|------|--------|-------------|
| **CertStream** (`ct_logs`) | `certstream.ts` | crt.sh REST API | Polls crt.sh for recently-issued certs matching one rotating brand/phishing keyword per 15-minute window (`certstream.ts:53`) — **not** a WebSocket/Durable Object despite the name |
| **NRD Hagezi** | `nrd_hagezi.ts` | [Hagezi NRD 7-day list](https://raw.githubusercontent.com/hagezi/nrd/main/domains/nrd7.txt) (GPL-3.0, data from Stamus Labs; regenerated daily ~06–07 UTC) | Newly registered domains. The list is a rolling 7-day window (~3.1M domains, ~443K/day) with no per-domain dates, so each run streams it and merge-diffs it against the previous run's snapshot (gzip, R2 `GEOIP_STAGING` bucket, key `nrd/hagezi-nrd7.txt.gz`); only domains new since the snapshot are processed — brand-matched, archived, and (if matchable) stored (≤1M per run, and new-domain processing stops at a 45s wall-clock budget, `NRD_PROCESS_BUDGET_MS`, checked predictively after each flush (stop when another flush as slow would end past it; at least one flush per run); any excess is deferred, not dropped — it is kept out of the snapshot and the snapshot stored without etag/version, so the next run re-diffs and picks it up. A run that stopped records `resume_after` (its last processed domain) in the snapshot metadata and the next run continues after it, wrapping to the top once it reaches the end of the list, so deferred work rotates through the alphabet instead of starving late domains until they leave the 7-day window (the archive is their only copy). The metadata also carries `deferred`, `deferred_runs`, `deferred_since`, `deferred_version`; a backlog that does not shrink or outlives a list version logs `nrd_hagezi_backlog_stuck` and adds `BACKLOG STUCK` to the pull note. A deferring run still succeeds, with a counts-only `resumable: …` note on its pull row. A domain deferred across a list version gets the later list's `registered_date`. The budget exists because the diff was all-or-nothing: on 2026-11-09 five slow diff pulls were reaped mid-run and each retry redid the whole day; now every run commits progress. The budget does not bound the post-stop tail (rest-of-list scan + R2 puts, `NRD_TAIL_ALLOWANCE_MS` 120s), so the feed's per-pull timeout override is 420s (`FEED_RUN_TIMEOUT_OVERRIDES_MS`; its own cron invocation does nothing else). Both list readers — the upstream body and the R2 snapshot — fail after 60s without data instead of hanging). Runs on its own cron, `29 */2 * * *` (owner decision 2026-11-10), not in the hourly `7 * * * *` feed pool: `runAllFeeds` skips it (`DEDICATED_INGEST_FEEDS`, `lib/feedRunner.ts`) and `handleScheduled` dispatches it by exact `event.cron` match through `dispatchDedicatedIngestFeed` — enabled flag + circuit breaker (`next_retry_at`) + its per-pull timeout, with normal `feed_pull_history` / breaker / reaper bookkeeping; the cron itself is the schedule and matches the `feed_configs` 2-hour interval. Conditional GET (ETag) + `# Version:` check make the 2-hourly runs no-ops between daily builds. First run (no snapshot) writes the snapshot only. `registered_date` is a "first listed" approximation (list date − 1 day). Every new NRD lands, per run, in a gzip archive object in the `NRD_ARCHIVE` R2 bucket (`averrow-nrd-archive`, prod only, required); only the new NRDs byte-equal to a `lookalike_domains` / `phantom_domains` domain are also stored in the `nrd_domains` D1 reference table (30 days hot) — see below. Replaced the WhoisDS free daily ZIP on 2026-10-05 — its free tier is a random 70K-per-day sample |
| **Typosquat Scanner** | `typosquat_scanner.ts` | Internal | Per-brand lookalike domain generator + registration check |
| **Disposable Email** | `disposableEmail.ts` | disposable-email-domains | Disposable / throwaway email domain list |

> **What `nrd_domains` stores (D1 write cut, owner decision 2026-10-05).** `storeNrdReference` (`lib/nrd-store.ts`, re-exported by `nrd_hagezi.ts`) inserts only the new NRDs that equal a `lookalike_domains.domain` or `phantom_domains.domain`, with the filter IN the statement (`NRD_INSERT_SQL`: `INSERT OR IGNORE … SELECT j.value, ? FROM json_each(?) j WHERE EXISTS (… l.domain = j.value) OR EXISTS (… p.domain = j.value)`) — the matchers' own join predicate (`lib/lookalike-nrd-matcher.ts` `l.domain = n.domain`, `lib/phantom-matcher.ts` `t.domain = p.domain`), so it cannot drift from them. A handful of rows a day instead of ~443K (which cost ~1.3M row-writes/day plus as many again to purge). Still 2 binds and ≤1000 domains per statement; each new domain costs ~2 covering-index probes (`idx_lookalike_domain`, then `idx_phantom_domain` on a miss) ≈ 0.9M row-reads/day. Brand-keyword matching into `threats` and the R2 archive still cover EVERY new domain. The `nrd_hagezi_diffed` log reports `newTotal`, `archived`, `storedInD1` (rows actually inserted, from `meta.changes`), `deferred`, `matches`, `demotedKeywords`; `FeedResult.itemsNew` counts brand-match threats inserted, not NRDs.

> **Brand-keyword matching = combosquats only (`lib/nrd-brand-match.ts`, redesigned 2026-10-06).** Exact dnstwist typosquats are already claimed precisely by `nrd_domains` + `lib/lookalike-nrd-matcher.ts`, so this pass exists for brand-in-label domains that permutation tables don't contain (`paypal-secure-login.com`, `coinbasevalidate.com`, `micros0ft-support.net`, `att-login.com`). The old pass (brand NAME as a substring anywhere in the domain, + homoglyphs) wrote **43,010** threats on the first full Hagezi day — "line" in `006zhiboonline.com.cn`, "one" in `101graystone.com`, "nic" in `…clinic.com`, "intel" in `…intelligence.net` — which inflated brand counters/cubes and flooded the GSB/DBL/SURBL/seclookup/VT/pdns enrichment backlogs. Rules now:
> - **Keywords** per brand (`buildBrandKeywords`): the display name with non-alphanumerics removed; the name's words hyphen-joined (≥2 words of ≥2 chars, so `standard-chartered-login` matches); the canonical domain's registrable label only when the canonical has no subdomain/path AND the label is distinctive (`zellepay`, not `revenue` from revenue.ie or `apple` from tv.apple.com). Dropped: <3 chars, and `NEVER_KEYWORDS` (www, mail, cloud, web, online, app, dns, cdn, media, …) — infrastructure words that are lure vocabulary themselves.
> - **Classification** (`isGenericKeyword`): GENERIC = ≤4 chars, or in the curated `GENERIC_KEYWORDS` stop-list (96 dictionary words that are monitored-brand keywords today: line, booking, apple, amazon, office, intel, revenue, europa, fidelity, …), or itself a STRONG/WEAK vocabulary word; otherwise DISTINCTIVE. No embedded dictionary.
> - **Needles** (`keywordNeedles`): a DISTINCTIVE keyword plus all its single-character homoglyph variants (l↔1/i, o→0, a→4/@, e→3, s→5/$). A GENERIC keyword itself (generic rule), plus — if ≥5 chars — its digit/symbol-only variants (no l↔i letter swap). A digit-swapped dictionary word (`amaz0n`, `0utlook`, `dr0pbox`) is a signal only in a lure context: the variant qualifies when the generic rule holds, OR when everything else in the registrable part is STRONG/`VARIANT_CONTEXT_WORDS` (WEAK minus business words such as app/shop/store/online/web/mobile) + digits (`amaz0n-login.com`, `0utlook-webmail.com`, `dr0pbox-share.com`), OR when it stands alone and the keyword is ≥6 chars (`amaz0n.com`). `sh3ll-scripts.com`, `1ntel-labs.com`, `un1tyapp.com`, `thr3e-media.com`, `metr0.io` do not match; neither does `app1e.com` (accepted trade-off: a bare 5-char stylisation is too common). The variant must also not touch another digit (`merak123.world` is not `meraki`).
> - **Matching**: the domain's registrable part (public suffix dropped, incl. ccSLDs like `co.uk`) is split into segments on `-` and `.`. A needle occurrence counts only if the rest of its segment(s) is entirely vocabulary words and digit runs.
>   - DISTINCTIVE: STRONG or WEAK words — `paypal.to`, `coinbase66.com`, `mygoogle.me`, `githubcom.com`, `docsharepoint.top` match; `canvashouse.uk`, `3828betonline.com`, `bahiahondastatepark.com` don't.
>   - GENERIC: STRONG or GLUE words in the keyword's own segment, AND a STRONG word either in that segment or in the next segment on either side (made only of STRONG/GLUE words + digits). Skipped while looking for that segment — URL mimicry and the brand's own product names only: `com` to the RIGHT of the keyword (`att.com-login.net`), `www` to the LEFT (`www-att-login.com`), and `PRODUCT_GLUE` (apple: id/pay, amazon: prime/pay → `apple-id-verify.com`, `amazon-prime-login.com`). Digits and other glue are NOT transparent: `unity-id-support.com`, `metro-prime-security.com`, `frontier-2024-update.com`, `metro-www-alerts.com` don't match. `att-login.com`, `dhlpayment.net`, `appleid-verify.com`, `myamazon-account.com`, `dhl-parcel-redelivery.com` match; `line-store.com`, `onlineline.hair`, `amazonpay.com`, `apple-farm-login.com` don't.
>   - STRONG = phishing / parcel-smishing action words (login, signin, verify, secure, account, auth, password, reset, wallet, refund, billing, invoice, payment, support, helpdesk, kyc, 2fa, update, alert, tracking, parcel, redelivery, shipment, …). `delivery`, `customs`, `limited` are WEAK, not STRONG: they are ordinary vocabulary of dictionary-named brands (`subway-delivery.com`, `dominos-delivery.com`, `att-customs.com`, `three-limited.com`), so they never satisfy the generic rule but still count next to a distinctive keyword (`coinbase-limited.com`); trade-off: `dhl-delivery.com` no longer matches (`dhl-tracking`/`dhl-redelivery`/`dhl-parcel` do). `toll` and `package` are left out entirely (TollBit, software packages). WEAK = neutral glue next to a distinctive needle (my, the, www, com, official, app, web, portal, help, service, customer, pay, bank, mail, store, shop, doc/docs/drive/file/share/office/cloud, delivery, customs, limited, …). GLUE = the WEAK subset also allowed inside a generic keyword's own segment: my, id, pay, prime, www, com.
> - **Winner (order-independent)**: the longest qualifying needle (`amazonaws-login` → Amazonaws, `*-myshopify-com.store` → Myshopify), then the lowest brand id — brands are loaded `ORDER BY b.id` and `buildBrandKeywords` sorts by id again, so attribution never depends on D1 row order (verified: 0 winner changes across 5 shuffles of the 817 rows on a 443K day). A brand never matches its own canonical domain; another brand may.
> - **Runtime backstop (measured hit-rate rule)**: a BRAND that yields `NRD_KEYWORD_DEMOTE_AFTER` (100) rows through distinctive needles in one run has all its keyword texts demoted for the rest of that run — for every brand sharing the text. Demoted keywords AND their homoglyph variants still match, but only under the generic rule (a STRONG word required). Logged as `nrd_hagezi_keywords_demoted` (add those to `GENERIC_KEYWORDS`). Deterministic for an IDENTICAL diff: domains are processed in byte-sorted order and the count carries across flushes, so a retry against the same snapshot and list demotes at the same domain; a run whose new-domain set differs (another snapshot, or the per-run cap deferring a tail) may demote elsewhere. The busiest brand on a measured day had ~30 rows; on the whole 7-day window (3.1M) only `icloud`/`whatsapp` cross 100.
> - Unchanged: one row per domain, same `ThreatRow` (`typosquatting`, medium, confidence 60).
>
> Measured on the real list (817 monitored brands → 780 with a usable keyword; 210 generic / 747 distinctive keywords): two independent 443K-domain day samples went from 51,564 to **317** and **315** hits/day; ~2 s per day in the Worker code path. By rule (day A / day B): distinctive needles 303 / 291 (shape: 38 / 39 bare TLD/ccTLD swaps, 199 / 193 delimited tokens beside other segments, 80 / 83 concatenated with lure/glue words or digits; 16 / 17 via a homoglyph); generic rule 14 / 24; digit variants of generic keywords 0 / 0. On these two days the N2/N3 tightening (delivery/customs/limited off the generic path; only com/www/product glue transparent) removed nothing and the N1 lure-context rule removed one hit (`cole5.com`) — the rules close shapes seen in review, not volume. Manual read of a random 50 across both days: ~28 plausibly malicious/brand-abuse (`encontrar-lcloud.shop` Find-My lure, `google-verification…e2dwnsxmzma.site`, `walmartcards.com`, `windowssupport.co.uk`, `724kaspersky.online`, `roblox-login.fun`, `microsoft.com.mw`, `gosuslugl.online`, `voting-arbitrum.xyz`, a `*-whatsapp.com` fake-download cluster, a bulk `<brand>.si` registrant), ~18 ambiguous (9 of them a Chinese Baidu/Weibo SEO/gambling naming cluster such as `app-xj-baidu.com`, `baidu45.lol`), ~4 likely legitimate (`huawei.spb.ru`, `promocodes-yandex.ru`, `siemensservicecare.com`, `tests-telegram-projects.ru`). Known recall gaps by design: a brand glued to an arbitrary non-lure word (`googlemapsboost.com`, `tiktokfin.com`), `app1e.com`, `dhl-delivery.com`; known generic-rule FPs where a lure word forms a phrase with a dictionary brand (`secureshell.in`, `sentrytracking.com`, `resetnature.com`). Existing rows written by the old matcher are untouched (cleanup is an owner decision).

> **Archive back-check (`lib/nrd-archive-backcheck.ts`).** Matchability is decided at ingest, so a lookalike permutation or phantom created AFTER its domain's NRD listing would have no `nrd_domains` row (before the cut every NRD was stored and the hourly lookalike matcher still claimed it). The callers that insert such rows hand the back-check the domains they just inserted: the `lookalike_scanner` agent after its seeder (`seedLookalikesForOrgBrands` → `new_domains`) and BEFORE `runLookalikeNrdMatch`, the manual `POST /api/lookalikes/:brandId/generate` (inline, 10s cap), and the `phantom_enumerator` agent after its inserts. It lists `daily/<date>/` in `NRD_ARCHIVE` for the last 8 UTC dates (`NRD_BACKCHECK_DAYS`, yesterday back), oldest first, stream-gunzips each object, and writes each hit with `upsertNrdBackcheckHits` (`lib/nrd-store.ts`, same EXISTS filter) under the object's date as `registered_date`, `created_at` = now — above both matchers' cursors, so the scanner's match claims it on this run (or the next, if its replica read lags). A hit on a domain ALREADY in `nrd_domains` (a permutation shared across brands — `lookalike_domains` is unique on `(brand_id, domain)`, `nrd_domains` on `domain`) is RE-SURFACED: `created_at` → now, `registered_date` = the earlier of stored vs archive date; re-claiming the first brand is a no-op (`first_seen IS NULL`), the row's retention clock restarts. Results count `stored` and `refreshed` separately; a failed write is reported as `store_errors` + `unstored` (never silent). Bounded: skipped when nothing was seeded or `NRD_ARCHIVE` is unbound, ≤10K domains, 20s soft cap (`timed_out`), and it NEVER throws (per-object errors counted, anything else caught into `error`). A listing older than 8 days is not recovered.
>
> **`nrd_domains` tiered retention (owner decision 2026-10-05).** Three tiers (the table is small now; retention still applies — phantom-only rows age out, and pre-cut rows drain). The lookalike matcher's hold applies only when an unscanned row exists above its cursor (`NRD_RETENTION_UNSCANNED_SQL`, one indexed seek), so a caught-up cursor parked on an old row of the sparse table does not read as `held_by_lookalike_matcher`:
> - **Hot (D1, 30 days).** `lib/nrd-retention.ts` `purgeNrdDomains` deletes rows with `created_at < cutoff AND brand_matched = 0`, where `cutoff = min(now − 30 days, lookalike hold)` (the phantom cursor is clamped at the 30-day cutoff, see Holds). Strict `<`. Chunks seek the partial index `idx_nrd_domains_unmatched_created` (migration 0283, `ON nrd_domains(created_at) WHERE brand_matched = 0`), so kept matched rows are never re-read.
> - **Kept (D1, forever).** Rows with `brand_matched = 1` (set by the NRD ↔ lookalike matcher, `lib/lookalike-nrd-matcher.ts`, on a hit) are never purged. The feed's own brand matches are already permanent in `threats`.
> - **Cold (R2).** Every NEW domain a run processed (flushed — never one deferred by the per-run cap), stored in D1 or not, is gzip-streamed into one object in the `NRD_ARCHIVE` bucket (`averrow-nrd-archive`, top-level binding = prod only) at `daily/<registered_date>/<list version|unversioned>-<first domain>.txt.gz` (`nrdArchiveKey`, prefix `NRD_ARCHIVE_PREFIX`), newline-separated, with customMetadata `{count, stored_in_d1, version, list_modified, registered_date}`. It is the only copy of the NRDs not stored in D1. The put happens once every `nrd_domains` write succeeded — even if threat inserts errored — and BEFORE the diff snapshot advances, so a failed put throws, the snapshot stays, and the next run re-diffs and rewrites the same key (INSERT OR IGNORE keeps D1 idempotent). Threat-insert errors still hold the snapshot, so the retry also rewrites the same key. The first domain in the key keeps a deferral catch-up run on the same list version from overwriting the previous object. Zero new → no object; bootstrap archives nothing. The binding is **required**: unbound `NRD_ARCHIVE` → the pull throws before fetching (retention assumes purged rows are archived). Staging/dev bind neither it nor `GEOIP_STAGING`, so the feed doesn't run there. **Exception:** rows ingested before the archive shipped (2026-10-05) were never archived; once purged they are gone (their brand matches are already in `threats`).
>
> **Holds.** The phantom matcher's nrd cursor (`phantom_matcher:nrd:cursor`, a "scanned up to" watermark that only moves when someone runs the manual matcher incrementally) is clamped AT the 30-day age cutoff, so it never extends retention. A fresher cursor only covers rows the age cutoff keeps anyway; a missing or older one is reported as `phantom_hold_clamped: true`, meaning the rows being purged were never scanned by it. It used to be a hard floor (no cursor → purge nothing), which with a rarely-run manual matcher meant unbounded growth. Effective retention is therefore 30 days in the normal prod state, and `full=1` phantom sweeps cover only that window. The lookalike matcher's keyset cursor (`lookalike_nrd_matcher:cursor`) is a hold only when it exists, clamped to no earlier than now − (30 + 7) days. It binds only when that HOURLY matcher is more than 30 days behind (stuck), extending retention to at most 37 days. A failed or unrecognised cursor READ (either cursor) still purges nothing that run. 5,000 rows per DELETE, 10s soft cap. Runs from Navigator on UTC hour 0 (hour-only gate), once per day, continuing on later hour-0 ticks when a run stops early (`more_remaining`). Manual: `POST /api/internal/nrd-retention/run`. Last result is in KV `nrd_retention:last_result` and surfaced as `nrd_retention` in `/api/internal/platform-diagnostics`: `phantom_hold_clamped`, `held_by_lookalike_matcher`, and `held_by_matcher` (always false on new stamps; kept for shape).

> **Not the same component as `/api/certstream/*`:** a genuinely separate, DO-backed real-time monitor also exists — `CertStreamMonitor` (`durableObjects/CertStreamMonitor.ts`), bound as `CERTSTREAM_MONITOR`, holding a persistent WebSocket to `certstream.calidog.io` and flushing matches to `threats` (`source_feed='certstream'`) every 30s via alarm. It is health-checked every orchestrator tick (`agents/flightControl.ts:1573`, restarts on disconnect) and exposed at `GET /api/certstream/stats` / `POST /api/certstream/reload-brands` (see `docs/API_REFERENCE.md`). It runs independently of `feed_configs`/`feedModules` — it is not part of this registry table, has its own `feed_status` row (`feed_name='certstream'`), and is a distinct feed from the `ct_logs` row above.

### Ingest Feeds — Cloudflare

| Feed | File | Source | Description |
|------|------|--------|-------------|
| **Cloudflare Scanner** | `cloudflare_scanner.ts` | Cloudflare URL Scanner | URL scanner verdicts for recent threats: the newest 2,000 threats of the last 3 days are read per run (at current ingest the 2,000 cap usually binds within a few hours), 50 submitted. Pending scans are polled oldest first (100/run); one still without a verdict > 7 days is marked `cf_verdict = 'expired'` and leaves the queue. Token: dedicated `CF_OPS_API_TOKEN` secret (Account › URL Scanner › Edit + Account › D1 › Read) if set, else the shared `CF_API_TOKEN`. Auth is probed before any D1 read, every run (nothing cached): a 401 (`CF URL Scanner: <secret> is invalid or expired (HTTP 401)`) or 403 (`CF URL Scanner: <secret> lacks Account › URL Scanner › Edit (HTTP 403)`) — on the probe, the first submit or the first poll — FAILS the pull so the breaker backs off / auto-pauses |
| **Cloudflare Email** | `cloudflare_email.ts` | Cloudflare Email | Email routing intelligence |
| **Cloudflare Radar — Bot Traffic** | `cf_radar_bots.ts` | Cloudflare Radar API | Platform context, **not IOCs**: daily (`0 6 * * *` interval) pull of eight Radar endpoints: global bot-vs-human HTTP share (+ 28-day daily backfill), top countries (fetched `limit=100`, top 10 stored)/ASNs of likely-automated traffic, and verified-bot category mix into `bot_traffic_snapshots` (migration 0290); plus `/attacks/layer7/top/locations/origin` and `/target` (**7-day window**, top 10, share of all L7 attacks) and `/http/top/locations?botClass=LIKELY_HUMAN` (`limit=100`) into `radar_country_snapshots` (migration 0292, metrics `attack_origin` / `attack_target` / `bot_density`). `bot_density` is derived (`computeBotDensity`): per-country % of its own HTTP traffic that is likely automated, from the global bot share and the bot/human top-100 location shares, over the **union** of both lists so neither tail (small bot-heavy countries missing the human list, near-0%-bot countries missing the bot list) is dropped. In both lists → exact (`bound` NULL). In one list only, when the other list returned its full limit (`RADAR_LOCATIONS_LIMIT` = 100) → `value_pct` is a bound derived from that list's smallest value with no extra Radar call (`bound='lower'` for bot-list-only, `'upper'` for human-list-only) and `traffic_pct` is a midpoint estimate; when the other list was shorter than its limit the missing share is ~0 and the row is exact. Kept at ≥0.1% of all traffic (`BOT_DENSITY_MIN_TRAFFIC_PCT`), capped at 100 rows by `bot_pct` desc, skipped when either location list is unavailable. Served by `GET /api/bot-traffic`. Never writes `threats`; reports `itemsNew = 0` so it never triggers Sentinel. **Token:** uses the dedicated read-only Worker secret `CF_RADAR_API_TOKEN` when set (preferred — least privilege), else falls back to the shared `CF_API_TOKEN`; whichever is used needs the `Radar Read` permission — without it every pull fails as `CF Radar: <token name> lacks Radar Read permission (HTTP 401/403)` (raised by the required bot-class summary). The bot-class summary is required (any failure, incl. 401/403 = failed pull); the other seven endpoints (timeseries, top-N, category, human locations, attack origin/target) are best-effort — a failure (incl. 401/403) or a 200 with zero usable rows counts as `records_rejected` and the per-endpoint messages are written to that pull's `feed_pull_history.error_message` (status stays `success`; `feed_status.last_error` is still cleared) via `FeedResult.warning` |

### Ingest Feeds — Third-Party Intelligence

| Feed | File | Source | Description |
|------|------|--------|-------------|
| **OTX AlienVault** | `otx_alienvault.ts` | AlienVault | Open Threat Exchange pulses via direct REST; also persists pulse-level `threat_actors` / `threat_attributions` |
| **TAXII: OTX** (`taxii_otx`) | `taxii.ts` | AlienVault (via TAXII 2.1) | Generic STIX/TAXII 2.1 collection consumer, currently subscribed to one OTX collection; multi-page draining with per-page cursor commits. Distinct transport from `otx_alienvault` above — same upstream, different pull path (`lib/taxii-client.ts` + `lib/stix-parser.ts`) |
| **DigitalSide OSINT** | `digitalside_osint.ts` | DigitalSide.it | Three plain-text IOC lists (URLs, IPs, domains) fanned out from one module |
| **CIRCL OSINT** | `circl_osint.ts` | CIRCL (Luxembourg CERT) | MISP-format feed (manifest + per-event JSON). Walks the manifest, drains events newer than a KV timestamp cursor (oldest-first, capped, 30-day floor), extracts detection-quality (`to_ids`) network IOCs (domain/url/ip). **Not TAXII** — purpose-built MISP walker (the free TAXII 2.1 IOC ecosystem has collapsed; see migration 0249) |
| **TweetFeed** | `tweetfeed.ts` | tweetfeed.live | Researcher-curated IOCs aggregated from 90+ infosec accounts on X, refreshed every 15 min upstream |

### Ingest Feeds — Advisory / Named-Threat Catalog

This feed does not write to `threats` at all — it populates a different catalog entirely.

| Feed | File | Source | Description |
|------|------|--------|-------------|
| **Advisories** | `advisories.ts` | US CISA (+ CISA/FBI joint) advisories RSS/Atom | Extracts NAMED threats (PhaaS kits, malware families, campaigns) into the `named_threats` catalog (migration 0204) via a keyword pre-filter + capped Haiku extraction, so incoming indicators can later be identified by name (`lib/named-threat-matcher.ts`) |

### Social Feeds

Social feeds insert into `social_mentions` (not `threats`). The Watchdog agent classifies and escalates.

| Feed | File | Source | Description |
|------|------|--------|-------------|
| **Reddit** | `reddit.ts` | Reddit public API | Brand-keyword mentions across configured subreddits |
| **GitHub** | `github.ts` | GitHub search API | Brand mentions in public repos / code / issues |
| **Telegram** | `telegram.ts` | Telegram channels | Monitored channel posts for brand impersonation |
| **Mastodon** | `mastodon.ts` | Mastodon public timelines | Federated brand mentions |

### Enrichment Feeds

Enrichment feeds run **after** ingest. They query existing threats and annotate — they never create new threats.

| Feed | File | Source | Description |
|------|------|--------|-------------|
| **SURBL** | `surbl.ts` | SURBL DNS | Domain reputation DNSBL lookups over Cloudflare DoH (`lib/dnsbl-doh.ts`). Lookup failures are **errors**, never clean (row stays `surbl_checked = 0`), in three classes: *refused* (RCODE REFUSED, or the list's "blocked" answer code) aborts the run and fails the pull so the breaker sees it; *transient* (HTTP failure / timeout / unparseable body, or SERVFAIL on one name) and *row* (any other RCODE, a problem with that one name) affect only that row. Names are validated first (`dnsblQueryName`: no IP literals, single labels, numeric TLDs, illegal labels, or query names over 253 chars; an invalid name is stamped checked / not-applicable and never aborts a run). A name that failed transiently gets a 6h KV retry marker (`surbl:v2:retry:<name>` / `dbl:v2:retry:<name>`, `pickDnsblBatch` / `markDnsblRetry`) and moves behind fresh work, but still fills the batch when fresh work runs short. SERVFAIL on the test point is fatal, which is what catches a blind resolver. **Disabled** (migration 0326, `paused_reason` `manual:blind_resolver …`; the breaker is not involved): through Cloudflare's public resolver every name answers SERVFAIL (tested 2026-11-13/14) and SURBL's commercial terms were never verified; left enabled it would fail every pull and cycle auto-pause / incident / auto-recover. Code kept: each run self-tests on `surbl-org-permanent-test-point.com` and fails the pull if it is not listed. Re-enable only with a resolver/data route SURBL answers (self-test must pass) and a licence check. Lookup-error handling is shared with DBL. KV cache prefix `surbl:v2:` |
| **VirusTotal** | `virustotal.ts` | VT v3 API | Per-URL / per-domain scan verdicts |
| **Google Safe Browsing** (`google_safe_browsing`) | `googleSafeBrowsing.ts` → `lib/web-risk-lookup.ts` | Google Cloud Web Risk Lookup API (`uris.search`) | Phishing / malware / unwanted-software URL classification. **Moved off the Safe Browsing v4 API (2026-11-24)**: v4 is non-commercial only, so nothing calls `safebrowsing.googleapis.com` any more and `GOOGLE_SAFE_BROWSING_KEY` is unused. Feed name and threats columns (`gsb_checked` / `gsb_flagged` / `gsb_threat_type`) are unchanged, so alert triage, Flight Control `backlog.gsb` and the pipeline view still work. One `GET https://webrisk.googleapis.com/v1/uris:search?uri=…&threatTypes=MALWARE&threatTypes=SOCIAL_ENGINEERING&threatTypes=UNWANTED_SOFTWARE` per URL (no batching), bearer token from the shared `GOOGLE_SERVICE_ACCOUNT_JSON` service account (the Web Risk takedown submitter's credential; a 401/403 drops the cached token so the next run re-mints it). No service account = feed off (quiet) and contact links unchecked. ≤ 100 threats per run (hourly `:07` enrichment loop; candidates ordered by severity, then `first_seen DESC`, still on `idx_threats_gsb_pending`), de-duplicated by URL, 4 calls in flight, 10 s per call, 100 s lookup budget inside the 150 s pull timeout; KV result cache `gsb:<url>` (24 h) — cache hits cost no quota. **Quotas** (D1 core table `api_quota_counters`, migration 0338, one row per bucket + period): `web_risk_lookup:month` — 90,000 calls per UTC month by default (free tier is 1–100,000/month, then $0.50 per 1,000), override `WEB_RISK_LOOKUP_MONTHLY_CAP`, clamped to ≤ 100,000 (0 = off); `web_risk_lookup:contact_day` — the contact-form link scan's own bucket, 200 per UTC day by default, override `WEB_RISK_LOOKUP_CONTACT_DAILY_CAP`, clamped to ≤ 1,000, reserved before the monthly bucket (the contact form's 50/day notify slot is refunded when the email send fails; the lookups are not, so without this bucket failed sends could drain the month). An invalid override is logged once per isolate and ignored. Each reservation is one atomic UPSERT that grants `min(want, cap − n)` and returns the grant, so concurrent callers can never exceed a cap; the feed reserves its whole run in one statement. Every call counts, any outcome, and reservations are never refunded (a cut-short run only over-counts). Fails closed: any D1 error on the counter = no calls. **Row states**: a URL Google did not answer (cap, counter, no token, 5xx / 429 / network, deadline) stays `gsb_checked = 0` and is retried by a later run — never marked clean; a URL Google rejects with 400/404 is stamped `gsb_checked = 2` (attempted, unanswerable) so it leaves the work queue instead of retrying hourly for 7 days — unless every call of a ≥ 5-call run was rejected (a request bug: nothing is stamped). Every reader treats 2 as not clean: triage requires `= 1`, the backlog and work queue read `= 0`, the threat APIs expose `(gsb_checked = 1)` and the briefing sums `gsb_checked = 1`. **Failures**: no token (service account present but the token exchange failed), a 401/403, or an all-rejected run makes the pull THROW (breaker penalty + "Feed degraded"); a cap or unreachable counter is a deliberate skip and does not. Expected volume: ≤ 24 runs × 100 = 2,400/day ≈ 74,400/month for the feed plus ≤ 200/day ≈ 6,200/month for the contact form (uncached, never written to `gsb:`, and stopped at the scan's 6 s budget) — worst case ≈ 80,600, typical far lower. **Never call `threatLists.computeDiff` or `hashes.search` (Update API) in this GCP project**: it moves `uris.search` billing to $50 per 1,000 |
| **Spamhaus DBL** | `spamhausDbl.ts` | Spamhaus | Domain blocklist reputation. **Disabled** (migration 0326, `paused_reason` `manual:licence_noncommercial …`): free DBL tiers are non-commercial and Spamhaus answers public resolvers with `127.255.255.254`. Decoder treats `127.255.255.x` / `127.0.1.255` as lookup errors and each run self-tests on `dbltest.com` (same rules as SURBL; cache prefix `dbl:v2:`). Rows both feeds already stamped `*_checked = 1, *_listed = 0` (refused-as-clean) are not rewritten; API readers surface `surbl_listed` / `dbl_listed` as listed or null (`lib/dnsbl-verdict.ts`) and the UI shows a verdict only for a positive listing. Re-enable only with a Spamhaus Technology subscription (DQS key) and a lookup path that uses it |
| **AbuseIPDB** | `abuseipdb.ts` | AbuseIPDB | IP abuse confidence score |
| **CIRCL Passive DNS** | `circlPassiveDns.ts` | CIRCL | Historical DNS records for pivot analysis |
| **GreyNoise** | `greynoise.ts` | GreyNoise | Internet-wide scanner / noise classification |
| **SecLookup** | `seclookup.ts` | SecLookup | Domain / IP threat intelligence lookup |
| **Pulsedive** | `pulsedive.ts` | Pulsedive | IOC risk scoring (domain/ip) via the free REST API — calibrates confidence/severity from Pulsedive's risk level. Dedicated cron (`27 */4 * * *`); self-gates when `PULSEDIVE_API_KEY` is unset. Pulsedive's STIX/TAXII export is paid, so this is REST enrichment, not a TAXII ingest (migration 0250) |

**Retired — HIBP Stealer Logs (`hibp_stealer_logs`, 2026-10-30).** The Have I Been Pwned stealer-log feed needed a paid HIBP Pro subscription that will not be purchased. It was registered disabled (migration 0051), never pulled, and `HIBP_API_KEY` was never set. The module (`feeds/hibp.ts`), its registration and the `HIBP_API_KEY` binding type were removed; migration 0310 stamps `feed_configs.paused_reason` as retired (row kept, `enabled = 0`). The unused `stealer_log_results` table (0051) is left in place as history. The platform has no credential-exposure / stealer-log source.

**Feeds disabled for licence (2026-11-14, migration 0326).** `spamhaus_dbl` and `dshield` are `enabled = 0` with a `manual:` `paused_reason`; modules and registrations stay. That prefix keeps them out of the auto-pause / degraded / silent-feed alerts, and Flight Control reports an enrichment backlog of a `manual:`-disabled feed as 0 and does not stall-track it (`loadManuallyDisabledFeeds`, `agents/flightControl.ts`). Auto-paused feeds are still measured. To re-enable: meet the condition above, then `enabled = 1, paused_reason = NULL` on the `feed_configs` row.

**Removed integrations (2026-11-14).** Shodan InternetDB enrichment (`enrichment/shodan.ts`) was deleted: commercial use needs an enterprise licence. Do not re-add without one. `runEnrichmentChain` (`enrichment/index.ts`, now RDAP + DNS only) has no caller in the worker. The ransomware leak-site ingest (`lib/dark-web-ransomware-ingest.ts`, not a `feeds/` module — see "Ransomware leak ingest") no longer reads ransomwatch (archived) or ransomware.live (terms bar commercial use).

### Ransomware leak ingest

Not a feed module and no `feed_configs` row: `runDarkWebRansomwareIngest` runs at the top of each `dark_web_monitor` run (`14 */6 * * *`). One fetch of RansomLook `https://www.ransomlook.io/api/recent/300`, brand-matched in JS against the monitored-brand catalog, matches inserted into `dark_web_mentions` (`source='ransomware_leak'`) with a CRITICAL `dark_web_mention` alert. Rows and alerts store the RansomLook credit and licence (`RANSOMLOOK_ATTRIBUTION`, CC BY 4.0); UI that shows them must show the credit. A victim domain taken from a post's clearnet `link` (not a domain-shaped title) only matches a brand when the post title contains the brand name or the domain's registrable label (>= 4 chars after stripping punctuation; `titleCorroboratesDomain`). The body is capped at 5 MB (`MAX_RESPONSE_BYTES`); `discovered` is kept as `posted_at` only if ISO-ish and <= 40 chars. An upstream failure (HTTP error, timeout, body > 5 MB, non-JSON, an empty `[]` — `/api/recent/300` always returns 300 posts, so empty means upstream fault — a non-empty body that parses to zero posts, or the ingest throwing) ends the run `partial` (`AgentResult.degraded`) with a high-severity `agent_outputs` row (one `agent_outputs` row per run: the failure is folded into the run's single summary row, `buildDarkWebMonitorOutputs`), instead of a silent `success` with zero rows. No AI.

### Licence at integration time (2026-11-14)

Licence terms as read when each source was integrated or audited; re-check before relying on them.

| Source | Terms | Status |
|---|---|---|
| Spamhaus DROP / ASN-DROP | Free for commercial use with credit to The Spamhaus Project; list date and © text stay with the data; no Spamhaus name in marketing; at most one automated download per hour | Live (daily) |
| RansomLook | CC BY 4.0 (attribution stored on every row) | Live |
| Spamhaus DBL (free tiers) | Non-commercial only | Disabled (0326) |
| SANS ISC (DShield) | CC BY-NC-SA 4.0 | Disabled (0326) |
| Cloudflare Radar API | CC BY-NC 4.0 | Live, staff-only surfaces; the reader graph is pinned by `test/radar-data-exposure.test.ts` (no tenant, public or marketing reader) |
| phishunt.io (checked 2026-11-15) | CC0 1.0 on all data outputs; attribution appreciated, not required. ToS §4: do not publicly assert a domain is confirmed phishing solely because phishunt lists it; ToS §5: 10 req/s per IP. Snapshot: `docs/licences/phishunt.md` | Live (hourly, migration 0330) |
| CERT Polska Warning List (checked 2026-11-15) | "Any purpose, including commercial purposes", no warranty; attribution not required, and any attribution must not imply cooperation or endorsement by NASK-PIB / CERT Polska; no use of their names or logos that could mislead. Snapshot: `docs/licences/cert_polska.md` | Live (hourly, migration 0331) |
| MISP Galaxy threat-actor cluster (checked 2026-11-15) | Galaxy JSON dual-licensed CC0 1.0 or BSD-2-Clause (licensee's choice); used under CC0, so no attribution or notice obligation. Credit "Source: MISP Galaxy threat-actor cluster (MISP Project, CC0 1.0)" shown as a courtesy (`ACTOR_REFERENCE_CREDIT`). Upstream entries cite third-party vendor reports; names are vendor naming, not verified attribution. Snapshot: `docs/licences/misp_galaxy.md` | Live (daily, migration 0334), staff-only, reference data |
| Infoblox Threat Intel, `infobloxopen/threat-intelligence` indicators (checked 2026-11-15) | CC BY 4.0: commercial use allowed; attribute Infoblox, link the licence, indicate changes, imply no endorsement. Credit `INFOBLOX_CREDIT` returned with every match. `sample-code` is GPL-3.0 and not used. Labels are Infoblox's naming, not verified by Averrow; staff-only by owner default. Snapshot: `docs/licences/infoblox.md` | Live (daily, migration 0336), staff-only, reference data |
| IOK phishing-kit rules, phish.report (checked 2026-11-15) | ODbL 1.0; commercial use allowed with credit to phish.report/IOK. Not a feed: a vendored, converted ruleset (`src/data/iok/`, stays ODbL, licence text + source alongside) matched against stored page captures. Credit "Rules: IOK by phish.report (ODbL)" wherever matches are shown. Staff-only: a tenant or public reader would need the ODbL §4.3 notice and the §4.6 offer of the converted rules. Snapshot: `docs/licences/iok.md` | Live (page_capture agent, migration 0333) |

### Retired feeds — dead upstreams (2026-10-30)

Owner decision 2026-10-30. All five had been disabled since migration 0252 (2026-07-23, `paused_reason = 'manual:upstream_dead …'`). Their modules and `feedModules` registrations were removed; migration 0311 stamps each `feed_configs.paused_reason` as `retired-2026-10-30: …` (rows kept, `enabled = 0`, `updated_at` set). A re-enable is a no-op: `runAllFeeds` skips a config row with no registered module and `POST /api/feeds/:id/trigger` answers 501.

| Feed (`feed_name`) | Former module | Why |
|---|---|---|
| `phishtank` | `phishtank.ts` | PhishTank closed to anonymous access / unreliable |
| `phishstats` | `phishstats.ts` | phishstats.info offline (its third disable — 0014, 0212, 0252) |
| `cryptoscamdb` | `cryptoscamdb.ts` | GitHub list returns 404 (upstream moved to YAML) |
| `talos_ips` | `talos_ips.ts` | Cisco Talos removed the public IP blocklist |
| `c2_tracker` | `c2tracker.ts` | montysecurity/C2-Tracker archived, `data/` removed |

**Historical rows are kept and still handled.** Existing `threats` rows keep their `source_feed` values, and everything that labels, scores or classifies by those names is unchanged: Sentinel's feed-confidence tiers, `threatScoring.ts` feed trust, `admin-classify` high-confidence feeds, the abuse-mailbox domain-feed list, and `c2_intel_feeds`' dedup against existing `c2_tracker` rows. Flight Control's daily `c2_overlap` check (c2_tracker IPs seen in other feeds) was removed with the feed, since its corpus is frozen. The PhishTank-via-CIRCL lookup in `threat-feeds.ts` (below) is a separate path into `threat_signals` and is not part of this retirement.

### Deleted feed — urlscanio (2026-12-01)

Owner decision 2026-12-01. `feeds/urlscanio.ts` and its `feedModules` registration were removed: our urlscan.io plan refuses searching every verdict field the feed relied on (`verdicts.overall.malicious`, then `verdicts.urlscan.score`, HTTP 403 "Your current plan does not allow you to search field …"), so it never had a successful pull. Migration 0341 (mirrored on `TELEMETRY_DB` by `migrations-telemetry/0004`) keeps the `feed_configs` / `feed_status` rows (`feed_pull_history` has a foreign key to `feed_configs`) with `enabled = 0`, `paused_reason = 'manual:removed — …'`, `health_status = 'disabled'`. `runAllFeeds` skips a config row with no registered module, `POST /api/feeds/:id/trigger` answers 501, and `POST /api/feeds/:id/unpause` refuses the `manual:` pause without `?force=1`. Prod held 0 `threats` rows with `source_feed = 'urlscanio'`, so its Sentinel feed-confidence tier entry was removed too (unlike the 2026-10-30 retirements, whose historical rows keep their tiers). The `URLSCAN_API_KEY` Worker secret (read only by the deleted module) can be deleted.

## Circuit Breaker Pattern

The feed runner implements a circuit breaker to handle feed failures gracefully. Circuit state is tracked in the `feed_status` table:

### States

- **Closed** (normal) — Feed is healthy, ingestion runs normally
- **Open** (tripped) — Feed has failed repeatedly, ingestion is skipped
- **Half-open** — After cooldown period, one test request is attempted

### Behavior

- Consecutive failures increment a failure counter
- After a configurable threshold (typically 3-5 failures), the circuit opens
- While open, the feed is skipped during cron runs
- After a cooldown period, the circuit moves to half-open
- A successful ingestion in half-open state closes the circuit
- Admin can manually reset a circuit via `POST /api/feeds/:id/reset`

### API

See `docs/API_REFERENCE.md` for the full feeds API. The operationally important endpoints are:

| Method | Path | Auth | Description |
|--------|------|------|-------------|
| GET | `/api/feeds` | User | List all feeds with status |
| GET | `/api/feeds/overview` | User | Aggregate feed health overview |
| GET | `/api/feeds/aggregate-stats` | User | Aggregate statistics across all feeds |
| GET | `/api/feeds/stats` | User | Feed ingestion statistics |
| GET | `/api/feeds/jobs` | User | Recent ingestion job history |
| GET | `/api/feeds/quota` | User | Feed quota usage |
| GET | `/api/feeds/:id` | User | Get single feed detail |
| GET | `/api/feeds/:id/history` | User | Per-feed run / pull history |
| PATCH | `/api/feeds/:id[?force=1]` | Admin | Update feed configuration. Re-enabling a `manual:<reason>` pause is refused 409 unless `force=1`; every enabled-state change and refusal writes `audit_log` (`feed_update_enable` / `feed_update_disable` / `feed_update_refused`), any other edit `feed_update`; the response masks credential columns |
| POST | `/api/feeds/:id/trigger[?force=1]` | Admin | Manually trigger feed ingestion. A `manual:<reason>` pause is refused 409 (no pull) unless `force=1`; audited `feed_trigger` / `feed_trigger_refused` before the pull |
| POST | `/api/feeds/:id/reset` | Admin | Reset circuit breaker |
| POST | `/api/feeds/:id/unpause[?force=1]` | Admin | Clear a pause (enabled=1, paused_reason=NULL; feed_status consecutive_failures=0, health_status='healthy', next_retry_at=NULL). A `manual:<reason>` pause (a recorded decision, e.g. migration 0326's licence pauses) is refused 409 unless `force=1`; the bare `manual` reason from the Pause button is not. Every unpause and refusal writes `audit_log` (`feed_unpause` / `feed_unpause_refused`) |
| POST | `/api/feeds/:id/pause` | Admin | Manual pause (enabled=0, paused_reason='manual', keeping an existing `manual:<reason>`); pinned to the read state (concurrent change → 409); audited `feed_pause` |
| POST | `/api/feeds/trigger-all` | Admin | Trigger all feeds (enabled rows only, so `manual:`-paused feeds are never pulled); audited `feed_trigger_all` |
| POST | `/api/feeds/trigger-tier/:tier` | Admin | Trigger feeds by tier |

## Safe Domain Filtering

To reduce false positives, the feed pipeline filters threats against a safe domain allowlist. The allowlist is maintained per-brand and stored in the `brand_safe_domains` table.

Safe domain logic is in `packages/averrow-worker/src/lib/safeDomains.ts`. Domains on the allowlist are excluded from brand-threat matching.

## Legacy Adapters

The file `packages/averrow-worker/src/threat-feeds.ts` contains legacy Phase 1 adapters for:

- PhishTank (direct API)
- URLhaus (on-demand query)
- AbuseIPDB
- EmailRep.io

(The Have I Been Pwned Pwned-Passwords and email-breach helpers that used to live here had no callers and were removed with the HIBP retirement, 2026-10-30.)

These normalize signals to a `ThreatSignal` format and store them in the `threat_signals` table. The v2 feed modules in `packages/averrow-worker/src/feeds/` are the current standard.
