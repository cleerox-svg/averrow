import { describe, it, expect } from 'vitest';
import {
  REASON_LABELS, reasonLabel, safeHttpUrl, hostOf, listingUrl, summarizeEvidence, canDecideOfficialCandidates,
} from './official-candidates';

const REASON_CODES = [
  'seller_not_canonical', 'no_domain_association', 'not_strict_anchored', 'developer_not_established',
  'untrusted_brand', 'impersonation_alert', 'takedown_history', 'developer_rejected', 'impersonation_history',
];

describe('reasonLabel', () => {
  it.each(REASON_CODES)('has a human label for %s', (code) => {
    expect(REASON_LABELS[code]).toBeTruthy();
    expect(reasonLabel(code)).not.toContain('_');
  });
  it('humanizes an unknown code and ignores prototype keys', () => {
    expect(reasonLabel('some_new_code')).toBe('Some new code');
    expect(reasonLabel('constructor')).toBe('Constructor');
    expect(reasonLabel('')).toBe('Unknown reason');
  });
});

describe('safeHttpUrl', () => {
  it('accepts http and https', () => {
    expect(safeHttpUrl('https://apps.apple.com/app/id1')).toBe('https://apps.apple.com/app/id1');
    expect(safeHttpUrl('http://example.com/x')).toBe('http://example.com/x');
  });
  it.each(['javascript:alert(1)', 'data:text/html,hi', 'ftp://x.com', 'not a url', '', '//evil.com', 'https://u:p@x.com/', 'https://', null, 42, {}])(
    'rejects %j', (v) => { expect(safeHttpUrl(v)).toBeNull(); },
  );
  it('rejects an over-long url', () => {
    expect(safeHttpUrl(`https://x.com/${'a'.repeat(3000)}`)).toBeNull();
  });
});

describe('hostOf', () => {
  it('returns the lowercase host of a valid url only', () => {
    expect(hostOf('https://Developer.Acme.com/path')).toBe('developer.acme.com');
    expect(hostOf('javascript:alert(1)')).toBeNull();
    expect(hostOf(undefined)).toBeNull();
  });
});

describe('listingUrl', () => {
  it('builds an App Store link from a numeric iOS id', () => {
    expect(listingUrl('ios', '123456789', null)).toBe('https://apps.apple.com/app/id123456789');
  });
  it('never builds from a non-numeric id or another platform', () => {
    expect(listingUrl('ios', '1/../x', null)).toBeNull();
    expect(listingUrl('ios', '"><script>', null)).toBeNull();
    expect(listingUrl('google_play', '123', null)).toBeNull();
  });
  it('only accepts apple / google play hosts for app_url', () => {
    expect(listingUrl('ios', 'x', null, 'https://itunes.apple.com/us/app/id1')).toBe('https://itunes.apple.com/us/app/id1');
    expect(listingUrl('ios', 'x', null, 'https://apps.apple.com.evil.com/id1')).toBeNull();
    expect(listingUrl('ios', 'x', null, 'http://apps.apple.com/id1')).toBeNull();
    expect(listingUrl('ios', '5', null, 'https://evil.com/')).toBe('https://apps.apple.com/app/id5');
    expect(listingUrl('ios', 'x', { app_url: 'https://evil.com/' })).toBeNull();
  });
  it('prefers a valid evidence app_url and ignores an unsafe one', () => {
    expect(listingUrl('ios', '1', { app_url: 'https://apps.apple.com/us/app/x/id1' })).toBe('https://apps.apple.com/us/app/x/id1');
    expect(listingUrl('google_play', '1', { app_url: 'javascript:alert(1)' })).toBeNull();
  });
});

describe('summarizeEvidence', () => {
  it('summarises known fields with tones', () => {
    const facts = summarizeEvidence({
      developer_strict: true, publisher_anchored: false, established: true,
      seller_on_canonical: false, domain_association: false, impersonation_alert: true, rating_count: 1500,
    });
    const byKey = Object.fromEntries(facts.map((f) => [f.key, f]));
    expect(byKey.strict?.tone).toBe('good');
    expect(byKey.anchored?.tone).toBe('bad');
    expect(byKey.seller?.label).toBe('Seller off brand domain');
    expect(byKey.aasa?.label).toBe('No app-site association');
    expect(byKey.alert?.tone).toBe('bad');
    expect(byKey.ratings?.label).toBe('1,500 ratings');
  });
  it('flags an unfinished domain check and tolerates bad evidence', () => {
    expect(summarizeEvidence({ domain_association: null, domain_check: 'deferred' })[0]?.tone).toBe('neutral');
    expect(summarizeEvidence(null)).toEqual([]);
    expect(summarizeEvidence('x')).toEqual([]);
    expect(summarizeEvidence([1])).toEqual([]);
  });
});

describe('canDecideOfficialCandidates', () => {
  it('hides controls from the read-only seat and non-staff', () => {
    expect(canDecideOfficialCandidates('auditor')).toBe(false);
    expect(canDecideOfficialCandidates('client')).toBe(false);
    expect(canDecideOfficialCandidates(undefined)).toBe(false);
    expect(canDecideOfficialCandidates('admin')).toBe(true);
    expect(canDecideOfficialCandidates('analyst')).toBe(true);
  });
});
