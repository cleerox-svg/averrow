// Customer-facing "operation movement" alerts (G27, alert half).
//
// NEXUS's infra-movement post-pass (lib/cluster-infra-movement.ts) emits a
// staff-only `pivot_detected` kind='infra_movement' event to Observer when a
// bridge-kind cluster (cert-serial / cert-SAN / per-IP) gains new
// infrastructure. This module decides whether that movement is also worth
// telling a CUSTOMER about, and if so raises one org-private
// `operation_movement` alert per (org, brand) whose active threats sit in the
// moving cluster.
//
// ── Strict gate (prod evidence, 2026-12-03) ──────────────────────────────
// In five weeks NEXUS emitted 6 infra_movement pivots; every one that touched
// an org brand was a 29–150-brand per-IP cluster on a multi-tenant ASN
// (AS53831, AS16509), and most were cert-serial-only changes. None of that is
// an operator moving a customer's attack infrastructure. So the gate is
// deliberately strict and is EXPECTED to raise ~0 alerts at first — the
// skip counts (surfaced in both NEXUS paths' run output) are how operators
// see it working. A movement is alerted only when ALL hold:
//   - the cluster is still live (not retired) on re-read;
//   - it gained at least one new IP or ASN (cert-serial-only = skip);
//   - brand fan-out ≤ CUSTOMER_MOVEMENT_MAX_BRAND_FANOUT (a 25+-brand
//     cluster is shared hosting, not one operator targeting this customer);
//   - no current or new ASN is multi-tenant (MULTI_TENANT_ASNS only — a VPS
//     / hyperscaler IP is one tenant, so the single-tenant IaaS list does
//     NOT skip);
//   - the org holds the `threat_actor` module;
//   - the brand has ≥ CUSTOMER_MOVEMENT_MIN_BRAND_THREATS active threats in
//     the cluster;
//   - at least one of THAT BRAND's active threats sits on a new IP or a new
//     ASN (`not_on_new_infra` otherwise). The movement is cluster-wide, but
//     the new infrastructure may serve only OTHER brands' threats — telling
//     this customer about it would disclose infrastructure behind someone
//     else's threats, and would not be true of their own.
//
// ── What the customer sees ───────────────────────────────────────────────
// Everything is BRAND-SCOPED: computed from the brand's own active threats
// in the cluster, never from the cluster-wide movement. `details` carries
// ONLY: new_ip_count (distinct new IPs among the brand's threats),
// new_asn_count / new_asns (new ASNs among the brand's threats, asnKey-
// normalised + deduped), prev_asns (ASNs of the brand's other active
// threats in the cluster, capped), your_active_threats,
// movement_detected_at. Never the cluster id or name (staff naming; the id
// is already source_id, a column tenant reads don't render as evidence), IP
// lists, cert serials, or any other brand / org. The tenant panel's hide
// list for cluster_id is defensive display-only cleanup, not the control —
// this allowlist is. The alert is org-private (org_id stamped, like
// executive_impersonation), because entitlement and the counts are per org.
//
// ── Idempotent ───────────────────────────────────────────────────────────
// createAlert's source dedupe (source_type 'infrastructure_cluster',
// source_id = cluster id, same org + brand, created in the last
// CUSTOMER_MOVEMENT_COOLDOWN_HOURS) is folded into the atomic INSERT … SELECT
// … WHERE NOT EXISTS, so a NEXUS re-emit or a Workflow step retry never
// duplicates an alert within the window.
//
// Every step is non-fatal: a failure is counted in `errors` and the rest
// continues; nothing here can fail NEXUS. No AI.

import type { Env } from '../types';
import { createAlert } from './alerts';
import { notRetiredClusterSql } from './cluster-status';
import { withOverloadRetry } from './d1-retry';
import { storeBinding } from './db-registry';
import { isModuleEnabled } from './entitlements';
import { asnKey, isMultiTenantAsn } from './shared-infra-asns';
import type { EmittedMovement } from './cluster-infra-movement';
import { resolveAlertUserForOrg } from './alert-recipient';

// ─── Tunables ─────────────────────────────────────────────────────────────

/** A cluster spanning more brands than this is shared infrastructure, not
 *  one operator targeting this customer. */
export const CUSTOMER_MOVEMENT_MAX_BRAND_FANOUT = 25;
/** Minimum ACTIVE threats against the brand inside the moving cluster. */
export const CUSTOMER_MOVEMENT_MIN_BRAND_THREATS = 3;
/** Cap on prev_asns shown to the customer. */
export const CUSTOMER_MOVEMENT_PREV_ASN_CAP = 10;
/** Per (org, brand, cluster) re-alert window — matches the registry's
 *  `operation_movement` dedupWindow ('-168 hours'). */
