/**
 * Campaign alert fan-out — when a campaign passes the significance threshold
 * (lib/campaign-significance.ts), raise one ORG-PRIVATE
 * `campaign_impacts_brand` alert per (org, brand) for every org that claims a
 * brand in the campaign and is entitled to campaign alerts.
 *
 * NX4 (RESTRUCTURE_SPEC.md § NOTIFICATIONS RESTRUCTURE), reworked 2026-12-04:
 * campaign alerts are an Enterprise feature with a super_admin per-org
 * override (lib/campaign-alert-entitlement.ts, migration 0348). Before that
 * this wrote ONE brand-wide alert per brand (org_id NULL, routed to the first
 * owner/admin/analyst of ANY org claiming it), visible to every co-monitoring
 * org. Those legacy rows stay; tenant reads hide them from orgs that are not
 * entitled (`campaignAlertVisibleForOrgSql`).
 *
 * Gate per (org, brand) pair:
 *   - org STATUS is not a gate: a suspended org still gets the row (CLAUDE.md
 *     §7 — suspension keeps monitoring and alert creation; only outbound
 *     delivery stops). Its `alert.created` event is filtered by
 *     emitAlertCreatedEvent (ACTIVE_ORG_SQL) / emitOrgEvent, and digests /
 *     notifications by their own delivery gates. Same as
 *     lib/operation-movement-alerts.ts;
 *   - the org is entitled (`campaignAlertsEntitledSql`) — `not_entitled`;
 *   - the org has an active member to route to (resolveAlertUserForOrg) —
 *     `no_recipient`;
 *   - createAlert's tier gate (tracked brands) — `tier_gated`.
 *
 * Idempotent: createAlert's atomic dedupe-by-source (source 'campaign' /
 * campaign id, same org + brand, any status, no time window — one alert per
 * (org, brand, campaign) forever) with `alsoMatchBrandWide`, so a legacy
 * brand-wide alert for the same brand + campaign also counts as
 * already-alerted. A strategist re-evaluation or retry never duplicates.
 *
 * Reads and writes go to the PRIMARY core DB; every statement rides out D1's
 * overload window (withOverloadRetry) inside min(CAMPAIGN_FANOUT_BUDGET_MS,
 * the caller's deadline — the Strategist passes its head deadline). A
 * failure is counted in `errors`; nothing here throws past the initial read.
 */

import type { Env } from "../types";
import type { AlertSeverity } from "@averrow/shared";
import { createAlert } from "./alerts";
import { resolveAlertUserForOrg } from "./alert-recipient";
import { campaignAlertsEntitledSql } from "./campaign-alert-entitlement";
import { withOverloadRetry } from "./d1-retry";
import { storeBinding } from "./db-registry";
import type { CampaignSignificanceReason } from "./campaign-significance";

/** Wall-clock budget for one fan-out call; no new pair starts past it (or
 *  past the caller's `deadlineMs`, whichever is earlier). */
export const CAMPAIGN_FANOUT_BUDGET_MS = 60_000;

export const CAMPAIGN_ALERT_SOURCE_TYPE = "campaign";

export interface FanoutSummary {
  source_id: string;        // campaign_id
  brands_resolved: number;  // distinct ORG-CLAIMED brands in the campaign
  created: number;
  skipped_duplicate: number; // an alert for (org, brand, campaign) — or a legacy brand-wide one — exists
  tier_gated: number;        // createAlert's tracked-tier gate
  not_entitled: number;      // org not on Enterprise and no override
  no_recipient: number;      // org has no active member
  budget: number;            // pairs not started: the call's budget ran out
  errors: number;
}

export interface CampaignFanoutInput {
  campaign_id: string;
  campaign_name: string;
  threat_count: number;
  reasons: CampaignSignificanceReason[];
  /** Optional explicit severity override; defaults to 'high' from the
   *  alert-types.ts registry. */
  severityOverride?: AlertSeverity;
}

interface CampaignOrgBrandRow {
  org_id: number;
  brand_id: string;
  entitled: number;
}

/**
 * (org, brand) pairs for a campaign: the campaign's distinct target brands
 * (one walk of idx_threats_campaign, materialised by DISTINCT — the same read
 * the pre-2026-12 fan-out did) joined to org_brands and the org's entitlement. One bind, no IN list. Exported for tests.
 */
