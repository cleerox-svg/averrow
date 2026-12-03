// `routing_rejections` block of GET /api/spam-trap/stats: trap mail that
// Cloudflare Email Routing refused before the Worker ran (email_routing_events,
// migration 0346, feed cf_email_routing). Every read is an event_at range on
// idx_email_routing_events_event_at (≤ 30 days of a 90-day table) or a MAX
// on it; the whole block is KV-cached 5 minutes (the feed is hourly).

import type { Env } from "../types";
import { cachedValue } from "./cached-value";
import { store } from "./db-registry";

export const ROUTING_REJECTIONS_CACHE_KEY = "spam_trap.routing_rejections.v1";
export const ROUTING_REJECTIONS_TTL_S = 300;

export interface RoutingRejectionsBlock {
  by_status: Array<{ status: string; last_7d: number; last_30d: number }>;
  total_7d: number;
  total_30d: number;
  /** Top 10 sender domains, last 30 days (NULL sender domain excluded). */
  top_from_domains: Array<{ from_domain: string; count: number }>;
  /** Last 30 days by recipient_kind: planted_seed | static | guessed. */
  by_recipient_kind: Array<{ recipient_kind: string; count: number }>;
  /** Newest stored event ('YYYY-MM-DD HH:MM:SS' UTC), null when none. */
  last_event_at: string | null;
}

export async function computeRoutingRejections(env: Env): Promise<RoutingRejectionsBlock> {
  const db = store(env, "core");
  const byStatus = await db.prepare(
    `SELECT status,
            SUM(CASE WHEN event_at >= datetime('now', '-7 days') THEN 1 ELSE 0 END) AS last_7d,
            COUNT(*) AS last_30d
       FROM email_routing_events
      WHERE event_at >= datetime('now', '-30 days')
      GROUP BY status
      ORDER BY last_30d DESC`,
  ).all<{ status: string; last_7d: number; last_30d: number }>();
  const topDomains = await db.prepare(
    `SELECT from_domain, COUNT(*) AS count
       FROM email_routing_events
      WHERE event_at >= datetime('now', '-30 days') AND from_domain IS NOT NULL
      GROUP BY from_domain
      ORDER BY count DESC, from_domain ASC
      LIMIT 10`,
  ).all<{ from_domain: string; count: number }>();
  const byKind = await db.prepare(
    `SELECT recipient_kind, COUNT(*) AS count
       FROM email_routing_events
      WHERE event_at >= datetime('now', '-30 days')
      GROUP BY recipient_kind
      ORDER BY count DESC`,
  ).all<{ recipient_kind: string; count: number }>();
  const last = await db.prepare(
    "SELECT MAX(event_at) AS last_event_at FROM email_routing_events",
  ).first<{ last_event_at: string | null }>();

  const by_status = (byStatus.results ?? []).map((r) => ({
    status: String(r.status),
    last_7d: Number(r.last_7d ?? 0),
    last_30d: Number(r.last_30d ?? 0),
  }));
  return {
    by_status,
    total_7d: by_status.reduce((s, r) => s + r.last_7d, 0),
    total_30d: by_status.reduce((s, r) => s + r.last_30d, 0),
    top_from_domains: (topDomains.results ?? []).map((r) => ({ from_domain: String(r.from_domain), count: Number(r.count) })),
    by_recipient_kind: (byKind.results ?? []).map((r) => ({ recipient_kind: String(r.recipient_kind), count: Number(r.count) })),
    last_event_at: last?.last_event_at ?? null,
  };
}

/** Cached block; null + error message when the read fails (never fails the stats endpoint). */
export async function loadRoutingRejections(env: Env): Promise<{ block: RoutingRejectionsBlock | null; error: string | null }> {
  try {
    const block = await cachedValue(env, ROUTING_REJECTIONS_CACHE_KEY, ROUTING_REJECTIONS_TTL_S, () => computeRoutingRejections(env));
    return { block, error: null };
  } catch (err) {
    return { block: null, error: err instanceof Error ? err.message.slice(0, 200) : "routing_rejections read failed" };
  }
}
