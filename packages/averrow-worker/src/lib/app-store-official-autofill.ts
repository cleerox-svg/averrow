/**
 * Official-app auto-fill for `brands.official_apps` (owner decision
 * 2026-12-02: auto-fill the strongest matches only, behind a guard; the rest
 * go to a staff review list, `app_store_official_candidates`, migration 0344).
 *
 * Candidates (monitored / customer tier brands only, MONITORED_BRAND_PREDICATE_SQL):
 *   - a listing v2 classified `legitimate` by an ownership rule
 *     (S1a verified publisher, S1b canonical seller domain, S1d trusted
 *     official seller domain, S1c corroborated strict developer —
 *     lib/app-store-classifier-v2.ts), or
 *   - a listing v1 classified `official`.
 * Listings already on the brand's official_apps are skipped.
 *
 * AUTO-FILL only when ALL hold (otherwise the candidate is held for review,
 * with the first failing check as its reason):
 *   1. the brand's canonical domain is trusted (TRUSTED_BRAND_CANONICAL_SQL,
 *      which also excludes the ai_attributed / public_assess / self_service
 *      sources) — `untrusted_brand`;
 *   2. none of the developer's listings for THIS brand carries a BLOCKING
 *      impersonation verdict (BLOCKING_IMPERSONATION_SQL): a v2
 *      `classification_v2 = 'impersonation'`, or a staff classification
 *      (`classified_by = 'manual'`) of `impersonation` — `impersonation_history`.
 *      Owner decision 2026-12-02: an old-classifier (v1) `impersonation`
 *      verdict set by the scanner does not block;
 *   3. none of the developer's listings for THIS brand has an
 *      app_store_impersonation alert a HUMAN touched (BLOCKING_ALERT_SQL:
 *      assigned_to / staff_assigned_to / staff_notes / acknowledged_at set,
 *      resolution_notes not written by automation — `auto:` prefix — or a
 *      status moved off 'new' without an `auto:` note) — `impersonation_alert`;
 *      nor a takedown_requests row a human initiated or that went out
 *      (BLOCKING_TAKEDOWN_SQL: submitted_at, requested_by, or status
 *      requested / submitted / pending_response / taken_down; by listing id or
 *      via such an alert) — `takedown_history`. Untouched alerts and Sparrow
 *      drafts nobody requested are v1 artifacts and do not block;
 *   4. staff have not rejected (or removed from official_apps) another app of
 *      the same developer for this brand — `developer_rejected`;
 *   5. the v2 evidence says the developer name is a STRICT match for the
 *      brand AND the publisher is ANCHORED — `not_strict_anchored`;
 *   6. the developer is ESTABLISHED: its oldest listing in app_store_listings
 *      (same store, any brand, by release_date) was released >= 2 years ago
 *      and has >= 1,000 ratings — `developer_not_established`;
 *   7. the listing's seller URL (http(s)) is on the brand's canonical domain
 *      or a subdomain, canonical not shared hosting — `seller_not_canonical`.
 *      The seller URL is publisher-declared and unverified by the store, so
 *      this is defence in depth only, NOT proof of ownership;
 *   8. DOMAIN-CONTROLLED PROOF: the bundle id appears as "<TEAMID>.<bundle>"
 *      in the canonical domain's Apple App Site Association file
 *      (lib/apple-app-site-association.ts; SSRF-guarded https fetch, KV-cached)
 *      — `no_domain_association`. The matched appID, and the URL that served
 *      the file (`aasa_source`: canonical, or its one allowed hop to www.),
 *      are stored in the candidate's evidence. A `pending`
 *      no_domain_association candidate is upgraded to `auto_filled` by a
 *      later run once the file names it (claim-then-merge, below). Fetched only for a candidate that passed 1–7,
 *      at most once per brand per run.
 *
 * Automation writes only `platform`, `app_id` and `bundle_id` to
 * official_apps — never developer_name (v1's scanner and triage rule B treat
 * a matching developer_name as legitimate) and never developer_id (an
 * allowlisted developer id whitelists every app of that account; only a
 * staff approve or a hand-edited PATCH may add one).
 *
 * A candidate staff already decided (approved / rejected — also written
 * when staff REMOVE an entry from official_apps, so it is never re-added) is
 * never touched again; a `pending` one may be upgraded to `auto_filled` on a
 * later run. Apply is claim-then-merge: each auto candidate is first moved
 * to `auto_filled` with a guarded upsert (new, or still `pending`), and only
 * rows that upsert actually changed are merged, so a concurrent staff
 * reject wins; a failed or throwing merge releases the claims to `pending`.
 * Merging never removes or rewrites an existing official_apps entry; new
 * entries are deduped by platform + app_id (and bundle_id,
 * case-insensitively, on the same platform). The write is a compare-and-set
 * on the JSON read, so a concurrent staff edit is never lost. Writes retry
 * D1 overload with the overload backoff (lib/d1-retry.ts).
 */

import type { StoreDb } from "./db-registry";
import { D1_OVERLOAD_RETRY_BASE_MS, withD1Retry } from "./d1-retry";
import { MONITORED_BRAND_PREDICATE_SQL } from "./monitored-brands";
import { isUnderSharedHosting, normalizeHost, TRUSTED_BRAND_CANONICAL_SQL } from "./safeDomains";
import { resolvedListingIdSql } from "./app-store-alert-match";
import { matchAasaAppId, type AasaResult } from "./apple-app-site-association";

// ─── Tunables ───────────────────────────────────────────────────

/** v2 rules that assert ownership (S1o is already on official_apps). */
export const OWNERSHIP_RULES_V2 = ["S1a", "S1b", "S1d", "S1c"] as const;
/** The developer's oldest listing must be at least this old … */
export const AUTOFILL_MIN_DEVELOPER_AGE_MONTHS = 24;
/** … and carry at least this many ratings. */
export const AUTOFILL_MIN_OLDEST_RATINGS = 1000;
/** Bind cap per IN-list statement (D1 allows 100). */
export const AUTOFILL_BIND_CHUNK = 90;
export const AUTOFILL_DEFAULT_LIMIT = 50;
export const AUTOFILL_MAX_LIMIT = 200;
export const AUTOFILL_MAX_CURSOR = 128;
/** Cap on the (brand_id, app_id) pairs an audit row lists. */
export const AUTOFILL_AUDIT_ADDED_CAP = 200;
/** Candidate reason written when staff remove an entry from official_apps. */
export const REMOVED_FROM_OFFICIAL_APPS_REASON = "removed_from_official_apps";
const SAMPLE_SIZE = 25;

// ─── Types ──────────────────────────────────────────────────────

/** An official_apps entry written by automation: store-issued ids only. */
export interface OfficialAppEntry {
  platform: string;
  app_id?: string;
  bundle_id?: string;
  developer_id?: string;
}

export type CandidateStatus = "pending" | "approved" | "rejected" | "auto_filled";

export type ReviewReason =
  | "untrusted_brand"
  | "impersonation_history"
  | "impersonation_alert"
  | "takedown_history"
  | "developer_rejected"
  | "not_strict_anchored"
  | "developer_not_established"
  | "seller_not_canonical"
  | "no_domain_association";

