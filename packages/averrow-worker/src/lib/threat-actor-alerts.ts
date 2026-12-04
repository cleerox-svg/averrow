// Customer `threat_actor_targeting_brand` alerts (2026-12-04).
//
// The tenant Campaign Intelligence page promises actor alerts. The previous
// writer (`createBrandAlertsForThreatActor`, lib/alert-fanout.ts) was never
// called and read `threat_actor_targets`, which has no runtime writer — it
// was removed. The live signal is `threat_attributions` (migration 0135):
// one row per (threat, actor) link, written by the OTX feed
// (recordOtxAttribution), the news watcher, the staff Attribution Backlog
// (handlers/admin/attribution.ts, source 'manual') and the attributor's OTX →
// cluster inheritance (lib/cluster-attribution-inherit.ts, source 'nexus',
// batched). Revoked links are MOVED to `threat_attributions_revoked`
// (migration 0309), so every row still in the table is live.
//
// ── Hook point: a cursor sweep, not an inline call ────────────────────────
// Four writers, one of them a batched `db.batch()` of INSERT OR IGNOREs. An
// inline hook would have to be added (and kept) at every writer, would put
// org/entitlement reads inside the OTX feed pull, and could not tell an
// ignored duplicate insert from a new link. Instead `runThreatActorAlertSweep`
// walks NEW rows with a KV keyset cursor on (observed_at, id), one seek per
// source over idx_attribution_source (source, observed_at DESC), and is run
// at the end of the attributor agent (orchestrator, hour % 4 === 1 — hour-only
// gate, no new cron). Latency ≤ ~4h is fine for an intelligence alert, and the
// attributor's own inheritance writes are picked up on the next run. Rows
// younger than SETTLE_SECONDS are left for the next run so a same-second
// insert with a lower id can never land behind the cursor (D1 writes are
// serial and datetime('now') is monotone across them).
//
// ── Gate per (org, brand, actor) ─────────────────────────────────────────
//   - the attribution names an actor that exists in threat_actors;
//   - the threat targets a brand claimed (org_brands) by an org. Org STATUS
//     is not a gate: a suspended org still gets the row (CLAUDE.md §7 —
//     suspension keeps alert creation; outbound delivery stops, enforced by
//     emitAlertCreatedEvent / emitOrgEvent and the digest / notification
//     delivery gates). Same as lib/operation-movement-alerts.ts;
//   - the org holds the `threat_actor` module (isModuleEnabled);
//   - the brand has ≥ 1 ACTIVE threat linked to the actor (stale OTX IOCs on
//     taken-down threats don't raise "activity" alerts — `no_active_threats`);
//   - an active org member to route to (resolveAlertUserForOrg);
//   - createAlert's 30-day dedupe per (org, brand, actor) — atomic.
//
// ── What the customer sees ───────────────────────────────────────────────
// The alert does not overclaim: it says "linked to", names the kind of
// source and the confidence, and states it is not a confirmed attribution.
//   - Actor NAME: shown only for a known actor — the name canonicalises
//     against the curated alias registry (otx-attribution.ts
//     canonicalActorName) or the actor row is curated (threat_actors.source
//     = 'manual': the reference seed and staff-created actors). An OTX
//     community actor name is free text an attacker can influence, so any
//     other actor reads "an actor reported in community threat
//     intelligence" and details.actor_name is null (actor_id is kept). A
//     shown name is control/bidi-stripped, capped at 80 and must then match
//     [A-Za-z0-9 .\-_()'] — otherwise the generic label is used.
//   - Source: AlienVault OTX community reporting / an Averrow analyst /
//     Averrow infrastructure correlation / public reporting. An INHERITED
//     row (attributor OTX → cluster inheritance: id prefix tat_otxinherit_
//     or metadata.inherit_origin = 'otx', source 'nexus') is community
//     reporting EXTENDED by Averrow correlation, never Averrow's own
//     attribution — `attribution_source: 'otx_inherited'`.
//   - Severity: high for confirmed / high confidence, low for low, else
//     medium.
// `details` carries ONLY actor_id, actor_name, attribution_source,
// confidence, threat_count (this brand + actor, active, exact up to
// ACTOR_ALERT_COUNT_CAP, counted from the smaller of the brand's active
// threats and the actor's links), first_observed_at. Never pulse ids / names / tags.
//
// Everything is non-fatal: an error never fails the attributor run.
// Candidates are processed in page-row order and the cursor advances to the
// last row whose candidates all completed — a budget stop (wall clock, or a
// withOverloadRetry deadline give-up) keeps the finished prefix and is not an
// error. A HEAD row that keeps failing is skipped (that row only) after
// CURSOR_MAX_FAILED_RUNS runs (reported as cursor_forced).

