# Architecture

Averrow is a monorepo-based platform built on Cloudflare Workers, D1, and KV. This document covers the system architecture, routing, data layer, and frontend serving strategy.

**See also:** [`PLATFORM_DATA_DEPENDENCIES.md`](./PLATFORM_DATA_DEPENDENCIES.md) — what UI/API/notification surface reads from which D1 table, the workflow-agent reconciliation rule (PR-J / PR-R), and the checklist when adding a new surface that derives agent status.

## Monorepo Structure

The repository uses Turborepo with pnpm workspaces. Configuration lives in `turbo.json` and `pnpm-workspace.yaml` at the root.

```
averrow/
├── packages/
│   ├── averrow-worker/     → Primary Cloudflare Worker (API + SPA), deploy name `averrow`
│   │   ├── src/
│   │   │   ├── index.ts            → Router + Worker entry point
│   │   │   ├── agents/             → AI agent modules (~45 registered in `agents/index.ts` as of 2026-10; Architect retired)
│   │   │   ├── feeds/              → Threat feed ingestion modules (~56 feed modules as of 2026-10)
│   │   │   ├── handlers/           → Route handler functions
│   │   │   ├── lib/                → Shared utilities (JWT, CORS, DNS, etc.)
│   │   │   ├── middleware/         → Auth, rate limiting, security headers
│   │   │   ├── templates/          → Server-rendered HTML (landing, scan results)
│   │   │   ├── durableObjects/     → ThreatPushHub (WebSocket push)
│   │   │   ├── enrichment/         → Geo-IP, WHOIS enrichment
│   │   │   ├── seeders/            → Spam trap seed address generators
│   │   │   ├── email-security.ts   → Email security posture engine
│   │   │   ├── threat-feeds.ts     → Legacy threat feed adapters
│   │   │   ├── brand-threat-correlator.ts → Brand-threat matching
│   │   │   ├── dmarc-receiver.ts   → DMARC report email handler
│   │   │   ├── spam-trap.ts        → Spam trap email handler
│   │   │   ├── honeypot.ts         → Honeypot page server
│   │   │   └── types.ts            → Shared TypeScript types
│   │   ├── migrations/             → D1 SQL migrations (0001–0272 as of 2026-10)
│   │   ├── public/                 → Static SPA assets (built frontend)
│   │   └── wrangler.toml           → Worker configuration
├── prototypes/             → UI design specifications (HTML mockups)
├── docs/                   → Platform documentation
├── .github/workflows/      → CI/CD pipelines
├── turbo.json              → Turborepo task configuration
└── package.json            → Root workspace configuration
```

## Cloudflare Workers Architecture

### Entry Point

The main Worker is defined in `packages/averrow-worker/src/index.ts`. It exports a standard Workers `fetch` handler along with a `scheduled` handler for cron-triggered feed ingestion.

### Router

