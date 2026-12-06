import { describe, it, expect } from 'vitest';
import { dataNeeds } from './mode-data';
import { isStale, oldestStaleAt, staleSinceForNeeds, formatClock } from './staleness';

const err = new Error('x');

describe('staleness', () => {
  it('is stale only with data AND an error', () => {
    expect(isStale({ data: [], error: err, dataUpdatedAt: 5 })).toBe(true);
    expect(isStale({ data: undefined, error: err })).toBe(false);
    expect(isStale({ data: [], error: null })).toBe(false);
  });

  it('takes the oldest last-success time among stale queries, ignoring healthy ones and untimed placeholders', () => {
    expect(oldestStaleAt([
      { data: 1, error: err, dataUpdatedAt: 300 },
      { data: 1, error: err, dataUpdatedAt: 200 },
      { data: 1, error: null, dataUpdatedAt: 100 },
      { data: 1, error: err, dataUpdatedAt: 0 },
      { data: undefined, error: err, dataUpdatedAt: 50 },
    ])).toBe(200);
    expect(oldestStaleAt([])).toBeNull();
  });

  it('only considers queries the current view needs (bot included in bot mode)', () => {
    const stale = { data: 1, error: err, dataUpdatedAt: 111 };
    const queries = { nodes: stale, bot: { data: 1, error: err, dataUpdatedAt: 99 } };
    const global = dataNeeds('global', { nodes: true } as never);
    expect(staleSinceForNeeds(global, queries)).toBe(111);
    expect(staleSinceForNeeds({ ...global, nodes: false, bot: true }, queries)).toBe(99);
    expect(staleSinceForNeeds({ ...global, nodes: false, bot: false }, queries)).toBeNull();
  });

  it('formats local 24h clock time', () => {
    expect(formatClock(new Date(2026, 11, 6, 13, 5).getTime())).toBe('13:05');
    expect(formatClock(new Date(2026, 11, 6, 0, 7).getTime())).toBe('00:07');
  });
});
