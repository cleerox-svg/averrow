# AI Agents

> **As of 2026-10-02 production runs `AI_MODE = "rules_only"` deliberately.** AI had been failing since 2026-07-10 (Anthropic prepaid credit exhausted); AI Strategy Phase 0/1 made rules the primary path and added the switch: `callAnthropic` throws `AiDisabledError` with no request, and helpers report `failure_kind: 'throttled'` (a skip, not an outage). Sentinel, Cartographer, Attributor, Seed Strategist and the Lookalike Scanner have **no AI path**; Narrator severity and Strategist coordination are rules. Agents whose AI path is still present but skipped under `rules_only` (rule/template fallback, or the pass returns early): Analyst brand inference (keyword pre-match remains), Strategist campaign naming, Observer narrative, Narrator prose, Sentinel social assessment (`runSentinelSocialAssessment`), Social AI assessor, Watchdog, app-store and dark-web ambiguous-case classifiers, News Watcher (returns before fetching), advisories feed (extraction skipped), Evidence assembler, brand enricher, Phantom enumerator, Pathfinder, Campaign Hunter, the alert AI judge, and the retired-but-callable sync agents (public trust check etc.). See `docs/AI_STRATEGY_2026-10.md` (including its "Status (2026-10-02)" section) for the inventory and the direction.
>
> Campaign Hunter (`agents/campaign-hunter.ts` + `lib/agent-loop.ts`) is the only multi-turn tool-using agent (`runAgentLoop`; tools in `lib/hunter-tools.ts`). `agents/architect/analysis/analyzer.ts` and `synthesis/synthesizer.ts` are reachable only from `agents/architect/index.ts`, and the Architect agent is retired (not imported or registered in `agents/index.ts`), so they are effectively dead code.

Averrow uses a mesh of AI agents plus infrastructure agents (Navigator, Cube Healer) powered by Claude Haiku via the Anthropic API. Agents are defined as modules in `packages/averrow-worker/src/agents/` and orchestrated by the agent runner in `packages/averrow-worker/src/lib/agentRunner.ts`. The registry is `packages/averrow-worker/src/agents/index.ts`.

**Companion docs:**
- [`AGENT_STANDARD.md`](./AGENT_STANDARD.md) — the contract every agent must satisfy (lifecycle, resource declarations, output schemas, per-agent budgets, approval gates, tests).
- [`AGENT_AUDIT.md`](./AGENT_AUDIT.md) — read-only audit findings against the standard. Phase 2 + Phase 3 closed (2026-05-09 refresh); Phase 4 + Phase 5 in progress.
- [`PLATFORM_DATA_DEPENDENCIES.md`](./PLATFORM_DATA_DEPENDENCIES.md) — cross-surface map of which UI / API / notification path reads from which table, the workflow-agent reconciliation rule, and the checklist when adding a new surface that derives agent status.

This doc is the canonical "what does each agent do" reference. For "what's the status of agent X against the standard," consult the audit. For "how do I write a new agent," consult the standard.

## Name map — agent_id ↔ file ↔ UI display name

Agents are referred to by up to three names: the registry `agent_id` (what
`agent_runs`/`agent_configs` store), the file in `src/agents/`, and the display
name/codename shown in the ops UI (`packages/averrow-ops/src/lib/agent-metadata.ts`).
When grepping, use the file name; when querying D1, use the agent_id.

| agent_id | File (`src/agents/`) | UI display name | Codename |
|---|---|---|---|
| sentinel | sentinel.ts | Sentinel | — |
| analyst | analyst.ts | Analyst | **ASTRA** |
| cartographer | cartographer.ts | Cartographer | — |
| navigator | (cron, `src/cron/`) | Navigator | — (historical runs use `fast_tick`) |
| nexus | nexus.ts | NEXUS | — |
| strategist | strategist.ts | Strategist | — |
| observer | observer.ts | Observer | — |
| sparrow | sparrow.ts | Sparrow | — |
| pathfinder | pathfinder.ts | Pathfinder | — |
| flight_control | flightControl.ts | Flight Control | — |
| attributor | attributor.ts | Attributor | — |
| news_watcher | news-watcher.ts | News Watcher | — |
| watchdog | watchdog.ts | Watchdog | — |
| curator | curator.ts | Curator | — |
| cube_healer | cube-healer.ts | Cube Healer | — |
| narrator | narrator.ts | Narrator | — |
| notification_narrator | notification_narrator.ts | Notification Narrator | — |
| social_discovery | socialDiscovery.ts | Social Discovery | — |
| social_monitor | socialMonitor.ts | **Mockingbird** | social_monitor |
| app_store_monitor | appStoreMonitor.ts | App Store Monitor | — |
| dark_web_monitor | darkWebMonitor.ts | Dark Web Monitor | — |
| trademark_monitor | trademarkMonitor.ts | **Herald** | trademark_monitor |
| ct_monitor | ct-monitor.ts | **Watchtower** | ct_monitor |
| executive_monitor | executiveMonitor.ts | **Doppelganger** | executive_monitor |
| page_capture | pageCapture.ts | Page Capture | — |
| site_script_watch | siteScriptWatch.ts | Site Script Watch | — |
| phantom_enumerator | phantomEnumerator.ts | **Phantom** | phantom_enumerator |
| auto_seeder | auto-seeder.ts | **Recon** | auto_seeder |
| seed_strategist | seed-strategist.ts | Seed Strategist | — |
| enricher | enricher.ts | Enricher | — |
| geoip_refresh | geoip-refresh.ts | GeoIP Refresh | — |
| campaign_hunter | campaign-hunter.ts | Campaign Hunter | — |
| evidence_assembler | evidence-assembler.ts | Evidence Assembler | — |
| abuse_mailbox_classifier | abuseMailboxClassifier.ts | **Sifter** | abuse_mailbox_classifier |
| brand_enricher | brand-enricher.ts | Brand Enricher | — |
| lookalike_scanner | lookalike-scanner.ts | Lookalike Scanner | — |
| trustbot | trustbot.ts | TrustBot | — |
| *retired (status flip 2026-05-14, files + routes intact):* admin_classify, brand_analysis, brand_deep_scan, brand_report, geo_campaign_assessment, honeypot_generator, public_trust_check, qualified_report, scan_report, social_ai_assessor (`url_scan` removed outright 2026-10-04 with the URL-scan feature) | hyphenated file names | plain names | — |

## Agent Infrastructure

### Agent Runner

The agent runner (`packages/averrow-worker/src/lib/agentRunner.ts`) provides the execution framework. Each agent implements the `AgentModule` interface:

```typescript
interface AgentModule {
  name: string;
  displayName: string;
  description: string;
  color: string;
  trigger: "scheduled" | "event" | "manual";
  requiresApproval: boolean;
  execute(ctx: AgentContext): Promise<AgentResult>;
}
```

### AI Client

The agents that still call AI use Claude Haiku via the direct Anthropic API (currently switched off by `AI_MODE=rules_only` — see the note at the top). The AI client is in `packages/averrow-worker/src/lib/haiku.ts` and provides specialized functions:

- `inferBrand()` — Brand identification from domain/URL patterns
- `classifyThreat()` — Threat classification and severity scoring
- `generateInsight()` — Intelligence narrative generation
- `generateCampaignName()` — Campaign naming from infrastructure patterns
- `scoreProvider()` — Hosting provider reputation scoring (no longer called by Cartographer — scoring is rule-based)
- `checkCostGuard()` — API cost control for non-critical agents

Every helper's failure envelope carries an additive `failure_kind` (`throttled` / `budget_cap` = deliberate skip, no request made; `api_error` / `network` / `parse_error` = AI is not working). Callers that fall back to a heuristic on `!success` must not treat the two groups alike.

### AI-call health counters

One agent — **analyst** (sentinel and cartographer emitted them until they moved to rules in Phase 1) — records strictly-API counters (`lib/haiku.ts` `newAiCallCounters` / `recordAiCall`) into `agent_outputs.details`: `aiCallsAttempted`, `aiCallsSucceeded`, `aiCallsSkipped`, `aiFirstFailureKind`, `aiFirstError`. They are the only trustworthy "is AI alive" signal; the legacy `haikuSuccesses` / `haikuFailures` counters in analyst's summary string are **not** (they only move after its confidence gate). Under `AI_MODE=rules_only` every call is a skip, so `attempted` stays 0 and no alert fires. When every call on an agent's required AI path fails it returns `AgentResult.degraded`, and `executeAgent` finalizes the run `partial` with `completed_at` set — `partial` + `completed_at IS NULL` is an in-flight run. Full contract and the reasoning: `CLAUDE.md` §6 "AI-call health".

Consumers of the counters (all `json_extract` the key names, agent-agnostic — a new agent that emits them is picked up with no change):

| Consumer | What it does |
|---|---|
| Flight Control (`agents/flightControl.ts`) | `platform_ai_calls_failing` — `budget_ledger` silent >2h AND an agent with `>= AI_OUTAGE_MIN_ATTEMPTS` (3) attempts / 0 successes in that 2h window. Severity `high` (not `critical`: a critical auto-creates an incident that surfaces on the public status page). Dedup window 50 minutes. Also emails `BRIEFING_RECIPIENT` at most once per UTC day and pushes sticky (`STICKY_PUSH_TYPES`). Needs migration 0272 (`docs/DEPLOYMENT.md`). |
| `/api/{admin,internal}/platform-diagnostics` | `ai_health` block — `per_agent[]` over the requested window plus `agents_all_failing[]` (no 3-attempt floor, so it can list an agent FC has not yet alerted on). |

A new AI-calling agent should adopt the counters; until it does it is invisible to both consumers.

### Agent Registry

Agents are registered in `packages/averrow-worker/src/agents/index.ts`. The registry maps agent names to modules for the scheduler and API.

### Cost Guard

Non-critical agents that still call AI (Observer, Strategist) check a cost guard before making API calls. This prevents runaway Anthropic API costs by tracking daily token usage.

### Operator Surfaces

Two operator-facing pages render the mesh, switchable in real time via the [`VersionToggle('agents')`](../packages/averrow-ops/src/components/ui/VersionToggle.tsx) in the page header. The toggle persists per-device in `localStorage` (`averrow.agents-version`) and the Sidebar / MobileNav "Agents" link follows whichever version is active.

| Surface | Path | Purpose |
|---|---|---|
| **Agents (v2)** | `/agents` | Established Monitor / History / Config tabbed view. Wide per-agent detail panels. Default for the `'agents'` surface. |
| **Agents (v3 preview)** | `/agents-v3` | Next-gen layout — supervisor section at top, workers grouped by category, click-to-expand details, **Network View** mind-map at the bottom. Opt-in via toggle until v3 reaches feature parity. |

**`/agents-v3` surfaces (per `AGENT_AUDIT.md §8`):**