import type { Env } from "../types";
import type { AgentOutputEntry } from "./agentRunner";
import type { AlertSeverity } from "@averrow/shared";
import { createAlert } from "./alerts";
import { resolveAlertUserForOrg } from "./alert-recipient";
import { INHERITED_ID_PREFIX } from "./cluster-attribution-inherit";
import { isD1RetryDeadlineGiveUp, withOverloadRetry } from "./d1-retry";
import { storeBinding } from "./db-registry";
import { isModuleEnabled } from "./entitlements";
import { canonicalActorName, type AttributionSource } from "./otx-attribution";

// ─── Tunables ─────────────────────────────────────────────────────────────

/** Re-alert window per (org, brand, actor) — the registry's dedupWindow. */
export const ACTOR_ALERT_DEDUPE_HOURS = 720;
/** Rows per source per page, and per merged page. */
export const ACTOR_ALERT_PAGE_SIZE = 200;
/** Pages per sweep run. */
export const ACTOR_ALERT_MAX_PAGES = 10;
/** Wall-clock budget for one sweep (it runs inside the attributor). */
export const ACTOR_ALERT_BUDGET_MS = 30_000;
/** Rows younger than this are left for the next run (see header). */
export const ACTOR_ALERT_SETTLE_SECONDS = 120;
/** First run (no cursor): look back this far. */
export const ACTOR_ALERT_INITIAL_LOOKBACK_DAYS = 7;
/** threat_count is exact up to this many threats; above it reads "N+". */
export const ACTOR_ALERT_COUNT_CAP = 1000;
/** A head row that failed this many runs in a row is skipped (that row only). */
export const ACTOR_ALERT_CURSOR_MAX_FAILED_RUNS = 3;
/** Cap on the customer-visible actor name. */
export const ACTOR_NAME_MAX_LENGTH = 80;
/** Customer-visible label for an actor that is not a known / curated one. */
export const GENERIC_ACTOR_LABEL = "an actor reported in community threat intelligence";

export const ACTOR_ALERT_CURSOR_KEY = "threat_actor_alerts:cursor";
export const THREAT_ACTOR_ALERT_SOURCE_TYPE = "threat_actor";

export const ATTRIBUTION_SOURCES: readonly AttributionSource[] = ["otx", "nexus", "manual", "news"];

export type AttributionConfidence = "confirmed" | "high" | "medium" | "low";

/** The customer-facing source kind: the stored source, or 'otx_inherited'. */
export type ActorAlertSourceKind = AttributionSource | "otx_inherited" | string;

// ─── Pure helpers ─────────────────────────────────────────────────────────

const CONFIDENCE_RANK: Record<AttributionConfidence, number> = {
  confirmed: 4,
  high: 3,
  medium: 2,
  low: 1,
};

function confidenceRank(c: string | null | undefined): number {
  return CONFIDENCE_RANK[(c ?? "") as AttributionConfidence] ?? 0;
}

function normalizeConfidence(c: string | null | undefined): AttributionConfidence {
  return confidenceRank(c) > 0 ? (c as AttributionConfidence) : "medium";
}

/** 'high' for confirmed / high confidence, 'low' for low, else 'medium'. */
export function actorAlertSeverity(confidence: string | null | undefined): AlertSeverity {
  const rank = confidenceRank(confidence);
  if (rank >= CONFIDENCE_RANK.high) return "high";
  if (rank === CONFIDENCE_RANK.low) return "low";
  return "medium";
}

/** How the customer is told where the link comes from. */
export function attributionSourcePhrase(source: ActorAlertSourceKind): string {
  switch (source) {
    case "otx": return "AlienVault OTX community reporting";
    case "otx_inherited":
      return "AlienVault OTX community reporting, extended to related infrastructure by Averrow correlation";
    case "manual": return "an Averrow analyst";
    case "nexus": return "Averrow infrastructure correlation";
    case "news": return "public reporting";
    default: return "open-source threat intelligence";
  }
}

/**
 * An attributor OTX → cluster inheritance row (lib/cluster-attribution-
 * inherit.ts): stored as source 'nexus', but the actor link itself comes from
 * community reporting.
 */
