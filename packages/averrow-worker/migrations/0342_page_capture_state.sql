-- Migration 0342: page capture classification + scheduled re-captures
-- (docs/PHISH_PAGE_CAPTURE_SPEC_2026-10.md "Page state and re-captures").
--
-- Additive only: eight new nullable columns on page_captures and one partial
-- index. No data change — rows captured before this migration keep
-- page_state NULL (unclassified). page_captures is a CORE table (not part of
-- the telemetry families), so there is no migrations-telemetry/ mirror.
--
--   page_state          live_login | takedown | blocked | parked_or_empty |
--                       other | unreachable — decided at finalize time by
--                       lib/page-capture-state.ts classifyCapturePage /
--                       classifyCaptureFailure. NULL = unclassified (older
--                       rows, failures that are not a dead target).
--   page_state_reason   short machine reason (password_field, kit_match,
--                       cf_phishing_interstitial, suspension_notice, http_404,
--                       parking_page, …).
--   has_password_field  1/0 — a visible password input was on the page
--                       (NULL = the driver did not report).
--   credential_inputs   visible password + email/username-like inputs.
--   recapture_seq       0 = first capture of the threat, 1..3 = automatic
--                       re-captures (+6h / +24h / +72h from the first).
--   recapture_of        id of the capture this re-capture follows.
--   recapture_base_at   created_at of the chain's FIRST capture.
--   next_recapture_at   when the next re-capture is due (NULL = none); a
--                       bounded sweep at the start of every page_capture run
--                       turns due rows into new `queued` rows and clears it.

ALTER TABLE page_captures ADD COLUMN page_state TEXT;
ALTER TABLE page_captures ADD COLUMN page_state_reason TEXT;
ALTER TABLE page_captures ADD COLUMN has_password_field INTEGER;
ALTER TABLE page_captures ADD COLUMN credential_inputs INTEGER;
ALTER TABLE page_captures ADD COLUMN recapture_seq INTEGER NOT NULL DEFAULT 0;
ALTER TABLE page_captures ADD COLUMN recapture_of TEXT;
ALTER TABLE page_captures ADD COLUMN recapture_base_at TEXT;
ALTER TABLE page_captures ADD COLUMN next_recapture_at TEXT;

-- Due-sweep: `next_recapture_at IS NOT NULL AND next_recapture_at <= ?`
-- ORDER BY next_recapture_at. Partial, so it only holds the few rows with a
-- pending re-capture (at most one per threat, for ≤ 72 h).
CREATE INDEX IF NOT EXISTS idx_page_captures_recapture_due
  ON page_captures(next_recapture_at)
  WHERE next_recapture_at IS NOT NULL;
