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

/** Refresh-failed-over-drawn-data state: `at` = oldest last-success time (ms), null when any stale query has no timestamp. */
export interface StaleState { at: number | null }

/** The stale state of a set of queries, or null when none is stale. */
export function staleState(queries: readonly StaleCheck[]): StaleState | null {
  const stale = queries.filter(isStale);
  if (stale.length === 0) return null;
  let at: number | null = null;
  for (const q of stale) {
    if (!q.dataUpdatedAt || q.dataUpdatedAt <= 0) return { at: null }; // an undated query: never claim a time
    if (at === null || q.dataUpdatedAt < at) at = q.dataUpdatedAt;
  }
  return { at };
}

/** `staleState` over the queries the current view depends on. */
export function staleStateForNeeds(needs: DataNeeds, queries: Partial<Record<NeedKey, StaleCheck | null | undefined>>): StaleState | null {
  return staleState(STALE_KEYS.flatMap(k => (needs[k] && queries[k] ? [queries[k] as StaleCheck] : [])));
}

/**
 * UTC time with its zone ("13:05 UTC", the timeline's convention); prefixed with the day ("06 Dec 13:05 UTC") when it is
 * not today in UTC, so a stale reading from yesterday is never mistaken for one from this morning.
 */
export function formatStaleTime(ms: number, now: number = Date.now()): string {
  const d = new Date(ms);
  const time = d.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit', hour12: false, timeZone: 'UTC' });
  const day = (t: Date) => t.toISOString().slice(0, 10);
  if (day(d) === day(new Date(now))) return `${time} UTC`;
  const date = d.toLocaleDateString('en-GB', { day: '2-digit', month: 'short', timeZone: 'UTC' });
  return `${date} ${time} UTC`;
}

/** The hint's sentence. The data's age is stated; no retry is promised (bot data has no poll, lens polls are 10-30 min and pause in hidden tabs). */
export function staleHintText(s: StaleState, phone: boolean, now: number = Date.now()): string {
  if (s.at === null) return phone ? 'Refresh failed' : 'Showing earlier data · latest refresh failed';
  const t = formatStaleTime(s.at, now);
  return phone ? `Refresh failed · ${t}` : `Showing data from ${t} · latest refresh failed`;
}
