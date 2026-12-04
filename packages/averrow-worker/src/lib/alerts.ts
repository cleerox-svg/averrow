/**
 * Unified alerts pipeline — creation, retrieval, and status management.
 *
 * Alert type whitelist + severity enum live in @averrow/shared so the
 * worker, the UI, and the migration 0121 CHECK constraint all match.
 * Adding a new alert type = adding it to alert-types.ts (and a new
 * migration to extend the CHECK).
 */

import type { AlertTypeKey, AlertSeverity } from '@averrow/shared';
import type { Env } from '../types';
import { emitOrgEvent } from './org-events';
import { ACTIVE_ORG_SQL } from './active-org-sql';
import { trackAlertEvent } from './alert-events';
import { logger } from './logger';
import type { AutoTriageDecision, LookalikeAlertDetails } from './alert-triage';

/** @deprecated Use AlertTypeKey from @averrow/shared. */
export type AlertType = AlertTypeKey;
/** @deprecated Use AlertSeverity from @averrow/shared. Lowercase. */
export type Severity = AlertSeverity;

export type AlertStatus = 'new' | 'acknowledged' | 'investigating' | 'resolved' | 'false_positive';

// Accept either casing for severity at the boundary — many existing
// callers still pass 'CRITICAL'/'HIGH'/etc. strings inherited from
// the pre-PR-1 enum. createAlert lowercases before insert, so the
// CHECK constraint stays satisfied. PR 3 follow-up will sweep the
// remaining UPPERCASE literals.
type SeverityInput = AlertSeverity | Uppercase<AlertSeverity>;

export interface CreateAlertParams {
  brandId: string;
  userId: string;
  alertType: AlertType;
  severity: SeverityInput;
  title: string;
  summary: string;
  details?: Record<string, any>;
  /**
   * Owning org for ORG-PRIVATE alerts. When set, the brand-scoped tenant
   * read/write paths restrict this alert to the owning org (via the
   * `a.org_id IS NULL OR a.org_id = ?` predicate). MUST be left undefined
   * for brand-wide alert types (phishing / threat-feed / lookalike / …) so
   * they stay visible to every co-monitoring org — undefined → NULL column.
   * Set by `executive_impersonation` (the alert embeds a named executive's
   * PII belonging to one org), `operation_movement` (per-org entitlement
   * + per-org active-threat counts), and `campaign_impacts_brand` /
   * `threat_actor_targeting_brand` (per-org entitlement — lib/alert-fanout.ts).
   * See migration 0247.
   */
  orgId?: number;
  sourceType?: string;
  sourceId?: string;
  aiAssessment?: string;
  aiRecommendations?: string[];
  /**
   * NX2: bypass the brands.tier gate. Default false. The gate skips
   * insert when the brand is tier='tracked' (unclaimed) so the alerts
   * table doesn't accumulate rows for the 76K passively-watched brands.
   * Backfill (lib/alert-backfill.ts) sets this true when an org claims
   * a brand and we want to retro-populate alerts from the source tables.
   * Never set this true outside backfill paths.
   */
  bypassTierGate?: boolean;
  /**
   * Family-specific, customer-safe fields merged into the `alert.created`
   * org-event payload (e.g. social `platform`/`handle`). Core keys
   * (alert_id, alert_type, severity, title, summary, brand_*) always win.
   * Never put internal triage/scoring rules or feed names here.
   */
  eventData?: Record<string, unknown>;
  /**
   * Opt-in atomic de-dup by source. When set (and sourceType + sourceId are
   * given), the INSERT is an `INSERT … SELECT … WHERE NOT EXISTS` over
   * alerts with the same source_type / source_id / alert_type whose status
   * is NOT in `excludeStatuses`; if such an alert exists nothing is
   * inserted and createAlert returns null (no triage, no `alert.created`).
   * One statement, so two concurrent producers cannot both insert. The
   * NOT EXISTS seeks idx_alerts_source (source_type, source_id). Used by the
   * app-store scanner, lib/operation-movement-alerts.ts and lib/alert-fanout.ts
   * (campaign + threat-actor alerts); every other caller leaves it unset.
   *
   * Optional narrowing (additive — callers that omit them are unchanged):
   *   - `withinHours`: only an alert created in the last N hours blocks the
   *     insert (`a.created_at >= datetime('now', '-N hours')`). Must be a
   *     positive integer; anything else is ignored (no window).
   *   - `matchOrgAndBrand`: the blocking alert must also carry this
   *     params.brandId and this params.orgId (`a.org_id IS NULL` when orgId
   *     is unset), so one source raising per-(org, brand) alerts dedupes each
   *     pair independently.
   *   - `alsoMatchBrandWide` (only with `matchOrgAndBrand` and an orgId): a
   *     brand-wide (org_id NULL) alert for the same brand + source ALSO
   *     blocks the insert (`+a.org_id = ? OR +a.org_id IS NULL`). Used by the
   *     campaign fan-out so the legacy brand-wide `campaign_impacts_brand`
   *     rows count as already-alerted for every org on that brand.
   */
  dedupeBySource?: {
    excludeStatuses: readonly string[];
    withinHours?: number;
    matchOrgAndBrand?: boolean;
    alsoMatchBrandWide?: boolean;
  };
}

