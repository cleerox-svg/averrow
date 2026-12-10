import type { FeedModule } from "./types";

// ─── Ingest Feed Modules ────────────────────────────────────────
// Retired 2026-10-30 (dead upstreams, migration 0311): phishtank,
// phishstats, cryptoscamdb, talos_ips, c2_tracker. Their historical
// threats rows keep their source_feed labels; only ingestion is gone.
import { certstream } from "./certstream";
import { urlhaus } from "./urlhaus";
import { openphish } from "./openphish";
import { threatfox } from "./threatfox";
import { feodo } from "./feodo";
import { phishdestroy } from "./phishdestroy";
import { nrd_hagezi } from "./nrd_hagezi";
import { dshield } from "./dshield";
import { cins_army } from "./cins_army";
import { sslbl } from "./sslbl";
import { cloudflare_scanner } from "./cloudflare_scanner";
import { cloudflare_email } from "./cloudflare_email";
import { otx_alienvault } from "./otx_alienvault";
import { cisa_kev } from "./cisa_kev";
import { malwarebazaar } from "./malwarebazaar";
import { cisa_iran_iocs } from "./cisa_iran_iocs";

// ─── Ingest Feed Modules (continued) ────────────────────────────
import { blocklist_de } from "./blocklistde";
import { spamhaus_drop } from "./spamhausDrop";
import { tor_exit_nodes } from "./torExitNodes";
import { emerging_threats } from "./emergingThreats";
import { disposable_email } from "./disposableEmail";

// ─── Social Feed Modules ────────────────────────────────────────
import { reddit } from "./reddit";
import { github } from "./github";
import { telegram } from "./telegram";
import { mastodon } from "./mastodon";

// ─── Enrichment Feed Modules ────────────────────────────────────
import { surbl } from "./surbl";
import { virustotal } from "./virustotal";
import { google_safe_browsing } from "./googleSafeBrowsing";
import { spamhaus_dbl } from "./spamhausDbl";
import { abuseipdb } from "./abuseipdb";
import { circl_pdns } from "./circlPassiveDns";
import { greynoise } from "./greynoise";
import { seclookup } from "./seclookup";
import { pulsedive } from "./pulsedive";

// ─── Additional Ingest Feed Modules ────────────────────────────
import { c2_intel_feeds } from "./c2intelfeeds";
import { typosquat_scanner } from "./typosquat_scanner";

// ─── urlscan.io public search (restored 2026-12-10) ────────────
// Verdict-free query on public-submitter tags; our plan refuses
// every `verdicts.*` search field. See feeds/urlscanio.ts.
import { urlscanio } from "./urlscanio";

// ─── No-auth supplemental feeds ────────────────────────────────
// NIST NVD full CVE catalog (supplements CISA KEV with broader
// vuln coverage) + DigitalSide.it OSINT lists + TweetFeed
// (researcher-curated IOCs from X) + DataPlane (first-party
// honeypot mesh, attacker IPs by attack category).
import { nvd_cve } from "./nvd_cve";
import { digitalside_osint } from "./digitalside_osint";
import { tweetfeed } from "./tweetfeed";
import { dataplane } from "./dataplane";

// ─── Generic STIX/TAXII 2.1 Consumer ────────────────────────────
// One module shared across every TAXII-backed collection; each
// subscribed collection is a feed_configs row whose feed_name
// (e.g. taxii_otx, taxii_circl) dispatches to `taxii` below.
// See lib/taxii-client.ts + lib/stix-parser.ts for the wire +
// parse layers.
import { taxii } from "./taxii";

// ─── Advisory ingestion → named-threat catalog ──────────────────
// CISA / CISA-FBI joint advisories. Extracts named threats (PhaaS
// kits, malware families, campaigns) into named_threats so incoming
// indicators can be identified by name. See feeds/advisories.ts.
import { advisories } from "./advisories";

// ─── Feed-expansion Phase 1 (zero-key net-new feeds) ────────────
// IPsum (scored bad-IP aggregate), Phishing.Database (validated
// phishing domains), Scam-Blocklist (fresh scam/fraud domains), and
// EPSS (exploit-prediction scores → agent_outputs insight, like
// cisa_kev/nvd_cve). All free, no API key. See migration 0248.
import { ipsum } from "./ipsum";
import { phishing_database } from "./phishing_database";
import { scam_blocklist } from "./scam_blocklist";
import { epss } from "./epss";

// ─── Feed-expansion Phase 2 (no-key MISP-format OSINT) ──────────
// CIRCL OSINT (Luxembourg CERT) — free, no API key. NOT a TAXII feed
// (CIRCL/abuse.ch dropped TAXII); ingested via a purpose-built MISP
// manifest→event walker. See feeds/circl_osint.ts + migration 0249.
import { circl_osint } from "./circl_osint";

// ─── Platform context (non-IOC) ─────────────────────────────────
// Cloudflare Radar internet bot-traffic snapshots → bot_traffic_snapshots
// (migration 0290), served by GET /api/bot-traffic. Writes no threats and
// always reports itemsNew = 0 so it never triggers Sentinel.
import { cf_radar_bots } from "./cf_radar_bots";
// Spamhaus ASN-DROP → spamhaus_asn_drop reference table (migration 0327).
// ASN-level "criminal-operated / hijacked network" metadata; writes no
// threats and always reports itemsNew = 0 (never triggers Sentinel).
import { spamhaus_asn_drop } from "./spamhausAsnDrop";
// MISP Galaxy threat-actor cluster → actor_reference reference tables
// (migration 0334). Names/aliases only, never attribution; writes no
// threats and always reports itemsNew = 0 (never triggers Sentinel).
import { actor_reference } from "./actorReference";
// Infoblox Threat Intel published indicators -> infoblox_reference (migration
// 0336). Infoblox's actor/campaign labels as staff-only context; writes no
// threats and always reports itemsNew = 0 (never triggers Sentinel).
import { infoblox_reference } from "./infobloxReference";
// Cloudflare Email Routing events on the spam-trap zones that never reached
// the Worker (rejected / dropped / error / delivery failed) ->
// email_routing_events (migration 0346). Writes no threats and always
// reports itemsNew = 0 (never triggers Sentinel).
import { cf_email_routing } from "./cf_email_routing";