export type AutofillDecision =
  | { action: "skip"; reason: "already_official" | "already_decided" }
  | { action: "auto"; reason: "established_strict_developer" }
  | { action: "review"; reason: ReviewReason }
  /** Every other check passed; the caller must look up the AASA file and decide again. */
  | { action: "needs_domain_check"; reason: "needs_domain_check" };

/** Brands whose AASA file one run may look up (each lookup is up to 2 fetches). */
export const AUTOFILL_MAX_AASA_LOOKUPS = 50;

export interface CandidateListing {
  id: string;
  brand_id: string;
  store: string;
  app_id: string;
  bundle_id: string | null;
  app_name: string;
  developer_name: string | null;
  developer_id: string | null;
  seller_url: string | null;
  rating_count: number | null;
  release_date: string | null;
  classification: string | null;
  classification_v2: string | null;
  rule_v2: string | null;
  evidence_v2: string | null;
}

export interface OldestListing {
  app_id: string;
  release_date: string;
  rating_count: number | null;
}

export interface DecisionInput {
  listing: CandidateListing;
  brandTrusted: boolean;
  /** brands.canonical_domain (null when unset). */
  brandCanonical: string | null;
  officialApps: readonly unknown[];
  /**
   * The developer has a listing for this brand with a blocking impersonation
   * verdict (v2, or a staff/manual classification — BLOCKING_IMPERSONATION_SQL).
   */
  impersonationHistory: boolean;
  /**
   * The developer has a listing for this brand with an app_store_impersonation
   * alert a human touched (BLOCKING_ALERT_SQL), whatever its status.
   */
  impersonationAlert: boolean;
  /** The developer has a listing for this brand with a human-initiated or submitted takedown (BLOCKING_TAKEDOWN_SQL). */
  takedownHistory: boolean;
  /** Staff rejected / removed another app of this developer for this brand. */
  developerRejected: boolean;
  /**
   * The AASA appID naming this listing's bundle id on the canonical domain;
   * null = none / fetch failed. Undefined = not looked up yet (the run
   * fetches only for a listing that passes every other check).
   */
  domainAssociation?: string | null;
  /** Oldest listing of (store, developer_id), any brand; null when unknown. */
  oldest: OldestListing | null;
  /** Existing candidate status for (brand, platform, app_id), if any. */
  existingStatus: CandidateStatus | null;
  nowMs: number;
}

// ─── Pure helpers ───────────────────────────────────────────────

const str = (v: unknown): string | undefined =>
  typeof v === "string" && v.trim() !== "" ? v.trim() : undefined;

/** Parse brands.official_apps. `null` = the stored value is not a JSON array (never overwrite it). */
export function parseOfficialApps(raw: string | null | undefined): unknown[] | null {
  if (raw == null || raw.trim() === "") return [];
  try {
    const v: unknown = JSON.parse(raw);
    return Array.isArray(v) ? v : null;
  } catch {
    return null;
  }
}

/** True when `entry` is already represented on `apps` (platform + app_id, or bundle_id on the same platform). */
export function isOnOfficialApps(apps: readonly unknown[], entry: { platform: string; app_id?: string | null; bundle_id?: string | null }): boolean {
  const platform = entry.platform.toLowerCase();
  const appId = str(entry.app_id);
  const bundleId = str(entry.bundle_id)?.toLowerCase();
  return apps.some((a) => {
    if (!a || typeof a !== "object") return false;
    const o = a as Record<string, unknown>;
    if ((str(o.platform) ?? "").toLowerCase() !== platform) return false;
    if (appId && str(o.app_id) === appId) return true;
    // Bundle ids are case-insensitive on the stores (com.Acme.App = com.acme.app).
    if (bundleId && str(o.bundle_id)?.toLowerCase() === bundleId) return true;
    return false;
  });
}

/**
 * Append `additions` to `existing`, skipping any already represented.
 * Existing entries are kept verbatim (never removed or rewritten).
 */
export function mergeOfficialApps(
  existing: readonly unknown[],
  additions: readonly OfficialAppEntry[],
): { merged: unknown[]; added: OfficialAppEntry[] } {
  const merged: unknown[] = [...existing];
  const added: OfficialAppEntry[] = [];
  for (const a of additions) {
    if (isOnOfficialApps(merged, a)) continue;
    merged.push(a);
    added.push(a);
  }
  return { merged, added };
}

/**
 * The official_apps entry for a listing: platform + app_id + bundle_id —
 * never developer_name. Auto-fill never writes developer_id (see the module
 * header); a staff approve passes `includeDeveloperId`.
 */
export function entryForListing(
  l: Pick<CandidateListing, "store" | "app_id" | "bundle_id"> & { developer_id?: string | null },
  opts: { includeDeveloperId?: boolean } = {},
): OfficialAppEntry {
  const e: OfficialAppEntry = { platform: l.store.trim().toLowerCase(), app_id: l.app_id.trim() };
  const bundle = str(l.bundle_id);
  if (bundle) e.bundle_id = bundle;
  const di = str(l.developer_id);
  if (opts.includeDeveloperId && di) e.developer_id = di;
  return e;
}

/** The seller URL when it is an absolute http(s) URL with a host, else null. */
export function safeSellerUrl(raw: string | null | undefined): string | null {
  const v = str(raw);
  if (!v) return null;
  try {
    const u = new URL(v);
    if ((u.protocol !== "http:" && u.protocol !== "https:") || !u.hostname) return null;
    return v;
  } catch {
    return null;
  }
}

/**
 * True when the seller URL (http(s)) is on the brand's canonical domain or
 * a subdomain of it, and the canonical domain is not shared hosting.
 */
export function sellerOnCanonical(sellerUrl: string | null | undefined, canonical: string | null | undefined): boolean {
  const url = safeSellerUrl(sellerUrl);
  const canon = canonical ? normalizeHost(canonical).replace(/^www\./u, "") : "";
  if (!url || !canon || !canon.includes(".") || isUnderSharedHosting(canon)) return false;
  let host: string;
  try {
    host = normalizeHost(new URL(url).hostname);
  } catch {
    return false;
  }
  return host === canon || host.endsWith(`.${canon}`);
}

/** The cutoff date: `months` calendar months before `nowMs` (UTC). */
export function monthsAgoMs(nowMs: number, months: number): number {
  const d = new Date(nowMs);
  d.setUTCMonth(d.getUTCMonth() - months);
  return d.getTime();
}

/** Oldest listing released >= 24 months ago with >= 1,000 ratings. */
export function isEstablishedDeveloper(oldest: OldestListing | null, nowMs: number): boolean {
  if (!oldest) return false;
  const released = Date.parse(oldest.release_date);
  if (!Number.isFinite(released)) return false;
  if (released > monthsAgoMs(nowMs, AUTOFILL_MIN_DEVELOPER_AGE_MONTHS)) return false;
  return (oldest.rating_count ?? 0) >= AUTOFILL_MIN_OLDEST_RATINGS;
}