/**
 * Org-event fan-out context for `createAlert` (disclosure register G4).
 * When passed, every alert that is actually inserted AND not auto-dismissed
 * emits exactly one `alert.created` per owning org through `emitOrgEvent`
 * (org webhook + connected SIEM/ticketing integrations). Omit it to create
 * the row silently — `lib/alert-backfill.ts` does, so claiming a brand
 * never floods a customer's webhook with historical alerts.
 */
export interface AlertEmitContext {
  env: Env;
  /** `ctx.waitUntil` when the caller has one. Without it the delivery is
   *  tracked in lib/alert-events.ts and drained by executeAgent / the
   *  Worker entrypoints before the invocation ends. */
  waitUntil?: (promise: Promise<unknown>) => void;
}

/** Upper bound on orgs notified for one brand-wide alert. */
const ALERT_EVENT_MAX_ORGS = 50;

export interface AlertCreatedEventInput {
  alertId: string;
  brandId: string;
  alertType: AlertType;
  severity: AlertSeverity;
  title: string;
  summary: string;
  orgId?: number;
  eventData?: Record<string, unknown>;
}

/**
 * Resolve the orgs an alert belongs to and emit `alert.created` to each.
 * Scoping mirrors the tenant alert read path: an org-private alert
 * (`orgId` set — executive impersonation) goes ONLY to that org; a
 * brand-wide alert (org_id NULL) goes to every org that has the brand in
 * `org_brands` (each of them already sees it in their alert list).
 * Never throws — a delivery or lookup failure must not reach the producer.
 */
export async function emitAlertCreatedEvent(env: Env, input: AlertCreatedEventInput): Promise<void> {
  try {
    // One read: owning org(s) + brand label. Org-private alerts bind the
    // single owning org; brand-wide alerts take every org_brands row
    // (ORDER BY org_id so the cap below is deterministic). A brand no org
    // owns returns zero rows — no separate brands read. Suspended orgs are
    // excluded HERE (ACTIVE_ORG_SQL), before the ALERT_EVENT_MAX_ORGS cap, so
    // they can't use up slots of active claimants (emitOrgEvent re-checks).
    const orgFilter = input.orgId != null ? ' AND ob.org_id = ?' : '';
    const binds: unknown[] = input.orgId != null
      ? [input.brandId, input.orgId, ALERT_EVENT_MAX_ORGS + 1]
      : [input.brandId, ALERT_EVENT_MAX_ORGS + 1];
    const res = await env.DB.prepare(
      `SELECT DISTINCT ob.org_id AS org_id, b.name AS brand_name, b.canonical_domain AS brand_domain
         FROM org_brands ob
         JOIN organizations o ON o.id = ob.org_id
         LEFT JOIN brands b ON b.id = ob.brand_id
        WHERE ob.brand_id = ?${orgFilter} AND ${ACTIVE_ORG_SQL}
        ORDER BY ob.org_id
        LIMIT ?`,
    ).bind(...binds).all<{ org_id: number; brand_name: string | null; brand_domain: string | null }>();
    let rows = res.results ?? [];
    if (rows.length === 0) return;
    if (rows.length > ALERT_EVENT_MAX_ORGS) {
      rows = rows.slice(0, ALERT_EVENT_MAX_ORGS);
      logger.warn('alert_created_event_org_cap', {
        alert_id: input.alertId,
        brand_id: input.brandId,
        cap: ALERT_EVENT_MAX_ORGS,
      });
    }

    const first = rows[0]!;
    const data: Record<string, unknown> = {
      ...(input.eventData ?? {}),
      alert_id: input.alertId,
      alert_type: input.alertType,
      severity: input.severity,
      title: input.title,
      summary: input.summary,
      brand_id: input.brandId,
      brand_name: first.brand_name ?? null,
      brand_domain: first.brand_domain ?? null,
    };

    await Promise.allSettled(
      rows.map((r) => emitOrgEvent(env, Number(r.org_id), 'alert.created', data)),
    );
  } catch {
    // Best-effort: webhook/integration delivery never fails alert creation.
  }
}

