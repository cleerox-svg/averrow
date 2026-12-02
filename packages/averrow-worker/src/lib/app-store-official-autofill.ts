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
 *      sources);
 *   2. none of the developer's listings for THIS brand carries a BLOCKING
 *      impersonation verdict (BLOCKING_IMPERSONATION_SQL): a v2
 *      `classification_v2 = 'impersonation'`, or a staff classification
 *      (`classified_by = 'manual'`) of `impersonation`. Owner decision
 *      2026-12-02: an old-classifier (v1) `impersonation` verdict set by the
 *      scanner no longer blocks — v1's false-positive rate is what v2
 *      replaces;
 *   3. the v2 evidence says the developer name is a STRICT match for the
 *      brand AND the publisher is ANCHORED (the classifier's own ownership
 *      bar; a seller-domain-only S1b or a v1-only `official` row has no such
 *      evidence and goes to review);
 *   4. the developer is ESTABLISHED: its oldest listing in app_store_listings
 *      (same store, any brand, by release_date) was released >= 2 years ago
 *      and has >= 1,000 ratings.
 *
 * A candidate staff already decided (approved / rejected) is never touched
 * again; a `pending` one may be upgraded to `auto_filled` on a later run.
 * Merging never removes or rewrites an existing official_apps entry; new
 * entries are deduped by platform + app_id (and bundle_id on the same
 * platform). The write is a compare-and-set on the JSON read, so a
 * concurrent staff edit is never lost.
 */

import type { StoreDb } from "./db-registry";
import { MONITORED_BRAND_PREDICATE_SQL } from "./monitored-brands";
import { TRUSTED_BRAND_CANONICAL_SQL } from "./safeDomains";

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
const SAMPLE_SIZE = 25;

// ─── Types ──────────────────────────────────────────────────────

export interface OfficialAppEntry {
  platform: string;
  app_id?: string;
  bundle_id?: string;
  developer_name?: string;
  developer_id?: string;
}

export type CandidateStatus = "pending" | "approved" | "rejected" | "auto_filled";

export type ReviewReason =
  | "untrusted_brand"
  | "impersonation_history"
  | "not_strict_anchored"
  | "developer_not_established";

