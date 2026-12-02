/**
 * Server-derived iTunes search terms for the off-platform app-store runner
 * (`GET /api/internal/app-store/due` → `scripts/app-store-search.mjs`) and
 * the matching ingest check. The runner never chooses a term: the due
 * endpoint hands them out and the ingest recomputes the same set from the
 * brand row, so a runner can only post results for a term this file derives.
 *
 *   every brand                  → its bare name, exactly as stored (v1
 *                                  still alerts from these results, so it
 *                                  never loses the bare-name search while v2
 *                                  is shadow)
 *   generic, non-dominant brand  → plus ONE context term: "<name> <sector
 *                                  word>" when the sector has context terms
 *                                  (SECTOR_SEARCH_WORD), else the canonical
 *                                  domain's label when it is not the name
 *                                  ("jup" for Jupiter, jup.ag)
 *
 * At most MAX_APPSTORE_SEARCH_TERMS per brand. (The analyst's first choice
 * for a generic brand's context term — the official app's store name —
 * cannot arise: a brand with official_apps is dominant, and a dominant brand
 * is never generic.)
 *
 * Same-name brands (mozilla.com / mozilla.org) are searched once on the
 * group's primary row — see groupAppStoreSchedules for which rows may group.
 * The brand rows themselves are not changed.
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

/** The one context term of a GENERIC brand, or null when it has none (pure). */
export function genericContextTerm(
  brand: Pick<AppStoreBrandV2, "name" | "sector" | "canonical_domain">,
): string | null {
  const name = brand.name.trim().replace(/\s+/gu, " ");
  const words = normalizeText(name).split(" ");
  const word = SECTOR_SEARCH_WORD[(brand.sector ?? "").trim().toLowerCase()];
  if (word && !words.includes(word)) return `${name} ${word}`;
  const registered = brand.canonical_domain ? registeredDomain(`https://${brand.canonical_domain}`) : null;
  const label = (registered ?? "").split(".")[0] ?? "";
  // The label only adds something when it is not the name (or a word of it).
  if (label.length >= 3 && compactText(label) !== compactText(name) && !words.includes(label)) return label;
  return null;
}

/** The terms the due endpoint hands out for one prepared brand: the bare name first, then any context term. */
export function appStoreSearchTerms(prepared: Pick<PreparedAppStoreBrandV2, "brand" | "generic" | "dominant">): string[] {
  const terms = [prepared.brand.name];
  if (prepared.generic && !prepared.dominant) {
    const extra = genericContextTerm(prepared.brand);
    if (extra && extra !== prepared.brand.name) terms.push(extra);
  }
  return terms.slice(0, MAX_APPSTORE_SEARCH_TERMS);
}

/**
 * Exactly the terms an ingest may carry for this brand: what the due
 * endpoint hands out (always including the bare name, which is also the
 * single-term legacy shape). Recomputed from the brand row and its listing
 * evidence, never from the runner. The set CAN change between a due call
 * and its ingest — a Tranco import or a backfill can move the brand's rank,
 * sector or listing evidence — and the ingest then rejects the brand's
 * context term. That is self-healing: the brand was not written, its
 * schedule did not advance, so it is still due and the next due call hands
 * out the new set.
 */
export function allowedAppStoreSearchTerms(prepared: Pick<PreparedAppStoreBrandV2, "brand" | "generic" | "dominant">): Set<string> {
  return new Set(appStoreSearchTerms(prepared));
}

/**
 * Same-name grouping key, computed in JS (SQLite lower() / trim() are ASCII-
 * and space-only, so "ÖBB", "Škoda" or a no-break space would never match
 * there): NFKC, Unicode lowercase, any whitespace run (NBSP included) → one
 * space, trimmed.
 */
export function brandNameGroupKey(name: string): string {
  return name.normalize("NFKC").toLowerCase().replace(/\s+/gu, " ").trim();
}

const TIER_RANK: Readonly<Record<string, number>> = { customer: 0, monitored: 1 };

/** The row of a same-name group that gets the search results: customer, monitored, best Tranco rank, id. */
export function primaryBrandOf<T extends { id: string; tier?: string | null; tranco_rank?: number | null }>(group: readonly T[]): T {
  return [...group].sort((a, b) =>
    (TIER_RANK[a.tier ?? ""] ?? 2) - (TIER_RANK[b.tier ?? ""] ?? 2) ||
    (a.tranco_rank ?? Number.MAX_SAFE_INTEGER) - (b.tranco_rank ?? Number.MAX_SAFE_INTEGER) ||
    (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))[0]!;
}

/** One enabled app-store schedule row with what grouping needs. */
export interface AppStoreScheduleMember {
  id: string;
  name: string;
  tier: string | null;
  tranco_rank: number | null;
  /** This row's own schedule is due now. */
  due: boolean;
  /**
   * May share a search with same-name rows: a trusted canonical brand
   * (TRUSTED_BRAND_CANONICAL_SQL, never self_service / public_assess /
   * ai_attributed), that no org has claimed, and that is not on the
   * watchlist ONLY through anonymous self-service monitor requests (every
   * monitored_brands row added_by = 'self_service'; a staff-added row wins).
   * Anything else is searched alone, so an
   * anonymously created brand row can never become a group's primary and an
   * org-claimed brand never loses its own search.
   */
  groupable: boolean;
}

/**
 * Group the enabled schedule rows: groupable rows by brandNameGroupKey, every
 * other row on its own. Returns member id → its group (the group includes
 * the member).
 */
export function groupAppStoreSchedules(rows: readonly AppStoreScheduleMember[]): Map<string, AppStoreScheduleMember[]> {
  const byKey = new Map<string, AppStoreScheduleMember[]>();
  const out = new Map<string, AppStoreScheduleMember[]>();
  for (const r of rows) {
    if (!r.groupable) {
      out.set(r.id, [r]);
      continue;
    }
    const key = brandNameGroupKey(r.name);
    let list = byKey.get(key);
    if (!list) byKey.set(key, (list = []));
    list.push(r);
  }
  for (const list of byKey.values()) for (const r of list) out.set(r.id, list);
  return out;
}