export const CUSTOMER_MOVEMENT_COOLDOWN_HOURS = 168;
/** Wall-clock budget for one call (both NEXUS paths). Retries never start
 *  past it, and no new movement is started after it. */
export const CUSTOMER_MOVEMENT_BUDGET_MS = 4 * 60_000;
/** Bound on waiting for `alert.created` org-event deliveries at the end. */
export const CUSTOMER_MOVEMENT_EVENT_DRAIN_MS = 20_000;

export const OPERATION_MOVEMENT_SOURCE_TYPE = 'infrastructure_cluster';

// ─── Pure decision ────────────────────────────────────────────────────────

export type OperationMovementSkipReason =
  | 'serial_only'
  | 'fanout'
  | 'multi_tenant_asn'
  | 'retired'
  | 'below_min_threats'
  | 'not_on_new_infra'
  | 'not_entitled';

export type OperationMovementDecision =
  | { alert: true }
  | { skip: OperationMovementSkipReason };

export interface OperationMovementClusterInput {
  newIpCount: number;
  newAsnCount: number;
  /** Brand fan-out of the cluster (the larger of detection-time and re-read). */
  brandFanout: number;
  /** Current + new ASNs, any raw form (normalised through asnKey). */
  asns: readonly string[];
  /** True when the re-read found the cluster retired (or gone). */
  retired: boolean;
}

export interface OperationMovementInput extends OperationMovementClusterInput {
  /** Org holds the `threat_actor` module. */
  entitled: boolean;
  /** Active threats against this brand inside the cluster. */
  brandActiveThreats: number;
  /** Of those, how many sit on a new IP or a new ASN of this movement. */
  brandThreatsOnNewInfra: number;
}

/** Cluster-level half of the gate (no per-org inputs). Checked first so a
 *  rejected movement costs no per-org reads. */
export function decideOperationMovementCluster(
  input: OperationMovementClusterInput,
): OperationMovementDecision {
  if (input.retired) return { skip: 'retired' };
  if (input.newIpCount <= 0 && input.newAsnCount <= 0) return { skip: 'serial_only' };
  if (input.brandFanout > CUSTOMER_MOVEMENT_MAX_BRAND_FANOUT) return { skip: 'fanout' };
  if (input.asns.some((a) => isMultiTenantAsn(a))) return { skip: 'multi_tenant_asn' };
  return { alert: true };
}

/** Full gate for one (org, brand) recipient. Pure — no I/O, no clock. */
export function decideOperationMovementAlert(input: OperationMovementInput): OperationMovementDecision {
  const cluster = decideOperationMovementCluster(input);
  if ('skip' in cluster) return cluster;
  if (!input.entitled) return { skip: 'not_entitled' };
  if (input.brandActiveThreats < CUSTOMER_MOVEMENT_MIN_BRAND_THREATS) {
    return { skip: 'below_min_threats' };
  }
  if (input.brandThreatsOnNewInfra <= 0) return { skip: 'not_on_new_infra' };
  return { alert: true };
}

// ─── Brand scoping (pure) ─────────────────────────────────────────────────

/** One grouped row: active threats of one (org, brand) on one (ip, asn). */
export interface BrandInfraRow {
  ip: string | null;
  asn: string | null;
  n: number;
}

/** Brand-scoped view of a movement — the ONLY values an alert may carry. */
export interface BrandMovementScope {
  /** Active threats against the brand in the cluster. */
  activeThreats: number;
  /** Of those, threats on a new IP or a new ASN. */
  onNewInfra: number;
  /** Distinct new IPs among the brand's threats. */
  newIpCount: number;
  /** New ASNs among the brand's threats (`AS<digits>`, deduped, sorted). */
  newAsns: string[];
  /** ASNs of the brand's other active threats in the cluster — the ones not
   *  on a new ASN (`AS<digits>`, deduped, sorted, capped). */
  prevAsns: string[];
}

/**
 * Pure: scope a cluster-wide movement to ONE brand's active threats.
 * `rows` are that brand's (ip, asn, count) groups; `newIps` / `newAsnKeys`
 * are the movement's internal lists (IPs compared trimmed, ASNs through
 * asnKey). Absent lists (a pre-deploy cached step result) mean nothing is
 * new for the brand, so the gate skips it.
 */