export const CAMPAIGN_ORG_BRANDS_SQL = `
  SELECT ob.org_id AS org_id,
         ob.brand_id AS brand_id,
         CASE WHEN ${campaignAlertsEntitledSql("o")} THEN 1 ELSE 0 END AS entitled
    FROM (SELECT DISTINCT target_brand_id AS brand_id
            FROM threats
           WHERE campaign_id = ?
             AND target_brand_id IS NOT NULL) cb
    JOIN org_brands ob ON ob.brand_id = cb.brand_id
    JOIN organizations o ON o.id = ob.org_id
   ORDER BY ob.org_id, ob.brand_id`;

export async function createBrandAlertsForCampaign(
  env: Env,
  input: CampaignFanoutInput,
  nowMs: number = Date.now(),
  deadlineMs?: number,
): Promise<FanoutSummary> {
  const summary: FanoutSummary = {
    source_id: input.campaign_id,
    brands_resolved: 0,
    created: 0,
    skipped_duplicate: 0,
    tier_gated: 0,
    not_entitled: 0,
    no_recipient: 0,
    budget: 0,
    errors: 0,
  };

  const coreDb = storeBinding(env, "core");
  if (!coreDb) {
    summary.errors++;
    return summary;
  }
  const deadline = Math.min(nowMs + CAMPAIGN_FANOUT_BUDGET_MS, deadlineMs ?? Number.POSITIVE_INFINITY);

  let pairs: CampaignOrgBrandRow[];
  try {
    pairs = (await withOverloadRetry(
      () => coreDb.prepare(CAMPAIGN_ORG_BRANDS_SQL).bind(input.campaign_id).all<CampaignOrgBrandRow>(),
      deadline,
      "campaign_fanout:pairs",
    )).results ?? [];
  } catch {
    summary.errors++;
    return summary;
  }

  summary.brands_resolved = new Set(pairs.map((p) => p.brand_id)).size;

  const severity = input.severityOverride ?? "high";
  const reasonLabel = input.reasons.join(", ");
  const recipientByOrg = new Map<number, string | null>();

  for (const pair of pairs) {
    if (Date.now() >= deadline) {
      summary.budget++;
      continue;
    }
    const orgId = Number(pair.org_id);
    if (Number(pair.entitled) !== 1) {
      summary.not_entitled++;
      continue;
    }
    try {
      let userId = recipientByOrg.get(orgId);
      if (userId === undefined) {
        userId = await withOverloadRetry(
          () => resolveAlertUserForOrg(env, orgId),
          deadline,
          "campaign_fanout:recipient",
        );
        recipientByOrg.set(orgId, userId);
      }
      if (!userId) {
        summary.no_recipient++;
        continue;
      }
      const recipient = userId;
      // Retry-safe: the insert is NOT EXISTS-guarded on (source, org-or-
      // brand-wide, brand), so a retry after a lost response inserts nothing
      // (counted as skipped_duplicate; its alert.created event may be lost —
      // same accepted trade-off as lib/operation-movement-alerts.ts).
      const id = await withOverloadRetry(
        () => createAlert(coreDb, {
          brandId: pair.brand_id,
          userId: recipient,
          orgId,
          alertType: "campaign_impacts_brand",
          severity,
          title: `Campaign targeting your brand: ${input.campaign_name}`,
          summary: `Campaign "${input.campaign_name}" has ${input.threat_count} active threats and now includes your brand. Significance: ${reasonLabel}.`,
          sourceType: CAMPAIGN_ALERT_SOURCE_TYPE,
          sourceId: input.campaign_id,
          details: {
            campaign_id: input.campaign_id,
            campaign_name: input.campaign_name,
            threat_count: input.threat_count,
            significance_reasons: input.reasons,
          },
          dedupeBySource: {
            excludeStatuses: [],
            matchOrgAndBrand: true,
            alsoMatchBrandWide: true,
          },
        }, { env }),
        deadline,
        "campaign_fanout:create",
      );
      if (id !== null) {
        summary.created++;
      } else {
        // createAlert returns null for the tier gate AND for a dedupe hit.
        // One PK read (only on a null) tells them apart.
        const tier = await coreDb.prepare("SELECT tier FROM brands WHERE id = ?")
          .bind(pair.brand_id).first<{ tier: string | null }>().catch(() => null);
        if (tier?.tier === "tracked") summary.tier_gated++;
        else summary.skipped_duplicate++;
      }
    } catch {
      summary.errors++;
    }
  }

  return summary;
}
