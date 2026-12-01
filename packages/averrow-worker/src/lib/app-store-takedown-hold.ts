// App-store takedown hold — owner decision 2026-12-01.
//
// The first live app-store monitoring run (2026-12-01) raised 283
// app-store impersonation alerts, mostly false positives: brands' own apps
// published under their legal entity, and common-word brand-name
// collisions. Until app-store classification is proven solid, Sparrow
// must not act on it:
//   - Phase C2 (`createTakedownsFromAppStoreImpersonations`) drafts nothing
//     and reads nothing;
//   - Phase G (auto-submit) and Phase H (SLA follow-up) never claim, submit
//     or follow up a takedown whose `source_type` or `module_key` is
//     'app_store' (excluded in their candidate SQL, re-checked per row).
// Existing app-store drafts are left untouched (they stay drafts). The
// staff hand-submit (`POST /api/admin/takedowns/:id/submit`) is a human
// action and is deliberately NOT held.
//
// Lifting the hold (flipping this to false) needs the owner's explicit OK.
export const APP_STORE_TAKEDOWNS_HELD: boolean = true;

/**
 * Constant SQL predicate excluding app-store takedowns from an automated
 * candidate query over `takedown_requests tr`. Contains no caller data.
 * NULL-safe: a row with a NULL source_type / module_key is NOT excluded.
 */
export const APP_STORE_HOLD_EXCLUDE_SQL =
  "AND COALESCE(tr.source_type, '') <> 'app_store' AND COALESCE(tr.module_key, '') <> 'app_store'";

/** True when a takedown row is an app-store takedown (either column). */
export function isAppStoreTakedown(row: { source_type?: string | null; module_key?: string | null }): boolean {
  return row.source_type === "app_store" || row.module_key === "app_store";
}