- **Supervisor section** — Flight Control rendered as a first-class concept above the worker grid (`SUPERVISOR_AGENT_IDS`, currently just `flight_control`). New supervisors land by adding their id to the constant.
- **Worker grouping** — agents bucket into 5 sections by `AGENT_METADATA.category`: Intelligence, Response, Platform Ops, Synchronous AI, Meta.
- **Connectivity chips** — every card shows ← upstream / → downstream chips encoded from the `TRIGGER_CHAIN` constant in [`Agents.tsx`](../packages/averrow-ops/src/features/agents/Agents.tsx). Source of truth for the chain itself is [§ Agent trigger chain in `CLAUDE.md`](../CLAUDE.md#6-agent-architecture-rules).
- **Failure-pattern badge** — derived from existing `Agent` payload fields (`circuit_state` / `last_run_status` / `error_count_24h` ratio). Worst-first match: tripped circuit > failing > high error rate > paused. Card variant flips to `critical` for the worst signals.
- **24h activity sparkline** — *(removed: `ActivitySparkline.tsx` was deleted as unused in UI consolidation Phase 1 PR3, 2026-10; the agent cards in `features/agents/Agents.tsx` now render the multi-series `CardHealthChart` area chart, and the drill-down uses `HealthChart`.)*
- **Click-to-expand detail panel** — fetches `useAgentDetail` + `useAgentHealth` lazily on selection. Renders 7d run/error sparklines, lifetime stats (total/success/failures), last error in a sev-bordered code block, and the last 5 outputs with summary + type + relative time + severity dot.
- **Compliance chips** — read real signals: `Registered ✓` (entry in `AGENT_METADATA`), `Metadata ✓` (subtitle present), `Schema ✗` (Phase 4), `Budget ✗` (§11). Honest 2/4 reflects current Phase 2/3 progress.
- **Decommission heuristic** — flags any agent whose `last_run_at` is older than 14 days. Surface count appears in the top "Failure Patterns" stat card.

**Network View ([`AgentNetworkView.tsx`](../packages/averrow-ops/src/features/agents-v3/components/AgentNetworkView.tsx)):**

Pure-SVG interactive mind-map of the trigger chain. No new dependencies — flips with `[data-theme]` for free via CSS-var colors.

| Visual | Meaning |
|---|---|
| Solid arrowed edge | Trigger-chain edge (sentinel → cartographer, etc.) |
| Dashed muted line from Flight Control | Supervision relationship |
| Pulsing amber edge + amber arrowhead | Upstream agent's `last_run_at` within last 10 minutes — **work in flight** |
| Red ring around node | `circuit_state='tripped'` or `last_run_status='failed'` |
| Animated amber halo | Selected node |

Clicking a node selects it in the parent `AgentsV3` `selectedAgent` state — the matching grid card's detail panel opens above the network. The 1-hop subgraph stays full opacity; non-neighbours fade to 0.20.

Sync agents (handler-driven, no inter-agent edges) and the ops cluster (`cube_healer`, `navigator`, `enricher`, `geoip_refresh`) are intentionally omitted from the view — they have nothing meaningful to draw edges to. They remain visible in the worker-grid above.

---

## Agent Reference

### Sentinel

| Property | Value |
|----------|-------|
| **File** | `packages/averrow-worker/src/agents/sentinel.ts` |
| **Trigger** | Hourly tick — event-dispatched when the feed scan ingests new threats |
| **Purpose** | Classify new threats, assign confidence scores and severity |

The Sentinel runs on every feed ingestion cycle. It processes newly ingested threats that lack classification:

- **Rule-based classification** — `ruleBasedClassify`: confidence from the source feed's track record, severity from the threat type. No AI call sits on this path (Phase 1). The former batch-level "state-sponsored pattern" call is deleted.
- **Homoglyph detection** — Detects Unicode/visual lookalike characters in domains (Cyrillic 'a', '0' for 'o', etc.)
- **Brand squatting detection** — Identifies domains containing brand keywords (e.g., `paypal-verify.com`)
- **Confidence scoring** — Assigns 0-100 confidence scores based on source quality and threat type
- **Credential-path escalation** — brand-matched URLs whose path/query carries a login/verify/wallet-style token
- **Remaining AI** — only `runSentinelSocialAssessment` (orchestrator-invoked, not part of `execute()`); it returns before its SELECT under `AI_MODE=rules_only`. Sentinel no longer emits the `aiCalls*` counters.

**Inputs:** Unclassified threats from the `threats` table
**Outputs:** Updated threat records with `severity`, `confidence_score`, and `threat_type`

---

### Analyst

| Property | Value |
|----------|-------|
| **File** | `packages/averrow-worker/src/agents/analyst.ts` |
| **Trigger** | Scheduled — every hourly tick (dispatched via `ctx.waitUntil`) |
| **Purpose** | Brand attribution for threats that rule-based detection missed |

The Analyst processes threats that have no `target_brand_id` assigned. It uses Claude Haiku to infer which brand is being targeted from domain and URL patterns, supplementing the rule-based detection in `packages/averrow-worker/src/lib/brandDetect.ts`.

- Loads the top 100 known brands for context
- Filters against the safe domain allowlist (`packages/averrow-worker/src/lib/safeDomains.ts`)
- Runs brand-threat correlation via `packages/averrow-worker/src/brand-threat-correlator.ts`
- Processes up to 30 unattributed threats per run
- Brand matching falls back to keyword rules when Haiku fails; if every call fails the run finalizes `partial` with a severity-`high` diagnostic (strictly-API counters — see "AI-call health counters")

**Outputs** (`agent_outputs`): writes `type='insight'` rows for actionable narratives —
"Active Phishing + No DMARC", "AI-Generated Threat Detected", "Risk Score Spike",
"External Validation" — and one `type='diagnostic'` per-run summary. Insight rows
surfaced via `/api/insights/latest` → Home "Latest Intel" until both were retired
(#1756 / PR-D, 2026-10); no API reads them now. (Pre-2026-05-16 audit, insights were
`type='classification'` and never reached any consumer.)

**Inputs:** Threats with `target_brand_id IS NULL` and a non-null `malicious_domain`
**Outputs:** Updated `target_brand_id` on threat records; `agent_outputs` entries

---

### Observer

| Property | Value |
|----------|-------|
| **File** | `packages/averrow-worker/src/agents/observer.ts` |
| **Trigger** | Scheduled — daily at 00:41 UTC, dedicated `41 0 * * *` cron (`OBSERVER_CRON`, since 2026-11-10; was inline at hour 0 on the :07 mesh). Event — `pivot_detected` from NEXUS via the :07 agent_events consumer |
| **Purpose** | Generate intelligence briefings from trend analysis |

The Observer synthesizes threat data from the last 24 hours into human-readable intelligence briefings. It gathers:

- Threat volume and severity distribution
- Top targeted brands (with IDs for dashboard linking)
- Top hosting providers
- Recent agent outputs from other agents
- Feed health status

This context is sent to Claude Haiku, which generates 3-5 professional intelligence briefing items. Briefings are stored as `agent_outputs` and surfaced in the HUD and insights panel. Creates user notifications for critical findings.

**D1 reads (2026-11-10):** the 24h top-brands, top-providers and threat-type aggregates read the hourly cubes (`threat_cube_brand` / `_provider` / `_status`, hour index pinned with `INDEXED BY`; SQL exported as `OBSERVER_*_24H_SQL`). The raw-threats versions read ~1.55M rows per run (`SCAN threats USING INDEX idx_threats_type` plus a full `brands` scan); the cube versions read ~2.5K. **Pivot-triggered runs (2026-11-10):** `pivot_detected` events (kind `dormancy` / `infra_movement`) stay pending until the hourly :07 consumer (Navigator expires targeted events only after 3h), are coalesced to one observer run per tick and capped at 3 per UTC day (`lib/agent-event-dispatch.ts`). The run receives every folded payload as `input.events` and writes one focused rule-based `insight` (`lib/observer-pivot-report.ts`): which operations moved infrastructure (+ASNs with the new and previous ASN lists, +IPs, +cert serials) and which clusters went dormant, severity `high` when any infrastructure moved, else `medium`; `details` lists cluster ids, ASNs and the parsed events. No AI call, no weekly report and no D1 aggregate reads on this path. **Catch-up (2026-11-10):** agent_runs has no trigger column, so Flight Control does not judge Observer by its newest run (that may be a pivot run). Every non-event run — the `41 0 * * *` cron, FC's stall-recovery catch-up or a manual `POST /api/agents/observer/trigger`, never a pivot run — stamps KV `observer:last_scheduled_success_at` (14-day TTL, `lib/observer-schedule-marker.ts`) once the briefing is built (also when the run ends degraded/`partial` because every AI call failed: the rule-based briefing still exists), and FC's `getAgentHealth` measures Observer's stall age from it (`AgentHealth.stall_reference_at`; `planStallRecoveries` uses the same reference, and only a newer scheduled success resets the recovery cooldown). A failed or missing 00:41 briefing is therefore stalled once the last scheduled success is > 25h old (stallThresholdMinutes 1500) and FC re-runs it (one per tick, 2h→24h backoff), even when a pivot run succeeded in between. Without a marker (first deploy) FC falls back to the newest agent_runs row. `platform_agent_stalled` still fires only for a run stuck in `running`.

**Inputs:** Aggregated threat statistics, brand targeting patterns, provider data
**Outputs:** Intelligence briefing entries in `agent_outputs`; user notifications

---

### Strategist

| Property | Value |
|----------|-------|
| **File** | `packages/averrow-worker/src/agents/strategist.ts` |
| **Trigger** | Scheduled — dedicated `12 */6 * * *` cron (00:12/06:12/12:12/18:12 UTC; `STRATEGIST_CRON`, `cron/orchestrator.ts`), `executeAgent` in its own invocation (PR-Q). Was `10 */6 * * *` until 2026-12-09: at :10 it shared the minute with page_capture's `*/10` run and Navigator's :10 warm phases A + C, and the 12:10 run on 2026-12-09 lost all 20 count-sweep clusters to D1 overload. Minute 12 is off the */5 and */10 grids and used by no other trigger; strategist's only time gate is hour-only, so no gate moved with it |
| **Purpose** | Campaign correlation and clustering |

The Strategist identifies coordinated threat campaigns by correlating shared infrastructure:

- **IP clustering** — Groups threats sharing the same IP address (3+ threats threshold)
- **ASN clustering** — Groups threats from the same autonomous system
- **Registrar clustering** — Identifies bulk domain registrations
- **Timing analysis** — Detects threats registered in close temporal proximity

When clusters are found, Claude Haiku generates descriptive campaign names (skipped under `AI_MODE=rules_only` — the campaign keeps its technical ID name). The former Haiku "coordinated campaigns" check was removed in Phase 1; infrastructure correlation across campaigns is NEXUS's connected-components post-pass. New campaigns are created in the `campaigns` table, and threats are linked via `campaign_id`.

**D1 reads (migration 0315):** the "active, no campaign" lookups (IP GROUP BY, 7-day registrar GROUP BY, per-registrar `campaign_id` UPDATE, fallback distinct counts) pin the partial indexes `idx_threats_no_campaign_ip` / `idx_threats_no_campaign_registrar` with `INDEXED BY` via `withIndexHintFallback` — unpinned they planned via `idx_threats_campaign` and walked ~1.2M rows each (the fallback distinct counts were removed 2026-12). Keep each query's WHERE containing the index's partial terms verbatim. `campaigns.brand_count` / `provider_count` / `threat_count` are recomputed (one correlated subquery, `CAMPAIGN_COUNTS_SET_SQL`; strategist is the only writer of all three) for the campaigns the run created or grew, every run; every campaign is recomputed about once a day by a chunked, rolling sweep (`runCountSweep`), because analyst's geo-campaign links and later brand/provider enrichment change untouched campaigns' inputs. The sweep advances only on the 06:12 and 18:12 UTC runs (06:10 / 18:10 before the 2026-12-09 cron move) (hour-only gate on the run's start hour — 6 and 18 are never NEXUS's `hour % 4 === 0`; no minute gate), and not when a sweep completed less than 20h ago (so a sweep finished at 06:1x isn't redone at 18:12). State is ONE KV key, `strategist:campaign_counts_sweep` (JSON: `cursor`, `sweepStartedAt`, `lastCompletedAt`, `failAfter`, `failCount`; 30-day TTL refreshed on every write) — not day-keyed, so an unfinished sweep is never abandoned; it walks `campaigns` by id keyset (500 per page), groups consecutive campaigns into `UPDATE … WHERE id IN (…)` chunks of ≤ 20K linked threats by `threat_count` (kept current by the sweep itself; a larger campaign stands alone) and ≤ 90 ids, pauses 1.5 s between chunks, advances the cursor after each chunk and wraps to the start at the end, stamping `lastCompletedAt`. A chunk that fails on 3 consecutive attempts (`COUNT_REFRESH_SKIP_AFTER_FAILURES`, keyed by the cursor it starts at) is skipped, listed in `output.campaignCountsFull.skipped` and a `high` diagnostic. The old day-keyed keys (`strategist:campaign_counts_full:<day>`, `…_cursor:<day>`) are ignored and expire. Before 2026-12 this was one correlated UPDATE over every campaign (~6,600 campaigns / ~343K threats) on the 00:10 run with no deadline or retry: 8 of 13 midnight runs failed (96–760 s) and the 06:10 fallback ran 853 s. Between sweeps the stored counts of untouched campaigns can lag about a day; the campaign detail view computes live counts.

**Overload hardening (2026-12):** every run-level statement (the IP / registrar GROUP BYs, the five context reads, `loadCampaignIdsByKey`, the count refreshes, dormant sweep, rename reads and updates) runs through `withOverloadRetry` (`lib/d1-retry.ts`, the helper behind cartographer's `cartographerD1`: 3 s / 6 s / 12 s overload backoff, never sleeping past a deadline). Head statements are bounded by `RUN_BUDGET_MS` (210 s); tail statements by `TAIL_DEADLINE_MS` (270 s from run start, headroom for finalize). The dormant sweep, rename reads/updates and touched-count refresh absorb transient D1 errors (a `diagnostic` output; a touched failure also degrades the run) and still throw anything else (schema / syntax). A sweep that runs out of time — including `withD1Retry` giving up because its next sleep would pass the deadline (`isD1RetryDeadlineGiveUp`) — stops `deadline` and does NOT degrade: it resumes on the next eligible run. A chunk that keeps failing ends the run `degraded: campaign_counts_incomplete`, and counts more than 36h old (no completed sweep) `degraded: campaign_counts_stale` → `partial` with `completed_at`, never failed or orphaned. `output.campaignCountsFull` carries status / chunks / campaigns / cursor / last_completed_at (+ stop_reason, error, skipped, stale). The former "outputs empty" fallback (two ~1.2M-row COUNT(DISTINCT) reads) was unreachable — the rename diagnostic is always emitted — and was removed.

**Customer campaign alerts (2026-12-04):** when a campaign passes the significance rule (`lib/campaign-significance.ts`), `createBrandAlertsForCampaign` (`lib/alert-fanout.ts`) writes one ORG-PRIVATE `campaign_impacts_brand` alert per (org, brand) for every org that claims a brand in the campaign AND is entitled — Enterprise plan or the super_admin `organizations.campaign_alerts_override` (migration 0348; single definition `lib/campaign-alert-entitlement.ts`), and only while billing keeps plan entitlements on — the `syncOrgModulesToPlan` module policy, reused as `isBillingEntitled` / `billingEntitledSql` (`lib/entitlements.ts`): `trialing` / `active`, or a hand-provisioned `unbilled` org (`isHandProvisionedOrg`: no `stripe_subscription_id`). `past_due`, `cancelled` and an `unbilled` org WITH a subscription id (Stripe `incomplete`) are not entitled, override included. Recipient: `resolveAlertUserForOrg`. Dedupe: createAlert's atomic dedupe-by-source, one per (org, brand, campaign) forever; a legacy brand-wide (org_id NULL) alert for the brand + campaign also counts. Every statement runs under `withOverloadRetry` inside min(60 s, the Strategist's head deadline) per call. The summary reports `not_entitled`, `no_recipient`, `skipped_duplicate`, `tier_gated`, `budget`, `errors`. A suspended org still gets its alert row (CLAUDE.md §7: suspension keeps alert creation); outbound delivery — `alert.created` org events, webhooks, digests, client notifications — is gated on org status by the delivery paths (`isOrgActiveForDelivery` / `ACTIVE_ORG_SQL`). Both fan-out triggers resolve brands through `threats.campaign_id`, so in every branch — a NEW campaign (IP or registrar cluster) and the escalation of an existing one — the fan-out runs AFTER the cluster's unlinked threats are linked to the campaign: a new campaign alerts its brands on first detection, and an escalation includes the brands of the threats linked in the same run (both pinned by `test/campaign-and-actor-alerts.test.ts`).

**Inputs:** Uncampaigned active threats with shared infrastructure indicators
**Outputs:** New/updated `campaigns` records; linked threats; `agent_outputs` entries; org-private `campaign_impacts_brand` alerts

---

### Cartographer

| Property | Value |
|----------|-------|
| **File** | `packages/averrow-worker/src/agents/cartographer.ts` |
| **Trigger** | Scheduled — every hourly tick (dispatched as `CartographerBackfillWorkflow`) |
| **Purpose** | Infrastructure mapping and hosting provider reputation scoring |

The Cartographer operates in two phases:

1. **Geo enrichment** — Enriches threats missing geographic data (IP geolocation via `packages/averrow-worker/src/lib/geoip.ts`)
2. **Provider scoring** — Scores the top 50 hosting providers with the deterministic `computeHeuristicScore` (threat volume, response times, trends). No AI call since Phase 1; `costGuard: 'exempt'`, and Flight Control no longer gates Cartographer scaling on `pause_all_ai`.

Also runs email security scans for monitored brands via `packages/averrow-worker/src/email-security.ts`.

**Run budget (2026-11-10):** one 8-minute wall-clock budget (`CARTOGRAPHER_RUN_BUDGET_MS`) is checked before every phase and inside the Phase 0 batch / RDAP and Phase 3 brand loops. When it is spent the remaining work is skipped and listed in the summary's `details.budget_skipped`, and the run returns `degraded` — `agent_runs.status='partial'` with `completed_at` set, never an orphan; the next hourly run continues. RDAP is capped at 20 attempts (and 10 successes) per run. Phase 2's distinct-campaign count per provider is KV-cached for 24h (`carto:provider_campaigns:<id>`); a run computes misses only up to a 150K estimated-row budget (providers' `total_threat_count`) and defers the rest (`details.providers_deferred_campaign_budget`) instead of re-reading ~607K threat rows every run.

Cartographer no longer emits the `aiCalls*` counters; it finishes `degraded` only when the run budget is spent. An insight row is emitted only when the rule score moves meaningfully versus `hosting_providers.last_score` (or for a repeat offender); the top-threat-types breakdown on an insight comes from `threat_cube_provider` (active threats in the cube window), queried only for emitting providers.

**Inputs:** Threats missing `country_code`; hosting providers with `total_threat_count > 0`
**Outputs:** Enriched threat records (`threats.registrar`, `registration_date` populated via IANA RDAP bootstrap — switched from rdap.org in PR-C of the 2026-05-16 audit because rdap.org returns HTTP 403 to CF Workers); provider reputation scores (`hosting_providers.reputation_score`); `agent_outputs` entries (`type='insight'` for providers with reputation <70 OR repeat-offender ≥3 campaigns, `type='diagnostic'` for per-run stats); `provider_threat_stats` rows (today / 7d / 30d / all-time, written by `aggregateProviderStats` and read by `GET /api/providers/stats`)

**Historical (superseded by Phase 1):** the 2026-05-16 AI cost gate (skip Haiku for providers with <5 active threats and no campaign history) is moot — provider scoring no longer calls AI. Insight payloads (`risk_factors`) surfaced via `/api/insights/latest` → Home "Latest Intel" until both were retired (PR-D, 2026-10).

---

### Pathfinder

| Property | Value |
|----------|-------|
| **File** | `packages/averrow-worker/src/agents/pathfinder.ts` |
| **Trigger** | Scheduled — daily at 03:00 UTC (KV throttle enforces ≤1 run per 7 days) |
| **Purpose** | Sales intelligence and lead generation |

Pathfinder (formerly "Prospector") implements a three-stage pipeline:

1. **Prospect identification** — Scores brands from platform data (threat count, email security grade, phishing URLs, spam trap catches) to identify high-value sales prospects
2. **Company research** — Uses Claude Haiku to research the company and identify security leadership contacts
3. **Outreach generation** — Generates personalized outreach email drafts with two subject/body variants

Processes up to 5 prospects per run. Results are stored in the `sales_leads` table with pipeline status tracking (identified, researched, drafted, approved, sent, responded, booked, converted, declined).

**Inputs:** Brand data with threat metrics, email security scores
**Outputs:** `sales_leads` records with research and outreach drafts

---

### Sparrow

| Property | Value |
|----------|-------|
| **File** | `packages/averrow-worker/src/agents/sparrow.ts` |
| **Trigger** | Scheduled — every 6 hours (hours 0/6/12/18, via `ctx.waitUntil`) |
| **Purpose** | Takedown automation — drafts and submits takedown requests for active phishing infrastructure |

Sparrow identifies active threats with high confidence and drafts takedown notices routed to hosting provider abuse desks, registrars, and brand-protection platforms.

**Outbound email (S1, 2026-06):** Phase G dispatches through
`lib/takedown-submitters/`. When `TAKEDOWN_SEND_MODE='live'` (wrangler var,
default `'draft'`), the email-send submitter delivers the abuse report via
Resend from `takedowns@averrow.com` (Reply-To routes into the abuse-mailbox
pipeline, migration 0214) and Phase H follow-ups send the same way. In draft
mode behavior is the historical queued-draft flow for manual ops send.
Gates, all required: org entitlement (`org_modules`) + signed
`takedown_authorizations` covering the module + provider
`auto_submit_enabled=1` + the signed `scope_json.max_takedowns_per_month`
(enforced in Phase G; cap exhaustion leaves drafts and fires a
`takedown_monthly_cap_reached` tenant notification once per org per month).
Kill switch: flip the var back to `'draft'`.

**Lookalike drafts (Phase B2, 2026-10-22):** candidates come ONLY from
org-owned brands, and ownership is filtered IN the selection SQL
(`owningOrgIdSql`, the same `org_brands` subquery `resolveOwningOrgId` runs for
phases B/D/E/F). **Owner = the earliest claim** (`ORDER BY created_at ASC, id
ASC`). `is_primary` does not rank: it is set by the caller of
`POST /api/orgs/:orgId/brands`, and with `UNIQUE(org_id, brand_id)` it only
marks one org's primary brand, so ranking on it let a later claimant take a
brand over. Before this, the 10-row `LIMIT` was taken across all
brands and orgless rows were dropped afterwards; with ~4.2K eligible
lookalikes and 4 org-owned, every run filled its 10 slots with unowned brands
and drafted nothing. Other filters are unchanged (`registered = 1`, no
`takedown_id`, HIGH/CRITICAL, not `benign`/`taken_down`, web or MX). Order is
CRITICAL first, then oldest `first_seen`, then `id`; drafted rows leave the
set, so the owned backlog drains at 10 per run. **Drafting starts on
ownership:** every `INSERT INTO org_brands` path (`handleCreateOrg`,
`handleAssignOrgBrand`, `handleConvertLeadToTenant`) calls
`scheduleOwnedLookalikeDrafts` (`lib/lookalike-ownership-drafts.ts`), which
runs `createTakedownsFromLookalikesForBrand` (same SQL + insert code, scoped to
the brand, ≤10) under `waitUntil`. The hook is org-scoped: it gets the org
that inserted the claim and drafts only when that org is the resolved owner,
so a later claimant of an owned brand drafts nothing (the cron keeps drafting
into the owner). It is best-effort and never fails the
request. The draft batch is conditional on `takedown_id IS NULL`, so the hook
and the cron never double-draft one row. These are drafts only: Phase G
authorization, policy and caps still decide every submission. Because consent
is per org/module, not per brand, Phase G also re-checks that
`org_brands(org_id, brand_id)` still exists for each takedown (in its
candidate SELECT and again in the atomic claim `UPDATE`); if not, the row
stays in draft and is counted in `auto_submit_skipped_brand_not_owned`.

**Inputs:** Active threats with resolved hosting/registrar attribution
**Outputs:** Takedown submissions tracked in `takedowns` table; `agent_outputs` entries

---

### Nexus

| Property | Value |
|----------|-------|
| **Workflow** | `packages/averrow-worker/src/workflows/nexusRun.ts` (class `NexusWorkflow`, binding `NEXUS_RUN`) |
| **Agent module (fallback)** | `packages/averrow-worker/src/agents/nexus.ts` (manual trigger only at `/api/internal/agents/nexus/run`) |
| **Trigger** | Scheduled — every 4 hours (hours 0/4/8/12/16/20). Cron at `hour % 4 === 0` calls `dispatchWorkflow()` in `lib/workflow-dispatch.ts`, which has KV cooldown on `WorkflowInternalError` + last-dispatch stamp watched by FC supervisor. |
| **Purpose** | Infrastructure cluster detection — the operations layer |

Nexus correlates shared infrastructure into `infrastructure_clusters` rows that represent distinct threat actor operations, via a 6-lane precedence pipeline (most-specific first — first lane to claim a threat wins): cert-serial → cert-SAN → per-IP fan-out → /24 subnet → registrar cohort → ASN (mops up leftovers). The cert lanes run first because shared certificate identity is near-conclusive same-operator evidence; the ASN pass runs last even though it's the oldest lane. Pivot detection emits immediate events for Observer.

**One lane implementation (2026-10-14):** the six threats-table lanes live in `lib/nexus-threat-lanes.ts` (`runCertSerialLane` … `runAsnLane`, then `retireNonOperationalLaneClusters`). The workflow wraps each in its own `step.do`; the agent calls the same functions. Parity is pinned by `test/nexus-lane-parity.test.ts`: it checks call order and that neither file contains lane SQL, then runs both paths over identical seeded databases and compares the resulting rows.

**D1 overload pacing (2026-12-02).** NEXUS hours carried the day's core D1 overload spikes (64–113 rejections/hour vs 0–35 elsewhere; `nexus_run` was the top overload source, ~1.96M rows and ~1,000 statements per run). Three changes, none of which alter what NEXUS computes (parity test unchanged):
- **Lane writes** (`applyLaneWrites`, `lib/nexus-threat-lanes.ts`, both paths): each row's `[upsert, ...stamps]` go into `db.batch()` calls of ≤ 24 statements and ≤ 8 stamps (`LANE_WRITE_BATCH_STATEMENTS` / `LANE_WRITE_BATCH_STAMPS` — a batch is one transaction, and heavy ASN stamps would otherwise hold it and all re-run on an overload; a row with more stamps gets its own batch; a row is never split, its upsert precedes its stamps — within one lane the rows' keys are disjoint, so batch order can't change a stamp). Every batch runs under `withD1Retry` with the overload backoff (3 s / 6 s / 12 s), no retry starting more than 4 min after the lane began writing (`LANE_WRITE_RETRY_BUDGET_MS`). A batch that still fails is replayed row by row, so a deterministic error costs only its row. An overload rejection that a retry lands is no longer a lost write; `LaneResult.writeErrors` counts only failures that survived the retries, `writeRetries` the retries spent. The ASN lane's `pivot_detected` insert retries overload rejections only, with one id across attempts.
- **Workflow pacing** (`workflows/nexusRun.ts`): a cron-dispatched instance (created at UTC hour % 4 === 0 before HH:34) first `step.sleepUntil`s HH:34 (`NEXUS_CRON_START_MINUTE`, computed from `event.timestamp`), off the :07–:23 burst (feed pool, enrichment loop, :08 enricher, :09 cartographer, :16 brand_scores at 00, :18 ct_monitor, :19 greynoise, :21 seclookup, :22 lookalike, :23 trademark) and before the 00:41 observer / :47 cube_healer. The on-demand `POST /api/internal/agents/nexus/workflow` route passes `params.immediate: true` by default and starts at once (`?immediate=0` opts into the deferral); an instance created at any other time also starts at once. A 12 s `step.sleep` (`NEXUS_PACE`) follows each lane, the retire pass and component grouping (8 pauses), and the lane / tail steps retry at 15 s then 30 s (`NEXUS_STEP_CONFIG`). Expected: work ~:34–:38 (under sustained overload it can run past :41 and overlap the 00:41 observer / :47 cube_healer on 00/12), `batch_complete` ~30 min after `workflow_dispatched`; FC's 360-min nexus stall clock and the 12 h dispatch-silence alert are unaffected.
- **`batch_complete`** metadata carries `write_errors` / `write_retries` per lane (`cert_serial`, `cert_san`, `per_ip`, `subnet24`, `registrar`, `asn`) plus `write_errors_total` / `write_retries_total`; the row is `warning` severity when any write was lost.

**Cluster-quality rules (owner-approved 2026-10-14):**
- **Shared infrastructure.** `lib/shared-infra-asns.ts` holds two disjoint lists. `MULTI_TENANT_ASNS` (27) are networks where one IP serves many unrelated tenants: CDN and anycast, site builders, free and mass shared hosts, parking and registrar hosting. Google's front-end network AS15169 (Sites, Forms, Blogger, appspot, Firebase Hosting) and Amazon's primary AS16509 (CloudFront, S3 website endpoints, Amplify) are on this list. `SINGLE_TENANT_IAAS_ASNS` (14) are hyperscalers and VPS providers: the ASN is a landlord, but one IP is normally one customer. It keeps EC2's AS14618 and AS8987, and Google Cloud's AS396982: GCE VM IPs are one customer each, and a Google Cloud load-balancer IP belongs to one customer project. `SHARED_INFRA_ASNS` is their union. A cluster keyed on the ASN alone, or on a /24, on either list is not operator evidence. A single IP on an IaaS ASN is evidence. Cert clusters on either list are evidence. The same file holds the one ASN normaliser (`asnKey`, SQL twin `asnKeySql`) used by the NEXUS lanes, cluster retirement and the Observatory operations-geo classifier.
- **ASN lane.**
  - Groups only `status='active'` threats. `threat_count` counts every active threat on the ASN and type, including ones a more-specific lane already claimed.
  - Normalises ASN strings to `AS<digits>`, so `"AS13335 Cloudflare, Inc."` becomes `AS13335`. The stamp matches every raw spelling in the group.
  - Skips `SHARED_INFRA_ASNS` (both lists), the IP-reputation types `scanning` and `malicious_ip`, and empty or NULL types. An empty type used to loop between supersede and reactivate.
  - Does not emit a group whose brand fan-out exceeds 150 (`ASN_MAX_BRAND_FANOUT`). One ASN spanning that many brands is a landlord.
  - Caps confidence at 40 (`computeAsnClusterConfidence`). Score starts at 15. It adds +15 for 2 or more campaigns (the main lift), +5 for one campaign, +5 for 50 or more threats, and +5 for 5 or fewer brands. It loses 10 when a group spans more than 50 brands. There is no country term, because an ASN is almost always one country's address space.
  - The dormancy-pivot gate is now `>= 25`, because the old `> 40` gate can no longer fire. The agent-only `intel_predictive` gate is now `>= 35`, down from 70.
- **Per-IP lane.**
  - Candidates need at most `DEFAULT_HUB_FANOUT_THRESHOLD` (150) brands.
  - Excludes threats on multi-tenant ASNs. IaaS IPs stay eligible, and the hub cap drops the shared ones. An unknown ASN still qualifies.
  - Excludes bogon IPs in reserved / private ranges: 0/8, 10/8, 127/8, 169.254/16, 172.16/12, 192.168/16 and 100.64/10 (`NOT_BOGON_IP_SQL`, JS twin `isBogonIpv4`). Both test the space-trimmed IP, so the lane and the retire pass, which reads the cleaned IP from the cluster id, agree on padded values.
  - Ranks by threat count.
  - Confidence comes from volume and single-network hosting. Breadth is no longer rewarded: the score drops when a cluster nears the hub threshold.
  - The stamp now applies the same filter as the select.
- **/24 lane.** Uses `SHARED_INFRA_ASNS` (both lists) in place of the old 5-ASN CDN literal, and excludes bogon and private ranges. The stamp now applies the same filter; before, it claimed CDN members the grouping had excluded.
- **Read path for the ASN and /24 lanes (migrations 0323 + 0324, 2026-11-08).** Each lane's SELECT walks its own covering partial index: `idx_threats_asn_lane` (active, ASN-bearing, non-IP-reputation rows, keyed on `asnKeySql(asn)`) and `idx_threats_subnet_lane` (active, IP-bearing, brand-attributed rows, keyed on `rtrim(ip_address, '0123456789')`, which is `ip_subnet24`'s value expression). There is no table lookup and no temp b-tree for the GROUP BY, so a call reads only the qualifying index entries. Before 0323 the ASN lane read ~2.28M rows per call and the /24 lane ~1.34M. The keys are expressions rather than an `asn_norm` column because an index on a VIRTUAL generated column is never covering in SQLite, and a stored column would need every `threats.asn` writer, or a trigger, plus a backfill. SQLite keeps an expression index current on every write. Both SELECTs pin their index with `INDEXED BY` through `withIndexHintFallback`: a missing index or drifted WHERE re-runs the query unhinted. Keep the lane SQL's key expressions and WHERE terms as they are, because the planner matches them against the index text. `test/nexus-lane-covering-indexes.test.ts` pins the texts, the plans, and result equality with the pre-0323 lanes.
- **Names describe the evidence** (`lib/cluster-naming.ts`): `AS4837 · malware distribution`, `Cert SAN 85bbc2… · 370 domains`, `IP 203.0.113.7 · 14 brands`, `Subnet 74.115.51.0/24 · 6 IPs`. Names no longer start with an arbitrary country.
- **`country_counts`** (migration 0302) holds `{CC: n}` for the top 20 countries. Each lane fills it in the same scan by tallying a non-distinct `GROUP_CONCAT(country_code)`. Adding country to the `GROUP BY` instead would break the lanes' `COUNT(DISTINCT …)` aggregates and their HAVING/LIMIT bounds.
- **Retirement — `infrastructure_clusters.retired_reason`** (migration 0303, `lib/cluster-status.ts`; NULL = live). Retirement never changes `status`: prod's table carries `CHECK (status IN ('active','dormant','disrupted'))`, so a retired row keeps its status and every reader must filter `retired_reason IS NULL` itself.
  - `superseded`: legacy random-UUID duplicates (migration 0303), plus `cluster_asn_*` rows keyed on a malformed ASN.
  - `shared_infra` applies to three kinds of row. ASN rows qualify on either shared list, an IP-reputation type, or more than 150 brands. Per-IP rows qualify on a multi-tenant ASN, a bogon IP, or more than 150 brands; an IaaS ASN alone does not retire them. Subnet rows qualify on either shared list, a bogon range, or more than 150 brands.
  - Each run, `retireNonOperationalLaneClusters` sets `retired_reason` on stale ASN, per-IP and subnet rows (it never writes `status`). The rules mirror each lane's filter, so a row the lane still emits is never retired. A row that qualifies again is reactivated: per-IP and subnet upserts clear `retired_reason` only when it is `shared_infra` (never `superseded`); the ASN-lane upsert clears it unconditionally, which revives a canonical `cluster_asn_*` row superseded for a malformed ASN once the lane rewrites it (legacy UUID ids can never collide with a lane id). The ASN lane's upsert (`UPSERT_LANE_STATUS_SQL`) still owns `status` (`active` / `dormant`).
  - Every reader excludes retired rows (`notRetiredClusterSql()` / `liveClusterStatusSql()`), including readers that also filter on status: Attributor, Attribution Backlog, Operations, Observatory, actor lenses, trends, public proof, components, infra-movement, OTX inheritance, milestones and diagnostics. `test/cluster-retirement.test.ts` checks this statically; a bare status filter does not pass it.
  - Retired rows keep `actor_id`, counts and notes, so retirement can be undone.
  - `GET /api/observatory/operations-geo` drops retired rows for both `status` values, and `include_shared=1` does not bring them back. Its request-time `shared_infra`/`hub`/`ip_reputation` flags only catch rows NEXUS has not re-evaluated yet.
  - Threats still stamped to retired ids are moved by the bounded internal job `POST /api/internal/nexus/cluster-retirement` (`lib/cluster-retirement.ts`). It runs as a dry run unless `dry_run=0` is passed. It overwrites `threats.cluster_id`, so each moved threat is first recorded in `cluster_repoint_log` (migration 0305) in the same batch, and the move can be undone from that table. Undo one `run_at` at a time, newest first; the POST result and its `audit_log` row both carry `run_at`. A log row can exist for a threat whose guarded UPDATE was skipped because a concurrent NEXUS stamp got there first; the undo's `cluster_id IS new_cluster_id` guard leaves such a threat alone.

**Connected-components post-pass (S2.4 / D5a):** after all six lanes finish, `lib/cluster-components.ts`'s `groupClusterComponents()` runs as a pure-SQL, no-AI post-pass that groups the per-key `infrastructure_clusters` rows a single operator spans (e.g. one cert-serial cluster + one per-IP cluster) into a transitive component, stamping `infrastructure_clusters.component_id`. Edges are **specific-evidence only** — cert-serial / cert-SAN / per-IP clusters may bridge; ASN / /24 / registrar clusters are receive-only leaves and can never connect two bridges (the over-merge trap). A hub-fan-out exclusion (>150 brands) and a 25-cluster component-size cap both fail safe toward under-merge. `component_id` is derived deterministically from the minimum bridge-cluster id, so it's stable run-over-run and identical whether Nexus ran via the agent-module fallback or the `NEXUS_RUN` workflow. Wired identically into both `agents/nexus.ts` and `workflows/nexusRun.ts`. Purely additive: it does not touch `threats.cluster_id` stamping or `lib/cluster-attribution-inherit.ts`, and does not widen the `asns` array the Attributor's `asns.length>=3` auto-Haiku gate reads.

**Infrastructure-movement pivot (S2.4 / D5b):** a second post-pass, `lib/cluster-components.ts`'s sibling `lib/cluster-infra-movement.ts`'s `detectClusterInfraMovement()`, diffs each **bridge-kind** cluster's (cert-serial / cert-SAN / per-IP only — same parity rationale as D5a) current infra set (IPs/ASNs/cert-serials, from member threats) against its stored `infrastructure_clusters.infra_fingerprint` and emits a SECOND `pivot_detected` trigger (`payload_json.kind='infra_movement'`, same event_type/target_agent as the existing dormancy trigger — no new dispatch wiring) when a cluster gains new infra. Flood-controlled: requires a prior fingerprint snapshot, confidence > 40 (`DEFAULT_CONFIDENCE_FLOOR`; since the 2026-10-14 per-IP rescale this admits targeted 3–9-brand IPs, see its comment) + hub exclusion, growth thresholds (≥1 new ASN / ≥3 new IPs / ≥2 new serials), 24h per-cluster cooldown, per-run cap of 5, and an over-cap skip (>256 distinct elements in any dimension). Wired identically into both `agents/nexus.ts` and `workflows/nexusRun.ts`. Additive, no AI — does not touch `threats.cluster_id` or the dormancy signal. Migration `0241`.

**Customer operation-movement alerts (G27):** each pivot actually emitted by `detectClusterInfraMovement` is also returned as `emittedMovements` and passed to `createOperationMovementAlerts` (`lib/operation-movement-alerts.ts`) — in the workflow as the `operation-movement-alerts` step right after `infra-movement` (skipped when nothing moved), in `agents/nexus.ts` as an inline post-pass; independent of the :07 `pivot_detected` → Observer consumer, no AI. Gate (all must hold): cluster still live on re-read; ≥1 new IP or new ASN (cert-serial-only = skip); brand fan-out ≤ 25; no `MULTI_TENANT_ASNS` ASN in the current/new set; org holds the `threat_actor` module; ≥ 3 active threats on the org's brand in the cluster; ≥ 1 of that brand's threats on a new IP/ASN. Raises one org-private `operation_movement` alert (`org_id` set, medium) per (org, brand), routed to the org's highest-privilege active member (`lib/alert-recipient.ts`), deduped 168h per (org, brand, cluster) inside `createAlert`'s atomic insert (`dedupeBySource.withinHours` / `matchOrgAndBrand`) so a step retry never duplicates. `details` carries brand-scoped values only (`new_ip_count`, `new_asn_count`, `new_asns`, `prev_asns`, `your_active_threats`, `movement_detected_at`). Expected to raise ~0 alerts at first; created/skipped-by-reason/error counts land in `batch_complete` (`operation_movement_alerts_created` / `_skipped` / `_errors`, workflow), and in a diagnostic `agent_outputs` row (agent module, written only when something moved) — `nexus_complete` carries no such counts. Non-fatal (a failure never fails NEXUS) and a failed (org, brand) is deliberately not retried. Migration `0347`.

**Inputs:** Enriched threats, certificates, providers
**Outputs:** `infrastructure_clusters` rows (incl. `country_counts`, migration 0302; retired rows marked `retired_reason` `superseded` / `shared_infra`, migration 0303); `infrastructure_clusters.component_id` (D5a post-pass); `infrastructure_clusters.infra_fingerprint` / `infra_fingerprint_at` / `last_movement_pivot_at` (D5b post-pass); `pivot_detected` event (kind `dormancy` or `infra_movement`). (`cluster_detected` is declared in the event-type union but never emitted anywhere in code — see CLAUDE.md §6.)

---

### Attributor

| Property | Value |
|----------|-------|
| **File** | `packages/averrow-worker/src/agents/attributor.ts` |
| **Trigger** | Scheduled — every 4 hours at `hour % 4 === 1` (one tick after Nexus) |
| **Purpose** | Classifies Nexus infrastructure clusters by responsible threat actor |

Attributor (codename `ATTRIBUTOR`) is Phase C of the Threat Actors rebuild. **It makes no AI call and never names an actor from cluster free text** (AI Strategy Phase 1 #6 — the former Haiku "name the APT" call resolved 0.4% of clusters and minted `threat_actors` rows from guesses). Per run it:

1. Pulls up to 25 pending clusters (`status='active'`, `actor_id IS NULL`, outside the 7-day `RETRY_COOLDOWN_DAYS` window) and stamps `attribution_attempted_at`, so the backlog's attempted / never-attempted split stays meaningful.
2. Runs the OTX → cluster inheritance post-pass (`inheritOtxActorsToClusters`, `lib/cluster-attribution-inherit.ts`, pure SQL). Since 2026-10-21 a cluster inherits (actor stamp and member rows) only when ALL hold (`decideInheritedActor`): specific-evidence lane (cert-serial / cert-SAN / per-IP — `isBridgeKind(classifyClusterKind(...))`; never ASN, /24, registrar, app-store, dark-web); no member's own `threats.asn` in `MULTI_TENANT_ASNS` (the cluster `asns` column is not trusted); ≥ `INHERIT_MIN_OTX_MEMBERS` (2) distinct OTX members, all naming one actor; OTX members ≥ `INHERIT_MIN_OTX_COVERAGE` (10%) of members; members ≤ `INHERIT_MAX_CLUSTER_MEMBERS` (250). The run output (`otx_inheritance`) carries `clusters_skipped_lane` / `_multitenant` / `_quorum` / `_coverage` / `_size` alongside `clusters_ambiguous`. Inherited rows written before this policy (11,047 `tat_otxinherit_*` rows and the 95 cluster `actor_id` stamps they produced) were revoked by migration 0309 (owner decision 2026-10-22). The migration matches only rows with `observed_at` before the #1860 deploy (2026-10-21 18:27 UTC), so rows the strict-policy writer adds are never revoked. Backups sit in `threat_attributions_revoked` / `cluster_actor_revocations`, summary in `attribution_revocation_runs`, restore recipe in the migration header.

Actor naming therefore comes only from specific evidence (OTX pulse attribution) or a human via the Attribution Backlog. The backlog endpoint ranks clusters whose free text mentions a known actor name/alias (`clusterHasActorHint`, `actor_hint` field) — an ordering hint only, because that text is attacker-controlled.

**Bounded:** at most 25 clusters per run (`CLUSTER_BATCH`), prioritizing by `threat_count DESC, last_seen DESC`.

3. Sweeps NEW `threat_attributions` rows into customer `threat_actor_targeting_brand` alerts (`runThreatActorAlertSweep`, `lib/threat-actor-alerts.ts`; output key `actor_alerts`). A KV keyset cursor (`threat_actor_alerts:cursor`, `(observed_at, id)`; one seek per source on `idx_attribution_source`; rows younger than 2 min are left for the next run; the first run looks back 7 days) covers every writer — the OTX feed, News Watcher, the staff Attribution Backlog and step 2's inheritance (picked up on the next run). One org-private alert per (org, brand, actor) per 30 days for orgs holding the `threat_actor` module (suspended orgs included; delivery is gated downstream), only when the actor exists, the brand is not tracked-tier (`tier_gated`) and has ≥ 1 ACTIVE threat linked to the actor; severity `high` for confirmed/high confidence, `low` for low, else `medium`. The actor is NAMED only when it is a known one — `canonicalActorName` (curated alias registry, `lib/otx-attribution.ts`) or a curated `threat_actors.source = 'manual'` row — and the sanitised name (control/bidi stripped, ≤ 80) matches `[A-Za-z0-9 .\-_()']`; any other actor (OTX community free text) reads "an actor reported in community threat intelligence" with `details.actor_name` null (actor_id kept). Text says "linked to … by <AlienVault OTX community reporting | AlienVault OTX community reporting, extended to related infrastructure by Averrow correlation (inherited rows: `tat_otxinherit_` id or `metadata.inherit_origin = 'otx'`, `attribution_source: 'otx_inherited'`) | an Averrow analyst | Averrow infrastructure correlation | public reporting>" and "not a confirmed attribution"; `details` never carries pulse ids, names or tags. `threat_count` is exact up to 1000 ("1000+" above), counted from the smaller side — the actor's links (`idx_attribution_actor` → threats PK) or the brand's active threats (`idx_threats_brand_status` → `idx_attribution_threat`), chosen by a bounded probe of the actor's links against `brands.active_threat_count`; cached per (brand, actor) per run. Budget 30 s, ≤ 10 pages of 200; never throws. Candidates run in page-row order and the cursor advances to the last row whose candidates all completed: a budget stop (wall clock, or a `withOverloadRetry` deadline give-up) keeps that prefix and is not an error (`budget_stop`); another error stops the advance at the failing row, and a head row failing 3 runs in a row is skipped — that row only (`cursor_forced`).

**Inputs:** `infrastructure_clusters` (where `actor_id IS NULL`), OTX attribution rows, new `threat_attributions` rows
**Outputs:** `infrastructure_clusters.attribution_attempted_at`; inherited `infrastructure_clusters.actor_id` (OTX-derived only); org-private `threat_actor_targeting_brand` alerts

---

### News Watcher (`news_watcher`)

| Property | Value |
|----------|-------|
| **File** | `packages/averrow-worker/src/agents/news-watcher.ts` |
| **Trigger** | Scheduled — every 6 hours at `hour % 6 === 2` |
| **Purpose** | Ingest threat-intel RSS feeds; extract actors + geopolitical context |

News Watcher is Phase D of the Threat Actors rebuild. Polls a configured set of public threat-intel RSS / Atom feeds (CISA advisories, Microsoft Threat Intelligence blog, Mandiant / Google Cloud blog), dedups by article URL via the `news_articles` table, and asks Haiku to extract per-article structured intel: named threat actors, target countries (ISO-2), target sectors, severity, and whether the article describes geopolitical / state-sponsored activity.

For each new article:

1. **Insert** a `news_articles` row (idempotent on `article_url`) with the extraction status (`ok` / `no_actors` / `failed`) and the JSON output.
2. **Upsert** each extracted actor in `threat_actors` (`source='news'`) — bumps `last_seen` on existing rows, creates new rows for first-seen names.
3. **When `is_geopolitical` is true**, create or update a `geopolitical_campaigns` row keyed by a stable hash of the campaign label (or sorted actor names). Subsequent articles dedup-append to the row's `threat_actors`, `target_countries`, and `target_sectors` JSON arrays.

Under `AI_MODE=rules_only` the run returns immediately (`skipped: true`) before fetching or inserting — extraction is the agent's whole job, and persisting `no_actors` rows would make the URL dedup treat them as done. Bounded: at most 30 new articles per run (`ARTICLES_PER_RUN`). Most cycles see ≤ 5 truly new articles thanks to URL dedup, so the cap rarely bites.

**Inputs:** `news_articles` (read for dedup), three external RSS endpoints
**Outputs:** `news_articles` rows, `threat_actors` upserts, `geopolitical_campaigns` upserts

---

### Narrator

| Property | Value |
|----------|-------|
| **File** | `packages/averrow-worker/src/agents/narrator.ts` |
| **Trigger** | Scheduled — daily at 06:00 UTC (via `executeAgent`, after Observer briefing) |
| **Purpose** | Multi-signal threat narrative generation per brand |

Narrator correlates threats, email security posture, social impersonation, lookalike domains, and suspicious CT certificates into a coherent attack narrative. Generates a narrative only when a brand has ≥2 distinct signal types. Limits to 5 narratives per run for cost control. **Severity is rule-derived** (`computeNarrativeSeverity`, a points score over the gathered signals; any severity the model returns is ignored) and so is the alert gate (`shouldCreateNarrativeAlert`: rule severity HIGH/CRITICAL AND (≥2 signal types OR an active critical threat)). The model only writes prose; when the call is skipped or fails (including `AI_MODE=rules_only`) title/summary/narrative come from `buildTemplateNarrative`, `attack_stage` defaults to `reconnaissance` and the alert's `ai_assessment` stays NULL. Alerts are deduped (`isDuplicateNarrativeAlert`): none if an open `threat_narrative` alert for the brand from the last 7 days already has ≥ severity and covers every current signal type — only escalation or a new channel re-alerts.

**Inputs:** Per-brand signals from `threats`, `brands.email_security_*`, `social_monitor_results`, `lookalike_domains`, `ct_certificates`
**Outputs:** `threat_narratives` rows; high/critical severity also creates `alerts` rows

---

### Notification Narrator

| Property | Value |
|----------|-------|
| **File** | `packages/averrow-worker/src/agents/notification_narrator.ts` |
| **Trigger** | Scheduled — daily at 13:00 UTC (via `executeAgent`, inside the hourly orchestrator's `hour === 13` gate) |
| **Purpose** | Per-user daily digest envelope builder (Q5b backlog) |

Notification Narrator queries each active user's last-24h notifications above their `digest_severity_floor`, then emits a single `notification_digest` envelope row to the user's inbox. The envelope's `metadata.notification_ids[]` lists the underlying rows so the UI can deep-link. When the AI cost guard allows, Haiku writes a 1–3 sentence narrative summary; otherwise the agent falls back to a static count line.

**Inputs:** `notification_preferences_v2`, `notifications` (last 24h), `users`
**Outputs:** `notifications` rows of type `notification_digest` (via `createNotification` helper)

Note: the daily platform-ops *briefing* (below) no longer shares this
`hour === 13` gate — it moved to its own dedicated cron. The two are
unrelated beyond firing in the same hour.

---

### Daily Briefing (`daily_briefing`) — handler, not an `AgentModule`

| Property | Value |
|----------|-------|
| **File** | `packages/averrow-worker/src/handlers/briefing.ts` |
| **Trigger** | Scheduled — dedicated cron `43 13 * * *` (`generateAndEmailBriefing`, `cron/orchestrator.ts`), plus on-demand via `POST /api/briefings/generate` (`handleGenerateBriefing`) and `POST /api/internal/briefing/send` |
| **Purpose** | 12-section Platform Operations Briefing (feed health, enrichment pipeline, agent activity, new threats, spam trap, honeypot, brand coverage, geopolitical campaigns) |

Not registered as an `AgentModule` (no entry in `src/agents/*.ts` or
the name map above) — it's a handler dispatched from a dedicated cron
branch and two HTTP routes, not from the agent mesh. As of the Tier 2b
instrumentation pass, it participates in the agent-run contract via a
`withBriefingRun` wrapper shared by all three call sites: an
`agent_runs` row (`agent_id='daily_briefing'`, running → success /
partial / failed, finalized in a `finally` with retries spanning more
than one D1 10 s overload window; `partial` + `completed_at` = the run
finished but `error_message` names what is missing — sections that fell
back, a `threat_briefings` row that could not be stored, or an email that
was not sent; `failed` = generation itself threw) plus a telemetry
`agent_events` row (`briefing_generated`, `target_agent=NULL`, payload
`fallback_sections` + `issues` — no downstream dispatch, operator
traceability only). Every D1 read (sections, the threat-total counter,
the marketing reads) is time-boxed and budgeted, and the first read
timeout ends the read phase; the enrichment totals are summed over
hidden-rowid chunks; the source-feed totals read `threat_cube_status`.
Every write attempt is time-boxed and retried only on transient D1
errors (`withD1Retry`); the INSERT is retry-safe (a lost-response retry
cannot double-insert) but does not dedupe separate runs. The email is
sent even when the row cannot be stored (2026-11-10 fix; knobs in
`BRIEFING_TIMING`). `fetchComprehensiveBriefing` is pure
SQL — no AI call in the briefing path. See `CLAUDE.md §6` for the
cron-relocation history (previously gated at `hour === 13` inside the
hourly mesh; moved to its own invocation after that budget was
exhausted before the `threat_briefings` INSERT could land).

**Inputs:** `threats`, `threat_cube_status`, `feed_status`/`feed_pull_history`, `agent_runs`,
`agent_outputs` (flight_control diagnostic), `social_mentions`,
`app_store_listings`, `dark_web_mentions`, `seed_addresses`/
`spam_trap_captures`, `honeypot_visits`, `brands`/`monitored_brands`,
`geopolitical_campaigns`/`geopolitical_campaign_links`
**Outputs:** `threat_briefings` row; `agent_runs` + `agent_events`
(`briefing_generated`) instrumentation; briefing email via Resend

**Schema gap (pre-existing, unrelated to AI-outage work):** no file under `packages/averrow-worker/migrations*/` creates `threat_briefings`, yet `handlers/briefing.ts` INSERTs into it and Flight Control alerts (`platform_briefing_silent`) on its staleness. The table exists in production (created out-of-band), so this is not a live bug — it is a fresh-environment reproducibility gap: a database built purely from the migrations has no `threat_briefings`, so the INSERT would fail there.

---

### Daily Snapshots (`daily_snapshots`) — handler, not an `AgentModule`

| Property | Value |
|----------|-------|
| **File** | `packages/averrow-worker/src/handlers/dailySnapshots.ts` (`runDailySnapshotsCron`) + `src/lib/snapshots.ts` |
| **Trigger** | Scheduled — dedicated cron `28 0,12 * * *` (`cron/orchestrator.ts`, exact `event.cron` match above the mesh guard). Manual force-regenerate: `POST /api/snapshots/generate` (`handleDailySnapshots`, not instrumented) |
| **Purpose** | Per-day brand + provider rows in `daily_snapshots` (new / active / remediated counts, dominant type/provider) |

Handler-dispatched writer following the `daily_briefing` pattern: an
`agent_runs` row (`agent_id='daily_snapshots'`) at start, completed with
`completed_at` + `records_processed` (`success`; `partial` + `error_message`
when one entity type failed; `failed` when both did), then a telemetry
`agent_events` row (`snapshots_generated`, `target_agent=NULL`, payload has
the per-type outcome). Each type is written in bounded keyset chunks
(cron: `DAILY_SNAPSHOTS_CHUNK_SIZE` = 250 entities with a 500 ms pause between
chunk statements; manual endpoint: `SNAPSHOT_CHUNK_SIZE` = 1000;
`entity_id > lo AND entity_id <= hi`)
and resumes after the highest `entity_id` already written for the date (a
one-row PK `MAX` probe), so the 12:28 fire is a repair pass that finishes any
type the 00:28 fire lost or left half-written. Every committed chunk
heartbeats `agent_runs.records_processed`; an 8-minute budget
(`DAILY_SNAPSHOTS_BUDGET_MS`) stops starting new chunks (type outcome
`incomplete`, run `partial`, resumed next pass); the finalize sits in a
`finally` and retries (`finalizeAgentRun`, `db/agent-runs.ts`). Pure SQL — no
AI call. Moved off the hourly orchestrator tail on 2026-10-14 (see
`CLAUDE.md §6`).

**Orphaned-run fix (2026-11-07).** From 2026-11-04 the single whole-table
`INSERT … SELECT` per type (~1.75M rows read) committed its rows but the
invocation never ran another line, leaving `agent_runs` rows `running`
forever (6 for `daily_snapshots`, 1 for `daily_briefing` on 11-05). Handler
writers seed `running`, not `partial`, so neither the navigator reaper nor
Flight Control's orphan force-fail (registered modules only) closed them.
`lib/agent-runs-reaper.ts` now reaps `status IN ('partial','running')` past
the per-agent ceiling (default 90 min for these handler writers), stamping
`reaped by navigator: agent run stuck running > …`.

**Overload-window fix (2026-11-10).** The chunked runs still stayed `running`
(2026-11-08 → 11-10, every run): the Analytics Engine meter recorded each
invocation as returned (`cron:28 0,12 * * *`, e.g. 26 queries / 1.9M rows on
11-10), yet the run row kept an older heartbeat and no `snapshots_generated`
event landed. The heavy chunks spent D1's 10-second window and every write
after them — heartbeat, three finalize attempts 250 ms / 1 s apart, the
event — was rejected as "D1 DB is overloaded". Brand snapshots were not
written after 2026-11-07 because provider never finished. Now chunk
statements retry overload errors past the window (`lib/d1-retry.ts`
`overloadBaseMs`), chunks are 250 entities with a 500 ms pause, finalize
backs off 3 s / 6 s / 12 s (`DAILY_SNAPSHOTS_FINALIZE_BACKOFF_MS`, 4 attempts)
and the event write retries with a fixed id (`INSERT OR IGNORE`).

**Inputs:** `threats`, `hosting_providers` (names for `dominant_hosting_provider`)
**Outputs:** `daily_snapshots` rows; `agent_runs` + `agent_events` (`snapshots_generated`)
**Consumer:** Flight Control provider-escalation watcher (yesterday's provider row)

---

### Brand Scores (`brand_scores`) — handler, not an `AgentModule`

| Property | Value |
|----------|-------|
| **File** | `packages/averrow-worker/src/handlers/brandScores.ts` (`runBrandScores`) + `src/lib/brand-scoring.ts` (`computeBrandScoresBatch`) |
| **Trigger** | Scheduled — dedicated cron `16 0 * * *` (`cron/orchestrator.ts`, exact `event.cron` match). Manual: `POST /api/admin/brand-scores/recompute-all` (same wrapper; trigger `manual` appears only in the event payload — `agent_runs` has no trigger column) |
| **Purpose** | Daily Brand Health + Brand Exposure scores (`brands` columns) and one `brand_score_snapshots` row per brand per day |

Handler-dispatched writer following the `daily_snapshots` pattern: an
`agent_runs` row (`agent_id='brand_scores'`) at start, a `records_processed`
heartbeat every 25 waves, a finalize in a `finally` with 3 s / 6 s / 12 s
backoff (`success`; `partial` with `completed_at` + `error_message` when the
budget ran out before the last target or any brand failed; `failed` only when
the batch threw), then a telemetry `agent_events` row
(`brand_scores_computed`, `target_agent=NULL`, payload = trigger, status and
the summary: `scanned`, `scored`, `skipped`, `errors`, `overloads`,
`budget_hit`, `duration_ms`). `records_processed` = brands scored.

Scope (2026-12-01, owner decision): `tier IN ('monitored','customer')`
(`MONITORED_BRAND_PREDICATE_SQL`, `lib/monitored-brands.ts`), deleted/merged
excluded, ordered customer first, then by the brand's last snapshot day
(`MAX(snapshot_day)` from `brand_score_snapshots`, a PK-prefix seek; never
snapshotted first), then id. It deliberately does not order by
`brand_health_updated_at`: the analyst (hourly) and the dark-web / social /
app-store scanners and brand page re-score brands without writing a snapshot,
which would push the most active brands to the back. A run cut short by the
budget therefore leaves the unreached brands (older snapshot day) at the head
of the next day's list. The cron skips brands already snapshotted today (a
same-day re-run is near-free); the manual route re-scores every target.
Concurrency 4 (`BRAND_SCORES_CONCURRENCY`); no wave, pause or retry starts
after the 10-min budget (`BRAND_SCORES_BUDGET_MS`). When any brand of a wave
is rejected with a D1 overload error, the whole batch pauses ONCE for
`BRAND_SCORES_OVERLOAD_PAUSE_MS` (10.5 s, past D1's rolling 10 s window), then
retries only the overloaded brands as a unit (every statement is re-runnable),
at most `BRAND_SCORES_OVERLOAD_RETRIES` (2) times each; brands out of retries
are counted as errors and the batch pauses once more before the next wave. A
pause that would end past the budget is not started: the overloaded brands
count as errors and the run stops `budget_hit`. Non-overload errors are
counted once and never retried. Pure SQL — no AI call.

Why: the previous whole-catalog batch (~140K brands, 20 concurrent, 12 min)
sent ~182K queries in one run, drew 3,660 of the core DB's 4,380 overload
rejections in 24h, failed the 00:10 strategist run 6 of 8 midnights, and
still scored only ~5K brands (718 monitored and 1 customer brand never).

**Inputs:** `brands`, `threats`, `social_profiles`, `lookalike_domains`, `app_store_listings`, `dark_web_mentions`
**Outputs:** `brands` score columns, `brand_score_snapshots`; `agent_runs` + `agent_events` (`brand_scores_computed`)
**Consumer:** Brands page Improving / Declining (`lib/brand-aggregates.ts`), `/api/brands/:id/score-history`, posture aggregate

---

### DB Inventory (`db_inventory`) — handler, not an `AgentModule`

| Property | Value |
|----------|-------|
| **File** | `packages/averrow-worker/src/lib/db-inventory.ts` (`runDbInventory`) + `src/lib/table-estimates.ts` |
| **Trigger** | Navigator (`*/5`) waitUntil tail, UTC hour 4 only (hour-only gate, no minute check); KV day state `db_inventory:<YYYY-MM-DD>` (`{attempts, pending}`) + 15-min claim `db_inventory:claim`; skipped while the D1 read budget is over its soft-cap. D1-metered as its own layer `job:db_inventory` |
| **Purpose** | Daily per-store (DB_REGISTRY) table list with bounded row estimates, `dbstat` bytes per table where D1 allows it (databases ≤ 2 GB; a refusal is remembered 7 days), and one size sample — read by the ops Databases page (`GET /api/databases`, `lib/db-health.ts`) |

Handler-dispatched writer like `daily_snapshots`: `agent_runs` row
(`agent_id='db_inventory'`, created `running`) finalized via
`finalizeAgentRun` with a 3 s / 6 s / 12 s backoff (`success`; `partial` when a
store failed; `failed` when none could be read; `records_processed` = tables
inventoried), then a telemetry `agent_events` row (`db_inventory_complete`,
`target_agent=NULL`, `ON CONFLICT DO NOTHING` on a fixed id). The day state is
written after every run: a later hour-4 tick re-runs only the stores still
`pending` (the ones that failed), at most 2 runs per UTC day
(`DB_INVENTORY_MAX_RUNS_PER_DAY`), so a persistently failing store never
re-inventories the healthy ones. Row estimates never scan a large table (sqlite_stat1 /
`MAX(rowid)`; exact `COUNT(*)` only under 100K rows, shared with
`handlers/d1-health.ts`). No AI call.

**Outputs (KV, not D1):** `db_inventory:<store>` (26 h TTL),
`db_size_history:<store>` (≤ 90 daily `{date, bytes}` points);
`agent_runs` + `agent_events` (`db_inventory_complete`)
**Consumer:** `lib/db-health.ts` (top tables, size history → growth / days to cap)

---

### Trustbot

| Property | Value |
|----------|-------|
| **File** | `packages/averrow-worker/src/agents/trustbot.ts` |
| **Trigger** | Manual — on user request via `/api/trustbot/chat` |
| **Purpose** | Interactive AI threat intelligence copilot |

Trustbot is a conversational agent that answers questions about threats, IOCs, and platform status. It is not a scheduled agent -- it runs on demand via the chat API endpoint.

Based on query keywords, Trustbot automatically gathers relevant context:

- Threat statistics (when query mentions "threat", "overview", "status")
- Domain lookups (when query contains a domain pattern)
- IP lookups (when query contains an IP address)
- Brand information (when query mentions "brand")

Context is sent to Claude Haiku along with the user's question for a contextual response.

**Inputs:** User query string + auto-gathered DB context
**Outputs:** AI-generated response with supporting data

---

### Seed Strategist

| Property | Value |
|----------|-------|
| **File** | `packages/averrow-worker/src/agents/seed-strategist.ts` |
| **Trigger** | Scheduled — daily at 6am UTC |
| **Purpose** | Spam trap seeding strategy and coverage optimization |

The Seed Strategist analyzes spam trap performance and identifies coverage gaps:

- Gathers 7-day trap capture metrics (by channel: generic, brand, spider, paste, honeypot)
- Prunes stale-dead seeds
- Emits rule-based RECOMMENDATIONS (no AI since Phase 1 #13): R1 `seed_brand` (monitored brand with `active_threat_count >= 10`, zero trap captures in 30d, no active seed address; top 10), R2 `review_channel` (channel with ≥10 active seeds and zero captures in 7d), R3 `expand_campaign` (active campaign with catch rate ≥2x the median, ≥3 addresses seeded)
- Creates nothing — the auto-seeder (`agents/auto-seeder.ts`) is the sole creator of seed campaigns and addresses

**Inputs:** Spam trap capture statistics; brand threat data; existing campaign performance
**Outputs:** One summary `insight` `agent_outputs` row whose `details` carry `{ recommendations, retired, items }` (read by the spam-trap strategy tab); stale-seed retirements

---

### Cube Healer

| Property | Value |
|----------|-------|
| **File** | `packages/averrow-worker/src/agents/cube-healer.ts` |
| **Trigger** | Scheduled — every 6 hours at :47 (`47 */6 * * *`; moved from `12 */6 * * *` on 2026-11-29 to de-stack it from NEXUS / strategist / sparrow) |
| **Purpose** | Retroactive drift remediation for OLAP cube tables |

The Cube Healer heals the hour-bucketed OLAP cubes (`threat_cube_geo`, `_provider`, `_brand`, `_status`, `_arcs`, `_velocity`) over an hour-snapped window: 2 days on the 06/12/18 UTC ticks, 14 days on the 00:47 UTC (cold) tick (hour-0 gate, `pickHealScope`) — `threat_cube_velocity` uses 90 days on the cold tick. Each cube heals one DAY per atomic `db.batch()` of [stale-row sweep, guarded `ON CONFLICT DO UPDATE` upsert], so a D1 limit rolls back one day, not the window. This bounds drift from Cartographer's retroactive enrichment and status changes.

- **Scope** — Excludes the current partial hour (Navigator's territory). The previous-hour overlap is intentional and safe; both writers are idempotent.
- **Velocity stamping (Observatory Phase B)** — before the heals, one ≤500-row page stamps `threats.weaponization_hours/flag` (`runVelocityStampPage`, `lib/velocity-writer.ts`; KV keyset cursor `velocity_stamp:cursor` over the partial index `idx_threats_velocity_unstamped`). Metadata only — never gates triage.
- **Takedown outcome rollup (Observatory Phase B)** — on the cold (UTC hour 0) tick only, rebuilds `takedown_outcome_daily` (rolling 90 days, `lib/takedown-outcome-rollup.ts`). Hour-only gate.
- **Also** — dark-web / app-store brand summaries, `brands.threat_count` / `active_threat_count` reconciliation, weekly `ANALYZE brands` (not `threats`: ~89M rows across its ~59 indexes; analyze one threats index on its own if a plan regresses), and each run refreshes the shared Threats aggregate base in KV (`threats.aggregate_base.v1`, 8h TTL, `refreshThreatAggregateBase`; a failure is a non-fatal diagnostic).
- **Status semantics** — clean → `success`; a few failed cube days / a failed side step → `success` + `high`/`medium` diagnostic `agent_outputs`; **more than half of any cube's days failed → `AgentResult.degraded` → `partial`**; every geo day failed → throws → `failed`.
- **agent_runs lifecycle** — owned by `executeAgent` (start row, completion with `completed_at` + `records_processed`). The agent itself emits a telemetry `agent_events` row (`cubes_healed`, `target_agent=NULL`) after its work.

**Inputs:** `threats` (heal windows, flagged-row index for velocity), `takedown_requests` (cold tick)
**Outputs:** the six cube tables, `threats.weaponization_*`, `takedown_outcome_daily`, brand summaries / counters

---

## Surveillance & Discovery Agents

These cron-driven scanners feed the threat mesh. Each delegates to a scanner module in `src/scanners/` or a dedicated lib helper; they're registered as `AgentModule`s so FC supervision, circuit breakers, and `agent_runs` lifecycle apply uniformly.

| Agent | Cadence | Purpose |
|---|---|---|
| **Curator** | Event-driven | Platform hygiene — email security scanning, safe-domain cleanup, social-profile discovery |
| **Watchdog** | Event-driven | Social-mention threat classifier — Haiku-classifies unclassified mentions, escalates high/critical findings |
| **Mockingbird** (`social_monitor`) | Every 6h | Catches social impersonators across Twitter / LinkedIn / Instagram / TikTok / GitHub / YouTube |
| **Outrider** (`social_discovery`) | Every 6h | Discovers brand-owned social handles before Mockingbird monitors them |
| **Marshal** (`app_store_monitor`) | Every 6h (ingest) + 6h health check | iOS App Store impersonation scanner — bundle-ID + name similarity. The iTunes search runs OFF-platform on GitHub Actions (`app-store-search.yml`, :37 every 6h; Apple 429s the shared Cloudflare egress IPs) and posts to `POST /api/internal/app-store/ingest` (GitHub OIDC), which runs this agent with trigger `api`. The Worker's `13 */6 * * *` cron run is a health check: no searches, `partial` + high output when no successful ingest landed in 13h, drains the AI queue |
| **Sounder** (`dark_web_monitor`) | Every 6h | Pastebin / breach-archive monitoring for brand mentions, plus the RansomLook ransomware leak-site ingest (CC BY 4.0); a failed ransomware pull ends the run `partial` with a high-severity `agent_outputs` row |
| **Herald** (`trademark_monitor`) | Hourly tick | Phase 1 trademark monitoring — seeds brand marks + unifies wordmark misuse across social / app-store / domain signals (no external cost). See docs/TRADEMARK_MONITORING.md |
| **Recon** (`auto_seeder`) | Weekly (Sun 05:07 UTC) | Plants spam-trap addresses into harvester channels and tracks per-location yield |
| **Lookalike Scanner** (`lookalike_scanner`) | Hourly (`22 * * * *`) | Cron-driven scanner — DNS / HTTP / MX checks + rule-based threat level (`composeRuleLevel`: mail+web lifts to HIGH, BIMI lifts to HIGH, plus the deterministic page verdict; no AI since Phase 1 #18) of newly-registered typosquat candidates. **Population (standing stipulation, 2026-09-30): EVERY brand the platform monitors — `tier IN ('monitored','customer')`, all 1,867 — regardless of tenant assignment or `monitoring_status`.** Same predicate `phantom_enumerator` already uses. A typosquat is threat-ACTOR evidence, not a per-customer entitlement (CLAUDE.md §13). Two narrowings have been tried and reverted and are closed: `org_brands` membership (admitted 3 brands of 114,251, leaving the seeder a no-op by construction for four months) and `monitoring_status='active'` (the column is vestigial — nothing in the repo ever writes `'inactive'`, so its absence encodes no decision; see CLAUDE.md §8 "Brand scope"). The one definition is `MONITORED_BRAND_PREDICATE_SQL` (`lib/monitored-brands.ts`), shared by the seeder (`seedLookalikesForOrgBrands` — name retained for its call site, now overstates the narrowing) and the page-analysis pass (`analyzeLookalikePages`) so the two cannot drift. Widening the population is NOT licence to raise the caps: `checkLookalikeBatch`'s per-run total is still 50 rows and it has no wall-clock budget guard, so a kill mid-batch re-selects the same rows forever. See `lib/monitored-brands.ts` for the remaining preconditions. **The 50 is now SPLIT between two cohorts** (`FIRST_CONTACT_SLOTS` 30 / `RECHECK_SLOTS` 20, each a floor with a bidirectional spill), and so is the page pass's 20 (`FIRST_ANALYSIS_SLOTS` 12 / `REANALYSIS_SLOTS` 8). Both used to be one query ordered `<stamp> ASC NULLS FIRST`; NULLs sort first unconditionally, so the ~56,010-row seeder backlog would have taken every slot for the whole ~187-tick drain and no already-checked row would have been sampled at all — stopping the observed-transition path, `applyEscalation`, and the withheld-alert recovery path platform-wide. **The BEC lane is RECURRING, not first-contact-only** (migration 0269): every due check of a `registered = 1 AND has_mx = 1` row whose `bimi_first_seen_at IS NULL` spends one DNS TXT lookup, bounded by `BIMI_LOOKUPS_PER_RUN`, and can raise its fixed-HIGH `typosquat_bimi` alert — which now also RAISES the row to HIGH monotonically regardless of a Haiku LOW veto, because filing a HIGH alert while leaving the row at LOW made the finding unreachable by `agents/sparrow.ts`'s `threat_level IN ('HIGH','CRITICAL')` takedown gate. The lane's real cadence post-seed is **~47 days**, not the 24 h success cadence: 56,040 rows against 50 rows/tick x 24 ticks = 1,200 checks/day. A standalone BEC SELECT would be faster but needs its own cooldown column first, since `check_due_at` only advances when the DNS lane selects the row. Mail-only (`has_web = 0`) is the BEC-precursor shape and `analyzeLookalikePages` requires `has_web = 1`, so nothing else in the platform can see it — and before 0269 the check was reachable ONCE per row, so a squat publishing BIMI after we baselined it was invisible forever. Presence is recorded, absence NEVER (`checkBIMIExists` catches its own errors and returns `false`, so absence and lookup-failure are the same value at the call site). No Haiku — the no-signal baseline still spends no tokens and files no `lookalike_domain_active`. **The cohort DISCRIMINATOR is `baseline_established_at` and the SCHEDULE is `check_due_at`** (migrations 0267 amended / 0269), two columns `last_checked` was carrying simultaneously along with its own job; a jittered backoff ladder (`lib/backoff.ts`, shared with the feed circuit breaker) defers a failing row and PARKS it past 8 consecutive failures by writing `check_due_at = NULL`, which drops it out of both partial cohort indexes entirely. `check_attempts` is written as a BOUND value (the caller's own derivation, used to pick the ladder step) rather than `check_attempts + 1`: the two derivations diverged on every throw past the success path's `check_attempts = 0` reset, so a poisoned row sat at a fixed point, never parked, and was re-selected ~6x/day forever at the head of its cohort. A park is now a LONG CADENCE rather than terminal — `unparkOldestRows` re-admits the oldest parked rows on each tick, bounded per run and self-throttling on `last_check_failed_at`, without resetting `check_attempts` (so a still-dead row is probed once and re-parks rather than replaying the ladder). Flight Control's `backlog.lookalike_parked` now carries a threshold, which matters because the pre-existing drain warning is keyed on the DUE backlog and parking REDUCES it. **The per-row SELECT is widened so TRANSITIONS are detectable**: an MX or web appearance on an already-registered row re-opens the compositor and the BEC lane (no alert of its own unless the gain completes the mail+web pair on a row with no alert yet), an answered `registered 1 → 0` stamps the linked takedown `verification_status = 'down'` reusing Sparrow's Phase F contract and never downgrades `threat_level`, and an unanswered probe cannot mint any transition. **The Haiku assessment is gone** (Phase 1 #18): `ai_assessment` is read-only history and `ai_claimed_at` (migration 0269) is no longer used by the scanner. A **one-time catch-up** re-composites mail+web rows a retired Haiku verdict held below HIGH (`ai_assessment IS NOT NULL`, status not `benign`/`taken_down`; ~90 rows in prod), filing the alert before persisting the level; it is self-extinguishing. The five previously log-only failure paths (BIMI alert, BIMI claim release, cooldown stamp, Haiku throw, inline page throw) are now counters folded into the agent diagnostic's severity by `lookalikeCheckDefects`. The scanner now makes no AI calls, so there is no token cost to bound. **NRD-dated registrations + the new-registration alert (2026-10-05, migration 0282):** each run first joins newly ingested `nrd_domains` rows to `lookalike_domains` by domain (`lib/lookalike-nrd-matcher.ts`, keyset KV cursor on `(created_at, rowid)`, ≤50K NRD rows/run, also holds the 30-day NRD retention purge, clamped to ≤37 days), stamping `first_seen` from the NRD date with `registration_evidence = 'nrd'` and moving the row to the front of the queue — so a permutation registered while it waits in the ~35K-row first-contact queue is no longer misread as a pre-existing baseline. Between its seeder and that join it runs the NRD archive back-check (`lib/nrd-archive-backcheck.ts`) on the permutations it just seeded — `nrd_domains` holds only NRDs that were already lookalike/phantom domains at ingest, so a permutation whose NRD listing came in earlier is looked up in the last 8 days of the `NRD_ARCHIVE` R2 archive and stored with that date, then claimed by the match that follows (this run, or the next if its replica read lags). A hit on a domain already in `nrd_domains` (a permutation shared with another brand) re-surfaces that row (`created_at` → now) so the new brand's row is claimed too. Never fails the run. The checker treats such a row as an OBSERVED registration and, with the observed `0 → 1` path (`registration_evidence = 'observed'`), files "New lookalike domain registered: <domain>" at MEDIUM even below the HIGH floor (second documented exemption, `NEW_REGISTRATION_ALERT_SEVERITY`), at most once per registration event (`registration_alerted_at` claim, cleared with `registration_evidence` only on an answered NXDOMAIN lapse — `DomainCheckResult.nxdomain`; NODATA is not a lapse). An NRD-dated row answering NXDOMAIN is held (retried within 30 days); `benign`/`taken_down` rows get no new-registration alert. Successful checks are rescheduled by STATE (`checkCadenceFor`, values are priority weights under a capacity-bound queue): unregistered 24 h; registered within 30 d and missing mail or web 24 h; registered web-only (or otherwise) 72 h; mail+web or already HIGH-alerted 7 d; unregistrable suffixes (`.gov`/`.edu`/`.mil`/`.int`, dot-brand TLDs — `UNREGISTRABLE_SUFFIXES`) 30 d. `agent_runs.records_processed` is now real (rows DNS-checked + pages analysed; was a hardcoded 0). |
| **Watchtower** (`ct_monitor`) | Hourly (`18 * * * *`) | Certificate Transparency monitor — polls crt.sh for newly-issued certs impersonating tenant-monitored brands and raises alerts on suspicious issuances. No AI/external cost beyond crt.sh HTTP. Wraps the `scanners/ct-monitor.pollCertificates` sweep in the standard runner so every run writes `agent_runs` (start + completion) + an `agent_outputs` diagnostic. Dedicated cron decouples it from the analyst inline-await that was starving it to ~9/24 runs. |
| **Doppelganger** (`executive_monitor`) | Every 6h (`26 */6 * * *`) | Executive social-impersonation monitor — iterates the active `org_executives` registry, permutes each exec's name into candidate handles, HEAD-checks the watched social platforms, and raises `executive_impersonation` alerts on non-official matches. 100% deterministic (permutation + HEAD + Levenshtein — no AI, `budget.monthlyTokenCap: 0`). Thin AgentModule (`agents/executiveMonitor.ts`) delegating to the batch (`scanners/executive-monitor-batch.runExecutiveMonitorBatch`) which sits on top of the pure detector (`scanners/executive-monitor.runExecutiveMonitorForExec`). Bounded at `EXEC_BATCH_LIMIT=10` execs/run with a KV rotation cursor; alerts dedup on (brand, executive_id, platform, handle) inside the type's `-6h` window; the exec's own official handle is never alerted. Dedicated cron gives it its own Worker budget (same pattern as PR-E/F/Q/T); `executeAgent` writes `agent_runs` + `agent_events` + a diagnostic `agent_outputs`. Approval-gate row grandfathered in migration 0246. |
| **Page Capture** (`page_capture`) | Every 10 min (`*/10 * * * *`) | Phishing-page evidence capture (docs/PHISH_PAGE_CAPTURE_SPEC_2026-10.md). Claims up to `CAPTURE_BATCH=5` queued `page_captures` rows (IdP-impersonation threats + manual "Capture now"), renders each in Cloudflare Browser Rendering (`BROWSER`, `@cloudflare/puppeteer`, navigation only, SSRF pre-check) and stores a desktop + mobile PNG, rendered HTML and `meta.json` in the private R2 bucket `PHISH_CAPTURES` (`averrow-phish-captures`), with each object's SHA-256 in D1; links evidence to takedowns (`takedown_evidence`). Max 3 attempts per row; stuck `capturing` rows are reaped. Daily retention sweep at UTC hour 0 (hour-only gate, KV day stamp `page_capture:sweep:<date>`) marks rows past 180 days `expired` and deletes the objects (belt-and-braces over the bucket lifecycle rule). 100% deterministic — no AI call (`budget.monthlyTokenCap: 0`). Thin AgentModule (`agents/pageCapture.ts`, empty `reads`/`writes`) delegating to `lib/page-capture.ts`; `executeAgent` writes `agent_runs` start + completion, and `emitPageCaptureEvent` writes a telemetry `agent_events` row (`pages_captured`, `target_agent=NULL`). Tables: `page_captures` (migration 0290), `takedown_evidence`, `agent_events`. Bindings: `DB`, `CACHE`, `PHISH_CAPTURES`, `BROWSER` — prod only; with either of the last two unbound (staging/dev) the run is a clean no-op (`skipped: "bindings_absent:…"`). Dedicated cron = own Worker budget; manual trigger `POST /api/internal/agents/page_capture/run`. |
| **Site Script Watch** (`site_script_watch`) | Every 10 min, in the `*/10 * * * *` invocation AFTER Page Capture — dispatched only while ≥ `SITE_SCAN_MIN_BUDGET_MS` (50 s) of the tick's `SITE_SCRIPT_TICK_WINDOW_MS` (7 min, measured from `scheduledTime`) is left, passed as the ABSOLUTE `input.deadlineMs` (`scheduledTime + SITE_SCRIPT_TICK_WINDOW_MS`, `siteScriptTickDeadlineMs`); otherwise skipped with a `site_script_watch_skipped_budget` log (no run row) | Client-side supply-chain (Magecart / polyfill.io class) monitoring of customer brands' OWN sites. Per run at most ONE due brand: `tier='customer'`, trusted canonical domain (`TRUSTED_BRAND_CANONICAL_SQL`), not shared hosting, no non-failed `site_scans` row in 6 h and no scan at all in 1 h — a `failed` scan is retried after 1 h (never-scanned first, then oldest). Order: pick brand → DNS/SSRF pre-check (a refusal is a site failure: claimed + `failed`) → open the browser session → claim by a guarded `INSERT … WHERE NOT EXISTS` (overlapping runs cannot double-scan). A browser session that cannot be opened (Browser Rendering infra) claims nothing and ends the run `degraded` (`agent_runs` `partial`, `skipped: "browser_unavailable"`), so it never burns the brand's slot; a navigation error / timeout on the brand's site claims and fails the scan (1 h retry). Anything that throws after the claim marks the scan `failed` with the real error and is rethrown. Renders `https://<canonical_domain>/` in Browser Rendering through the page-capture plumbing (`lib/page-capture-browser.ts`: same launch, request interceptor + DoH SSRF guard, per-page host cap, download deny, cleared cookie jar, decoded-size tracker), own per-page host cap of 80 (page_capture keeps 40), 30 s hard timeout. Collects DOM `<script>` tags (src, `type`, SRI `integrity`, inline text normalised + SHA-256), read twice — ~3 s and ~10 s after load (delayed injection) — and merged; main-frame script responses (body SHA-256 when its decoded size is known ≤ 2 MB, stored under every URL of the redirect chain so a redirected tag `src` gets its hash); contacted hosts as ONE entry per host (first URL, first initiating script, request count; capped at 400 distinct hosts; a redirect's final host included). Baseline = no earlier `complete` scan (never the inventory, so a baseline that died mid-write re-runs as a baseline); an implausibly small scan is stored `skipped`: no diff findings and no inventory / contacted-host writes, but its `ioc_match` findings are recorded. Diffs (`lib/site-script-watch.ts`) and matches script hosts, contacted hosts and script URLs against ACTIVE threats (`ioc_match`, also on a baseline; evidence carries the matched value, threat id and source feed — read in the match statement itself; first-party hosts are URL-matched only). Stored URLs (finding `page_url`, evidence `url` / `initiator_url`, inventory `first_page_url`) keep query param names but drop their values, except the identity params the URL normaliser keeps (`redactEvidenceUrl`). Findings insert `ON CONFLICT` on the open-dedupe index `DO NOTHING`; inventory and contacted hosts upserted; all writes in atomic D1 batches with overload backoff (short default backoff on a manual run), findings first and the scan completion last. Stuck `running` scans (> 30 min) are reaped; daily retention at UTC hour 0 (hour-only gate, KV `site_script_watch:sweep:<date>`): scans + contacted hosts 90 d (each brand's latest complete scan kept), closed findings 180 d, OPEN findings older than 180 d set `expired` (deleted the next day), inventory unseen 90 d (it can age out while the latest complete scan is kept — the next scan then over-reports returning scripts as new, never under-reports). No AI (`budget.monthlyTokenCap: 0`), no alerts yet. Thin AgentModule (`agents/siteScriptWatch.ts`, empty `reads`/`writes`) delegating to `lib/site-script-scan.ts`; `executeAgent` writes `agent_runs`, `emitSiteScriptEvent` a telemetry `agent_events` row (`site_scripts_scanned`, `target_agent=NULL`). Tables: `site_scans`, `site_script_inventory`, `site_contacted_hosts`, `site_script_findings` (migration 0337). `BROWSER` unbound → clean no-op (`skipped: "bindings_absent:BROWSER"`). Manual trigger `POST /api/internal/agents/site_script_watch/run` (awaited in-request, trigger `manual`). |
| **Phantom** (`phantom_enumerator`) | Manual / on-demand (`POST /api/internal/agents/phantom_enumerator/run`; no cron in W2.2 — spec §5) | Phantom-squat watchlist enumerator (Wave 2). Per monitored brand (`tier IN ('monitored','customer')`, rotation-aware: not enumerated in ≥90d first, ≤500 brands/run), makes one bounded Haiku call (`HOT_PATH_HAIKU`, maxTokens 1024) predicting the ≤50 domains an LLM is most likely to *hallucinate* for that brand (typo / TLD-swap / hyphenation / word-join — DGA strings forbidden). Prompt is delimiter-hardened (`<brand_data>`, treat-as-data clause) and timestamp/runId-free so the derived idempotency key is stable across retries. Validation + dedup are a pure, unit-tested function (`lib/phantom-domains.ts`): drops syntactically-invalid domains, the canonical domain, existing `lookalike_domains`, and existing `phantom_domains` (batched `WHERE domain IN`). Writes survivors to `phantom_domains` at `status='predicted'` only (`ON CONFLICT(brand_id, domain) DO UPDATE SET updated_at` — touches the row rather than no-op'ing, so a saturated brand's rotation clock still advances even when re-enumeration yields zero new survivors). **GOVERNING INVARIANT: never calls `createAlert`, never inserts `threats`** — enforced structurally (no such import in the file); the sole alert-creating path is the W2.3 matcher's guarded `predicted→registered` transition. `executeAgent` writes `agent_runs` (start + completion, `records_processed` = brands enumerated); the module emits one telemetry `agent_events` row (`phantoms_enumerated`, `target_agent=NULL`). After its inserts it back-checks the newly written phantom domains against the last 8 days of the `NRD_ARCHIVE` R2 archive (`lib/nrd-archive-backcheck.ts`; result in the diagnostic's `nrd_backcheck`), storing any hit in `nrd_domains` so the phantom matcher's nrd source can find it — it writes only `nrd_domains`, never `threats`/alerts. Per-agent budget cap 5M tokens/month, `costGuard: 'enforced'`. |
| **Enricher** (`enricher`) | Hourly | Domain geo, brand logo / HQ, brand sector / RDAP enrichment — runs every hourly tick |
| **Sifter** (`abuse_mailbox_classifier`) | Hourly (`17 * * * *`, only when pending rows or recent undelivered determinations exist) | Sweeper for forwarded abuse reports (primary path is the per-message `ABUSE_MAILBOX_TRIAGE` Workflow dispatched on receipt). Runs the deterministic rules pass first (`lib/abuse-mailbox-rules-runner.runAbuseRulesPass` — intel correlation / named-threat IOC+regex / device-code / risky attachment → phishing or malware, else ambiguous+review; works under `AI_MODE=rules_only`), then the optional Haiku second opinion on rules review rows (`runAbuseClassifierBackfill`, never overwrites a rules malicious verdict), then `sweepAbuseDeterminations` (exactly-once claim). Dispatched via `executeAgent` so runs land in `agent_runs` + `agent_events`. See docs/ABUSE_MAILBOX.md. |
| **GeoIP Refresh** (`geoip_refresh`) | Weekly (Sun 02:00 UTC) | Polls MaxMind for new GeoLite2-City releases and re-imports only when the `.sha256` fingerprint differs from the last loaded version. Most polls are no-ops; on a new release the `GeoipRefreshWorkflow` streams the ZIP via HTTP Range, decompresses + chunk-inserts to `GEOIP_DB`, and atomically swaps in the new data. Zero R2/CLI dependency — fully in-Worker. Cartographer Phase 0.5 falls through to ip-api/ipinfo when the table isn't yet populated. **Self-healing:** four layers per AGENT_STANDARD §15 — (A) workflow's `try/catch` around step orchestration marks `geo_ip_refresh_log` failed if any step throws; (B) agent's pre-dispatch idempotency check force-fails stuck rows >60min and refuses dispatch when a young workflow is in flight (unless `forceReload`); (C) Flight Control supervisor catches anything that escapes A+B, emits `platform_geoip_refresh_stalled` notification with the standard dedup pattern; (D) MaxMind 429 cooldown stamps a 24h KV key on quota exhaustion so subsequent dispatches don't burn additional download budget. |

---

## Synchronous AI Agents

The Phase 3 sync-agent class (AGENT_STANDARD §2). Each is HTTP-handler-driven (`trigger: "api"`) — invoked via `runSyncAgent()` from a route handler instead of dispatched on a cron. Lifecycle is identical (one `agent_runs` row per call, AI calls land in `budget_ledger` under the agent's id) but the call path is request → handler → `runSyncAgent` → AI → response. All 13 are Haiku-backed with input/output schemas (Zod) and deterministic fallbacks.

| Agent | Surface | Description |
|---|---|---|
| **Public Trust Check** (`public_trust_check`) | `POST /api/v1/public/assess` | Anonymous homepage trust-score lookups (prompt-injection-hardened) |
| **Qualified Report** (`qualified_report`) | Admin-triggered | Customer-facing brand risk reports (narrative + remediation, Haiku × 2) |
| **Brand Analysis** (`brand_analysis`) | Brand detail page | Per-brand threat assessment (structured JSON) |
| **Brand Report** (`brand_report`) | Per-brand exposure report | Executive summary + recommendations (Haiku × 2) |
| **Brand Deep Scan** (`brand_deep_scan`) | Per-request batch | Y/N classification of unlinked threat URLs against a brand identity (up to 200 internal calls) |
| **Honeypot Generator** (`honeypot_generator`) | Spam-trap renderer | Renders complete honeypot trap websites with embedded mailtos (Haiku × 3) |
| **Brand Enricher** (`brand_enricher`) | Brand registration | Classifies brands into a fixed sector taxonomy (20-token bounded reply) |
| **Admin Classify** (`admin_classify`) | Admin backfill | Haiku classifies threats with `NULL` confidence_score (batch, up to 200 calls per run, rule-based fallback) |
| **Scan Report** (`scan_report`) | Brand exposure report | Executive narrative for the public Brand Exposure Report (512-token bounded prose) |
| **Social AI Assessor** (`social_ai_assessor`) | Mockingbird + brand detail | Haiku classifies social profiles for brand impersonation (called by both the scanner and on-demand reassessment) |
| **Geo Campaign Assessment** (`geo_campaign_assessment`) | Geopolitical campaign page | 4-paragraph executive intel assessment (1024-token bounded prose) |
| **Evidence Assembler** (`evidence_assembler`) | Sparrow + admin manual | Generates structured takedown evidence packages from a takedown + collected intel |

---

## Agentic Agents

The platform's first **real agent** — distinct from the single-shot batch
classifiers above. Where every other agent gathers context with SQL and makes
one model call per row, an agentic agent runs a **multi-turn tool-use loop**:
the model decides which tool to call next, reads the result, and pivots until
it calls a terminal tool. The existing deterministic pipeline becomes the
agent's tool substrate. See `docs/AGENTIC_DEEP_SCAN_SPEC.md`.

### Campaign Hunter (`campaign_hunter`)

- **Surface:** `trigger: "api"` — `POST /api/internal/agents/campaign_hunter/run`.
- **Loop:** `lib/agent-loop.ts` — generic manual tool-use loop (hard turn cap,
  tool-result threading, audit trail, injectable model call + durable-step seam
  for the Phase 2 Workflow runtime).
- **Tools (`lib/hunter-tools.ts`):** four read-only tools over the existing
  substrate — `brand_overview`, `query_brand_threats`, `provider_history`,
  `scan_lookalikes` — plus a terminal `submit_report` (strict schema that
  doubles as the loop terminator). Inputs are Zod-validated; all queries are
  prepared statements.
- **Driver model:** `claude-sonnet-4-6` (cost/quality balance for tool use).
- **Output:** a structured verdict (`active_campaign` / `isolated_threats` /
  `no_significant_threat`) with confidence, findings, and the full reasoning
  trail, persisted to `agent_outputs` as an `insight`.
- **Guardrails:** `costGuard: "enforced"` (global throttle), per-turn
  `checkAgentBudget`, 12-turn hard cap, read-only tools, `agent_configs.enabled`
  kill-switch.
- **Runtimes:** the inline agent module (`POST /api/internal/agents/campaign_hunter/run`)
  and a durable **Cloudflare Workflow** (`CampaignHunterWorkflow`, dispatched via
  `POST /api/internal/agents/campaign_hunter/workflow`, polled via
  `…/campaign_hunter/status?run_id=`). Both share the same core
  (`resolveHunterBrand` + `runHuntAndSummarize`); the Workflow wraps each model
  turn in `step.do()` so an investigation checkpoints and survives a worker
  recycle. The deterministic idempotency key makes any step replay free.
- **Still Phase 2-pending:** rewiring the customer "AI DEEP SCAN" button to the
  async Workflow path, live dns/whois lookup tools, and a scored eval harness.

---

## Agent Scheduling Summary

The hourly mesh cron is `7 * * * *`. All time gates below use hour-only checks on `event.scheduledTime.getUTCHours()` — never minute gates (see `CLAUDE.md §6 — Cron-audit rule`).

| Agent | Frequency | Dispatch | Cost Guard | Approval Required |
|-------|-----------|----------|------------|-------------------|
| Sentinel | Hourly tick when feed ingest produces `totalNew > 0` | Inline await | No | No |
| Analyst | Every hourly tick | `ctx.waitUntil` | No | No |
| Cartographer | Every hourly tick | `CartographerBackfillWorkflow` | No | No |
| Strategist | Every 6 hours at :12 (dedicated `12 */6 * * *` cron; :10 until 2026-12-09) | Own invocation (`executeAgent`) | Yes | No |
| Nexus | Every 4 hours (hours 0/4/8/12/16/20) | `NexusWorkflow` | No | No |
| Sparrow | Every 6 hours (hours 0/6/12/18) | `ctx.waitUntil` | No | No |
| Observer | Daily at 00:41 UTC (`41 0 * * *`) | Dedicated cron | Yes | No |
| Pathfinder | Daily at 03:00 UTC (KV throttle to 7 days) | Inline await | No | No |
| Seed Strategist | Daily at 06:00 UTC (inside Observer briefing job) | Inline await | Yes | No |
| Narrator | Daily at 06:00 UTC (after Observer briefing) | `executeAgent` | Yes | No |
| Trustbot | On demand (`/api/trustbot/chat`) | Manual | No | No |
| Cube Healer | Every 6 hours (`47 */6 * * *`) | Dedicated cron | No | No |
| Page Capture | Every 10 minutes (`*/10 * * * *`) | Dedicated cron | No (no AI) | No |
| Site Script Watch | Every 10 minutes (`*/10 * * * *`, after Page Capture, budget permitting) | Same cron invocation, `executeAgent` | No (no AI) | No |
| Navigator | Every 5 minutes (`*/5 * * * *`) | Dedicated cron | No | No |
| Flight Control | Every hourly tick (first) | Inline await | No | No |

---

## Infrastructure Agents

In addition to the AI-powered agents above, two infrastructure agents maintain the OLAP cube layer:

### Navigator (`src/cron/navigator.ts`)

Runs every 5 minutes on its own cron. Independent of Flight Control's dispatch —
FC monitors Navigator's health but does not manage it. Previously known as
`fast_tick`; historical `agent_runs` rows use `agent_id='fast_tick'` and new
runs write `agent_id='navigator'`. Not an AI agent — pure SQL. Responsibilities:

1. **DNS resolution** (primary mission) — resolve malicious domains to IP
   addresses so Cartographer can geo-enrich them (200 domains / 8s batch).
   Reads candidates from the dedicated `DNS_QUEUE_DB` (D1: `trust-radar-dns-queue`)
   when bound; falls back to the `threats` table when unbound. After the
   PR-4 cleanup (May 18), state mutations (`attempted_resolve_at`,
   `enrichment_attempts`) live exclusively on `dns_queue`; the threats table
   still owns the resolved `ip_address` deliverable but no longer carries
   per-attempt state. The split moved this workload off the main DB's read
   budget — 39× per-call reduction (500 rows vs 19,553) since dns_queue is
   a focused ~17K-row working set vs the 380K-row threats table.
2. **DNS-queue reconcile** — `lib/dns-queue-reconciler.ts` enqueues NEW threat
   candidates into `dns_queue` using cursor-paginated reads from the main DB.
   KV cursor at `reconciler:dns_queue:cursor` is a keyset on
   `(created_at, rowid)` (JSON; a legacy bare-timestamp value still parses as
   rowid 0). Each tick reads the rest of the cursor's own second
   (`created_at = ? AND rowid > ?`, exact index seek) then later seconds
   (`created_at > ?`), up to 500 candidates, and advances the cursor to the
   last row read — a non-empty page always makes progress. (The old
   `created_at >= cursor` / advance-on-MAX(created_at) cursor froze when ≥500
   candidates shared one second — 2026-10-06 incident.) A full page that
   somehow makes no progress self-heals and sets `cursor_stuck` in the
   Navigator diagnostic, which FC's `platform_dns_queue_stalled` check reads.
   Catch-up: `POST /api/internal/dns-queue/reconcile?pages=N[&from=]`. PR-BI (2026-05-19) replaced the pre-PR-BI
   set-diff reconciler that scanned ~83K rows on both sides every tick —
   total reconciler reads dropped from ~15M/day to ~10.7K/day (99.4%
   reduction). Skips cleanly when `DNS_QUEUE_DB` is unbound. Drift between
   queue and threats is surfaced by FC via `platform_dns_queue_drift`
   (checked once per day — the threats-side count is a full-table scan that
   Navigator computes on its 03:45 UTC tick, `lib/dns-drainable.ts`; FC only peeks KV);
   reconciler cursor lag is surfaced hourly via `platform_dns_queue_stalled`.
3. **DNS-queue reap (daily, hour===0)** — `lib/dns-queue-reaper.ts` sweeps
   stale rows whose underlying threat flipped to inactive after enqueue.
   Since the reconciler only ADDS rows (cursor pagination), the reaper
   handles the slow-leak removal path that dns-backfill's per-domain
   DELETE-on-resolve doesn't catch. Bounded ~17K reads per daily run.
   Writes `reconciler:dns_queue:reaper_last_run` + `:reaper_last_delta`
   KV stamps. Stalled reaper (>36h since last run) is surfaced via
   `platform_dns_queue_reaper_stalled` (medium severity — drain unaffected,
   the queue just accumulates ghost rows).
4. Drain stale pending `agent_events` (housekeeping)
5. Rebuild current + previous hour for all 5 cube tables (10 cube builds)
6. Pre-warm KV caches for Observatory (globe + side panel), Dashboard, Agents,
   Campaigns/Operations, Feeds, admin dashboard, Brands and Threat Actors — 31
   requests, each the exact query string a live client sends
   (`NAVIGATOR_WARM_TARGETS`, pinned by `test/navigator-warm-targets.test.ts`),
   in five minute-gated phases (`navigatorWarmPhases`; minute mod 30:
   :00 A+A2, :05 B, :10 A+C, :15 A2, :20 A+B, :25 D, then repeating — no tick
   runs more than one of A2/B/C/D). B and D walk their targets one at a time
   under per-phase limits (`NAVIGATOR_SEQUENTIAL_PHASE_LIMITS`: B 45 s, D 20 s,
   12 s per call, first timeout ends the phase); B walks its four refresh-ahead
   keys first in alternating order, so one hanging target can't make the same
   one miss two consecutive warms. The grid removes the old four-phase :00
   pile-up; Phase A and page_capture still share some B/C ticks, so B relies
   on being sequential. Each target's D1 reads are
   metered under its own label, `agent:navigator:warm_<phase>:<slug>`
   (+ `:bg` for a timed-out call's late reads); diagnostics adds a
   `agent:navigator:warm (roll-up)` row in `rollups`, and the Databases edge
   graph folds them into one `navigator:warm` source.

Navigator finds the path (IP addresses); Cartographer maps the terrain (lat/lng,
country, provider).

### Cloudflare Workflows

Heavy agents are dispatched as durable Workflows instead of running inline in the cron handler:
- **CartographerBackfillWorkflow** — dispatched by orchestrator for Cartographer enrichment
- **NexusWorkflow** — dispatched by orchestrator for NEXUS clustering

This prevents long-running agents from blocking the cron mesh or hitting the 30s Worker CPU limit.