export type AutofillDecision =
  | { action: "skip"; reason: "already_official" | "already_decided" }
  | { action: "auto"; reason: "established_strict_developer" }
  | { action: "review"; reason: ReviewReason };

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
  officialApps: readonly unknown[];
  /**
   * The developer has a listing for this brand with a blocking impersonation
   * verdict (v2, or a staff/manual classification — BLOCKING_IMPERSONATION_SQL).
   */
  impersonationHistory: boolean;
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
  const bundleId = str(entry.bundle_id);
  return apps.some((a) => {
    if (!a || typeof a !== "object") return false;
    const o = a as Record<string, unknown>;
    if ((str(o.platform) ?? "").toLowerCase() !== platform) return false;
    if (appId && str(o.app_id) === appId) return true;
    if (bundleId && str(o.bundle_id) === bundleId) return true;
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

/** Build the official_apps entry for a listing (same shape staff enter). */
export function entryForListing(l: Pick<CandidateListing, "store" | "app_id" | "bundle_id" | "developer_name" | "developer_id">): OfficialAppEntry {
  const e: OfficialAppEntry = { platform: l.store.trim().toLowerCase(), app_id: l.app_id.trim() };
  const bundle = str(l.bundle_id);
  if (bundle) e.bundle_id = bundle;
  const dn = str(l.developer_name);
  if (dn) e.developer_name = dn;
  const di = str(l.developer_id);
  if (di) e.developer_id = di;
  return e;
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
  const sa = strictAnchored(listing.evidence_v2);
  if (!sa.strict || !sa.anchored || !str(listing.developer_id)) {
    return { action: "review", reason: "not_strict_anchored" };
  }
  if (!isEstablishedDeveloper(input.oldest, input.nowMs)) {
    return { action: "review", reason: "developer_not_established" };
  }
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
    oldest_listing: input.oldest,
    established: isEstablishedDeveloper(input.oldest, input.nowMs),
    app_name: input.listing.app_name,
    rating_count: input.listing.rating_count,
    release_date: input.listing.release_date,
    seller_url: input.listing.seller_url,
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

const CANDIDATE_FILTER_SQL = `(l.classification = 'official'
  OR (l.classification_v2 = 'legitimate' AND l.rule_v2 IN (${OWNERSHIP_RULES_V2.map((r) => `'${r}'`).join(", ")})))`;

const placeholders = (n: number) => Array.from({ length: n }, () => "?").join(", ");

function chunks<T>(xs: readonly T[], size = AUTOFILL_BIND_CHUNK): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < xs.length; i += size) out.push(xs.slice(i, i + size));
  return out;
}

interface BrandRow {
  id: string;
  name: string;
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
): Promise<{ ok: true; added: OfficialAppEntry[] } | { ok: false; error: "not_found" | "invalid_json" | "conflict" }> {
  for (let attempt = 0; attempt < 2; attempt++) {
    const row = await db.prepare("SELECT official_apps FROM brands WHERE id = ?")
      .bind(brandId).first<{ official_apps: string | null }>();
    if (!row) return { ok: false, error: "not_found" };
    const existing = parseOfficialApps(row.official_apps);
    if (!existing) return { ok: false, error: "invalid_json" };
    const { merged, added } = mergeOfficialApps(existing, additions);
    if (added.length === 0) return { ok: true, added };
    const res = await db.prepare(
      "UPDATE brands SET official_apps = ? WHERE id = ? AND COALESCE(official_apps, '') = ?",
    ).bind(JSON.stringify(merged), brandId, row.official_apps ?? "").run();
    if ((res.meta?.changes ?? 0) > 0) return { ok: true, added };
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
  candidates_written: number;
  brands_updated: number;
  /** Brands whose merge lost a compare-and-set twice or hold non-array JSON (nothing written for them). */
  brand_errors: Array<{ brand_id: string; error: string }>;
  sample: Array<{
    brand_id: string; brand_name: string; app_id: string; app_name: string;
    developer_name: string | null; decision: string; reason: string;
  }>;
}

/** New / re-applied official entries need the allowlist re-classify path (handlers/appStoreMonitor.ts). */
export type ReclassifyFn = (brandId: string, entries: readonly OfficialAppEntry[]) => Promise<void>;

export async function runOfficialAutofill(
  db: StoreDb,
  params: AutofillParams,
  reclassify: ReclassifyFn,
  nowMs: number = Date.now(),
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
    candidates_written: 0,
    brands_updated: 0,
    brand_errors: [],
    sample: [],
  };
  if (brandIds.length === 0) return result;

  const brands = new Map<string, BrandRow>();
  const listings: CandidateListing[] = [];
  const impersonation = new Set<string>();
  const existing = new Map<string, CandidateStatus>();
  for (const chunk of chunks(brandIds)) {
    const ph = placeholders(chunk.length);
    for (const r of (await db.prepare(`
      SELECT b.id, b.name, b.official_apps, ${TRUSTED_BRAND_CANONICAL_SQL} AS trusted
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
    for (const r of (await db.prepare(`
      SELECT DISTINCT brand_id, store, developer_id
      FROM app_store_listings
      WHERE brand_id IN (${ph}) AND developer_id IS NOT NULL
        AND ${BLOCKING_IMPERSONATION_SQL}
    `).bind(...chunk).all<{ brand_id: string; store: string; developer_id: string }>()).results ?? []) {
      impersonation.add(`${r.brand_id}\u0000${r.store}\u0000${r.developer_id}`);
    }
    for (const r of (await db.prepare(`
      SELECT brand_id, platform, app_id, status FROM app_store_official_candidates WHERE brand_id IN (${ph})
    `).bind(...chunk).all<{ brand_id: string; platform: string; app_id: string; status: CandidateStatus }>()).results ?? []) {
      existing.set(`${r.brand_id}\u0000${r.platform}\u0000${r.app_id}`, r.status);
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

  result.listings_scanned = listings.length;
  const perBrand = new Map<string, { auto: Array<{ listing: CandidateListing; evidence: Record<string, unknown> }>; review: Array<{ listing: CandidateListing; reason: ReviewReason; evidence: Record<string, unknown> }> }>();
  const seen = new Set<string>();
  for (const listing of listings) {
    const brand = brands.get(listing.brand_id);
    if (!brand) continue;
    const key = `${listing.brand_id}\u0000${listing.store.toLowerCase()}\u0000${listing.app_id}`;
    if (seen.has(key)) continue; // one candidate per (brand, platform, app_id)
    seen.add(key);
    const input: DecisionInput = {
      listing,
      brandTrusted: Number(brand.trusted) === 1,
      officialApps: parseOfficialApps(brand.official_apps) ?? [],
      impersonationHistory: !!listing.developer_id
        && impersonation.has(`${listing.brand_id}\u0000${listing.store}\u0000${listing.developer_id}`),
      oldest: listing.developer_id ? oldest.get(`${listing.store}\u0000${listing.developer_id}`) ?? null : null,
      existingStatus: existing.get(key) ?? null,
      nowMs,
    };
    const decision = decideOfficialCandidate(input);
    result.by_reason[decision.reason] = (result.by_reason[decision.reason] ?? 0) + 1;
    if (decision.action === "skip") {
      if (decision.reason === "already_official") result.skipped_already_official++;
      else result.skipped_already_decided++;
      continue;
    }
    const bucket = perBrand.get(listing.brand_id) ?? { auto: [], review: [] };
    perBrand.set(listing.brand_id, bucket);
    const evidence = candidateEvidence(input, decision);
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
    const stmts: D1PreparedStatement[] = [];
    if (bucket.auto.length > 0) {
      const merge = await mergeIntoBrandOfficialApps(db, brandId, bucket.auto.map((a) => entryForListing(a.listing)));
      if (!merge.ok) {
        result.brand_errors.push({ brand_id: brandId, error: merge.error });
      } else {
        if (merge.added.length > 0) {
          result.official_apps_added += merge.added.length;
          result.brands_updated++;
          await reclassify(brandId, merge.added);
        }
        for (const a of bucket.auto) {
          stmts.push(candidateInsert(db, a.listing, "auto_filled", "established_strict_developer", a.evidence));
        }
      }
    }
    for (const r of bucket.review) stmts.push(candidateInsert(db, r.listing, "pending", r.reason, r.evidence));
    for (const batch of chunks(stmts, 50)) {
      if (batch.length === 0) continue;
      const res = await db.batch(batch);
      for (const r of res) result.candidates_written += Number((r as D1Result).meta?.changes ?? 0);
    }
  }
  return result;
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
