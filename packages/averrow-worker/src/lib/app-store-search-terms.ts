/**
 * Server-derived iTunes search terms for the off-platform app-store runner
 * (`GET /api/internal/app-store/due` → `scripts/app-store-search.mjs`) and
 * the matching ingest check. The runner never chooses a term: the due
 * endpoint hands them out and the ingest recomputes the allowed set from the
 * brand row, so a runner can only post results for a term this file derives.
 *
 *   distinctive brand            → the brand name (as before)
 *   generic, non-dominant brand  → "<name> <sector word>" when the sector has
 *                                  context terms (SECTOR_SEARCH_WORD), plus
 *                                  the canonical domain's label when it is
 *                                  not the name ("jup" for Jupiter,
 *                                  jup.ag); with no sector, the label alone;
 *                                  with neither, the name (a probe search)
 *
 * At most MAX_APPSTORE_SEARCH_TERMS per brand. (The analyst's first choice
 * for a generic brand — the official app's store name — cannot arise: a
 * brand with official_apps is dominant, and a dominant brand is never
 * generic, so it searches its own name.)
 *
 * Same-name brands (mozilla.com / mozilla.org, windows.com / windows.net)
 * are searched once: the group's primary row (customer tier, then
 * monitored, then the best Tranco rank, then id) gets the results; the other
 * rows' schedules advance with it and they get no listings (no duplicate
 * alerts). The brand rows themselves are not changed.
 */

import {
  SECTOR_SEARCH_WORD,
  compactText,
  normalizeText,
  registeredDomain,
  type AppStoreBrandV2,
  type PreparedAppStoreBrandV2,
} from "./app-store-classifier-v2";

export const MAX_APPSTORE_SEARCH_TERMS = 2;

/** Search terms for a GENERIC brand (pure; needs no listing stats, so the ingest can recompute it). */
export function genericBrandSearchTerms(
  brand: Pick<AppStoreBrandV2, "name" | "sector" | "canonical_domain">,
): string[] {
  const name = brand.name.trim().replace(/\s+/gu, " ");
  const nameCompact = compactText(name);
  const out: string[] = [];
  const word = SECTOR_SEARCH_WORD[(brand.sector ?? "").trim().toLowerCase()];
  if (word && !normalizeText(name).split(" ").includes(word)) out.push(`${name} ${word}`);
  const registered = brand.canonical_domain ? registeredDomain(`https://${brand.canonical_domain}`) : null;
  const label = (registered ?? "").split(".")[0] ?? "";
  // The label only adds something when it is not the name (or a word of it).
  if (label.length >= 3 && compactText(label) !== nameCompact && !normalizeText(name).split(" ").includes(label)) {
    out.push(label);
  }
  return out.length > 0 ? out.slice(0, MAX_APPSTORE_SEARCH_TERMS) : [name];
}

/** The terms the due endpoint hands out for one prepared brand. */
export function appStoreSearchTerms(prepared: Pick<PreparedAppStoreBrandV2, "brand" | "generic" | "dominant">): string[] {
  if (prepared.generic && !prepared.dominant) return genericBrandSearchTerms(prepared.brand);
  return [prepared.brand.name];
}

/**
 * Every term an ingest may carry for this brand: the name and the generic
 * terms. Both, because the brand's genericness can change between the due
 * call and the ingest (an earlier chunk of the same run adds listings).
 * Recomputed from the brand row, never from the runner.
 */
export function allowedAppStoreSearchTerms(brand: Pick<AppStoreBrandV2, "name" | "sector" | "canonical_domain">): Set<string> {
  return new Set([brand.name, ...genericBrandSearchTerms(brand)]);
}

/** Same-name grouping key (the SQL twin is `lower(trim(name))`). */
export function brandNameGroupKey(name: string): string {
  return name.trim().toLowerCase();
}

const TIER_RANK: Readonly<Record<string, number>> = { customer: 0, monitored: 1 };

/** The row of a same-name group that gets the search results: customer, monitored, best Tranco rank, id. */
export function primaryBrandOf<T extends { id: string; tier?: string | null; tranco_rank?: number | null }>(group: readonly T[]): T {
  return [...group].sort((a, b) =>
    (TIER_RANK[a.tier ?? ""] ?? 2) - (TIER_RANK[b.tier ?? ""] ?? 2) ||
    (a.tranco_rank ?? Number.MAX_SAFE_INTEGER) - (b.tranco_rank ?? Number.MAX_SAFE_INTEGER) ||
    (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))[0]!;
}
