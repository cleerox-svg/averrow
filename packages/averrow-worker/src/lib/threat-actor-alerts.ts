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
// The alert does not overclaim: the title says "linked to", the summary
// names the kind of source (community OTX reporting / Averrow analyst /
// Averrow infrastructure correlation / public reporting) and the
// confidence. `details` carries ONLY actor_id, actor_name, attribution_source,
// confidence, threat_count (this brand + actor, active, bounded),
// first_observed_at. Never pulse ids / names / tags or any other third-party
// free text: community content can be attacker-influenced. The actor name
// is the platform's threat_actors.name (already tenant-visible on the Threat
// Actor module), sanitised and length-capped here.
//
// Everything is non-fatal: an error never fails the attributor run. The
// cursor only advances past a page whose groups all completed; a page that
// keeps failing is skipped after CURSOR_MAX_FAILED_RUNS runs (reported).

import type { Env } from "../types";
import type { AlertSeverity } from "@averrow/shared";
import { createAlert } from "./alerts";
import { resolveAlertUserForOrg } from "./alert-recipient";
import { withOverloadRetry } from "./d1-retry";
import { storeBinding } from "./db-registry";
import { isModuleEnabled } from "./entitlements";
import type { AttributionSource } from "./otx-attribution";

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
/** Bound on the actor's attributions scanned for one threat_count. */
export const ACTOR_ALERT_COUNT_SCAN_CAP = 5000;
/** A page that failed this many runs in a row is skipped. */
export const ACTOR_ALERT_CURSOR_MAX_FAILED_RUNS = 3;
/** Cap on the customer-visible actor name. */
export const ACTOR_NAME_MAX_LENGTH = 80;

export const ACTOR_ALERT_CURSOR_KEY = "threat_actor_alerts:cursor";
export const THREAT_ACTOR_ALERT_SOURCE_TYPE = "threat_actor";

export const ATTRIBUTION_SOURCES: readonly AttributionSource[] = ["otx", "nexus", "manual", "news"];

export type AttributionConfidence = "confirmed" | "high" | "medium" | "low";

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

/** 'high' only for confirmed / high confidence; everything else 'medium'. */
export function actorAlertSeverity(confidence: string | null | undefined): AlertSeverity {
  return confidenceRank(confidence) >= CONFIDENCE_RANK.high ? "high" : "medium";
}

/** How the customer is told where the link comes from. */
export function attributionSourcePhrase(source: string): string {
  switch (source) {
    case "otx": return "AlienVault OTX community reporting";
    case "manual": return "an Averrow analyst";
    case "nexus": return "Averrow infrastructure correlation";
    case "news": return "public reporting";
    default: return "open-source threat intelligence";
  }
}

/** Collapse whitespace, drop control / non-printable characters, cap length. */
export function sanitizeActorName(raw: string | null | undefined): string | null {
  if (typeof raw !== "string") return null;
  const cleaned = raw.replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2060-\u206f\ufeff]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!cleaned) return null;
  return cleaned.length > ACTOR_NAME_MAX_LENGTH ? `${cleaned.slice(0, ACTOR_NAME_MAX_LENGTH - 1)}…` : cleaned;
}

/** `YYYY-MM-DD HH:MM:SS` UTC — the format datetime('now') stamps observed_at with. */
export function sqliteUtc(ms: number): string {
  return new Date(ms).toISOString().replace("T", " ").slice(0, 19);
}

export interface ThreatActorAlertContentInput {
  actorId: string;
  actorName: string;
  brandName: string | null;
  source: string;
  confidence: AttributionConfidence;
  threatCount: number;
  firstObservedAt: string | null;
}

export interface ThreatActorAlertContent {
  title: string;
  summary: string;
  severity: AlertSeverity;
  details: {
    actor_id: string;
    actor_name: string;
    attribution_source: string;
    confidence: AttributionConfidence;
    threat_count: number;
    first_observed_at: string | null;
  };
}

