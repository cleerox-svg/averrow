/**
 * Stale-but-drawn data: a failed background refetch keeps the previous `data` and
 * sets `error` (TanStack Query), so the view stays on screen. These helpers say how
 * old that data is, so the UI can admit it instead of passing it off as current.
 */

import type { DataNeeds, NeedKey } from './mode-data';

/** The slice of a query result staleness is derived from. */
export interface StaleCheck {
  data?: unknown;
  error: Error | null;
  /** ms epoch of the last successful fetch; 0 / absent = none (placeholder data from another key). */
  dataUpdatedAt?: number;
}

/** Every need whose query can go stale (the banner's set, plus the Radar bot snapshot). */
const STALE_KEYS: readonly NeedKey[] = [
  'nodes', 'arcs', 'heatmap', 'stats', 'bot', 'operations', 'movements', 'providers', 'overindex', 'campaigns', 'actors',
  'timeline', 'velocity', 'takedownsCountry', 'takedownsProvider',
];

/** A refresh failed but the previous data is still shown. */
export const isStale = (q: StaleCheck): boolean => q.data !== undefined && !!q.error;

/** Oldest last-success time (ms) among the stale queries, or null when none is stale (or none has a timestamp). */
export function oldestStaleAt(queries: readonly StaleCheck[]): number | null {
  let oldest: number | null = null;
  for (const q of queries) {
    if (!isStale(q) || !q.dataUpdatedAt || q.dataUpdatedAt <= 0) continue;
    if (oldest === null || q.dataUpdatedAt < oldest) oldest = q.dataUpdatedAt;
  }
  return oldest;
}

/** `oldestStaleAt` over the queries the current view depends on. */
export function staleSinceForNeeds(needs: DataNeeds, queries: Partial<Record<NeedKey, StaleCheck | null | undefined>>): number | null {
  return oldestStaleAt(STALE_KEYS.flatMap(k => (needs[k] && queries[k] ? [queries[k] as StaleCheck] : [])));
}

/** Local wall-clock "13:05" (24h, matches `formatDateTime`'s time part). */
export function formatClock(ms: number): string {
  return new Date(ms).toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
}
