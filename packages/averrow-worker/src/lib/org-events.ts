/**
 * Unified org-event fan-out.
 *
 * One platform event (alert.created, takedown.status_changed, …) often needs
 * to reach more than one customer destination: their webhook endpoint AND any
 * SIEM/SOAR integrations they've connected. Producers call emitOrgEvent so
 * every data-out path is driven from a single place instead of each producer
 * knowing about webhooks vs integrations.
 *
 * Suspended orgs: a customer org whose `organizations.status` is not
 * 'active' (`ACTIVE_ORG_SQL`) receives nothing — webhook and integration
 * fan-out are skipped. Ops-side work (alerts, monitoring) continues; only
 * the customer-facing delivery stops. One indexed read by primary key.
 *
 * Best-effort: both paths swallow their own errors, and Promise.allSettled
 * ensures one failing destination never blocks the other or the producer.
 */

import type { Env } from "../types";
import { ACTIVE_ORG_SQL } from "./active-org-sql";
import { store } from "./db-registry";
import { logger } from "./logger";
import { deliverWebhook, type WebhookEventType } from "./webhooks";
import { deliverToIntegrations } from "./integration-delivery";

/**
 * TRUE when org `orgId` exists and is active. Fails closed: a missing org or
 * a failed read is "not active" — the delivery it gates is best-effort and
 * would read the same table itself.
 */
export async function isOrgActive(env: Env, orgId: number): Promise<boolean> {
  try {
    const row = await store(env, "core").prepare(
      `SELECT 1 AS ok FROM organizations o WHERE o.id = ? AND ${ACTIVE_ORG_SQL}`,
    ).bind(orgId).first<{ ok: number }>();
    return row !== null;
  } catch (err) {
    logger.warn("org_status_read_failed", {
      org_id: orgId,
      error: err instanceof Error ? err.message : String(err),
    });
    return false;
  }
}

export async function emitOrgEvent(
  env: Env,
  orgId: number,
  eventType: WebhookEventType,
  data: Record<string, unknown>,
): Promise<void> {
  if (!(await isOrgActive(env, orgId))) {
    logger.info("org_event_skipped_inactive_org", { org_id: orgId, event_type: eventType });
    return;
  }
  await Promise.allSettled([
    deliverWebhook(env, orgId, eventType, data),
    deliverToIntegrations(env, orgId, eventType, data),
  ]);
}
