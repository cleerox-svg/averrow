-- Spam trap: fan-out grouping (fanout_key), actor IOCs, and stop planting on averrow.com.
--
-- 1. fanout_key — one spam run fans out across up to a dozen trap
--    addresses (prod 2026-10-03..12-01: 42 captures, ~5 campaigns). The key
--    is `stk_<16 hex>` of (normalised subject | sender registrable domain),
--    computed in code by deriveSpamTrapFanoutKey (lib/spam-trap-intel.ts).
--    NOT the same thing as phishing_pattern_signals.campaign_key (the W1
--    day-bucketed rollup key, migration 0257), hence the different name.
--    Rows captured before this migration keep NULL until re-keyed by
--    POST /api/spam-trap/reparse-auth.
--
-- 2. actor_iocs — JSON {reply_to, emails[], phones[], wallets{btc,eth,tron}}
--    (extractActorIocs, capped lists) so advance-fee / 419 scams with no URL
--    keep the actor's contact points. Staff-only evidence: never creates
--    threats or alerts. NULL when nothing was found.
--
-- spam_trap_captures is a core table (not a telemetry family), so there is
-- no migrations-telemetry/ mirror.

ALTER TABLE spam_trap_captures ADD COLUMN fanout_key TEXT;
ALTER TABLE spam_trap_captures ADD COLUMN actor_iocs TEXT;

CREATE INDEX IF NOT EXISTS idx_stc_fanout_key_captured
  ON spam_trap_captures(fanout_key, captured_at);

-- 3. averrow.com is not a trap mail domain: its MX is Google Workspace
--    (aspmx.l.google.com), which rejects unknown users (550), so every
--    averrow.com seed bounces and teaches list validators to drop it. The
--    Worker-routed trap domains are WORKER_ROUTED_MAIL_DOMAINS
--    (src/honeypot.ts): averrow.ca, trustradar.ca, lrxradar.com.
--    Pause the seed domain (auto-seeder reads status = 'active' only; the
--    planter also refuses non-routed domains in code) and retire its active
--    seed addresses (readRoster / seed counts read status = 'active').
--    No rows are deleted; 'paused' and 'retired' are the existing values
--    (handlers/seedDomains.ts VALID_STATUSES; seed-strategist prune).

UPDATE seed_domains
   SET status = 'paused',
       notes  = COALESCE(notes || ' | ', '') ||
                'paused by migration 0345: MX is Google Workspace, not Cloudflare Email Routing - seeds bounce'
 WHERE domain = 'averrow.com' AND status = 'active';

UPDATE seed_addresses
   SET status = 'retired'
 WHERE status = 'active'
   AND (lower(domain) = 'averrow.com' OR lower(address) LIKE '%@averrow.com');