export function scopeMovementToBrand(
  rows: readonly BrandInfraRow[],
  newIps: readonly string[] | undefined,
  newAsnKeys: readonly string[] | undefined,
): BrandMovementScope {
  const ipSet = new Set<string>();
  for (const ip of newIps ?? []) {
    const t = typeof ip === 'string' ? ip.trim() : '';
    if (t) ipSet.add(t);
  }
  const asnSet = new Set<string>();
  for (const a of newAsnKeys ?? []) {
    const k = asnKey(a);
    if (k) asnSet.add(k);
  }

  let activeThreats = 0;
  let onNewInfra = 0;
  const brandNewIps = new Set<string>();
  const brandNewAsns = new Set<string>();
  const brandPrevAsns = new Set<string>();
  for (const r of rows) {
    const n = Number(r.n) || 0;
    if (n <= 0) continue;
    activeThreats += n;
    const ip = typeof r.ip === 'string' ? r.ip.trim() : '';
    const k = asnKey(r.asn);
    const onNewIp = ip.length > 0 && ipSet.has(ip);
    const onNewAsn = k !== null && asnSet.has(k);
    if (onNewIp) brandNewIps.add(ip);
    if (onNewAsn) brandNewAsns.add(k);
    else if (k !== null) brandPrevAsns.add(k);
    if (onNewIp || onNewAsn) onNewInfra += n;
  }

  return {
    activeThreats,
    onNewInfra,
    newIpCount: brandNewIps.size,
    newAsns: [...brandNewAsns].sort(),
    prevAsns: [...brandPrevAsns].sort().slice(0, CUSTOMER_MOVEMENT_PREV_ASN_CAP),
  };
}

// ─── Customer-safe content ────────────────────────────────────────────────

/** Normalise raw fingerprint ASNs to `AS<digits>`, dedupe, sort; unparseable
 *  values are dropped (never shown raw — they can carry an org name). */
export function customerAsnList(raw: readonly string[]): string[] {
  const out = new Set<string>();
  for (const v of raw) {
    const k = asnKey(v);
    if (k) out.add(k);
  }
  return [...out].sort();
}

export interface OperationMovementAlertContent {
  title: string;
  summary: string;
  details: {
    new_ip_count: number;
    new_asn_count: number;
    new_asns: string;
    prev_asns: string;
    your_active_threats: number;
    movement_detected_at: string;
  };
}

function plural(n: number, one: string, many: string): string {
  return `${n} ${n === 1 ? one : many}`;
}

/** Pure builder for the alert text + details. Every value is brand-scoped
 *  (`scope`); only the timestamp comes from the movement. `details` carries
 *  exactly the six customer-safe keys — nothing else (the tenant panel
 *  renders every scalar). */
export function buildOperationMovementAlertContent(
  movement: Pick<EmittedMovement, 'movement_at'>,
  brandName: string | null,
  scope: BrandMovementScope,
): OperationMovementAlertContent {
  const brand = brandName && brandName.trim().length > 0 ? brandName.trim() : 'your brand';
  const newAsns = customerAsnList(scope.newAsns);
  const prevAsns = customerAsnList(scope.prevAsns).slice(0, CUSTOMER_MOVEMENT_PREV_ASN_CAP);

  const parts: string[] = [];
  if (newAsns.length > 0) {
    parts.push(`${newAsns.length === 1 ? 'a new hosting network' : 'new hosting networks'} (${newAsns.join(', ')})`);
  }
  if (scope.newIpCount > 0) {
    parts.push(plural(scope.newIpCount, 'new IP address', 'new IP addresses'));
  }
  const where = parts.length > 0 ? parts.join(' and ') : 'new hosting infrastructure';
  const verb = scope.onNewInfra === 1 ? 'is' : 'are';

  return {
    title: `Infrastructure behind threats to ${brand} has moved`,
    summary:
      `${scope.onNewInfra} of your ${scope.activeThreats} active threats against ${brand} ${verb} now on ` +
      `${where}. The operation behind them appears to be moving or expanding its hosting.`,
    details: {
      new_ip_count: scope.newIpCount,
      new_asn_count: newAsns.length,
      new_asns: newAsns.join(', '),
      prev_asns: prevAsns.join(', '),
      your_active_threats: scope.activeThreats,
      movement_detected_at: movement.movement_at,
    },
  };
}

// ─── I/O orchestration ────────────────────────────────────────────────────

export type OperationMovementSummaryReason =
  | OperationMovementSkipReason
  /** No org brand has an active threat in the cluster (the common case). */
  | 'no_customer_brands'
  /** The org has no active member to route the alert to. */
  | 'no_recipient'
  /** createAlert inserted nothing: an alert for this (org, brand, cluster)
   *  exists inside the cooldown, or the brand is tier='tracked'. */
  | 'deduped'
  /** The call's wall-clock budget ran out before this movement. */
  | 'budget';