export function isInheritedAttribution(row: { id: string; source: string; inherit_origin?: string | null }): boolean {
  return row.id.startsWith(INHERITED_ID_PREFIX) || row.inherit_origin === "otx";
}

/** Customer-facing source kind of one attribution row. */
export function actorAlertSourceKind(row: { id: string; source: string; inherit_origin?: string | null }): ActorAlertSourceKind {
  return isInheritedAttribution(row) ? "otx_inherited" : row.source;
}

/** Characters a customer-visible actor name may contain. */
const ACTOR_NAME_CHARSET = /^[A-Za-z0-9 .\-_()']+$/;

/**
 * Collapse whitespace, drop control / bidi / zero-width characters, cap the
 * length, then require ACTOR_NAME_CHARSET. Null when nothing (or something
 * outside the charset) remains.
 */
export function sanitizeActorName(raw: string | null | undefined): string | null {
  if (typeof raw !== "string") return null;
  const cleaned = raw.replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2060-\u206f\ufeff]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, ACTOR_NAME_MAX_LENGTH)
    .trim();
  if (!cleaned || !ACTOR_NAME_CHARSET.test(cleaned)) return null;
  return cleaned;
}

/**
 * The actor name a customer may see, or null for the generic label: only a
 * known actor (curated alias registry, or a curated threat_actors row —
 * source 'manual') and only within the strict charset.
 */
export function customerActorName(name: string | null | undefined, actorSource: string | null | undefined): string | null {
  if (typeof name !== "string" || name.trim().length === 0) return null;
  const canonical = canonicalActorName(name);
  if (canonical) return sanitizeActorName(canonical);
  if (actorSource === "manual") return sanitizeActorName(name);
  return null;
}

/** `YYYY-MM-DD HH:MM:SS` UTC — the format datetime('now') stamps observed_at with. */
export function sqliteUtc(ms: number): string {
  return new Date(ms).toISOString().replace("T", " ").slice(0, 19);
}

export interface ThreatActorAlertContentInput {
  actorId: string;
  /** Customer-visible name, or null for GENERIC_ACTOR_LABEL. */
  actorName: string | null;
  brandName: string | null;
  source: ActorAlertSourceKind;
  confidence: AttributionConfidence;
  threatCount: number;
  /** threatCount is a lower bound (ACTOR_ALERT_COUNT_CAP reached). */
  threatCountCapped?: boolean;
  firstObservedAt: string | null;
}

export interface ThreatActorAlertContent {
  title: string;
  summary: string;
  severity: AlertSeverity;
  details: {
    actor_id: string;
    actor_name: string | null;
    attribution_source: string;
    confidence: AttributionConfidence;
    threat_count: number;
    first_observed_at: string | null;
  };
}

/** Pure builder for the alert text + details (exactly six keys). */
export function buildThreatActorAlertContent(input: ThreatActorAlertContentInput): ThreatActorAlertContent {
  const brand = input.brandName && input.brandName.trim().length > 0 ? input.brandName.trim() : "your brand";
  const actor = input.actorName ?? GENERIC_ACTOR_LABEL;
  const n = input.threatCount;
  const count = input.threatCountCapped ? `${n}+` : `${n}`;
  const plural = input.threatCountCapped || n !== 1;
  const threats = `${count} active ${plural ? "threats" : "threat"}`;
  const verb = plural ? "have" : "has";
  return {
    title: `Threat activity against ${brand} linked to ${actor}`,
    summary:
      `${threats} against ${brand} ${verb} been linked to ${actor} by ` +
      `${attributionSourcePhrase(input.source)} (confidence: ${input.confidence}). ` +
      `This is an intelligence link, not a confirmed attribution.`,
    severity: actorAlertSeverity(input.confidence),
    details: {
      actor_id: input.actorId,
      actor_name: input.actorName,
      attribution_source: input.source,
      confidence: input.confidence,
      threat_count: n,
      first_observed_at: input.firstObservedAt,
    },
  };
}

// ─── Cursor ───────────────────────────────────────────────────────────────

export interface ActorAlertCursor {
  observed_at: string;
  id: string;
  /** Consecutive runs that made no progress because the head row failed. */
  failed_runs: number;
}