The Worker uses [itty-router](https://github.com/kwhitley/itty-router) for HTTP routing. The router is instantiated at module scope and routes are registered declaratively:

```typescript
const router = Router();
router.options("*", handleOptions);           // CORS preflight
router.get("/health", handleHealthCheck);     // Health check
router.get("/api/auth/login", handleOAuthLogin); // Auth routes
// ... 100+ route registrations
```

Routes are organized into sections by feature area: Auth, Scans, Threats, Brands, Feeds, Agents, Email Security, Admin, etc.

### Request Flow

1. Incoming request hits the Worker `fetch` handler
2. Hostname-based routing checks for honeypot domains first
3. The itty-router matches the request path and method
4. Middleware runs (auth, rate limiting) as inline checks
5. Handler function executes and returns a JSON response
6. Security headers are applied via `applySecurityHeaders()`
7. If no API route matches, the request falls through to SPA asset serving

### Authentication

Authentication uses JWT tokens issued via Google OAuth. Three auth levels exist:

- `requireAuth` — Any authenticated user
- `requireAdmin` — Admin role required
- `requireSuperAdmin` — Super-admin role required

Auth middleware is in `packages/averrow-worker/src/middleware/auth.ts`. JWT verification uses `packages/averrow-worker/src/lib/jwt.ts`.

### Rate Limiting

Rate limiting uses KV-based counters, implemented in `packages/averrow-worker/src/middleware/rateLimit.ts`. Different rate limit buckets exist for `auth`, `scan`, and general API usage.

## Database: Cloudflare D1

Averrow uses two D1 databases. Both retain their pre-rebrand `trust-radar-v2*`
names intentionally — renaming a live D1 database is a migration, not a
label change, so this was deferred (see `docs/TERMINOLOGY_LEXICON_2026-07.md`).

| Binding | Database | Purpose |
|---------|----------|---------|
| `DB` | `trust-radar-v2` | Primary data (threats, brands, feeds, users, agents) |
| `AUDIT_DB` | `trust-radar-v2-audit` | Audit log (admin actions, session events) |

### D1 Sessions API (Read Replicas)

Read-heavy endpoints use the D1 Sessions API to route queries to read replicas, reducing latency and offloading the primary. The implementation lives in `packages/averrow-worker/src/lib/db.ts`:

- `getDbContext(request)` — returns a session-aware DB handle from the incoming request's `x-d1-bookmark` header
- `getReadSession(env, ctx)` — returns a read-only session for cron/agent contexts without an HTTP request
- `attachBookmark(response, session)` — attaches the session bookmark to the response for client-side session continuity

Endpoints using read replicas: Dashboard overview, Brands list, Providers list/v2, Observatory (all 5 endpoints), Threats list, Operations list, Agents list.

Write operations (threat ingestion, agent runs, brand monitoring) always use the primary `env.DB` handle directly.

### OLAP Cube Tables

Three pre-aggregated cube tables accelerate UI queries that would otherwise require full `GROUP BY` scans on the 113K+ row `threats` table:

| Table | Primary Key | Purpose |
|-------|-------------|---------|
| `threat_cube_geo` | `(hour_bucket, lat_bucket, lng_bucket, country_code, threat_type, severity, source_feed)` | Geographic aggregates |
| `threat_cube_provider` | `(hour_bucket, hosting_provider_id, threat_type, severity, source_feed)` | Provider aggregates |
| `threat_cube_brand` | `(hour_bucket, target_brand_id, threat_type, severity, source_feed)` | Brand aggregates |

Each cube stores `threat_count` and `updated_at` per dimension combination per hour bucket. Cubes are maintained by:

1. **Navigator agent** (every 5 min cron) — rebuilds current + previous hour via `INSERT OR REPLACE ... SELECT ... GROUP BY`
2. **cube-healer agent** (every 6 hours) — full 30-day bulk rebuild to fix retroactive enrichment drift
3. **admin cube-backfill** endpoint — manual backfill for new cubes or recovery

Cubes use `INSERT OR REPLACE` which is idempotent — overlapping rebuilds are safe.

### Pre-computed Columns

Key tables carry denormalized aggregate columns to avoid JOINs to `threats`:

- `brands.threat_count`, `brands.last_threat_seen` — maintained by feed ingestion and brand-match backfill
- `hosting_providers.active_threat_count`, `hosting_providers.total_threat_count`, `hosting_providers.trend_7d`, `hosting_providers.trend_30d` — active/total maintained by provider stats refresh; trend_7d/trend_30d are rolling 7d/30d new-threat COUNTS (never deltas) written only by `lib/provider-trends.ts` (NEXUS), which zeroes providers absent from the 30d cube window

### Schema Overview

Migrations are in `packages/averrow-worker/migrations/` (88+ migration files). Key tables:

- `threats` — Core threat intelligence records (URL, domain, IP, severity, source)
- `brands` — Monitored brands with canonical domains and threat counts
- `feed_configs` / `feed_status` — Feed ingestion configuration and health
- `users` / `sessions` — User accounts and active sessions
- `agent_outputs` / `agent_runs` — AI agent execution logs
- `campaigns` — Correlated threat campaigns
- `hosting_providers` — Provider reputation tracking
- `email_security_scans` — Email security posture scan results
- `spam_trap_captures` — Spam trap catch records
- `notifications` — User notification queue
- `sales_leads` — Prospector-generated sales leads
- `social_monitor_results` — Social monitoring scan results
- `social_monitor_schedule` — Social monitoring job scheduling
- `brand_profiles` — Brand profile definitions
- `lookalike_domains` — Detected lookalike/typosquat domains
- `ct_certificates` — Certificate Transparency log entries
- `threat_narratives` — AI-generated threat narrative summaries
- `contact_submissions` — Inbound contact form submissions
- `alerts` — Alert rules and delivery tracking
- `organizations` — Multi-tenant organization records
- `threat_cube_geo` — OLAP cube: hourly geo-aggregated threat counts
- `threat_cube_provider` — OLAP cube: hourly provider-aggregated threat counts
- `threat_cube_brand` — OLAP cube: hourly brand-aggregated threat counts

### Migration Naming

Migrations follow the pattern `XXXX_description.sql` with sequential numbering (0001 through 0088+).

## Caching: Cloudflare KV

KV namespace bound as `CACHE` is used for:

- **IOC deduplication** — `dedup:{type}:{value}` keys with 24-hour TTL prevent duplicate threat insertion during feed ingestion
- **Email security scan caching** — `email-sec:{domain}` keys cache scan results for 1 hour
- **Rate limiting** — Per-IP counters for API rate limiting
- **Honeypot site content** — `honeypot-site:{hostname}:{page}` stores generated honeypot HTML
- **Session invalidation** — Forced logout flags checked during auth
- **Page-load endpoint caching** — JSON responses for heavy page-load endpoints, pre-warmed by the Navigator agent on minute-gated phases (every 10/15/30 min — see Cache Pre-Warming below)

### KV Cache Strategy (Page-Load Endpoints)

All high-traffic page-load endpoints check KV before querying D1. Cache keys encode query parameters for proper invalidation. `{scopeSegment}` is `scopeCacheSegment(scope)` from `lib/scope-cache-key.ts`: `global` for unscoped (super_admin/auditor) requests, otherwise `org:{org_id}:{16-hex sha256 of the sorted, de-duplicated brand_ids}` (`org:{org_id}:none` when empty). It replaced a first-3-brand-IDs prefix that let two orgs sharing those IDs read each other's cached data. Standard TTL is 300s (5 min). All cached read endpoints use D1 read replicas via `getReadSession()` and parallelize list + stats queries via `Promise.all()`.

| Cache Key Pattern | TTL | Endpoint |
|-------------------|-----|----------|
| `observatory_nodes:{period}:{source}:{limit}{filters}` | 1800s (24h/7d), 14400s (30d/90d) | Observatory nodes (`observatoryTtl`) |
| `observatory_arcs:{period}:{source}{filters}` | 7200s (24h/7d), 14400s (30d/90d); 300s on the raw-threats fallback | Observatory arcs (`observatoryTtl`) |
| `observatory_stats:{period}:{source}{filters}` | 1800s (24h/7d), 14400s (30d/90d) | Observatory stats (`observatoryTtl`) |
| `cv:observatory.brands_distinct:{hours}h:{source}` | 3600s | Observatory stats `brands_monitored` (DISTINCT over the brand cube, `cachedValue`) |
| `observatory_live:{source}:{limit}` | 120s | Observatory live feed |
| `observatory_operations:{status}:{limit}` | 300s | Observatory operations |
| `dashboard_overview:{scopeSegment}` | 300s | Dashboard overview |
| `dashboard_top_brands:{limit}:{scopeSegment}` | 300s | Dashboard top brands |
| `agents_list` | 300s | Agents list |
| `operations_list:{status}:{limit}:{offset}` | 1800s | Operations list (TTL must exceed the Navigator warm period — Phase A 10 min / B 15 min) |
| `cv:operations.history_14d:{16-hex sha256 of sorted cluster ids}` | 21600s | Operations list per-cluster 14-day sparkline (`cachedValue`) |
| `cc:count.operations.clusters.{status}` | 3600s | Operations list cluster total (`cachedCount`) |
| `operations_stats` | 900s | Operations stats |
| `cc:count.operations.brands_targeted` | 3600s | Operations stats `brands_targeted` (DISTINCT over the brand cube, `cachedCount`) |
| `brand_list:{tab}:{sort}:{limit}:{scopeSegment}` | 300s | Brands list (default view, reduced-cardinality key) |
| `brand_stats` | 1800s | Brand stats (unscoped catalog stats) |
| `threats_list:{filters…}:{scopeSegment}` | 300s | Threats list |
| `cv:threat-agg:{scopeSegment}:{filters…}` | 300s | Threat aggregate (`cachedValue`) |
| `providers_v2:{country}:{status}:{sort}:{limit}` | 300s | Providers v2 list (default view, reduced-cardinality key) |
| `providers_intelligence` | 300s | Provider intelligence |
| `threat_actors:{limit}:{offset}:{filters...}` | 300s | Threat actors list (read replicas, parallel queries) |
| `threat_actor_stats` | 300s | Threat actor stats (parallel 6-query aggregation) |
| `breaches:{limit}:{q}` | 300s | Breach checks (read replicas, parallel queries) |
| `ato_events:{limit}:{status}` | 300s | ATO events (read replicas, parallel queries) |
| `email_auth:{limit}:{domain}` | 300s | Email auth reports (read replicas, parallel queries) |
| `cloud_incidents:{limit}:{provider}:{active}` | 300s | Cloud incidents (read replicas, parallel queries) |

Default page loads (no search, no filter, page 1) use reduced-dimension cache keys for higher hit rates. Filtered/paginated views use full-dimension keys.

### Cache Pre-Warming (Navigator)

The Navigator agent (cron every 5 minutes; each warm phase is minute-gated to a slower cadence below) pre-warms KV caches by calling handler functions with synthetic requests. Each warm uses the exact query string a live client sends, so it writes the KV key that client reads (31 requests across 5 phases; the list is `NAVIGATOR_WARM_TARGETS` in `cron/navigator.ts`, pinned by `test/navigator-warm-targets.test.ts`):

- **Phase A** (every 10 min): Observatory 7d nodes, arcs, stats + side-panel live feed (`limit=8`) + side-panel active operations (`/api/v1/operations?limit=4&offset=0&status=active`) + Intel Feed events (`/api/observatory/events?period=1h&limit=40`, the headline bar and event rail default) (6)
- **Phase A2** (every 15 min): Observatory 24h + 30d nodes, arcs, stats + heatmap 7d (`/api/observatory/heatmap?period=7d`, a non-default mode, so budget-gated) (7)
- **Phase B** (every 15 min at :05/:20/:35/:50, SEQUENTIAL — one target at a time under a 45 s phase budget, 12 s per call, first timeout ends the phase, the four refresh-ahead keys — admin dashboard, inflow 24h / 7d, critical banner — walked first in alternating order so one hanging target can't make the same one miss two warms in a row, the rest rotating per 15-min slot after them): Dashboard overview (MCP smoke probe), Agents list, Campaigns operations list (`limit=12&offset=0`) + stats, Feeds aggregate-stats, admin dashboard snapshot (super_admin variant), Threats inflow 24h + 7d, critical banner (9)
- **Phase C** (every 30 min at :10/:40): side-panel Top Targeted Brands (`/api/brands?view=top&limit=8&offset=0&range=7d`), Threat Actors (`?status=active`) + stats (3)
- **Phase D** (every 30 min at :25/:55, SEQUENTIAL under a 20 s budget): brand stats, movers and the four Explore → Brands catalog aggregates (6)

Phase A runs at :x0 and A2 at :00/:15/:30/:45; no tick runs more than one of A2/B/C/D (`navigatorWarmPhases`, de-stacked 2026-12-03 after the four-phase parallel pile-up at :00 — A, A2, 9 parallel B warms and C, beside page_capture — overloaded D1). It is not full isolation: Phase A (which recomputes the observatory 7d nodes/stats every other tick) and page_capture's 10-minute tick still share :10/:20/:40/:50 with B or C, B's :35 overlaps NEXUS's workflow lanes (from HH:34 on hour % 4 = 0), and :05 sits two minutes before the :07 orchestrator tick; B relies on being sequential there. Each target is D1-metered under its own label, `agent:navigator:warm_<phase>:<slug>` (e.g. `warm_B:threats_inflow_7d`), plus `:bg` for a timed-out call's late reads. A2/B/C/D are skipped when the D1 read budget is over the soft-cap. Under the soft-cap, warm requests are marked with `markCacheRefresh` (`lib/cache-refresh.ts`, an in-process WeakSet marker — not a header, so it cannot be spoofed over HTTP); the Observatory handlers treat a marked request as refresh-ahead and recompute the key once its remaining TTL drops below `min(1800s, ttl/2)` (`refreshMarginSeconds`), so the landing-page keys never lapse between warms while a fresh key is still served from cache (nodes/stats/heatmap carry a 30-min TTL: the 10-min Phase A warm recomputes them every other tick). The cachedValue-based warms (Phase B admin dashboard, threat inflow 24h / 7d and critical banner; Phase D brand stats, movers and catalog aggregates) honour the same marker and recompute ahead of expiry (`refreshAfterSeconds`). Over the soft-cap, every warm runs unmarked — plain fill-on-miss, no forced recompute (and only Phase A runs at all). The remaining handlers (operations list / stats, agents, feeds aggregate, dashboard overview, brands list, threat actors) only fill misses. Observatory handlers normalise `source_feed` absent / empty / `all` to one `all` key segment; only `feeds` / `spam_trap` are otherwise accepted (anything else → 400, no key, no query). The brands-list and dashboard-overview warms write the `global` scope key, which every staff role reads (`getOrgScope` returns null for every `isPlatformStaff` role — PR-F: staff are global, tenant isolation lives in `/tenant` + `/api/orgs/:orgId/*`).

### Counter cache (`lib/cached-count.ts`)

Bare `SELECT COUNT(*) FROM <table>` queries against the threats table
were among the top D1 read offenders (~130M rows/24h across the top 5
patterns). Phase 1 of the D1 spend-reduction track moves these counts
into KV via `cachedCount`:

```typescript
import { cachedCount } from '../lib/cached-count';

const total = await cachedCount(env, 'count.threats.total', 60,
  () => env.DB.prepare('SELECT COUNT(*) AS n FROM threats')
    .first<{ n: number }>().then(r => r?.n ?? 0));
```

Properties:
- KV-backed — cache lookups don't count against the D1 budget.
- TTL is per-call so callers pick a freshness budget appropriate to
  the underlying drift rate (60-300s for hot counters; up to 3600s for
  near-static references).
- Falls through to `compute()` on any KV failure — never crashes,
  never returns stale-or-wrong.
- Setting `ttlSeconds = 0` is the kill-switch: bypasses cache without
  a code change.
- Hit/miss/bypass observed via a fixed-size KV ring; surfaced as
  `cached_count.hit_rate` in `/api/internal/platform-diagnostics`.
  Steady-state expectation is >70% hit rate once warm.

This replaces the legacy `getOrComputeMetric` helper in
`lib/system-metrics.ts` for COUNT-shaped reads. The system_metrics
table remains as the underlying counter store for milestone tracking
and other use cases that need persistent integer values, but it is no
longer the cache layer for query results.

### JSON value cache (`lib/cached-value.ts`)

Sister helper to `cachedCount` for structured results — arrays of
rows, multi-column aggregates, paginated handler responses. Same
TTL/fallthrough/observability semantics, but `T` can be any JSON-
serializable shape:

```typescript
import { cachedValue } from '../lib/cached-value';

const lastOutputs = await cachedValue<Array<{ agent_id: string; ts: string }>>(
  env, 'agents.last_output_per_agent', 60,
  async () => {
    const res = await env.DB.prepare(
      `SELECT agent_id, MAX(created_at) AS ts FROM agent_outputs
       WHERE created_at >= datetime('now', '-30 days') GROUP BY agent_id`
    ).all<{ agent_id: string; ts: string }>();
    return res.results;
  });
```

Hit/miss/bypass observations feed the same `cached_count.hit_rate`
ring in `/api/internal/platform-diagnostics` so a single number
covers both helpers.

## SPA Frontend Serving

The Worker serves the frontend SPA using Cloudflare Workers Static Assets:

```toml
# wrangler.toml
[assets]
directory = "./public"
binding = "ASSETS"
not_found_handling = "404-page"
```

All requests pass through the Worker first, enabling API routing. The `not_found_handling = "404-page"` setting returns a 404 for any path not matching an API route or static file.

## Durable Objects

The `ThreatPushHub` Durable Object (`packages/averrow-worker/src/durableObjects/ThreatPushHub.ts`) is **dormant**: the class and `THREAT_PUSH_HUB` binding are still deployed, but no route upgrades into it (the unauthenticated `/ws/threats` route was removed in 2026-10), no client connects, and nothing broadcasts through it — the feed runner never called `broadcastThreat()`. Live push, if wanted, must re-add a staff-guarded route. `CertStreamMonitor` is the only active Durable Object.

## Cron Triggers

The Worker has 15 cron triggers configured in `wrangler.toml` (see the extensive
comments at `wrangler.toml:43-82`). Since Wave 1A, schedules are **staggered by
minute** to avoid the :00 collision that used to saturate the D1 writer; since
PR-E/F/Q/T, heavy agents and slow enrichment feeds run on **dedicated crons** so
each gets a fresh per-invocation CPU/wall budget instead of competing inside the
hourly orchestrator. `handleScheduled` dispatches by exact `event.cron` match —
hour-only time gates, never minute gates (see the cron-audit rule in CLAUDE.md §6).

| Cron | Dispatches | Purpose |
|------|------------|---------|
| `*/5 * * * *` | navigator | DNS geo-backfill, OLAP cube refresh (current+prev hour), KV cache pre-warming (31 page-load requests) |
| `7 * * * *` | orchestrator | Feed ingestion, Flight Control, agent mesh dispatch (see below) |
| `8 * * * *` | enricher | Domain geo / brand logo / sector / firmographic enrichment (own budget since PR-E) |
| `9 * * * *` | cartographer | Guaranteed hourly maintenance run (own budget since PR-F). Cartographer's only scheduled path since 2026-11-09: FC `scaleAgents` no longer fires backlog instances inside the `:07` orchestrator invocation (it logs a `scaling_deferred` row instead); one run drains ≤1,500 unenriched rows |
| `11 */6 * * *` | sparrow | Takedown automation (PR-Q) |
| `12 */6 * * *` | strategist | Campaign correlation (relocated from orchestrator, PR-Q; moved from `10 */6 * * *` 2026-12-09 — :10 shared page_capture's `*/10` run and Navigator's :10 warm phases A + C) |
| `47 */6 * * *` | cube-healer | Retroactive cube heal: 2-day hot, 14-day cold at 00:47 (moved from `:12` 2026-11-29) |
| `13 */6 * * *` | app_store monitor | App-store impersonation scan (PR-Q) |
| `43 13 * * *` | daily briefing | Own invocation so the ~40-query briefing doesn't compete with the hourly mesh |
| `14 */6 * * *` | dark_web monitor | Paste/ransomware-DLS scan (PR-Q) |
| `15 */6 * * *` | social | social_discovery + social_monitor, discovery-first (PR-Q) |
| `16 0 * * *` | brand_scores | Daily `computeBrandScoresBatch` over the brand catalog (PR-T) |
| `17 * * * *` | abuse_mailbox classifier | Haiku classification of pending abuse-inbox messages (own cron since PR-AY) |
| `19 */4 * * *` | greynoise feed | Dedicated enrichment-feed cron (8×30s sleeps starved the inline chain) |
| `21 * * * *` | seclookup feed | Dedicated enrichment-feed cron (same rationale) |
| `24 14 * * 1` | tenant weekly digest | Org-scoped weekly email for digest-enabled brands (S4; gated on `TENANT_DIGEST_MODE` + per-brand + per-user opt-ins) |

The weekly auto-seeder has **no dedicated cron** — Cloudflare rejects its 5-field
expression (code 10100), so it's gated inside the hourly orchestrator at Sunday
hour===5 (fires 05:07 UTC).

### Orchestrator (hourly at :07)

Inside `runThreatFeedScan` + `handleScheduled`, gated hour-only:
- Every tick: Flight Control, incident recovery sweep, CertStream health, agent_events
  consumer, feed ingestion, brand match, email security, CT monitor, lookalike check,
  trademark scan
- Sentinel: after feed ingestion when new items landed (inline await)
- Analyst: every tick (`ctx.waitUntil`)
- NEXUS: `hour % 4 === 0` (dispatched as the `NEXUS_RUN` Workflow)
- Observer: `hour === 0` · Observer briefing + Narrator: `hour === 6`
- Pathfinder: `hour === 3` (KV throttle, once per 7 days)
- GeoIP refresh: Sunday `hour === 2` · Daily snapshots: NOT in the hourly tick — dedicated `28 0,12 * * *` cron (`handlers/dailySnapshots.ts`)

### Navigator (`src/cron/navigator.ts`)

Independent agent — runs on the `*/5 * * * *` cron. Not managed by Flight Control
(FC monitors its health but does not dispatch it). Previously known as `fast_tick`;
historical `agent_runs` rows carry `agent_id='fast_tick'` while new runs write
`agent_id='navigator'`. 7 phases per run:
1. **Event drain** — Marks stale pending `agent_events` (>5 min old) as done (up to 50 events)
2. **DNS backfill** — Runs domain geo-enrichment batch (200 domains, 8s timeout). Reads candidates from `DNS_QUEUE_DB` (the dedicated `trust-radar-dns-queue` D1) when the binding is present; falls back to `threats` table when unbound. After PR-4 cleanup, state mutations (`attempted_resolve_at`, `enrichment_attempts`) live exclusively on `dns_queue`; `threats` still holds the resolved `ip_address` deliverable but no longer carries per-attempt state. Threats-side dns indexes were dropped in migration 0200.
3. **DNS-queue reconcile** — `lib/dns-queue-reconciler.ts` reads only threats added since the KV cursor (`reconciler:dns_queue:cursor`) and INSERT-OR-IGNOREs them into `dns_queue`. Replaces the pre-PR-BI set-diff reconciler that scanned ~83K rows on both sides every tick. Bounded at 500 candidates read per tick; the cursor is a keyset on `(created_at, rowid)` and advances to the last row read, so ties on one `created_at` second can't pin it (2026-10-06 incident). ~37 rows/tick at current feed inflow; total reconciler reads ≈ 10.7K/day (down from 15M/day pre-PR-BI, 99.4% reduction).
3b. **DNS-queue reap (hour===0 only)** — `lib/dns-queue-reaper.ts` sweeps stale rows whose threats flipped to inactive after enqueue. Bounded ~17K reads per daily run. Writes `reconciler:dns_queue:reaper_last_run` + `reconciler:dns_queue:reaper_last_delta` KV stamps for FC stall detection (alert at >36h gap).
4. **Cube refresh** — Rebuilds current + previous hour for `threat_cube_geo`, `threat_cube_provider`, `threat_cube_brand`, `threat_cube_status`, `threat_cube_arcs` (10 builds total)
5. **Cache pre-warming** — Phase A (Observatory 7d + side panel), Phase A2 (Observatory 24h/30d), Phase B (Dashboard/Agents/Operations/Feeds/admin snapshot), Phase C (Brands/Threat Actors) — 21 requests total (`NAVIGATOR_WARM_TARGETS`)
6. **Logging** — Writes `agent_runs` record with timing, cube row counts, reconciler stats (cursor lag, scanned, enqueued, batch failures), reaper stats (scanned, stale_removed) on the daily tick, and error summary

### Cloudflare Workflows

Heavy agents are dispatched as durable Workflows to avoid blocking the cron mesh:

- `CartographerBackfillWorkflow` — Multi-step enrichment with retry and checkpointing (manual dispatch from `src/index.ts`; FC `scaleAgents` never used it and, since 2026-11-09, no longer starts cartographer inside the `:07` tick)
- `CartographerMainWorkflow` — Durable wrapper for the full 7-phase Cartographer run (manual endpoint today; PR-M)
- `NexusWorkflow` (`NEXUS_RUN`) — Clustering analysis, dispatched from the orchestrator at `hour % 4 === 0` with KV cooldown
- `GeoipRefreshWorkflow` — Weekly MaxMind import (verify-staging → load-locations → chunk-import → atomic-swap)

Workflows run in their own durable execution context with per-step retry policies,
unlike cron invocations which share the Worker's per-invocation CPU/wall budget.

## Email Handling

The Worker receives inbound emails for two purposes:

- **DMARC reports** — Processed by `packages/averrow-worker/src/dmarc-receiver.ts`
- **Spam trap captures** — Processed by `packages/averrow-worker/src/spam-trap.ts`

## Environments

Three environments are configured in `wrangler.toml`:

| Environment | Domain | Purpose |
|-------------|--------|---------|
| Production | `averrow.com` | Live platform |
| Staging | `staging.averrow.com` | Pre-production testing |
| Dev | Local | Local development with wrangler dev |
