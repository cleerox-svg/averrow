import { describe, it, expect } from 'vitest';
import { dataNeeds } from './mode-data';
import { isStale, staleState, staleStateForNeeds, formatStaleTime, staleHintText } from './staleness';

const err = new Error('x');
const utc = (d: number, h: number, m: number) => Date.UTC(2026, 11, d, h, m);

describe('staleness', () => {
  it('is stale only with data AND an error', () => {
    expect(isStale({ data: [], error: err, dataUpdatedAt: 5 })).toBe(true);
    expect(isStale({ data: undefined, error: err })).toBe(false);
    expect(isStale({ data: [], error: null })).toBe(false);
  });

  it('takes the oldest last-success time among stale queries, ignoring healthy ones', () => {
    expect(staleState([
      { data: 1, error: err, dataUpdatedAt: 300 },
      { data: 1, error: err, dataUpdatedAt: 200 },
      { data: 1, error: null, dataUpdatedAt: 100 },
      { data: undefined, error: err, dataUpdatedAt: 50 },
    ])).toEqual({ at: 200 });
    expect(staleState([])).toBeNull();
  });

  it('never claims a time when a stale query is undated', () => {
    expect(staleState([{ data: 1, error: err, dataUpdatedAt: 300 }, { data: 1, error: err, dataUpdatedAt: 0 }])).toEqual({ at: null });
  });

  it('only considers queries the current view needs (bot included in bot mode)', () => {
    const queries = { nodes: { data: 1, error: err, dataUpdatedAt: 111 }, bot: { data: 1, error: err, dataUpdatedAt: 99 } };
    const global = dataNeeds('global', { nodes: true } as never);
    expect(staleStateForNeeds(global, queries)).toEqual({ at: 111 });
    expect(staleStateForNeeds({ ...global, nodes: false, bot: true }, queries)).toEqual({ at: 99 });
    expect(staleStateForNeeds({ ...global, nodes: false, bot: false }, queries)).toBeNull();
  });

  it('formats UTC with the zone, and prefixes the date when not today (UTC)', () => {
    const now = utc(6, 18, 0);
    expect(formatStaleTime(utc(6, 13, 5), now)).toBe('13:05 UTC');
    expect(formatStaleTime(utc(6, 0, 7), now)).toBe('00:07 UTC');
    expect(formatStaleTime(utc(5, 23, 59), now)).toBe('05 Dec 23:59 UTC');
  });

  it('words the hint without promising a retry', () => {
    const now = utc(6, 18, 0);
    expect(staleHintText({ at: utc(6, 13, 5) }, false, now)).toBe('Showing data from 13:05 UTC · latest refresh failed');
    expect(staleHintText({ at: utc(6, 13, 5) }, true, now)).toBe('Refresh failed · 13:05 UTC');
    expect(staleHintText({ at: null }, false, now)).not.toMatch(/retry/i);
    expect(staleHintText({ at: null }, true, now)).toBe('Refresh failed');
  });
});
