// backlog_history series that Flight Control no longer writes.
//
// FC prunes backlog_history to 7 days, so a retired series' old samples
// linger for up to a week. Readers (diagnostics `backlog_trends`, the
// pipeline-status cards) skip these names so a stale value is never shown
// as a live backlog.
//
//   gsb — the google_safe_browsing feed's 7-day unchecked count, retired
//         2026-12. Eligible threats arrive far faster than the Web Risk free
//         tier can check them, so that set never drains: it is coverage, not
//         a queue. The feed is paced against its monthly allowance instead
//         (lib/web-risk-lookup.ts webRiskAllowancePace).
export const RETIRED_BACKLOG_SERIES: ReadonlySet<string> = new Set(["gsb"]);