/** The v2 evidence's strict + anchored ownership flags (false when absent / unparseable). */
export function strictAnchored(evidenceV2: string | null): { strict: boolean; anchored: boolean } {
  if (!evidenceV2) return { strict: false, anchored: false };
  try {
    const e: unknown = JSON.parse(evidenceV2);
    if (!e || typeof e !== "object") return { strict: false, anchored: false };
    const o = e as Record<string, unknown>;
    return { strict: o.developer_strict === true, anchored: o.publisher_anchored === true };
  } catch {
    return { strict: false, anchored: false };
  }
}

/** True for a listing that is a candidate at all (ownership rule or v1 official). */
export function isCandidateListing(l: Pick<CandidateListing, "classification" | "classification_v2" | "rule_v2">): boolean {
  if (l.classification === "official") return true;
  return l.classification_v2 === "legitimate"
    && (OWNERSHIP_RULES_V2 as readonly string[]).includes(l.rule_v2 ?? "");
}

/** The auto-fill / review / skip decision for one candidate listing. */
export function decideOfficialCandidate(input: DecisionInput): AutofillDecision {
  const { listing } = input;
  if (isOnOfficialApps(input.officialApps, { platform: listing.store, app_id: listing.app_id, bundle_id: listing.bundle_id })) {
    return { action: "skip", reason: "already_official" };
  }
  if (input.existingStatus === "approved" || input.existingStatus === "rejected" || input.existingStatus === "auto_filled") {
    return { action: "skip", reason: "already_decided" };
  }
  if (!input.brandTrusted) return { action: "review", reason: "untrusted_brand" };
  if (input.impersonationHistory) return { action: "review", reason: "impersonation_history" };
  if (input.impersonationAlert) return { action: "review", reason: "impersonation_alert" };
  if (input.takedownHistory) return { action: "review", reason: "takedown_history" };
  if (input.developerRejected) return { action: "review", reason: "developer_rejected" };
  const sa = strictAnchored(listing.evidence_v2);
  if (!sa.strict || !sa.anchored || !str(listing.developer_id)) {
    return { action: "review", reason: "not_strict_anchored" };
  }
  if (!isEstablishedDeveloper(input.oldest, input.nowMs)) {
    return { action: "review", reason: "developer_not_established" };
  }
  if (!sellerOnCanonical(listing.seller_url, input.brandCanonical)) {
    return { action: "review", reason: "seller_not_canonical" };
  }
  if (input.domainAssociation === undefined) return { action: "needs_domain_check", reason: "needs_domain_check" };
  if (!input.domainAssociation) return { action: "review", reason: "no_domain_association" };
  return { action: "auto", reason: "established_strict_developer" };
}

export function candidateEvidence(input: DecisionInput, decision: AutofillDecision): Record<string, unknown> {
  const sa = strictAnchored(input.listing.evidence_v2);
  return {
    decision: decision.action,
    v1: input.listing.classification,
    v2: input.listing.classification_v2,
    rule_v2: input.listing.rule_v2,
    developer_strict: sa.strict,
    publisher_anchored: sa.anchored,
    brand_trusted: input.brandTrusted,
    impersonation_history: input.impersonationHistory,
    impersonation_alert: input.impersonationAlert,
    takedown_history: input.takedownHistory,
    developer_rejected: input.developerRejected,
    domain_association: input.domainAssociation ?? null,
    oldest_listing: input.oldest,
    established: isEstablishedDeveloper(input.oldest, input.nowMs),
    seller_on_canonical: sellerOnCanonical(input.listing.seller_url, input.brandCanonical),
    app_name: input.listing.app_name,
    rating_count: input.listing.rating_count,
    release_date: input.listing.release_date,
    seller_url: safeSellerUrl(input.listing.seller_url),
  };
}

// ─── Params ─────────────────────────────────────────────────────

export interface AutofillParams {
  limit: number;
  cursor: string | null;
  dryRun: boolean;
}

export function parseAutofillParams(
  sp: URLSearchParams,
): { ok: true; value: AutofillParams } | { ok: false; error: string } {
  const rawLimit = Number.parseInt(sp.get("limit") ?? "", 10);
  const limit = Number.isFinite(rawLimit)
    ? Math.max(1, Math.min(AUTOFILL_MAX_LIMIT, rawLimit))
    : AUTOFILL_DEFAULT_LIMIT;
  const cursor = sp.get("cursor");
  if (cursor !== null && cursor.length > AUTOFILL_MAX_CURSOR) {
    return { ok: false, error: `cursor longer than ${AUTOFILL_MAX_CURSOR} characters` };
  }
  return { ok: true, value: { limit, cursor: cursor || null, dryRun: sp.get("dry_run") !== "0" } };
}

// ─── D1 ─────────────────────────────────────────────────────────

/**
 * A listing whose impersonation verdict blocks auto-fill for its developer:
 * v2 says impersonation, or staff classified it impersonation by hand. A
 * scanner-written v1 `impersonation` (classified_by 'ai' / 'system' / NULL)
 * does not block (owner decision 2026-12-02). Unaliased columns of
 * app_store_listings.
 */
export const BLOCKING_IMPERSONATION_SQL =
  "(classification_v2 = 'impersonation' OR (classified_by = 'manual' AND classification = 'impersonation'))";

/**
 * An app_store_impersonation alert (alias `a`) that blocks auto-fill for its
 * listing's developer: one a human touched, whatever its status — an
 * assignee (customer or staff), staff notes, resolution notes not written by
 * automation (`auto:` prefix), acknowledged_at (only the staff / tenant alert
 * routes set it), or a status moved off 'new' without an `auto:` note (every
 * automated status change — triage, AI judge, the app-store cleanup — writes
 * an `auto:` note). An untouched alert is a v1 scanner artifact (owner
 * decision 2026-12-02 to discount v1 verdicts) and does not block.
 */
export const BLOCKING_ALERT_SQL = `(COALESCE(a.assigned_to, '') <> ''
  OR COALESCE(a.staff_assigned_to, '') <> ''
  OR (COALESCE(a.resolution_notes, '') <> '' AND a.resolution_notes NOT LIKE 'auto:%')
  OR COALESCE(a.staff_notes, '') <> ''
  OR a.acknowledged_at IS NOT NULL
  OR (COALESCE(a.status, 'new') <> 'new' AND COALESCE(a.resolution_notes, '') NOT LIKE 'auto:%'))`;

/**
 * Takedown statuses (takedown_requests flow: draft -> requested -> submitted
 * -> pending_response -> taken_down -> failed | expired) that mean a human
 * asked for it or it went out. A row blocks auto-fill when it has
 * submitted_at, a requested_by (a customer or staff member initiated it —
 * Sparrow drafts carry NULL), or one of these statuses. A Sparrow `draft`
 * nobody requested, or a `failed` / `expired` row never submitted, does not
 * block.
 */
export const BLOCKING_TAKEDOWN_STATUSES = ["requested", "submitted", "pending_response", "taken_down"] as const;
export const BLOCKING_TAKEDOWN_SQL =
  `(tr.submitted_at IS NOT NULL OR COALESCE(tr.requested_by, '') <> '' OR tr.status IN (${BLOCKING_TAKEDOWN_STATUSES.map((x) => `'${x}'`).join(", ")}))`;

const CANDIDATE_FILTER_SQL = `(l.classification = 'official'
  OR (l.classification_v2 = 'legitimate' AND l.rule_v2 IN (${OWNERSHIP_RULES_V2.map((r) => `'${r}'`).join(", ")})))`;