/** Pure builder for the alert text + details (exactly six keys). */
export function buildThreatActorAlertContent(input: ThreatActorAlertContentInput): ThreatActorAlertContent {
  const brand = input.brandName && input.brandName.trim().length > 0 ? input.brandName.trim() : "your brand";
  const n = input.threatCount;
  const threats = `${n} active ${n === 1 ? "threat" : "threats"}`;
  const verb = n === 1 ? "has" : "have";
  return {
    title: `Threat activity linked to ${input.actorName} targeting ${brand}`,
    summary:
      `${threats} against ${brand} ${verb} been linked to ${input.actorName} by ` +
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
  /** Consecutive runs whose first page did not complete. */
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
  source: string;
  confidence: string | null;
  brand_id: string | null;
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
  actorName: string;
  /** Source + confidence of the strongest new row in the group. */
  source: string;
  confidence: AttributionConfidence;
}

export type ActorAlertSkipReason =
  | "no_actor"
  | "unclaimed"
  | "not_entitled"
  | "no_active_threats"
  | "no_recipient"
  | "deduped"
  | "budget";

/**
 * Pure: reduce a page to (org, brand, actor) candidates. Rows with no actor
 * / unknown actor or an unclaimed brand are counted;
 * each candidate keeps its strongest row's source + confidence.
 */
export function groupActorAlertCandidates(
  rows: readonly AttributionPageRow[],
  claimsByBrand: ReadonlyMap<string, readonly OrgClaim[]>,
): { candidates: ActorAlertCandidate[]; skipped: Partial<Record<ActorAlertSkipReason, number>> } {
  const skipped: Partial<Record<ActorAlertSkipReason, number>> = {};
  const bump = (r: ActorAlertSkipReason) => { skipped[r] = (skipped[r] ?? 0) + 1; };
  const byKey = new Map<string, ActorAlertCandidate>();
  for (const row of rows) {
    const actorName = sanitizeActorName(row.actor_name);
    if (!row.actor_id || !actorName) { bump("no_actor"); continue; }
    const claims = row.brand_id ? claimsByBrand.get(row.brand_id) : undefined;
    if (!row.brand_id || !claims || claims.length === 0) { bump("unclaimed"); continue; }
    for (const claim of claims) {
      const key = `${claim.orgId}\u0000${row.brand_id}\u0000${row.actor_id}`;
      const confidence = normalizeConfidence(row.confidence);
      const existing = byKey.get(key);
      if (!existing || confidenceRank(confidence) > confidenceRank(existing.confidence)) {
        byKey.set(key, {
          orgId: claim.orgId,
          brandId: row.brand_id,
          actorId: row.actor_id,
          actorName,
          source: row.source,
          confidence,
        });
      }
    }
  }
  return { candidates: [...byKey.values()], skipped };
}

// ─── I/O ──────────────────────────────────────────────────────────────────

export interface ThreatActorAlertsSummary {
  rows_scanned: number;
  pages: number;
  candidates: number;
  created: number;
  skipped: Partial<Record<ActorAlertSkipReason, number>>;
  errors: number;
  /** A failing page was skipped after ACTOR_ALERT_CURSOR_MAX_FAILED_RUNS runs. */
  cursor_forced: boolean;
  cursor: { observed_at: string; id: string } | null;
}

/** Per-source page read. Binds: source, settle bound, cursor ts ×2, cursor id, limit. */
export const ATTRIBUTION_PAGE_SQL = `
  SELECT ta.id AS id, ta.observed_at AS observed_at, ta.actor_id AS actor_id,
         a.name AS actor_name, ta.source AS source, ta.confidence AS confidence,
         t.target_brand_id AS brand_id
    FROM threat_attributions ta
    LEFT JOIN threats t ON t.id = ta.threat_id
    LEFT JOIN threat_actors a ON a.id = ta.actor_id
   WHERE ta.source = ?
     AND ta.observed_at < ?
     AND (ta.observed_at > ? OR (ta.observed_at = ? AND ta.id > ?))
   ORDER BY ta.observed_at, ta.id
   LIMIT ?`;

/** Active threats of one brand linked to one actor, over the actor's newest
 *  ACTOR_ALERT_COUNT_SCAN_CAP links (bounded). Binds: actor, cap, brand, brand. */
export const ACTOR_BRAND_THREATS_SQL = `
  SELECT COUNT(DISTINCT x.threat_id) AS n,
         MIN(x.observed_at)          AS first_observed_at,
         (SELECT name FROM brands WHERE id = ?) AS brand_name
    FROM (SELECT threat_id, observed_at
            FROM threat_attributions
           WHERE actor_id = ?
           ORDER BY observed_at DESC
           LIMIT ?) x
    JOIN threats t ON t.id = x.threat_id
   WHERE t.target_brand_id = ?
     AND t.status = 'active'`;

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
  } catch {
    summary.errors++;
    return summary;
  }

  const entitledByOrg = new Map<number, boolean>();
  const recipientByOrg = new Map<number, string | null>();
  let firstPage = true;

  for (let page = 0; page < ACTOR_ALERT_MAX_PAGES; page++) {
    if (Date.now() >= deadline) break;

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
    } catch {
      summary.errors++;
      break;
    }
    if (rows.length === 0) break;
    summary.pages++;
    summary.rows_scanned += rows.length;

    const { candidates, skipped } = groupActorAlertCandidates(rows, claimsByBrand);
    for (const [k, v] of Object.entries(skipped)) bump(k as ActorAlertSkipReason, v ?? 0);
    summary.candidates += candidates.length;

    let pageErrors = 0;
    let budgetHit = false;
    for (const cand of candidates) {
      if (Date.now() >= deadline) { budgetHit = true; break; }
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

        const counts = await withOverloadRetry(
          () => coreDb.prepare(ACTOR_BRAND_THREATS_SQL).bind(
            cand.brandId, cand.actorId, ACTOR_ALERT_COUNT_SCAN_CAP, cand.brandId,
          ).first<{ n: number | null; first_observed_at: string | null; brand_name: string | null }>(),
          deadline,
          "actor_alerts:count",
        );
        const threatCount = Number(counts?.n ?? 0);
        if (threatCount <= 0) { bump("no_active_threats"); continue; }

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
          brandName: counts?.brand_name ?? null,
          source: cand.source,
          confidence: cand.confidence,
          threatCount,
          firstObservedAt: counts?.first_observed_at ?? null,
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
      } catch {
        pageErrors++;
        summary.errors++;
      }
    }

    if (budgetHit) {
      // Leave the cursor where it is: the next run re-reads this page and
      // createAlert's dedupe absorbs what was already created.
      bump("budget");
      break;
    }

    const last = rows[rows.length - 1]!;
    if (pageErrors > 0) {
      if (firstPage && cursor.failed_runs + 1 >= ACTOR_ALERT_CURSOR_MAX_FAILED_RUNS) {
        cursor = { observed_at: last.observed_at, id: last.id, failed_runs: 0 };
        summary.cursor_forced = true;
      } else {
        cursor = { ...cursor, failed_runs: firstPage ? cursor.failed_runs + 1 : cursor.failed_runs };
      }
      break;
    }
    cursor = { observed_at: last.observed_at, id: last.id, failed_runs: 0 };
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
