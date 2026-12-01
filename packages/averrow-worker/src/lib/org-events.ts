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
 * 'active' receives nothing — webhook and integration fan-out are skipped.
 * Ops-side work (alerts, monitoring) continues; only the customer-facing
 * delivery stops. Status via `isOrgActiveForDelivery` (lib/org-status.ts:
 * KV-cached ≤60 s, fails closed).
 *
 * Best-effort: both paths swallow their own errors, and Promise.allSettled
 * ensures one failing destination never blocks the other or the producer.
 */

import type { Env } from "../types";
import { isOrgActiveForDelivery } from "./org-status";
import { logger } from "./logger";
import { deliverWebhook, type WebhookEventType } from "./webhooks";
import { deliverToIntegrations } from "./integration-delivery";

export async function emitOrgEvent(
  env: Env,
  orgId: number,
  eventType: WebhookEventType,
  data: Record<string, unknown>,
): Promise<void> {
  if (!(await isOrgActiveForDelivery(env, orgId))) {
    logger.info("org_event_skipped_inactive_org", { org_id: orgId, event_type: eventType });
    return;
  }
  await Promise.allSettled([
    deliverWebhook(env, orgId, eventType, data),
    deliverToIntegrations(env, orgId, eventType, data),
  ]);
}
