/**
 * App-store listings that live v1 never saw. While the v2 classifier is
 * shadow, an app only a context search term returned ("Compound crypto") is
 * stored for v2 alone, marked `classified_by = 'v2_shadow'` (with v1 columns
 * of a non-finding). It is not a finding a human should see: every reader
 * that lists or counts listings for people (tenant module, ops list / count /
 * overview, the app-store brand summary cube, global search) filters it out
 * with appStoreV1VisibleSql. Readers that already select only
 * impersonation / suspicious rows never see it (its classification is
 * 'unknown'). No row carried this marker before 2026-12-02, so the filter
 * changes nothing for earlier rows; once the bare-name search returns the
 * app, the v1 upsert sets classified_by = 'system' and the row is visible.
 */

export const APP_STORE_V2_SHADOW_ONLY = "v2_shadow";

/** SQL predicate: the listing is a v1 row (not stored for the v2 shadow only). `alias` = table alias, e.g. "al". */
export function appStoreV1VisibleSql(alias?: string): string {
  const col = alias ? `${alias}.classified_by` : "classified_by";
  return `COALESCE(${col}, '') <> '${APP_STORE_V2_SHADOW_ONLY}'`;
}