const placeholders = (n: number) => Array.from({ length: n }, () => "?").join(", ");

function chunks<T>(xs: readonly T[], size = AUTOFILL_BIND_CHUNK): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < xs.length; i += size) out.push(xs.slice(i, i + size));
  return out;
}

/** Idempotent D1 write / read, riding out D1's overload window (3 s / 6 s / 12 s). */
export function retryD1<T>(fn: () => Promise<T>, label: string): Promise<T> {
  return withD1Retry(fn, { retries: 3, overloadBaseMs: D1_OVERLOAD_RETRY_BASE_MS, label });
}

const devKey = (brandId: string, store: string, developerId: string) => `${brandId}\u0000${store}\u0000${developerId}`;

interface BrandRow {
  id: string;
  name: string;
  canonical_domain: string | null;
  official_apps: string | null;
  trusted: number;
}

/**
 * Merge `additions` into the brand's official_apps with a compare-and-set on
 * the stored text (one retry on a lost race). Never removes an entry.
 * Returns the entries actually added, or `conflict` / `invalid_json`.
 */
export async function mergeIntoBrandOfficialApps(
  db: StoreDb,
  brandId: string,
  additions: readonly OfficialAppEntry[],
): Promise<
  | { ok: true; added: OfficialAppEntry[]; present: OfficialAppEntry[] }
  | { ok: false; error: "not_found" | "invalid_json" | "conflict" }
> {
  // `present` = the requested entries the stored list carries after the
  // merge: an UPDATE whose response was lost (committed, then retried) reads
  // back as "nothing added", yet its entries still need the audit and the
  // allowlist re-classify. `added` = entries THIS call wrote: when the UPDATE
  // needed a retry (its first response may have been lost after commit) and
  // then matched nothing, the entries it tried to add that the next read
  // shows present are counted as added by this call.
  const presentIn = (list: readonly unknown[]) => additions.filter((a) => isOnOfficialApps(list, a));
  let maybeCommitted: OfficialAppEntry[] = [];
  for (let attempt = 0; attempt < 2; attempt++) {
    const row = await retryD1(() => db.prepare("SELECT official_apps FROM brands WHERE id = ?")
      .bind(brandId).first<{ official_apps: string | null }>(), "official_apps.read");
    if (!row) return { ok: false, error: "not_found" };
    const existing = parseOfficialApps(row.official_apps);
    if (!existing) return { ok: false, error: "invalid_json" };
    const ours = maybeCommitted.filter((a) => isOnOfficialApps(existing, a));
    const { merged, added } = mergeOfficialApps(existing, additions);
    if (added.length === 0) return { ok: true, added: ours, present: presentIn(existing) };
    let tries = 0;
    const res = await retryD1(() => {
      tries++;
      return db.prepare(
        "UPDATE brands SET official_apps = ? WHERE id = ? AND COALESCE(official_apps, '') = ?",
      ).bind(JSON.stringify(merged), brandId, row.official_apps ?? "").run();
    }, "official_apps.merge");
    if ((res.meta?.changes ?? 0) > 0) return { ok: true, added: [...ours, ...added], present: presentIn(merged) };
    maybeCommitted = tries > 1 ? [...ours, ...added] : ours;
  }
  return { ok: false, error: "conflict" };
}

export interface AutofillResult {
  dry_run: boolean;
  limit: number;
  cursor: string | null;
  next_cursor: string | null;
  done: boolean;
  brands_scanned: number;
  listings_scanned: number;
  auto_fill: number;
  review: number;
  skipped_already_official: number;
  skipped_already_decided: number;
  by_reason: Record<string, number>;
  /** Applied only: entries added to brands.official_apps / candidate rows written. */
  official_apps_added: number;
  /**
   * Applied only: claimed entries brands.official_apps already carried (a
   * concurrent edit added them first); re-classified, not counted as added.
   */
  already_present: number;
  candidates_written: number;
  brands_updated: number;
  /** Applied only: auto candidates a concurrent decision won (their claim changed nothing). */
  claims_lost: number;
  /** Brands whose merge lost a compare-and-set twice or hold non-array JSON (nothing written for them). */
  brand_errors: Array<{ brand_id: string; error: string }>;
  sample: Array<{
    brand_id: string; brand_name: string; app_id: string; app_name: string;
    developer_name: string | null; decision: string; reason: string;
  }>;
}

/**
 * Written as the run goes, so a caller can audit what was added even when
 * the run throws part-way (handlers/appStoreOfficialCandidates.ts).
 */
export interface AutofillProgress {
  /** Entries this run actually added to brands.official_apps (never ones already there). */
  added: Array<{ brand_id: string; platform: string; app_id: string }>;
  /** Claimed entries official_apps already carried (not in `added`). */
  alreadyPresent?: number;
  /** Brands whose apply step threw (claims released); the run continues. */
  errors: Array<{ brand_id: string; error: string }>;
}

/** AASA lookup for a brand's canonical domain (lib/apple-app-site-association.ts). */
export type AasaLookupFn = (canonical: string) => Promise<AasaResult>;

export interface AutofillDeps {
  /** Absent → every candidate fails the domain-association check (fail closed). */
  aasa?: AasaLookupFn;
}

/** New / re-applied official entries need the allowlist re-classify path (handlers/appStoreMonitor.ts). */
export type ReclassifyFn = (brandId: string, entries: readonly OfficialAppEntry[]) => Promise<void>;

