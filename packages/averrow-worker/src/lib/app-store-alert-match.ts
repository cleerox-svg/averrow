/**
 * app_store_impersonation alert → app_store_listings row. ONE definition,
 * shared by the v2 shadow report (handlers/appStoreV2Shadow.ts) and the
 * alert cleanup tool (lib/app-store-alert-cleanup.ts), so they cannot drift.
 *
 * The alert's source_id is tried first. Alerts raised before the scanner's
 * listing-id fix point at a listing id that never existed, so the fallback is
 * (brand_id, store, app_id) from details — store defaults to 'ios' (the only
 * store the scanner has ever searched). (brand_id, store, app_id) is the
 * unique key idx_app_store_listings_uniq, so the details match is one row at
 * most for a given store.
 *
 * Every helper takes the alerts-table alias and returns an SQL expression
 * with no binds.
 */

/** details.store, or NULL when details is missing / not JSON / has none. */
export function alertDetailStoreSql(a: string): string {
  return `CASE WHEN json_valid(${a}.details) THEN json_extract(${a}.details, '$.store') END`;
}

/** details.app_id as TEXT (the iTunes trackId is stored as a JSON number). */
export function alertDetailAppIdSql(a: string): string {
  return `CASE WHEN json_valid(${a}.details) THEN CAST(json_extract(${a}.details, '$.app_id') AS TEXT) END`;
}

/**
 * The listing the alert's source_id names, or NULL when none exists. The
 * listing must belong to the alert's brand: a source_id that names another
 * brand's listing is not this alert's listing (treated like an orphan).
 */
export function listingBySourceSql(a: string): string {
  return `(SELECT l.id FROM app_store_listings l WHERE l.id = ${a}.source_id AND l.brand_id = ${a}.brand_id)`;
}

/** The listing matched by (brand_id, details.store ?? 'ios', details.app_id). */
export function listingByDetailsSql(a: string): string {
  return `(SELECT l.id FROM app_store_listings l
            WHERE l.brand_id = ${a}.brand_id
              AND l.store = COALESCE(${alertDetailStoreSql(a)}, 'ios')
              AND l.app_id = ${alertDetailAppIdSql(a)})`;
}

/**
 * Listings of the alert's brand with details.app_id in ANY store. Used only
 * to call a store-less details match ambiguous (> 1): the 'ios' default is a
 * guess there, so the cleanup tool refuses to act on it.
 */
export function listingsAnyStoreCountSql(a: string): string {
  return `(SELECT COUNT(*) FROM app_store_listings l
            WHERE l.brand_id = ${a}.brand_id
              AND l.app_id = ${alertDetailAppIdSql(a)})`;
}

/** The alert's listing: source_id first, else the details match. */
export function resolvedListingIdSql(a: string): string {
  return `COALESCE(${listingBySourceSql(a)}, ${listingByDetailsSql(a)})`;
}

/**
 * The alert's listing for a WRITE: source_id first, else the details match
 * — but NULL when that details match is store-less and the brand has the
 * app_id in more than one store (the 'ios' default is a guess there). The
 * cleanup tool's collapse / retriage act only on this; relink applies the
 * same exclusion in code. The read-only shadow report keeps
 * resolvedListingIdSql.
 */
export function unambiguousListingIdSql(a: string): string {
  return `COALESCE(${listingBySourceSql(a)},
    CASE WHEN ${alertDetailStoreSql(a)} IS NULL AND ${listingsAnyStoreCountSql(a)} > 1 THEN NULL
         ELSE ${listingByDetailsSql(a)} END)`;
}