export function parseActorAlertCursor(raw: string | null): ActorAlertCursor | null {
  if (!raw) return null;
  try {
    const v: unknown = JSON.parse(raw);
    if (typeof v !== "object" || v === null) return null;
    const o = v as Record<string, unknown>;
    if (typeof o.observed_at !== "string" || typeof o.id !== "string") return null;
    const failed = typeof o.failed_runs === "number" && Number.isFinite(o.failed_runs) ? o.failed_runs : 0;
    return { observed_at: o.observed_at, id: o.id, failed_runs: failed };
  } catch {
    return null;
  }
}

/** One attribution row of a page (joined to its threat's brand + actor). */
export interface AttributionPageRow {
  id: string;
  observed_at: string;
  actor_id: string | null;
  actor_name: string | null;
  /** threat_actors.source of the actor ('manual' = curated). */
  actor_source?: string | null;
  source: string;
  confidence: string | null;
  brand_id: string | null;
  /** metadata.inherit_origin (inheritance rows). */
  inherit_origin?: string | null;
}

/** Pure: merge per-source pages (each sorted by (observed_at, id)) and keep the first `limit`. */
export function mergeAttributionPages(pages: readonly AttributionPageRow[][], limit: number): AttributionPageRow[] {
  const all = pages.flat();
  all.sort((a, b) => (a.observed_at < b.observed_at ? -1 : a.observed_at > b.observed_at ? 1 : a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  return all.slice(0, limit);
}

export interface OrgClaim {
  orgId: number;
}

export interface ActorAlertCandidate {
  orgId: number;
  brandId: string;
  actorId: string;
  /** Customer-visible name, or null for the generic label. */
  actorName: string | null;
  /** Source kind + confidence of the strongest row in the group. */
  source: ActorAlertSourceKind;
  confidence: AttributionConfidence;
  /** Index (in page order) of the group's first row. */
  firstIndex: number;
}

export type ActorAlertSkipReason =
  | "no_actor"
  | "unclaimed"
  | "not_entitled"
  | "tier_gated"
  | "no_active_threats"
  | "no_recipient"
  | "deduped"
  | "budget";

/**
 * Pure: reduce a page to (org, brand, actor) candidates, in order of each
 * group's first row. Rows with no actor or an unclaimed brand are counted;
 * each candidate keeps its strongest row's source + confidence.
 */
export function groupActorAlertCandidates(
  rows: readonly AttributionPageRow[],
  claimsByBrand: ReadonlyMap<string, readonly OrgClaim[]>,
): { candidates: ActorAlertCandidate[]; skipped: Partial<Record<ActorAlertSkipReason, number>> } {
  const skipped: Partial<Record<ActorAlertSkipReason, number>> = {};
  const bump = (r: ActorAlertSkipReason) => { skipped[r] = (skipped[r] ?? 0) + 1; };
  const byKey = new Map<string, ActorAlertCandidate>();
  rows.forEach((row, index) => {
    if (!row.actor_id || typeof row.actor_name !== "string" || row.actor_name.trim().length === 0) {
      bump("no_actor");
      return;
    }
    const claims = row.brand_id ? claimsByBrand.get(row.brand_id) : undefined;
    if (!row.brand_id || !claims || claims.length === 0) { bump("unclaimed"); return; }
    const actorName = customerActorName(row.actor_name, row.actor_source);
    const confidence = normalizeConfidence(row.confidence);
    const source = actorAlertSourceKind(row);
    for (const claim of claims) {
      const key = `${claim.orgId}\u0000${row.brand_id}\u0000${row.actor_id}`;
      const existing = byKey.get(key);
      if (!existing) {
        byKey.set(key, {
          orgId: claim.orgId,
          brandId: row.brand_id,
          actorId: row.actor_id,
          actorName,
          source,
          confidence,
          firstIndex: index,
        });
      } else if (confidenceRank(confidence) > confidenceRank(existing.confidence)) {
        byKey.set(key, { ...existing, source, confidence });
      }
    }
  });
  // Map iteration order = insertion order = first-row order.
  return { candidates: [...byKey.values()], skipped };
}

/**
 * Pure: how many leading page rows are fully processed, given the index of
 * the first candidate NOT completed (budget stop or error), if any. Rows
 * before that candidate's first row carry only completed (or no) candidates.
 */
export function completedRowPrefix(rowCount: number, firstUnfinishedIndex: number | null): number {
  return firstUnfinishedIndex === null ? rowCount : Math.min(rowCount, firstUnfinishedIndex);
}

// ─── I/O ──────────────────────────────────────────────────────────────────

export interface ThreatActorAlertsSummary {
  rows_scanned: number;
  pages: number;
  candidates: number;
  created: number;
  skipped: Partial<Record<ActorAlertSkipReason, number>>;
  errors: number;
  /** A failing head row was skipped after ACTOR_ALERT_CURSOR_MAX_FAILED_RUNS runs. */
  cursor_forced: boolean;
  /** The run stopped on its budget (wall clock or a retry deadline give-up). */
  budget_stop: boolean;
  cursor: { observed_at: string; id: string } | null;
}

/**
 * The `diagnostic` agent_outputs row the attributor writes for each sweep:
 * one line operators can read plus the full summary in `details`.
 * Severity is `medium` when the sweep hit an error or force-skipped a
 * failing head row (someone should look), `info` otherwise — a budget
 * stop is expected and resumes on the next run.
 */
export function actorAlertSweepOutput(s: ThreatActorAlertsSummary): AgentOutputEntry {
  const skipped = Object.entries(s.skipped)
    .filter(([, n]) => (n ?? 0) > 0)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([k, n]) => `${k} ${n}`)
    .join(", ");
  const parts = [
    `Actor alert sweep: ${s.rows_scanned} new attribution row${s.rows_scanned === 1 ? "" : "s"} read`,
    `${s.candidates} candidate${s.candidates === 1 ? "" : "s"}`,
    `${s.created} alert${s.created === 1 ? "" : "s"} created`,
  ];
  if (skipped) parts.push(`skipped: ${skipped}`);
  if (s.errors > 0) parts.push(`${s.errors} error${s.errors === 1 ? "" : "s"}`);
  if (s.cursor_forced) parts.push("failing head row skipped");
  if (s.budget_stop) parts.push("stopped on budget, resumes next run");
  return {
    type: "diagnostic",
    summary: parts.join("; "),
    severity: s.errors > 0 || s.cursor_forced ? "medium" : "info",
    details: { kind: "actor_alert_sweep", ...s },
  };
}

/**
 * Per-source page read — one range seek on idx_attribution_source
 * (source, observed_at): `observed_at >= cursor_ts` is the plain lower bound
 * and `< settle` the upper, so the walk starts at the cursor and stops at
 * LIMIT; `(observed_at > cursor_ts OR id > cursor_id)` drops the rows at the
 * cursor's own timestamp that were already processed. metadata is read only
 * when valid JSON (json_extract throws on malformed text).
 * Binds: source, settle bound, cursor ts, cursor ts, cursor id, limit.
 */
export const ATTRIBUTION_PAGE_SQL = `
  SELECT ta.id AS id, ta.observed_at AS observed_at, ta.actor_id AS actor_id,
         a.name AS actor_name, a.source AS actor_source,
         ta.source AS source, ta.confidence AS confidence,
         t.target_brand_id AS brand_id,
         CASE WHEN json_valid(ta.metadata) THEN json_extract(ta.metadata, '$.inherit_origin') END AS inherit_origin
    FROM threat_attributions ta
    LEFT JOIN threats t ON t.id = ta.threat_id
    LEFT JOIN threat_actors a ON a.id = ta.actor_id
   WHERE ta.source = ?
     AND ta.observed_at < ?
     AND ta.observed_at >= ?
     AND (ta.observed_at > ? OR ta.id > ?)
   ORDER BY ta.observed_at, ta.id
   LIMIT ?`;

/**
 * Exact count (up to ACTOR_ALERT_COUNT_CAP + 1) of one brand's ACTIVE threats
 * linked to one actor, driven from whichever side is smaller (the sweep picks,
 * see pickActorCountSide), so a big brand with few links to this actor — or a
 * prolific actor with few links to this brand — never walks the big side:
 *
 *   ACTOR side: the actor's links (idx_attribution_actor, actor_id = ?),
 *     each joined to its threat by PK and filtered on brand + active. CROSS
 *     JOIN pins the order; the unary `+` on brand / status keeps the threats
 *     probe on the PK (otherwise it seeks idx_threats_brand_status and
 *     re-walks the brand's active threats per link).
 *   BRAND side: the brand's active threats (idx_threats_brand_status), each
 *     probed on idx_attribution_threat. The unary `+` on actor_id keeps both
 *     probes on the threat_id index (without it the planner seeks
 *     idx_attribution_actor and walks every link of the actor per threat).
 *
 * Both count every attribution of the actor (not a window of its newest
 * links) and stop at the cap; first_observed_at is the earliest link among
 * the counted threats (exact below the cap). Plans pinned in
 * test/campaign-and-actor-alerts.test.ts.
 */
/** Binds: actor, brand, cap + 1. */
export const ACTOR_BRAND_THREATS_BY_ACTOR_SQL = `
  SELECT COUNT(*) AS n, MIN(x.first_obs) AS first_observed_at
    FROM (SELECT ta.threat_id, MIN(ta.observed_at) AS first_obs
            FROM threat_attributions ta
           CROSS JOIN threats t
           WHERE ta.actor_id = ?
             AND t.id = ta.threat_id
             AND +t.target_brand_id = ?
             AND +t.status = 'active'
           GROUP BY ta.threat_id
           LIMIT ?) x`;

/** Binds: actor, brand, actor, cap + 1. */
export const ACTOR_BRAND_THREATS_SQL = `
  SELECT COUNT(*) AS n, MIN(x.first_obs) AS first_observed_at
    FROM (SELECT (SELECT MIN(tf.observed_at) FROM threat_attributions tf
                   WHERE tf.threat_id = t.id AND +tf.actor_id = ?) AS first_obs
            FROM threats t
           WHERE t.target_brand_id = ?
             AND t.status = 'active'
             AND EXISTS (SELECT 1 FROM threat_attributions te
                          WHERE te.threat_id = t.id AND +te.actor_id = ?)
           LIMIT ?) x`;

/**
 * Bounded size probe of the actor side: the actor's links, counted only up to
 * `limit` (the brand side's size + 1), so the probe never reads more than the
 * smaller side. Binds: actor, limit.
 */
export const ACTOR_LINKS_PROBE_SQL = `
  SELECT COUNT(*) AS n FROM (SELECT 1 FROM threat_attributions WHERE actor_id = ? LIMIT ?)`;

/** Brand name, tier and active-threat size (one PK read per brand per run). Binds: brand. */
export const ACTOR_ALERT_BRAND_SQL = `SELECT name, tier, active_threat_count FROM brands WHERE id = ?`;

/**
 * Pure: drive the count from the actor's links when there are no more of
 * them than the brand's active threats (brands.active_threat_count — a
 * maintained counter, only used to pick the side; the count itself is exact
 * either way), else from the brand.
 */
export function pickActorCountSide(actorLinksUpToBrand: number, brandActive: number): "actor" | "brand" {
  return actorLinksUpToBrand <= brandActive ? "actor" : "brand";
}

interface BrandCountResult {
  n: number;
  capped: boolean;
  firstObservedAt: string | null;
}

/**
 * Sweep new threat_attributions rows and raise org-private
 * `threat_actor_targeting_brand` alerts. Never throws.
 */
export async function runThreatActorAlertSweep(
  env: Env,
  nowMs: number = Date.now(),
): Promise<ThreatActorAlertsSummary> {
  const summary: ThreatActorAlertsSummary = {
    rows_scanned: 0,
    pages: 0,
    candidates: 0,
    created: 0,
    skipped: {},
    errors: 0,
    cursor_forced: false,
    budget_stop: false,
    cursor: null,
  };
  const bump = (r: ActorAlertSkipReason, by = 1) => { summary.skipped[r] = (summary.skipped[r] ?? 0) + by; };

  const coreDb = storeBinding(env, "core");
  if (!coreDb) {
    summary.errors++;
    return summary;
  }
  const deadline = nowMs + ACTOR_ALERT_BUDGET_MS;
  const settleBound = sqliteUtc(nowMs - ACTOR_ALERT_SETTLE_SECONDS * 1000);

  let cursor: ActorAlertCursor;
  try {
    cursor = parseActorAlertCursor(await env.CACHE.get(ACTOR_ALERT_CURSOR_KEY)) ?? {
      observed_at: sqliteUtc(nowMs - ACTOR_ALERT_INITIAL_LOOKBACK_DAYS * 86_400_000),
      id: "",
      failed_runs: 0,
    };
  } catch {
    // Without the cursor we can't know where we are — don't guess.
    summary.errors++;
    return summary;
  }

  // Org claims of every brand (org_brands is small), whatever the org's
  // status — suspension does not stop alert creation (see header).
  const claimsByBrand = new Map<string, OrgClaim[]>();
  try {
    const claims = (await withOverloadRetry(
      () => coreDb.prepare(
        `SELECT ob.brand_id AS brand_id, ob.org_id AS org_id
           FROM org_brands ob`,
      ).all<{ brand_id: string; org_id: number }>(),
      deadline,
      "actor_alerts:claims",
    )).results ?? [];
    for (const c of claims) {
      const list = claimsByBrand.get(c.brand_id) ?? [];
      list.push({ orgId: Number(c.org_id) });
      claimsByBrand.set(c.brand_id, list);
    }
  } catch (err) {
    if (isD1RetryDeadlineGiveUp(err)) summary.budget_stop = true;
    else summary.errors++;
    return summary;
  }

  // Per-run caches.
  const entitledByOrg = new Map<number, boolean>();
  const recipientByOrg = new Map<number, string | null>();
  const brandById = new Map<string, { name: string | null; tier: string | null; active_threat_count: number | null } | null>();
  const countByBrandActor = new Map<string, BrandCountResult>();
  let firstPage = true;

  for (let page = 0; page < ACTOR_ALERT_MAX_PAGES; page++) {
    if (Date.now() >= deadline) { summary.budget_stop = true; bump("budget"); break; }

    let rows: AttributionPageRow[];
    let full = false;
    try {
      const perSource: AttributionPageRow[][] = [];
      for (const source of ATTRIBUTION_SOURCES) {
        const res = await withOverloadRetry(
          () => coreDb.prepare(ATTRIBUTION_PAGE_SQL).bind(
            source, settleBound, cursor.observed_at, cursor.observed_at, cursor.id, ACTOR_ALERT_PAGE_SIZE,
          ).all<AttributionPageRow>(),
          deadline,
          "actor_alerts:page",
        );
        const got = res.results ?? [];
        if (got.length >= ACTOR_ALERT_PAGE_SIZE) full = true;
        perSource.push(got);
      }
      rows = mergeAttributionPages(perSource, ACTOR_ALERT_PAGE_SIZE);
    } catch (err) {
      if (isD1RetryDeadlineGiveUp(err)) { summary.budget_stop = true; bump("budget"); }
      else summary.errors++;
      break;
    }
    if (rows.length === 0) break;
    summary.pages++;
    summary.rows_scanned += rows.length;

    const { candidates, skipped } = groupActorAlertCandidates(rows, claimsByBrand);
    for (const [k, v] of Object.entries(skipped)) bump(k as ActorAlertSkipReason, v ?? 0);
    summary.candidates += candidates.length;

    // Candidates in first-row order; the first one not completed bounds the
    // cursor advance (completedRowPrefix).
    let budgetStopIndex: number | null = null;
    let firstErrorIndex: number | null = null;
    for (const cand of candidates) {
      if (Date.now() >= deadline) { budgetStopIndex = cand.firstIndex; break; }
      try {
        let entitled = entitledByOrg.get(cand.orgId);
        if (entitled === undefined) {
          entitled = await withOverloadRetry(
            () => isModuleEnabled(env, cand.orgId, "threat_actor"),
            deadline,
            "actor_alerts:entitlement",
          );
          entitledByOrg.set(cand.orgId, entitled);
        }
        if (!entitled) { bump("not_entitled"); continue; }

        let brand = brandById.get(cand.brandId);
        if (brand === undefined) {
          brand = await withOverloadRetry(
            () => coreDb.prepare(ACTOR_ALERT_BRAND_SQL).bind(cand.brandId)
              .first<{ name: string | null; tier: string | null; active_threat_count: number | null }>(),
            deadline,
            "actor_alerts:brand",
          );
          brandById.set(cand.brandId, brand);
        }
        // createAlert's NX2 gate would drop it anyway; counted on its own.
        if (brand?.tier === "tracked") { bump("tier_gated"); continue; }

        const countKey = `${cand.brandId}\u0000${cand.actorId}`;
        let counts = countByBrandActor.get(countKey);
        if (!counts) {
          // Smaller side first: probe the actor's links up to the brand's size.
          const brandActive = Math.max(0, Number(brand?.active_threat_count ?? 0));
          const probe = await withOverloadRetry(
            () => coreDb.prepare(ACTOR_LINKS_PROBE_SQL).bind(cand.actorId, brandActive + 1)
              .first<{ n: number | null }>(),
            deadline,
            "actor_alerts:probe",
          );
          const side = pickActorCountSide(Number(probe?.n ?? 0), brandActive);
          const row = await withOverloadRetry(
            () => (side === "actor"
              ? coreDb.prepare(ACTOR_BRAND_THREATS_BY_ACTOR_SQL).bind(
                cand.actorId, cand.brandId, ACTOR_ALERT_COUNT_CAP + 1,
              )
              : coreDb.prepare(ACTOR_BRAND_THREATS_SQL).bind(
                cand.actorId, cand.brandId, cand.actorId, ACTOR_ALERT_COUNT_CAP + 1,
              )).first<{ n: number | null; first_observed_at: string | null }>(),
            deadline,
            "actor_alerts:count",
          );
          const n = Number(row?.n ?? 0);
          counts = {
            n: Math.min(n, ACTOR_ALERT_COUNT_CAP),
            capped: n > ACTOR_ALERT_COUNT_CAP,
            firstObservedAt: row?.first_observed_at ?? null,
          };
          countByBrandActor.set(countKey, counts);
        }
        if (counts.n <= 0) { bump("no_active_threats"); continue; }

        let userId = recipientByOrg.get(cand.orgId);
        if (userId === undefined) {
          userId = await withOverloadRetry(
            () => resolveAlertUserForOrg(env, cand.orgId),
            deadline,
            "actor_alerts:recipient",
          );
          recipientByOrg.set(cand.orgId, userId);
        }
        if (!userId) { bump("no_recipient"); continue; }
        const recipient = userId;

        const content = buildThreatActorAlertContent({
          actorId: cand.actorId,
          actorName: cand.actorName,
          brandName: brand?.name ?? null,
          source: cand.source,
          confidence: cand.confidence,
          threatCount: counts.n,
          threatCountCapped: counts.capped,
          firstObservedAt: counts.firstObservedAt,
        });
        const alertId = await withOverloadRetry(
          () => createAlert(coreDb, {
            brandId: cand.brandId,
            userId: recipient,
            orgId: cand.orgId,
            alertType: "threat_actor_targeting_brand",
            severity: content.severity,
            title: content.title,
            summary: content.summary,
            details: content.details,
            sourceType: THREAT_ACTOR_ALERT_SOURCE_TYPE,
            sourceId: cand.actorId,
            dedupeBySource: {
              excludeStatuses: [],
              withinHours: ACTOR_ALERT_DEDUPE_HOURS,
              matchOrgAndBrand: true,
            },
          }, { env }),
          deadline,
          "actor_alerts:create",
        );
        if (alertId) summary.created++;
        else bump("deduped");
      } catch (err) {
        if (isD1RetryDeadlineGiveUp(err)) {
          // Out of time, not broken: stop here like a budget stop.
          budgetStopIndex = cand.firstIndex;
          break;
        }
        summary.errors++;
        if (firstErrorIndex === null) firstErrorIndex = cand.firstIndex;
      }
    }

    const stops = [budgetStopIndex, firstErrorIndex].filter((v): v is number => v !== null);
    const done = completedRowPrefix(rows.length, stops.length > 0 ? Math.min(...stops) : null);
    if (done > 0) {
      const last = rows[done - 1]!;
      cursor = { observed_at: last.observed_at, id: last.id, failed_runs: 0 };
    }

    if (budgetStopIndex !== null) {
      // The finished prefix is kept; the rest is re-read next run (createAlert
      // dedupe absorbs anything already created). Never counts as a failure.
      summary.budget_stop = true;
      bump("budget");
      break;
    }
    if (firstErrorIndex !== null) {
      if (done === 0 && firstPage) {
        // No progress: the head row keeps failing.
        if (cursor.failed_runs + 1 >= ACTOR_ALERT_CURSOR_MAX_FAILED_RUNS) {
          // Skip only the failing head row; the rest of the page is re-read
          // next run (a later row of the same key forms its own candidate).
          const head = rows[firstErrorIndex]!;
          cursor = { observed_at: head.observed_at, id: head.id, failed_runs: 0 };
          summary.cursor_forced = true;
        } else {
          cursor = { ...cursor, failed_runs: cursor.failed_runs + 1 };
        }
      }
      break;
    }
    firstPage = false;
    if (!full) break; // every source returned less than a page: caught up
  }

  try {
    await env.CACHE.put(ACTOR_ALERT_CURSOR_KEY, JSON.stringify(cursor));
  } catch {
    summary.errors++;
  }
  summary.cursor = { observed_at: cursor.observed_at, id: cursor.id };
  return summary;
}