export async function runOfficialAutofill(
  db: StoreDb,
  params: AutofillParams,
  reclassify: ReclassifyFn,
  nowMs: number = Date.now(),
  progress: AutofillProgress = { added: [], errors: [] },
  deps: AutofillDeps = {},
): Promise<AutofillResult> {
  const brandIds = ((await db.prepare(`
    SELECT DISTINCT l.brand_id AS id
    FROM app_store_listings l
    JOIN brands b ON b.id = l.brand_id
    WHERE ${MONITORED_BRAND_PREDICATE_SQL}
      AND ${CANDIDATE_FILTER_SQL}
      AND l.brand_id > ?
    ORDER BY l.brand_id
    LIMIT ?
  `).bind(params.cursor ?? "", params.limit).all<{ id: string }>()).results ?? []).map((r) => r.id);

  const result: AutofillResult = {
    dry_run: params.dryRun,
    limit: params.limit,
    cursor: params.cursor,
    next_cursor: brandIds.length === params.limit ? brandIds[brandIds.length - 1]! : null,
    done: brandIds.length < params.limit,
    brands_scanned: brandIds.length,
    listings_scanned: 0,
    auto_fill: 0,
    review: 0,
    skipped_already_official: 0,
    skipped_already_decided: 0,
    by_reason: {},
    official_apps_added: 0,
    already_present: 0,
    candidates_written: 0,
    brands_updated: 0,
    claims_lost: 0,
    brand_errors: [],
    sample: [],
  };
  if (brandIds.length === 0) return result;

  const brands = new Map<string, BrandRow>();
  const listings: CandidateListing[] = [];
  const impersonation = new Set<string>();
  const blockingAlert = new Set<string>();
  const takedown = new Set<string>();
  const rejectedDev = new Set<string>();
  const existing = new Map<string, CandidateStatus>();
  for (const chunk of chunks(brandIds)) {
    const ph = placeholders(chunk.length);
    for (const r of (await db.prepare(`
      SELECT b.id, b.name, b.canonical_domain, b.official_apps, ${TRUSTED_BRAND_CANONICAL_SQL} AS trusted
      FROM brands b WHERE b.id IN (${ph})
    `).bind(...chunk).all<BrandRow>()).results ?? []) brands.set(r.id, r);
    listings.push(...((await db.prepare(`
      SELECT l.id, l.brand_id, l.store, l.app_id, l.bundle_id, l.app_name, l.developer_name,
             l.developer_id, l.seller_url, l.rating_count, l.release_date, l.classification,
             l.classification_v2, l.rule_v2, l.evidence_v2
      FROM app_store_listings l
      WHERE l.brand_id IN (${ph}) AND ${CANDIDATE_FILTER_SQL}
      ORDER BY l.brand_id, l.id
    `).bind(...chunk).all<CandidateListing>()).results ?? []));
    type DevRow = { brand_id: string; store: string; developer_id: string };
    for (const r of (await db.prepare(`
      SELECT DISTINCT brand_id, store, developer_id
      FROM app_store_listings
      WHERE brand_id IN (${ph}) AND developer_id IS NOT NULL
        AND ${BLOCKING_IMPERSONATION_SQL}
    `).bind(...chunk).all<DevRow>()).results ?? []) {
      impersonation.add(devKey(r.brand_id, r.store, r.developer_id));
    }
    // Human-touched app_store_impersonation alerts → their listing's
    // developer (idx_alerts_brand; the listing by source_id, else details).
    for (const r of (await db.prepare(`
      SELECT DISTINCT l.brand_id, l.store, l.developer_id
      FROM alerts a
      JOIN app_store_listings l ON l.id = ${resolvedListingIdSql("a")}
      WHERE a.brand_id IN (${ph}) AND a.alert_type = 'app_store_impersonation'
        AND l.developer_id IS NOT NULL AND ${BLOCKING_ALERT_SQL}
    `).bind(...chunk).all<DevRow>()).results ?? []) {
      blockingAlert.add(devKey(r.brand_id, r.store, r.developer_id));
    }
    // A takedown that was actually submitted for a listing: by listing id,
    // or via an app_store_impersonation alert on it (idx_takedown_brand).
    for (const r of (await db.prepare(`
      SELECT DISTINCT l.brand_id, l.store, l.developer_id
      FROM takedown_requests tr
      LEFT JOIN alerts a ON tr.source_type = 'alert' AND a.id = tr.source_id
        AND a.alert_type = 'app_store_impersonation'
      JOIN app_store_listings l ON l.id = COALESCE(
        CASE WHEN a.id IS NOT NULL THEN ${resolvedListingIdSql("a")} END,
        CASE WHEN COALESCE(tr.source_type, '') <> 'alert' THEN tr.source_id END)
      WHERE tr.brand_id IN (${ph}) AND l.brand_id = tr.brand_id AND l.developer_id IS NOT NULL
        AND ${BLOCKING_TAKEDOWN_SQL}
    `).bind(...chunk).all<DevRow>()).results ?? []) {
      takedown.add(devKey(r.brand_id, r.store, r.developer_id));
    }
    for (const r of (await db.prepare(`
      SELECT brand_id, platform, app_id, status, developer_id FROM app_store_official_candidates WHERE brand_id IN (${ph})
    `).bind(...chunk).all<{ brand_id: string; platform: string; app_id: string; status: CandidateStatus; developer_id: string | null }>()).results ?? []) {
      existing.set(`${r.brand_id}\u0000${r.platform}\u0000${r.app_id}`, r.status);
      // Developer-level memory: a rejected / removed app sends the same
      // developer's other apps for this brand to review.
      if (r.status === "rejected" && r.developer_id) rejectedDev.add(devKey(r.brand_id, r.platform.toLowerCase(), r.developer_id));
    }
  }

  // Oldest listing per (store, developer_id), across every brand.
  const devIds = [...new Set(listings.map((l) => l.developer_id).filter((d): d is string => !!d))];
  const oldest = new Map<string, OldestListing>();
  for (const chunk of chunks(devIds)) {
    for (const r of (await db.prepare(`
      SELECT store, developer_id, app_id, release_date, rating_count FROM (
        SELECT store, developer_id, app_id, release_date, rating_count,
               ROW_NUMBER() OVER (PARTITION BY store, developer_id ORDER BY release_date, id) AS rn
        FROM app_store_listings
        WHERE developer_id IN (${placeholders(chunk.length)}) AND release_date IS NOT NULL
      ) WHERE rn = 1
    `).bind(...chunk).all<{ store: string; developer_id: string } & OldestListing>()).results ?? []) {
      oldest.set(`${r.store}\u0000${r.developer_id}`, { app_id: r.app_id, release_date: r.release_date, rating_count: r.rating_count });
    }
  }

  // One AASA lookup per brand, at most AUTOFILL_MAX_AASA_LOOKUPS brands per
  // run; a brand past the bound goes to review (`no_domain_association`,
  // evidence domain_check = 'deferred') and a later run can upgrade it.
  const aasaByBrand = new Map<string, Promise<AasaResult>>();
  const brandAasa = (brand: BrandRow): Promise<AasaResult> => {
    let p = aasaByBrand.get(brand.id);
    if (!p) {
      const canonical = brand.canonical_domain ?? "";
      if (aasaByBrand.size >= AUTOFILL_MAX_AASA_LOOKUPS) return Promise.resolve({ ok: false, reason: "deferred" });
      p = deps.aasa && canonical
        ? deps.aasa(canonical).catch((e: unknown) => ({ ok: false as const, reason: e instanceof Error ? e.message : "error" }))
        : Promise.resolve({ ok: false as const, reason: "no_lookup" });
      aasaByBrand.set(brand.id, p);
    }
    return p;
  };

  result.listings_scanned = listings.length;
  type Item = { listing: CandidateListing; evidence: Record<string, unknown> };
  const perBrand = new Map<string, { auto: Item[]; review: Array<Item & { reason: ReviewReason }> }>();
  const seen = new Set<string>();
  for (const listing of listings) {
    const brand = brands.get(listing.brand_id);
    if (!brand) continue;
    const key = `${listing.brand_id}\u0000${listing.store.toLowerCase()}\u0000${listing.app_id}`;
    if (seen.has(key)) continue; // one candidate per (brand, platform, app_id)
    seen.add(key);
    const dk = listing.developer_id ? devKey(listing.brand_id, listing.store, listing.developer_id) : null;
    const input: DecisionInput = {
      listing,
      brandTrusted: Number(brand.trusted) === 1,
      brandCanonical: brand.canonical_domain,
      officialApps: parseOfficialApps(brand.official_apps) ?? [],
      impersonationHistory: dk !== null && impersonation.has(dk),
      impersonationAlert: dk !== null && blockingAlert.has(dk),
      takedownHistory: dk !== null && takedown.has(dk),
      developerRejected: listing.developer_id !== null
        && rejectedDev.has(devKey(listing.brand_id, listing.store.toLowerCase(), listing.developer_id)),
      oldest: listing.developer_id ? oldest.get(`${listing.store}\u0000${listing.developer_id}`) ?? null : null,
      existingStatus: existing.get(key) ?? null,
      nowMs,
    };
    let decision = decideOfficialCandidate(input);
    let domainCheck: string | null = null;
    let aasaSource: { url: string; redirected_from: string | null } | null = null;
    if (decision.action === "needs_domain_check") {
      // Last gate: domain-controlled proof. The AASA file vouches for iOS
      // bundle ids only, so any other store goes to review.
      if (listing.store.trim().toLowerCase() === "ios") {
        const aasa = await brandAasa(brand);
        input.domainAssociation = aasa.ok ? matchAasaAppId(aasa.appIds, listing.bundle_id) : null;
        domainCheck = aasa.ok ? (input.domainAssociation ? "matched" : "no_match") : aasa.reason;
        if (aasa.ok) aasaSource = { url: aasa.url, redirected_from: aasa.redirectedFrom ?? null };
      } else {
        input.domainAssociation = null;
        domainCheck = "not_ios";
      }
      decision = decideOfficialCandidate(input);
    }
    if (decision.action === "needs_domain_check") continue; // unreachable: domainAssociation is now set
    result.by_reason[decision.reason] = (result.by_reason[decision.reason] ?? 0) + 1;
    if (decision.action === "skip") {
      if (decision.reason === "already_official") result.skipped_already_official++;
      else result.skipped_already_decided++;
      continue;
    }
    const bucket = perBrand.get(listing.brand_id) ?? { auto: [], review: [] };
    perBrand.set(listing.brand_id, bucket);
    const evidence = candidateEvidence(input, decision);
    if (domainCheck !== null) evidence.domain_check = domainCheck;
    // Which URL served the AASA file (canonical, or its one allowed www hop).
    if (aasaSource) evidence.aasa_source = aasaSource;
    if (decision.action === "auto") {
      result.auto_fill++;
      bucket.auto.push({ listing, evidence });
    } else {
      // An existing pending row is left as-is (insert is ON CONFLICT DO NOTHING).
      result.review++;
      bucket.review.push({ listing, reason: decision.reason, evidence });
    }
    if (result.sample.length < SAMPLE_SIZE) {
      result.sample.push({
        brand_id: listing.brand_id, brand_name: brand.name, app_id: listing.app_id,
        app_name: listing.app_name, developer_name: listing.developer_name,
        decision: decision.action, reason: decision.reason,
      });
    }
  }

  if (params.dryRun) return result;

  for (const [brandId, bucket] of perBrand) {
    // Review rows: new ones only (a staff decision or an auto_filled row is never touched).
    for (const batch of chunks(bucket.review.map((r) => candidateInsert(db, r.listing, "pending", r.reason, r.evidence)), 50)) {
      const res = await retryD1(() => db.batch(batch), "official_candidates.review");
      for (const r of res) result.candidates_written += Number((r as D1Result).meta?.changes ?? 0);
    }
    if (bucket.auto.length === 0) continue;

    // Claim first: move each auto candidate to auto_filled (new, or still
    // pending). Only rows the upsert changed are merged — a concurrent staff
    // reject (or approve) leaves its row untouched and wins.
    const claimId = crypto.randomUUID();
    const claimed = await claimAutoCandidates(db, brandId, bucket.auto, claimId);
    result.claims_lost += bucket.auto.length - claimed.length;
    if (claimed.length === 0) continue;

    const release = () => retryD1(() => db.prepare(`
      UPDATE app_store_official_candidates
      SET status = 'pending', decided_by = NULL, decided_at = NULL
      WHERE brand_id = ? AND status = 'auto_filled' AND json_extract(evidence, '$.claim_id') = ?
    `).bind(brandId, claimId).run(), "official_candidates.release");

    let merge: Awaited<ReturnType<typeof mergeIntoBrandOfficialApps>>;
    try {
      merge = await mergeIntoBrandOfficialApps(db, brandId, claimed.map((l) => entryForListing(l)));
    } catch (err) {
      // Same as a failed merge: release the claims and move on to the next brand.
      const error = err instanceof Error ? err.message : String(err);
      progress.errors.push({ brand_id: brandId, error });
      result.brand_errors.push({ brand_id: brandId, error: "merge_threw" });
      try {
        await release();
      } catch (releaseErr) {
        progress.errors.push({
          brand_id: brandId,
          error: `claims left auto_filled (claim ${claimId}): release failed: ${releaseErr instanceof Error ? releaseErr.message : String(releaseErr)}`,
        });
      }
      continue;
    }
    if (!merge.ok) {
      result.brand_errors.push({ brand_id: brandId, error: merge.error });
      // Release the claims so a later run (or staff) can decide them.
      try {
        await release();
      } catch (err) {
        progress.errors.push({
          brand_id: brandId,
          error: `claims left auto_filled (claim ${claimId}): release failed: ${err instanceof Error ? err.message : String(err)}`,
        });
      }
      continue;
    }
    result.candidates_written += claimed.length;
    if (merge.present.length > 0) {
      for (const e of merge.added) progress.added.push({ brand_id: brandId, platform: e.platform, app_id: e.app_id ?? "" });
      const already = merge.present.length - merge.added.length;
      result.already_present += already;
      progress.alreadyPresent = (progress.alreadyPresent ?? 0) + already;
      result.official_apps_added += merge.added.length;
      if (merge.added.length > 0) result.brands_updated++;
      await reclassify(brandId, merge.present);
    }
  }
  return result;
}

