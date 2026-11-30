// The single org-deactivation filter (alias `o` = organizations).
//
// A dependency-free leaf so data-path modules (notification fan-out, digest,
// org events, Sparrow, the abuse-mailbox responder) can share it without
// importing lib/active-org.ts, which pulls in middleware/auth for
// `isPlatformStaff`. lib/active-org.ts re-exports it; import from either.

/** `o.status = 'active'` — requires `organizations` aliased as `o` in scope. */
export const ACTIVE_ORG_SQL = "o.status = 'active'";

/**
 * `<col> IS NULL OR <col> is an active org` — for rows tagged with an
 * optional org (e.g. `notifications.org_id`). `orgIdColumn` is a code
 * constant (a qualified column name), never request input. The subquery
 * aliases `organizations` as `o`, so the outer query must not rely on its
 * own `o` inside this fragment.
 */
export function orgIdNullOrActiveSql(orgIdColumn: string): string {
  return `(${orgIdColumn} IS NULL OR EXISTS (SELECT 1 FROM organizations o WHERE o.id = ${orgIdColumn} AND ${ACTIVE_ORG_SQL}))`;
}
