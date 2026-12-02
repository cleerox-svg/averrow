// Pure helpers for the App Store official-app candidate review screen.
// The worker (handlers/appStoreOfficialCandidates.ts) is the authority on every
// decision; this file only labels reason codes, summarises evidence and
// validates anything that becomes a link.

export type CandidateStatus = 'pending' | 'approved' | 'rejected' | 'auto_filled';

export const CANDIDATE_STATUSES: readonly CandidateStatus[] = ['pending', 'approved', 'rejected', 'auto_filled'];

/** Human label per `reason` code written by lib/app-store-official-autofill.ts. */
export const REASON_LABELS: Readonly<Record<string, string>> = {
  seller_not_canonical: 'Seller site is not on the brand domain',
  no_domain_association: 'App not tied to the brand domain (no app-site association)',
  not_strict_anchored: 'Developer name or publisher link not a strict match',
  developer_not_established: 'Developer is new or has few ratings',
  untrusted_brand: 'Brand is not a trusted official-domain source',
  impersonation_alert: 'An impersonation alert exists for this app',
  takedown_history: 'A takedown was filed against this app',
  developer_rejected: 'Another app from this developer was rejected',
  impersonation_history: 'This app was previously classed as impersonation',
  // Written when staff remove an entry from official_apps.
  removed_from_official_apps: 'Removed from official apps by staff',
  established_strict_developer: 'Auto-filled: established developer, strict match',
};

export function reasonLabel(code: string): string {
  const known = Object.hasOwn(REASON_LABELS, code) ? REASON_LABELS[code] : undefined;
  if (known) return known;
  const t = code.replace(/_/g, ' ').trim();
  return t ? t.charAt(0).toUpperCase() + t.slice(1) : 'Unknown reason';
}

/**
 * Roles that can ever reach the mutation routes (requireStaffMutation: every
 * staff role except the read-only auditor). The server still applies the brand
 * write guard (admin / super_admin, or a monitored brand) and answers 403, so
 * this only hides controls that can never work. It is not an access check.
 */
const MUTATING_ROLES = new Set(['super_admin', 'admin', 'analyst', 'sales', 'support', 'billing']);

export function canDecideOfficialCandidates(role: string | null | undefined): boolean {
  return !!role && MUTATING_ROLES.has(role);
}

/** An http(s) URL with a host and no embedded credentials, else null. */
export function safeHttpUrl(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const v = raw.trim();
  if (!v || v.length > 2048) return null;
  try {
    const u = new URL(v);
    if ((u.protocol !== 'https:' && u.protocol !== 'http:') || !u.hostname) return null;
    if (u.username || u.password) return null;
    return u.toString();
  } catch {
    return null;
  }
}

const STORE_HOSTS = new Set(['apps.apple.com', 'itunes.apple.com', 'play.google.com']);

/** An https URL on a known app-store host (apple / google play), else null. */
export function safeStoreUrl(raw: unknown): string | null {
  const u = safeHttpUrl(raw);
  if (!u) return null;
  try {
    const url = new URL(u);
    return url.protocol === 'https:' && STORE_HOSTS.has(url.hostname.toLowerCase()) ? u : null;
  } catch {
    return null;
  }
}

/** Host of a validated http(s) URL (for display as text), else null. */
export function hostOf(raw: unknown): string | null {
  const u = safeHttpUrl(raw);
  if (!u) return null;
  try {
    return new URL(u).hostname.toLowerCase();
  } catch {
    return null;
  }
}

function asRecord(v: unknown): Record<string, unknown> | null {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
}

/**
 * Link to the store listing: the row's `app_url` when it is a https URL on apps.apple.com / itunes.apple.com / play.google.com,
 * else `evidence.app_url` (same rule), else built from the numeric store-issued app id (iOS). Anything else: null.
 */
export function listingUrl(platform: string, appId: string, evidence: unknown, appUrl?: unknown): string | null {
  const fromRow = safeStoreUrl(appUrl);
  if (fromRow) return fromRow;
  const fromEvidence = safeStoreUrl(asRecord(evidence)?.app_url);
  if (fromEvidence) return fromEvidence;
  if (platform.toLowerCase() === 'ios' && /^\d{1,15}$/.test(appId)) {
    return `https://apps.apple.com/app/id${appId}`;
  }
  return null;
}

export type EvidenceTone = 'good' | 'bad' | 'neutral';
export interface EvidenceFact { key: string; label: string; tone: EvidenceTone }

/** Short, factual evidence chips. Tolerates a missing / malformed evidence object. */
export function summarizeEvidence(evidence: unknown): EvidenceFact[] {
  const e = asRecord(evidence);
  if (!e) return [];
  const out: EvidenceFact[] = [];
  const add = (key: string, label: string, tone: EvidenceTone) => out.push({ key, label, tone });

  if (e.developer_strict === true) add('strict', 'Developer name matches', 'good');
  else if (e.developer_strict === false) add('strict', 'Developer name not a strict match', 'bad');
  if (e.publisher_anchored === true) add('anchored', 'Publisher linked to brand', 'good');
  else if (e.publisher_anchored === false) add('anchored', 'Publisher not linked to brand', 'bad');
  if (e.established === true) add('established', 'Established developer', 'good');
  else if (e.established === false) add('established', 'Developer not established', 'bad');
  if (e.seller_on_canonical === true) add('seller', 'Seller on brand domain', 'good');
  else if (e.seller_on_canonical === false) add('seller', 'Seller off brand domain', 'bad');
  if (e.domain_association === true) add('aasa', 'App-site association matches', 'good');
  else if (e.domain_association === false) add('aasa', 'No app-site association', 'bad');
  else if (typeof e.domain_check === 'string') add('aasa', 'Domain check not completed', 'neutral');
  if (e.brand_trusted === false) add('brand', 'Brand domain not trusted', 'bad');
  if (e.impersonation_history === true) add('hist', 'Past impersonation finding', 'bad');
  if (e.impersonation_alert === true) add('alert', 'Impersonation alert', 'bad');
  if (e.takedown_history === true) add('takedown', 'Takedown history', 'bad');
  if (e.developer_rejected === true) add('devrej', 'Developer previously rejected', 'bad');
  if (typeof e.rating_count === 'number' && Number.isFinite(e.rating_count)) {
    add('ratings', `${e.rating_count.toLocaleString()} ratings`, 'neutral');
  }
  return out;
}

/** The seller URL recorded in the evidence, validated; null when absent or unsafe. */
export function sellerHost(evidence: unknown): string | null {
  return hostOf(asRecord(evidence)?.seller_url);
}