// ─── Free phishing feeds (2026-11-15, migrations 0330 / 0331) ───
// phishunt.io (CC0, hourly, brand-labelled URLs) and the CERT Polska
// Warning List (commercial use permitted; newest-first, watermark diff).
import { phishunt } from "./phishunt";
import { cert_polska } from "./certPolska";

/**
 * Registry mapping feed_name → FeedModule.
 * Keys match feed_configs.feed_name in the database.
 */
export const feedModules: Record<string, FeedModule> = {
  ct_logs: certstream,
  urlhaus,
  openphish,
  threatfox,
  feodo,
  phishdestroy,
  nrd_hagezi,
  dshield,
  cins_army,
  sslbl,
  cloudflare_scanner,
  cloudflare_email,
  otx_alienvault,
  cisa_kev,
  malwarebazaar,
  blocklist_de,
  spamhaus_drop,
  tor_exit_nodes,
  emerging_threats,
  disposable_email,
  c2_intel_feeds,
  typosquat_scanner,
  cisa_iran_iocs,

  // urlscan.io public search — submitter-tagged phishing / malicious scans.
  urlscanio,

  // Supplemental no-auth feeds — vulnerabilities
  // + researcher-curated IOCs + honeypot-derived attacker IPs.
  nvd_cve,
  digitalside_osint,
  tweetfeed,
  dataplane,

  // STIX/TAXII collections — all dispatch to the same generic
  // module; the per-collection params live in feed_configs columns.
  taxii_otx: taxii,

  // Advisory ingestion — populates the named-threat catalog.
  advisories,

  // Feed-expansion Phase 1 — zero-key net-new feeds.
  ipsum,
  phishing_database,
  scam_blocklist,
  epss,

  // Feed-expansion Phase 2 — no-key MISP-format OSINT.
  circl_osint,

  // Platform context — Cloudflare Radar bot traffic (no threats).
  cf_radar_bots,

  // Reference data — Spamhaus ASN-DROP (no threats).
  spamhaus_asn_drop,

  // Reference data — MISP Galaxy threat actors (no threats).
  actor_reference,

  // Reference data — Infoblox published indicators + labels (no threats).
  infoblox_reference,

  // Platform context — spam-trap mail Email Routing refused (no threats).
  cf_email_routing,

  // Free phishing feeds — phishunt.io + CERT Polska Warning List.
  phishunt,
  cert_polska,
};

/**
 * Enrichment feeds — run AFTER ingest feeds complete.
 * These query existing threats and add metadata/scores, rather than creating new threats.
 * Keys match feed_configs.feed_name where feed_type = 'enrichment'.
 */
/**
 * Social feeds — monitor social platforms for brand mentions.
 * These insert into social_mentions table (not threats directly).
 * Watchdog agent handles classification and escalation.
 * Keys match feed_configs.feed_name where feed_type = 'social'.
 */
export const socialModules: Record<string, FeedModule> = {
  reddit,
  github,
  telegram,
  mastodon,
};

export const enrichmentModules: Record<string, FeedModule> = {
  surbl,
  virustotal,
  google_safe_browsing,
  spamhaus_dbl,
  abuseipdb,
  circl_pdns,
  greynoise,
  seclookup,
  pulsedive,
};

/**
 * feed_configs rows that legitimately have no FeedModule: they are fed by
 * something other than runAllFeeds. certstream is written by the
 * CertStreamMonitor Durable Object (it updates feed_status itself).
 */
export const NON_MODULE_FEEDS: ReadonlySet<string> = new Set(["certstream"]);

/** True when a feed_configs row has something that can run it (a module, or NON_MODULE_FEEDS). */
export function isRunnableFeed(feedName: string): boolean {
  return findFeedModule(feedName) !== null || NON_MODULE_FEEDS.has(feedName);
}

/** Which registry a feed module lives in — decides how it is run. */
export type FeedModuleKind = "ingest" | "enrichment" | "social";

/**
 * One lookup across the three registries (ingest, enrichment, social), in
 * that order. The single place a caller resolves a feed_name to its module
 * when it may be any kind (the manual trigger, POST /api/feeds/:id/trigger);
 * before 2026-12-01 that route read `feedModules` only and answered 501 for
 * every enrichment / social feed. Own-property lookups, so a feed_name such
 * as "constructor" never resolves to an Object.prototype member.
 */
export function findFeedModule(feedName: string): { kind: FeedModuleKind; mod: FeedModule } | null {
  const registries: Array<[FeedModuleKind, Record<string, FeedModule>]> = [
    ["ingest", feedModules],
    ["enrichment", enrichmentModules],
    ["social", socialModules],
  ];
  for (const [kind, registry] of registries) {
    if (Object.prototype.hasOwnProperty.call(registry, feedName)) {
      const mod = registry[feedName];
      if (mod) return { kind, mod };
    }
  }
  return null;
}