/**
 * Guarded claim of a brand's auto candidates (one atomic batch). Returns the
 * listings whose upsert changed a row. When the batch needed a retry (its
 * first response may have been lost after commit), the claim is read back by
 * its id instead of trusting the retried batch's change counts.
 */
async function claimAutoCandidates(
  db: StoreDb,
  brandId: string,
  auto: ReadonlyArray<{ listing: CandidateListing; evidence: Record<string, unknown> }>,
  claimId: string,
): Promise<CandidateListing[]> {
  const claimed: CandidateListing[] = [];
  for (const group of chunks(auto, 50)) {
    const stmts = group.map((a) => candidateInsert(db, a.listing, "auto_filled", "established_strict_developer", { ...a.evidence, claim_id: claimId }));
    let attempts = 0;
    const res = await retryD1(() => { attempts++; return db.batch(stmts); }, "official_candidates.claim");
    if (attempts === 1) {
      group.forEach((a, i) => { if (Number((res[i] as D1Result | undefined)?.meta?.changes ?? 0) > 0) claimed.push(a.listing); });
      continue;
    }
    const mine = new Set(((await retryD1(() => db.prepare(`
      SELECT platform, app_id FROM app_store_official_candidates
      WHERE brand_id = ? AND status = 'auto_filled' AND json_extract(evidence, '$.claim_id') = ?
    `).bind(brandId, claimId).all<{ platform: string; app_id: string }>(), "official_candidates.claim_read")).results ?? [])
      .map((r) => `${r.platform}\u0000${r.app_id}`));
    for (const a of group) {
      if (mine.has(`${a.listing.store.trim().toLowerCase()}\u0000${a.listing.app_id}`)) claimed.push(a.listing);
    }
  }
  return claimed;
}

