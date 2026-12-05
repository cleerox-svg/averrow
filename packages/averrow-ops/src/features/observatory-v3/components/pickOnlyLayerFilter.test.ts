import { describe, it, expect } from 'vitest';
import { pickOnlyLayerFilter } from './ThreatMapV3';

describe('pickOnlyLayerFilter', () => {
  it('keeps the arc-picking corridor out of the visible frame', () => {
    expect(pickOnlyLayerFilter({ layer: { id: 'arc-pick' }, isPicking: false })).toBe(false);
  });
  it('still draws the arc-picking corridor in picking passes, so arcs stay tappable', () => {
    expect(pickOnlyLayerFilter({ layer: { id: 'arc-pick' }, isPicking: true })).toBe(true);
  });
  it('draws every other layer', () => {
    expect(pickOnlyLayerFilter({ layer: { id: 'beam-core' }, isPicking: false })).toBe(true);
  });
});
