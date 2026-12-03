// email_routing_events retention — 90 days (migration 0346, feed
// cf_email_routing). Runs from Navigator's existing hour-0 maintenance block
// (hour-only gate, no new cron): bounded batched DELETEs riding
// idx_email_routing_events_event_at; one indexed read when nothing is due,
// and a backlog over one run's cap drains on the next hour-0 tick. Never
// throws.

import type { Env } from "../types";
import { store } from "./db-registry";

export const EMAIL_ROUTING_RETENTION_DAYS = 90;
export const EMAIL_ROUTING_PURGE_BATCH = 500;
export const EMAIL_ROUTING_PURGE_MAX_BATCHES = 10;

export interface EmailRoutingPurgeResult {
  deleted: number;
  batches: number;
  /** Stopped by the batch/time cap — more rows may be due. */
  more_remaining: boolean;
  error: string | null;
}

export const EMAIL_ROUTING_PURGE_SQL = `DELETE FROM email_routing_events WHERE id IN (
  SELECT id FROM email_routing_events WHERE event_at < datetime('now', ?) ORDER BY event_at LIMIT ?
)`;

export async function purgeExpiredEmailRoutingEvents(
  env: Env,
  opts: { softCapMs?: number; batchSize?: number; maxBatches?: number } = {},
): Promise<EmailRoutingPurgeResult> {
  const start = Date.now();
  const batchSize = opts.batchSize ?? EMAIL_ROUTING_PURGE_BATCH;
  const maxBatches = opts.maxBatches ?? EMAIL_ROUTING_PURGE_MAX_BATCHES;
  const result: EmailRoutingPurgeResult = { deleted: 0, batches: 0, more_remaining: false, error: null };
  const age = `-${EMAIL_ROUTING_RETENTION_DAYS} days`;
  const overCap = () => opts.softCapMs !== undefined && Date.now() - start > opts.softCapMs;
  try {
    const db = store(env, "core");
    let drained = false;
    while (!drained && result.batches < maxBatches && !overCap()) {
      const r = await db.prepare(EMAIL_ROUTING_PURGE_SQL).bind(age, batchSize).run();
      const changes = Number(r.meta?.changes ?? 0);
      result.batches++;
      result.deleted += changes;
      if (changes < batchSize) drained = true;
    }
    result.more_remaining = !drained;
  } catch (err) {
    result.error = err instanceof Error ? err.message : String(err);
  }
  return result;
}
