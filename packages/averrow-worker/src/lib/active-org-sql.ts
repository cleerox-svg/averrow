// The single org-deactivation filter (alias `o` = organizations).
//
// A dependency-free leaf so data-path modules (notification fan-out, digest,
// org events, Sparrow, the abuse-mailbox responder) can share it without
// importing lib/active-org.ts, which pulls in middleware/auth for
// `isPlatformStaff`. lib/active-org.ts re-exports it; import from either.

/** `o.status = 'active'` — requires `organizations` aliased as `o` in scope. */
export const ACTIVE_ORG_SQL = "o.status = 'active'";