/**
 * Candidate row upsert. A `pending` row may be upgraded to `auto_filled`;
 * a staff decision (approved / rejected) or an existing auto_filled row is
 * never overwritten.
 */
function candidateInsert(
  db: StoreDb,
  l: CandidateListing,
  status: "pending" | "auto_filled",
  reason: string,
  evidence: Record<string, unknown>,
): D1PreparedStatement {
  const conflict = status === "auto_filled"
    ? `DO UPDATE SET status = 'auto_filled', reason = excluded.reason, evidence = excluded.evidence,
         listing_id = excluded.listing_id, decided_by = 'system:autofill', decided_at = datetime('now')
       WHERE app_store_official_candidates.status = 'pending'`
    : "DO NOTHING";
  return db.prepare(`
    INSERT INTO app_store_official_candidates
      (id, brand_id, listing_id, platform, app_id, bundle_id, app_name, developer_name, developer_id,
       reason, evidence, status, decided_by, decided_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ${status === "auto_filled" ? "datetime('now')" : "NULL"})
    ON CONFLICT (brand_id, platform, app_id) ${conflict}
  `).bind(
    crypto.randomUUID(), l.brand_id, l.id, l.store.trim().toLowerCase(), l.app_id, l.bundle_id,
    l.app_name, l.developer_name, l.developer_id, reason, JSON.stringify(evidence), status,
    status === "auto_filled" ? "system:autofill" : null,
  );
}

/** An official_apps entry staff removed (handlers/appStoreMonitor.ts `removedOfficialAppEntries`). */
export interface RemovedOfficialApp {
  platform: string;
  /** Null for a bundle-only entry: resolved through app_store_listings. */
  app_id: string | null;
  bundle_id: string | null;
  developer_id: string | null;
}

/** Candidate app_id for a bundle-only removal no listing resolves: developer-level memory only. */
export const BUNDLE_ONLY_APP_ID_PREFIX = "bundle:";
/** Listings one bundle-only removal may resolve to (same brand + store + bundle id). */
const BUNDLE_RESOLVE_LIMIT = 5;

export interface RemovalMemoryResult {
  /** Candidate rows inserted or changed. */
  written: number;
  /**
   * Candidate rows this call upserted (>= written: a replayed batch whose
   * first attempt committed reports 0 changes for its rows). The caller's
   * undo must run whenever this is > 0.
   */
  attempted: number;
  /** The per-call marker in each written row's evidence (`removal_call_id`), for `undoRemovedOfficialApps`. */
  callId: string;
  /** Removed entries nothing could be remembered for (bundle-only, no listing, no developer_id). */
  unremembered: number;
}

/**
 * Removal memory: staff removed these entries from the brand's official_apps,
 * so record each as a `rejected` candidate (whatever its earlier status) and
 * auto-fill never re-adds it. Every row written carries `removal_call_id`
 * in its evidence; a row this call CHANGED also keeps its previous state
 * under `evidence.prior`, so `undoRemovedOfficialApps` can put it back when
 * the list write loses its compare-and-set (409).
 *
 * A bundle-only entry (no app_id) is keyed through app_store_listings: each
 * of the brand's listings on that store with that bundle id (case-
 * insensitive, up to 5) is remembered by its app_id. With no such listing, a
 * row keyed `bundle:<bundle id>` is written when a developer_id is known
 * (the entry's own) — developer-level memory only (`developer_rejected`); it
 * is created `rejected`, so it can never be approved onto official_apps.
 * `keep` (the new list) is never contradicted: an app it still carries is
 * not remembered.
 */
export async function rememberRemovedOfficialApps(
  db: StoreDb,
  brandId: string,
  removed: readonly RemovedOfficialApp[],
  userId: string,
  keep: readonly unknown[] = [],
  /** The per-call marker; the caller passes its own so it can undo a call that threw part-way. */
  callId: string = crypto.randomUUID(),
): Promise<RemovalMemoryResult> {
  const rows = new Map<string, { platform: string; app_id: string; bundle_id: string | null; developer_id: string | null }>();
  let unremembered = 0;
  for (const r of removed) {
    const platform = r.platform.trim().toLowerCase();
    if (r.app_id) {
      rows.set(`${platform}\u0000${r.app_id}`, { platform, app_id: r.app_id, bundle_id: r.bundle_id, developer_id: r.developer_id });
      continue;
    }
    const bundle = (r.bundle_id ?? "").trim();
    if (!bundle) { unremembered++; continue; }
    const found = ((await retryD1(() => db.prepare(`
      SELECT DISTINCT app_id, developer_id FROM app_store_listings
      WHERE brand_id = ? AND LOWER(store) = ? AND LOWER(bundle_id) = LOWER(?) AND app_id IS NOT NULL
      ORDER BY app_id LIMIT ${BUNDLE_RESOLVE_LIMIT}
    `).bind(brandId, platform, bundle).all<{ app_id: string; developer_id: string | null }>(), "official_candidates.removed_resolve")).results ?? [])
      .filter((l) => !isOnOfficialApps(keep, { platform, app_id: l.app_id }));
    if (found.length > 0) {
      for (const l of found) {
        const key = `${platform}\u0000${l.app_id}`;
        if (!rows.has(key)) rows.set(key, { platform, app_id: l.app_id, bundle_id: bundle, developer_id: r.developer_id ?? l.developer_id });
      }
    } else if (r.developer_id) {
      const appId = `${BUNDLE_ONLY_APP_ID_PREFIX}${bundle.toLowerCase()}`;
      rows.set(`${platform}\u0000${appId}`, { platform, app_id: appId, bundle_id: bundle, developer_id: r.developer_id });
    } else {
      unremembered++;
    }
  }

  let written = 0;
  const evidence = JSON.stringify({ removed_from_official_apps: true, removal_call_id: callId });
  // developer_id: the entry's own, else the brand's listing for that app, so
  // the developer-level memory (`developer_rejected`) works for an entry
  // automation wrote with ids only; an existing row's developer_id is kept.
  // SET expressions read the OLD row, so `prior` is the state before this call.
  // The old evidence is stored as JSON (not an escaped string) WITHOUT its own
  // `prior`, so repeated add / remove cycles never nest priors (bounded size).
  const stmts = [...rows.values()].map((r) => db.prepare(`
    INSERT INTO app_store_official_candidates
      (id, brand_id, platform, app_id, bundle_id, developer_id, reason, evidence, status, decided_by, decided_at)
    VALUES (?, ?, ?, ?, ?,
      COALESCE(?, (SELECT developer_id FROM app_store_listings WHERE brand_id = ? AND LOWER(store) = ? AND app_id = ?)),
      ?, ?, 'rejected', ?, datetime('now'))
    ON CONFLICT (brand_id, platform, app_id) DO UPDATE SET
      status = 'rejected', reason = excluded.reason, decided_by = excluded.decided_by, decided_at = excluded.decided_at,
      developer_id = COALESCE(app_store_official_candidates.developer_id, excluded.developer_id),
      evidence = json_set(excluded.evidence, '$.prior', json_object(
        'status', app_store_official_candidates.status,
        'reason', app_store_official_candidates.reason,
        'evidence', CASE WHEN json_valid(app_store_official_candidates.evidence)
                         THEN json(json_remove(app_store_official_candidates.evidence, '$.prior'))
                         ELSE app_store_official_candidates.evidence END,
        'decided_by', app_store_official_candidates.decided_by,
        'decided_at', app_store_official_candidates.decided_at,
        'developer_id', app_store_official_candidates.developer_id))
    -- Idempotent per call: a replay of this call's batch (its first attempt
    -- committed, the response was lost) leaves the row it already wrote, so
    -- the prior it captured is never overwritten by its own state.
    WHERE json_extract(app_store_official_candidates.evidence, '$.removal_call_id')
          IS NOT json_extract(excluded.evidence, '$.removal_call_id')
  `).bind(
    crypto.randomUUID(), brandId, r.platform, r.app_id, r.bundle_id ?? null,
    r.developer_id ?? null, brandId, r.platform, r.app_id,
    REMOVED_FROM_OFFICIAL_APPS_REASON, evidence, userId,
  ));
  for (const batch of chunks(stmts, 50)) {
    const res = await retryD1(() => db.batch(batch), "official_candidates.removed");
    for (const r of res) written += Number((r as D1Result).meta?.changes ?? 0);
  }
  return { written, attempted: rows.size, callId, unremembered };
}