export interface OperationMovementAlertsSummary {
  movements: number;
  created: number;
  skipped: Partial<Record<OperationMovementSummaryReason, number>>;
  errors: number;
}

interface ClusterRereadRow {
  id: string;
  brand_fanout: number | null;
}

interface RecipientInfraRow {
  org_id: number;
  brand_id: string;
  brand_name: string | null;
  ip: string | null;
  asn: string | null;
  n: number;
}

interface RecipientGroup {
  orgId: number;
  brandId: string;
  brandName: string | null;
  rows: BrandInfraRow[];
}

function bump(summary: OperationMovementAlertsSummary, reason: OperationMovementSummaryReason, by = 1): void {
  summary.skipped[reason] = (summary.skipped[reason] ?? 0) + by;
}

/**
 * Raise `operation_movement` alerts for the movements NEXUS just emitted.
 * Never throws. Reads and writes go to the PRIMARY core DB (the `core`
 * store binding, not a read session): the
 * cluster was stamped by this same run moments ago, so a replica could still
 * show it stale; writes are sequential, one createAlert at a time. Reads and
 * each createAlert ride out D1's overload window (withOverloadRetry, bounded
 * by CUSTOMER_MOVEMENT_BUDGET_MS). No telemetry table is touched.
 */
export async function createOperationMovementAlerts(
  env: Env,
  movements: readonly EmittedMovement[],
  nowMs: number = Date.now(),
): Promise<OperationMovementAlertsSummary> {
  const summary: OperationMovementAlertsSummary = {
    movements: movements.length,
    created: 0,
    skipped: {},
    errors: 0,
  };
  if (movements.length === 0) return summary;

  // Core store, primary binding (lib/db-registry.ts storeBinding).
  const coreDb = storeBinding(env, 'core');
  if (!coreDb) {
    summary.errors++;
    return summary;
  }

  const deadline = nowMs + CUSTOMER_MOVEMENT_BUDGET_MS;
  const deliveries: Promise<unknown>[] = [];
  const entitlementByOrg = new Map<number, boolean>();
  const recipientByOrg = new Map<number, string | null>();

  for (const movement of movements) {
    if (Date.now() >= deadline) {
      bump(summary, 'budget');
      continue;
    }
    try {
      // 1. Re-read the cluster: still live? current fan-out?
      const cluster = await withOverloadRetry(
        () => coreDb.prepare(
          `SELECT id,
                  CASE WHEN json_valid(brand_ids)
                       THEN json_array_length(brand_ids) ELSE 0 END AS brand_fanout
             FROM infrastructure_clusters
            WHERE id = ? AND ${notRetiredClusterSql()}`,
        ).bind(movement.cluster_id).first<ClusterRereadRow>(),
        deadline,
        'operation_movement:cluster',
      );

      const clusterInput: OperationMovementClusterInput = {
        newIpCount: movement.new_ips,
        newAsnCount: movement.new_asns,
        brandFanout: Math.max(movement.brand_fanout ?? 0, cluster?.brand_fanout ?? 0),
        asns: [...movement.current_asns, ...movement.new_asn_list],
        retired: cluster === null,
      };
      const clusterDecision = decideOperationMovementCluster(clusterInput);
      if ('skip' in clusterDecision) {
        bump(summary, clusterDecision.skip);
        continue;
      }

      // 2. One grouped read: active threats in this cluster per (org, brand,
      //    ip, asn). CROSS JOIN pins threats as the outer loop so the
      //    cluster_id equality seeks idx_threats_cluster_recent (cluster_id,
      //    created_at) instead of walking every threat of each org brand;
      //    `+t.status` keeps the planner off the status indexes. One bind
      //    (no IN list → no 100-bind cap). Rows are bounded by org brands ×
      //    distinct (ip, asn) — a non-over-cap bridge cluster holds ≤ the
      //    fingerprint cap of each. Membership in the movement's new IP /
      //    ASN sets is computed in JS (scopeMovementToBrand), so the brand-
      //    scoped counts never depend on the cluster-wide lists reaching
      //    the customer.
      const infraRows = (await withOverloadRetry(
        () => coreDb.prepare(
          `SELECT ob.org_id           AS org_id,
                  t.target_brand_id   AS brand_id,
                  MAX(b.name)         AS brand_name,
                  trim(t.ip_address)  AS ip,
                  t.asn               AS asn,
                  COUNT(*)            AS n
             FROM threats t
             CROSS JOIN org_brands ob
             LEFT JOIN brands b ON b.id = t.target_brand_id
            WHERE t.cluster_id = ?
              AND +t.status = 'active'
              AND ob.brand_id = t.target_brand_id
            GROUP BY ob.org_id, t.target_brand_id, trim(t.ip_address), t.asn
            ORDER BY ob.org_id, t.target_brand_id`,
        ).bind(movement.cluster_id).all<RecipientInfraRow>(),
        deadline,
        'operation_movement:recipients',
      )).results ?? [];

      const groups = new Map<string, RecipientGroup>();
      for (const row of infraRows) {
        const orgId = Number(row.org_id);
        const key = `${orgId}\u0000${row.brand_id}`;
        let g = groups.get(key);
        if (!g) {
          g = { orgId, brandId: row.brand_id, brandName: row.brand_name ?? null, rows: [] };
          groups.set(key, g);
        }
        if (!g.brandName && row.brand_name) g.brandName = row.brand_name;
        g.rows.push({ ip: row.ip, asn: row.asn, n: Number(row.n) || 0 });
      }

      if (groups.size === 0) {
        bump(summary, 'no_customer_brands');
        continue;
      }

      // 3. Per (org, brand): entitlement, threshold, brand scoping, routing,
      //    create.
      for (const r of groups.values()) {
        try {
          const orgId = r.orgId;
          let entitled = entitlementByOrg.get(orgId);
          if (entitled === undefined) {
            entitled = await withOverloadRetry(
              () => isModuleEnabled(env, orgId, 'threat_actor'),
              deadline,
              'operation_movement:entitlement',
            );
            entitlementByOrg.set(orgId, entitled);
          }

          const scope = scopeMovementToBrand(r.rows, movement.new_ip_list, movement.new_asn_keys);
          const decision = decideOperationMovementAlert({
            ...clusterInput,
            entitled,
            brandActiveThreats: scope.activeThreats,
            brandThreatsOnNewInfra: scope.onNewInfra,
          });
          if ('skip' in decision) {
            bump(summary, decision.skip);
            continue;
          }

          let userId = recipientByOrg.get(orgId);
          if (userId === undefined) {
            userId = await withOverloadRetry(
              () => resolveAlertUserForOrg(env, orgId),
              deadline,
              'operation_movement:recipient',
            );
            recipientByOrg.set(orgId, userId);
          }
          if (!userId) {
            bump(summary, 'no_recipient');
            continue;
          }

          const content = buildOperationMovementAlertContent(movement, r.brandName, scope);
          // Retry-safe: the insert is NOT EXISTS-guarded on (source, org,
          // brand, 168h), so a retry after a lost response inserts nothing.
          // Known trade-off: if the first attempt's INSERT committed but its
          // response was lost, the retry finds that row, returns null and we
          // count it as 'deduped' — the alert exists, but its alert.created
          // org-event (webhook) was never queued. Accepted: no duplicate
          // alert is worse than a missed webhook, and the alert is still
          // visible in the tenant app.
          const alertId = await withOverloadRetry(
            () => createAlert(coreDb, {
              brandId: r.brandId,
              userId: userId as string,
              orgId,
              alertType: 'operation_movement',
              severity: 'medium',
              title: content.title,
              summary: content.summary,
              details: content.details,
              sourceType: OPERATION_MOVEMENT_SOURCE_TYPE,
              sourceId: movement.cluster_id,
              dedupeBySource: {
                excludeStatuses: [],
                withinHours: CUSTOMER_MOVEMENT_COOLDOWN_HOURS,
                matchOrgAndBrand: true,
              },
            }, { env, waitUntil: (p) => { deliveries.push(p); } }),
            deadline,
            'operation_movement:create',
          );
          if (alertId) summary.created++;
          else bump(summary, 'deduped');
        } catch {
          // Deliberate under-emit: this (org, brand) is NOT retried later.
          // detectClusterInfraMovement already advanced the cluster's
          // last_movement_pivot_at (cooldown) and fingerprint, so the same
          // movement is never re-emitted — a lost alert here stays lost.
          summary.errors++;
        }
      }
    } catch {
      // Same deliberate under-emit as above, for the whole movement.
      summary.errors++;
    }
  }

  // Org-event deliveries (alert.created): neither Workflows nor this helper
  // get the Worker entrypoint's drain, so wait here — bounded.
  if (deliveries.length > 0) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      Promise.allSettled(deliveries),
      new Promise((resolve) => { timer = setTimeout(resolve, CUSTOMER_MOVEMENT_EVENT_DRAIN_MS); }),
    ]);
    if (timer !== undefined) clearTimeout(timer);
  }

  return summary;
}