/**
 * Create a new alert and return its ID, or null if the brand is
 * tier='tracked' (the NX2 tier gate — unclaimed brands don't get alert
 * rows so the table doesn't grow proportional to the 76K tracked-brand
 * universe), or — with `dedupeBySource` — when a matching alert already
 * exists for the same source. Callers that pipe the returned ID into other
 * tables must guard on null.
 *
 * Defensive: severity is lower-cased before insert so legacy callers
 * passing 'CRITICAL'/'HIGH'/etc. don't fail the lowercase CHECK
 * constraint added in migration 0121. Eventually all callers should
 * be passing lowercase directly; this normalization can be removed
 * once we've verified zero callers send uppercase (probably PR 3
 * follow-up).
 */
export async function createAlert(
  db: D1Database,
  params: CreateAlertParams,
  emit?: AlertEmitContext,
): Promise<string | null> {
  // NX2 tier gate. brands.tier values: 'tracked' (passive — no alerts),
  // 'monitored' (active, alerts fire), 'customer' (claimed, alerts fire).
  // Backfill explicitly bypasses via params.bypassTierGate when an org
  // claims a previously-tracked brand and we want the history retro-populated.
  if (!params.bypassTierGate) {
    const brand = await db.prepare(
      "SELECT tier FROM brands WHERE id = ?"
    ).bind(params.brandId).first<{ tier: string | null }>();
    if (brand?.tier === 'tracked') {
      return null;
    }
  }

  const id = crypto.randomUUID();
  const detailsJson = params.details ? JSON.stringify(params.details) : null;
  const recommendationsJson = params.aiRecommendations ? JSON.stringify(params.aiRecommendations) : null;
  const lowerSeverity = (params.severity as string).toLowerCase() as AlertSeverity;

  const insertValues: unknown[] = [
    id,
    params.brandId,
    params.userId,
    params.alertType,
    lowerSeverity,
    params.title,
    params.summary,
    detailsJson,
    params.sourceType ?? null,
    params.sourceId ?? null,
    params.aiAssessment ?? null,
    recommendationsJson,
    // Org-private ownership: only set for exec-impersonation today; every
    // other alert type leaves this NULL so co-monitoring visibility is
    // unchanged (migration 0247).
    params.orgId ?? null,
  ];
  const insertColumns =
    'INSERT INTO alerts (id, brand_id, user_id, alert_type, severity, title, summary, details, source_type, source_id, ai_assessment, ai_recommendations, org_id)';

  const dedupe = params.dedupeBySource;
  if (dedupe && params.sourceType && params.sourceId) {
    const excluded = dedupe.excludeStatuses;
    const statusFilter = excluded.length > 0
      ? ` AND COALESCE(a.status, '') NOT IN (${excluded.map(() => '?').join(', ')})`
      : '';
    // Optional narrowing clauses — constant SQL text, values bound. Unary
    // `+` keeps them off idx_alerts_brand / idx_alerts_org /
    // idx_alerts_created so the probe stays a seek on idx_alerts_source.
    const extraClauses: string[] = [];
    const extraBinds: unknown[] = [];
    if (dedupe.matchOrgAndBrand) {
      extraClauses.push(' AND +a.brand_id = ?');
      extraBinds.push(params.brandId);
      if (params.orgId != null) {
        extraClauses.push(dedupe.alsoMatchBrandWide
          ? ' AND (+a.org_id = ? OR +a.org_id IS NULL)'
          : ' AND +a.org_id = ?');
        extraBinds.push(params.orgId);
      } else {
        extraClauses.push(' AND +a.org_id IS NULL');
      }
    }
    const withinHours = dedupe.withinHours;
    if (typeof withinHours === 'number' && Number.isInteger(withinHours) && withinHours > 0) {
      extraClauses.push(" AND +a.created_at >= datetime('now', ?)");
      extraBinds.push(`-${withinHours} hours`);
    }
    const res = await db.prepare(
      `${insertColumns}
       SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
       WHERE NOT EXISTS (
         SELECT 1 FROM alerts a
         WHERE a.source_type = ? AND a.source_id = ? AND a.alert_type = ?${statusFilter}${extraClauses.join('')}
       )`
    ).bind(
      ...insertValues,
      params.sourceType,
      params.sourceId,
      params.alertType,
      ...excluded,
      ...extraBinds,
    ).run();
    if ((res.meta?.changes ?? 0) === 0) return null;
  } else {
    await db.prepare(
      `${insertColumns}
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).bind(...insertValues).run();
  }

  // Tier 1 + Tier 1.5 + lookalike auto-triage: dispatch by alert source/type and
  // immediately mark as `false_positive` when the new alert meets
  // its family's auto-dismiss criteria. Best-effort — any failure
  // here leaves the alert in 'new' status (the conservative
  // outcome). See lib/alert-triage.ts for the rule definitions.
  let dismissed = false;
  try {
    const triage = await import('./alert-triage');

    let decision: AutoTriageDecision | null = null;
    let lookalikeDetails: LookalikeAlertDetails | null = null;

    if (params.sourceType === 'threat' && params.sourceId) {
      const snapshot = await triage.loadThreatSnapshotForAlert(db, params.sourceId);
      if (snapshot) decision = triage.decideThreatAutoTriage(snapshot);
    } else if (
      params.alertType === 'social_impersonation' ||
      params.alertType === 'app_store_impersonation'
    ) {
      const allowlists = await triage.loadBrandAllowlists(db, [params.brandId]);
      const allow = allowlists.get(params.brandId) ?? { name: null, official_handles: null, official_apps: null };
      if (params.alertType === 'social_impersonation') {
        decision = triage.decideSocialImpersonationTriage(params.details ?? null, allow);
      } else {
        decision = triage.decideAppStoreImpersonationTriage(params.details ?? null, allow);
      }
    } else if (params.alertType === 'executive_impersonation') {
      // Exec-impersonation triage keys off the EXECUTIVE's own official
      // handles (from org_executives), not the brand's — loaded by
      // details.executive_id which the executive_monitor batch always sets.
      const executiveId =
        typeof params.details?.executive_id === 'string' ? params.details.executive_id : null;
      const allow = executiveId
        ? await triage.loadExecutiveAllowlist(db, executiveId)
        : { full_name: null, official_handles: null };
      decision = triage.decideExecutiveImpersonationTriage(params.details ?? null, allow);
    } else if (triage.LOOKALIKE_TRIAGE_ALERT_TYPES.has(params.alertType)) {
      // Lookalike family: dismiss only when the alerted domain is in the
      // TRUSTED official-domain set (e.g. zoom.com flagged as a lookalike
      // of zoom.us) and was not newly registered. See
      // decideLookalikeRegistrationTriage. A lookup failure throws into the
      // catch below and the alert stays 'new'.
      lookalikeDetails = (params.details ?? null) as LookalikeAlertDetails | null;
      decision = await triage.decideLookalikeAlert(db, lookalikeDetails);
    }

    if (decision && decision.action === 'dismiss') {
      await db.prepare(`
        UPDATE alerts
        SET status = 'false_positive',
            resolved_at = datetime('now'),
            resolution_notes = ?,
            updated_at = datetime('now')
        WHERE id = ?
      `).bind(decision.reason, id).run();
      dismissed = true;
    }

    // Lookalike side effects (benign + parked source row on dismiss;
    // unverified possible-owner staff note on keep). After the alert
    // write, so a failure here can't un-dismiss it.
    if (decision && triage.LOOKALIKE_TRIAGE_ALERT_TYPES.has(params.alertType)) {
      await triage.applyLookalikeTriageEffects(db, {
        alertId: id, brandId: params.brandId, details: lookalikeDetails, decision,
      });
    }
  } catch {
    // Auto-triage is non-fatal. Worst case the alert stays 'new'
    // for the operator to handle manually.
  }

  // G4: one `alert.created` per owning org, for every alert family, from
  // this single place. Skipped for auto-dismissed alerts (born
  // false_positive — noise the customer's queue never shows as new).
  if (emit && !dismissed) {
    try {
      const pending = emitAlertCreatedEvent(emit.env, {
        alertId: id,
        brandId: params.brandId,
        alertType: params.alertType,
        severity: lowerSeverity,
        title: params.title,
        summary: params.summary,
        orgId: params.orgId,
        eventData: params.eventData,
      });
      // Never awaited here (a slow customer endpoint must not stall the
      // producer). With a ctx, hand it to waitUntil; otherwise register it
      // so executeAgent / the Worker entrypoints drain it before the
      // invocation ends (lib/alert-events.ts).
      if (emit.waitUntil) emit.waitUntil(pending);
      else trackAlertEvent(pending);
    } catch {
      // Scheduling failure is non-fatal for alert creation.
    }
  }

  return id;
}

// Alert reads + status updates live in the route handlers: ops/staff in
// handlers/alerts.ts (staff writes go to staff_assigned_to / staff_notes,
// never the customer-visible assigned_to / resolution_notes — migration
// 0275), tenant in handlers/tenantData.ts. The former getAlerts (user_id-
// pinned, no callers) and updateAlertStatus (wrote staff notes into the
// customer-visible resolution_notes) were removed in the PR-C review.