/** A row an undo could not put back cleanly (audited by the caller). */
export interface UnrevertedRemovalRow {
  id: string;
  platform: string;
  app_id: string;
  /**
   * `prior_from_other_call`: the state restored was itself another removal
   * call's UNCOMMITTED memory (its own prior was not kept), so the row is left
   * `rejected` with `evidence.prior_lost`; `prior_is_own_call`: the prior
   * names this same call (a replay overwrote it — the upsert's per-call guard
   * should make this impossible); `prior_lost`: this call's row was restored
   * that way by a later call's undo, so it cannot tell whether it inserted
   * the row and leaves it `rejected`. A prior that is another call's
   * COMMITTED memory (`evidence.committed`, stamped by
   * `markRemovalMemoryCommitted`) restores cleanly and is not reported.
   */
  issue: "prior_from_other_call" | "prior_is_own_call" | "prior_lost";
  other_call_id: string | null;
}

export interface RemovalUndoResult {
  reverted: number;
  unreverted: UnrevertedRemovalRow[];
}

/**
 * Undo one `rememberRemovedOfficialApps` call (its list write lost the
 * compare-and-set): rows it inserted are deleted, rows it changed get their
 * `evidence.prior` state back. Only rows still carrying the call's marker
 * (and still `rejected`) are touched. Idempotent.
 *
 * Three concurrent writers can leave a prior that is another call's memory
 * (A writes, B overwrites with prior = A's row, B undoes): that restore
 * yields A's row with `evidence.prior_lost = true`, which A's own undo never
 * deletes (it cannot know whether A inserted it). Both cases are returned in
 * `unreverted` for the caller to audit; the row stays `rejected` (the
 * conservative state: auto-fill never re-adds it).
 */
export async function undoRemovedOfficialApps(db: StoreDb, brandId: string, callId: string): Promise<RemovalUndoResult> {
  type Row = { id: string; platform: string; app_id: string; other: string | null; other_committed: number | null; lost: number | null };
  const rows = (await retryD1(() => db.prepare(`
    SELECT id, platform, app_id,
           json_extract(evidence, '$.prior.evidence.removal_call_id') AS other,
           json_extract(evidence, '$.prior.evidence.committed') AS other_committed,
           json_extract(evidence, '$.prior_lost') AS lost
    FROM app_store_official_candidates
    WHERE brand_id = ? AND status = 'rejected' AND json_extract(evidence, '$.removal_call_id') = ?
  `).bind(brandId, callId).all<Row>(), "official_candidates.removed_undo_read")).results ?? [];
  const res = await retryD1(() => db.batch([
    db.prepare(`
      DELETE FROM app_store_official_candidates
      WHERE brand_id = ? AND status = 'rejected'
        AND json_extract(evidence, '$.removal_call_id') = ? AND json_type(evidence, '$.prior') IS NULL
        AND json_extract(evidence, '$.prior_lost') IS NULL
    `).bind(brandId, callId),
    db.prepare(`
      UPDATE app_store_official_candidates SET
        status = json_extract(evidence, '$.prior.status'),
        reason = json_extract(evidence, '$.prior.reason'),
        decided_by = json_extract(evidence, '$.prior.decided_by'),
        decided_at = json_extract(evidence, '$.prior.decided_at'),
        developer_id = json_extract(evidence, '$.prior.developer_id'),
        evidence = CASE WHEN json_extract(evidence, '$.prior.evidence.removal_call_id') IS NOT NULL
                         AND json_extract(evidence, '$.prior.evidence.committed') IS NULL
                        THEN json_set(json_extract(evidence, '$.prior.evidence'), '$.prior_lost', json('true'))
                        ELSE json_extract(evidence, '$.prior.evidence') END
      WHERE brand_id = ? AND status = 'rejected'
        AND json_extract(evidence, '$.removal_call_id') = ? AND json_type(evidence, '$.prior') = 'object'
    `).bind(brandId, callId),
  ]), "official_candidates.removed_undo");
  const reverted = res.reduce((n, r) => n + Number((r as D1Result).meta?.changes ?? 0), 0);
  const unreverted: UnrevertedRemovalRow[] = [];
  for (const r of rows) {
    if (r.other && r.other === callId) {
      // Backstop: the upsert's per-call guard should make this impossible.
      unreverted.push({ id: r.id, platform: r.platform, app_id: r.app_id, issue: "prior_is_own_call", other_call_id: r.other });
    } else if (r.other && Number(r.other_committed) !== 1) {
      unreverted.push({ id: r.id, platform: r.platform, app_id: r.app_id, issue: "prior_from_other_call", other_call_id: r.other });
    } else if (Number(r.lost) === 1) {
      unreverted.push({ id: r.id, platform: r.platform, app_id: r.app_id, issue: "prior_lost", other_call_id: null });
    }
  }
  return { reverted, unreverted };
}

/**
 * The call's list write landed: stamp its memory rows `evidence.committed`
 * and drop their `prior` (no longer needed). A later concurrent call that
 * overwrites one of them and then loses its own compare-and-set restores the
 * committed state cleanly instead of raising `prior_from_other_call`.
 * Idempotent. Returns rows stamped.
 */
export async function markRemovalMemoryCommitted(db: StoreDb, brandId: string, callId: string): Promise<number> {
  const res = await retryD1(() => db.prepare(`
    UPDATE app_store_official_candidates
    SET evidence = json_remove(json_set(evidence, '$.committed', json('true')), '$.prior')
    WHERE brand_id = ? AND status = 'rejected' AND json_extract(evidence, '$.removal_call_id') = ?
      AND json_extract(evidence, '$.committed') IS NULL
  `).bind(brandId, callId).run(), "official_candidates.removed_commit");
  return Number(res.meta?.changes ?? 0);
}
