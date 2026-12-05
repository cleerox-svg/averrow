// Averrow — page capture classification + re-capture schedule
// (docs/PHISH_PAGE_CAPTURE_SPEC_2026-10.md "Page state and re-captures",
// migration 0342).
//
// Pure functions only (no D1, no browser): lib/page-capture.ts calls them at
// finalize time and stores the result in page_captures.page_state /
// page_state_reason / next_recapture_at.
//
// The goal is to tell the INITIAL fake login screen (the primary evidence)
// apart from what a later or cloaked visit shows: a takedown notice, an
// anti-bot wall / decoy, a parking lander, or nothing at all. Phrase matching
// is plain `.includes` over bounded, lowercased text — never a regex over
// attacker-controlled input.

import { idpTenantLabel, isIdpVendorOfficialHost } from "./idp-impersonation";
import { registrableDomain } from "./registrable-domain";

export const PAGE_STATES = ["live_login", "takedown", "blocked", "parked_or_empty", "other", "unreachable"] as const;
export type PageState = (typeof PAGE_STATES)[number];

/**
 * Takedown reasons that are DEFINITIVE proof the kit is gone: a provider's
 * phishing interstitial or a suspension notice. An HTTP 404 / 410 / 451
 * (`http_<status>`) is still classified `takedown` for display, but it is NOT
 * definitive — cloaking kits answer scanners with a 404 — so it never ends a
 * re-capture chain.
 */
export const DEFINITIVE_TAKEDOWN_REASONS: readonly string[] = ["cf_phishing_interstitial", "suspension_notice"];

/**
 * live_login reasons: a visible password field or an IOK kit match. Only
 * these make a capture `live_login` (2026-12-03). An email / username box on
 * its own is `other` with reason `identity_field` (IDENTITY_ONLY_REASON): 10
 * of 13 such captures in the first 24 h were for-sale landers, IT-support
 * sites, portfolios and newsletter boxes. Rows classified before that change
 * still read `live_login` / `identity_field` in D1 and are normalised on read
 * (effectivePageState) — no migration.
 */
export const STRONG_LIVE_REASONS: readonly string[] = ["password_field", "kit_match"];

/** page_state_reason of an identity-only page (`other`; legacy rows `live_login`). */
export const IDENTITY_ONLY_REASON = "identity_field";
/** page_state_reason of a capture that ended on a genuine IdP vendor sign-in
 *  page on another registrable domain (`other`). */
export const OFFICIAL_IDP_REDIRECT_REASON = "redirected_to_official_idp";
/** page_state_reason of a domain-marketplace / for-sale page (`parked_or_empty`). */
export const DOMAIN_FOR_SALE_REASON = "domain_for_sale";
/**
 * page_state_reason of a real login form (visible password field) that shows
 * NO impersonation evidence (`other`, 2026-12-05): the page names neither the
 * threat's target brand nor the impersonated IdP vendor, and no kit rule
 * matched — a self-hosted VPN portal, webmail, a SaaS tenant's own sign-in.
 * Evidence-eligible (it may still be the kit), ranks just above
 * identity_field, never ends the re-capture chain.
 */
export const LOGIN_PAGE_REASON = "login_page";

/** True for a STRONG live_login (password field / kit match) — the only kind
 *  that ends the chain, wins the primary slot or upgrades linked evidence. */
export function isStrongLive(state: string | null | undefined, reason: string | null | undefined): boolean {
  return state === "live_login" && STRONG_LIVE_REASONS.includes(reason ?? "");
}

/**
 * The state a stored row should be READ as. Captures classified before
 * 2026-12-03 stored an identity-only page as `live_login` / `identity_field`;
 * they read as `other` now, exactly like a new identity-only capture. Every
 * other state is returned unchanged.
 */
export function effectivePageState<S extends string | null>(state: S, reason: string | null | undefined): S | "other" {
  return state === "live_login" && reason === IDENTITY_ONLY_REASON ? "other" : state;
}

/** SQL twin of isStrongLive over an alias (`pc.`). */
export function strongLiveSql(alias: string): string {
  return `(${alias}page_state = 'live_login' AND ${alias}page_state_reason IN (${STRONG_LIVE_REASONS.map((x) => `'${x}'`).join(", ")}))`;
}

const sqlList = (xs: readonly string[]): string => xs.map((x) => `'${x}'`).join(", ");

/** True when a capture ends its threat's re-capture chain: a STRONG
 *  live_login (we have the kit) or a definitive takedown. */
export function endsRecaptureChain(state: PageState | null, reason: string | null): boolean {
  if (reason === null) return false;
  if (state === "live_login") return isStrongLive(state, reason);
  return state === "takedown" && DEFINITIVE_TAKEDOWN_REASONS.includes(reason);
}

/** SQL twin of endsRecaptureChain over a page_captures alias (`o.`). */
export function chainTerminalSql(alias: string): string {
  return `(${strongLiveSql(alias)}` +
    ` OR (${alias}page_state = 'takedown' AND ${alias}page_state_reason IN (${sqlList(DEFINITIVE_TAKEDOWN_REASONS)})))`;
}

/**
 * True when a capture's screenshot must never be linked as takedown evidence:
 * a takedown notice, a dead target, a parking / lander / for-sale page, or a
 * redirect to the vendor's GENUINE sign-in page (`other` /
 * `redirected_to_official_idp` — like the off-site decoy, the screenshot is
 * the vendor's page, not the kit). An `empty_page` is evidence-NEUTRAL (a kit
 * whose login lives in an iframe or renders late can read as near-empty), so
 * it may still be linked.
 */
export function isNonEvidence(state: string | null | undefined, reason: string | null | undefined): boolean {
  if (state === "takedown" || state === "unreachable") return true;
  if (state === "other" && reason === OFFICIAL_IDP_REDIRECT_REASON) return true;
  return state === "parked_or_empty" && reason !== "empty_page";
}

/** SQL twin of isNonEvidence over an alias: true when the row MAY be evidence. */
export function evidenceEligibleSql(alias: string): string {
  return `((IFNULL(${alias}page_state, '') NOT IN ('takedown', 'unreachable', 'parked_or_empty')` +
    ` OR (${alias}page_state = 'parked_or_empty' AND IFNULL(${alias}page_state_reason, '') = 'empty_page'))` +
    ` AND NOT (IFNULL(${alias}page_state, '') = 'other' AND IFNULL(${alias}page_state_reason, '') = '${OFFICIAL_IDP_REDIRECT_REASON}'))`;
}

/**
 * Preference rank of a capture as the MAIN evidence (lower wins), shared by
 * the detail's primary selection (page-capture.ts selectPrimaryCapture) and
 * the takedown catch-up order (CATCHUP_ORDER_SQL) so both pick the same
 * capture:
 *   0 strong live_login (earliest wins; every other rank: newest wins)
 *   1 captured, usable and not one of the reasons below (unclassified,
 *     iframe_content, empty_page is NOT here — see 6)
 *   2 login_page (a real login form, no impersonation evidence)
 *   3 identity_field (incl. legacy live_login / identity_field rows)
 *   4 plain other / rendered
 *   5 redirected_to_official_idp (never takedown evidence; shown only as a
 *     last resort among rendered pages)
 *   6 anything else: not `captured` (blocked status), or a blocked /
 *     parked_or_empty / takedown / unreachable page
 */
export function primaryRank(status: string | null | undefined, state: string | null | undefined, reason: string | null | undefined): number {
  if (isStrongLive(state, reason)) return 0;
  if (status !== "captured") return 6;
  if (state === "blocked" || state === "parked_or_empty" || state === "takedown" || state === "unreachable") return 6;
  if (reason === LOGIN_PAGE_REASON) return 2;
  if (reason === IDENTITY_ONLY_REASON) return 3;
  if (reason === "rendered") return 4;
  if (reason === OFFICIAL_IDP_REDIRECT_REASON) return 5;
  return 1;
}

/** SQL twin of primaryRank over an alias (`pc.`). */
export function primaryRankSql(alias: string): string {
  return `(CASE WHEN ${strongLiveSql(alias)} THEN 0` +
    ` WHEN ${alias}status <> 'captured' THEN 6` +
    ` WHEN IFNULL(${alias}page_state, '') IN ('blocked', 'parked_or_empty', 'takedown', 'unreachable') THEN 6` +
    ` WHEN ${alias}page_state_reason = '${LOGIN_PAGE_REASON}' THEN 2` +
    ` WHEN ${alias}page_state_reason = '${IDENTITY_ONLY_REASON}' THEN 3` +
    ` WHEN ${alias}page_state_reason = 'rendered' THEN 4` +
    ` WHEN ${alias}page_state_reason = '${OFFICIAL_IDP_REDIRECT_REASON}' THEN 5` +
    ` ELSE 1 END)`;
}

/** Hours after the FIRST capture of a threat at which automatic re-captures
 *  1, 2 and 3 are due. */
export const RECAPTURE_OFFSETS_HOURS: readonly number[] = [6, 24, 72];
/** Minimum gap between a capture finishing and its re-capture being due. */
export const RECAPTURE_MIN_GAP_HOURS = 3;
/** A FIRST capture whose target was dead (`unreachable` / dead_target) gets
 *  ONE re-check at this offset instead of the full chain (2026-12-05: 243 of
 *  ~715 first captures were dead; most stay dead, a few NRD-style domains
 *  come alive a day later). */
export const DEAD_TARGET_RECHECK_HOURS = 24;

/** Must equal page-capture.ts OFFSITE_REDIRECT_WALL (kept here so this module
 *  has no import cycle). */
const OFFSITE_WALL = "offsite_redirect";

const MAX_TITLE_CHARS = 1024;
const MAX_BODY_CHARS = 8192;
/** Visible text at or below this many non-space characters, with no form and
 *  no input, reads as an empty page. */
const EMPTY_TEXT_MAX = 40;

/**
 * Cloudflare's phishing interstitial (served with HTTP 403 in front of a
 * hostname Cloudflare flagged): title "Suspected Phishing | Cloudflare",
 * heading "Warning: Suspected Phishing Site Ahead!", and the line that the
 * link "has been flagged as phishing". Proof the provider acted — a takedown,
 * never an anti-bot wall. Matched ONLY on a page with no credential input (a
 * lure titled "Suspected phishing attempt detected – verify your account"
 * with a password box is a kit), and only on Cloudflare's own shape: the
 * title phrase together with a "| Cloudflare" title suffix or HTTP 403, or
 * one of Cloudflare's body sentences.
 */
export const CF_PHISHING_TITLE_PHRASES: readonly string[] = ["suspected phishing"];
export const CF_TITLE_SUFFIX = "| cloudflare";
export const CF_PHISHING_BODY_PHRASES: readonly string[] = [
  "suspected phishing site ahead",
  "this link has been flagged as phishing",
  "this website has been reported for potential phishing",
];

/**
 * Registrar / host suspension and removal notices. Matched in the title OR the
 * visible text. Deliberately specific: a lure page saying "your account has
 * been suspended — sign in to restore it" carries a credential field and is
 * classified live_login before this list is consulted.
 */
export const SUSPENSION_PHRASES: readonly string[] = [
  "this domain has been suspended",
  "this domain is suspended",
  "domain has been suspended",
  "this account has been suspended",
  "this site has been suspended",
  "this website has been suspended",
  "website is suspended",
  "site has been suspended",
  "this site has been disabled",
  "this website has been disabled",
  "has been disabled for violating",
  "this site has been taken down",
  "this website has been taken down",
  "has been removed for violating",
  "suspended due to phishing",
  "suspended for phishing",
  "domain has been blocked due to abuse",
  "this domain has been disabled",
];
/** Short generic notices — only trusted in the TITLE (in body text they are
 *  common lure wording). */
export const SUSPENSION_TITLE_PHRASES: readonly string[] = [
  "account suspended",
  "site suspended",
  "website suspended",
  "domain suspended",
  "suspended domain",
  "site disabled",
];

/** HTTP statuses that, with no credential field, mean the page is gone. */
export const TAKEDOWN_HTTP_STATUSES: readonly number[] = [404, 410, 451];

/**
 * Domain-for-sale wording (title or visible text) → `parked_or_empty` /
 * `domain_for_sale`, ONLY on a page with no password field and — when the
 * page has an identity input — only for "<host> is for sale"
 * (isForSaleText). A shop listing's "Make an offer" counts only with
 * "domain" or the host within OFFER_PROXIMITY_CHARS
 * (FOR_SALE_WITH_DOMAIN_PHRASES).
 */
export const FOR_SALE_PHRASES: readonly string[] = [
  "domain is for sale",
  "domain may be for sale",
  "buy this domain",
  "get a price in 24 hours",
];
export const FOR_SALE_WITH_DOMAIN_PHRASES: readonly string[] = ["make an offer"];

/**
 * Domain marketplace / aftermarket / parking-network hosts. A capture whose
 * FINAL host is one of these (or a subdomain of one) is a sale lander, never
 * the kit. GoDaddy is listed separately: only its aftermarket surfaces
 * (forsale.godaddy.com, godaddy.com/domainsearch…, /forsale…) — the rest of
 * godaddy.com is the registrar's own site, and godaddysites.com is tenant
 * hosting.
 */
export const DOMAIN_MARKETPLACE_HOSTS: readonly string[] = [
  "afternic.com", "sedo.com", "dan.com", "hugedomains.com", "atom.com", "squadhelp.com",
  "undeveloped.com", "bodis.com", "parkingcrew.net", "sav.com", "forsale.godaddy.com",
];
const GODADDY_HOST = "godaddy.com";
const GODADDY_SALE_PATHS: readonly string[] = ["/domainsearch", "/forsale", "/domain-search"];

/** Parking / placeholder / default-server pages (title or visible text). */
export const PARKED_PHRASES: readonly string[] = [
  "domain parking",
  "parked free",
  "parked domain",
  "this domain is parked",
  "related searches",
  "future home of",
  "coming soon",
  "under construction",
  "welcome to nginx",
  "apache2 ubuntu default page",
  "apache2 debian default page",
  "it works!",
  "default web site page",
  "web server's default page",
  "domain not configured",
  "website coming soon",
];
/** Final-URL paths of the common parking landers (e.g. `/lander`). */
const PARKED_PATHS: readonly string[] = ["/lander", "/park", "/parked"];

export interface PageStateInput {
  httpStatus: number | null;
  title: string;
  bodyText: string;
  formActions: string[];
  finalUrl: string | null;
  /** detectAntiBotWall's verdict (offsite_redirect | cf_challenge | blank_page | null). */
  antiBotWall: string | null;
  /** Visible password inputs (null = the driver did not report). */
  passwordFields: number | null;
  /** Visible email / username-like inputs (null = not reported). */
  identityInputs: number | null;
  /** An identity input sits inside a <form> that has its own submit control,
   *  or the page also shows a password field (two-step sign-in). */
  identityNearForm: boolean;
  /** Visible iframes of at least ~200×150 px (null = not reported). A page
   *  whose login lives in an iframe is never read as empty. */
  largeIframes?: number | null;
  /** An IOK phishing-kit rule matched the capture. */
  kitMatched: boolean;
  /** The URL the capture was asked to load (row.target_url). Needed for the
   *  official-IdP redirect rule; absent → that rule never fires. */
  targetUrl?: string | null;
  /** Who the threat says is being impersonated (its target brand, its IdP
   *  vendor), built at finalize time (lib/page-capture-impersonation.ts). A
   *  password field makes a capture live_login only when the page names one
   *  of these on a host that is not its own (pageShowsImpersonation) or a kit
   *  rule matched. Absent / no targets = no impersonation evidence. */
  impersonation?: ImpersonationContext | null;
}

/** One impersonation target: a brand or an IdP vendor. */
export interface ImpersonationTarget {
  kind: "brand" | "idp";
  /** Lowercased names counted in the title or the host of a form that posts
   *  OFF the page's own host — and, for a BRAND target only, the visible
   *  text. An IdP vendor named only in body text ("Continue with Google",
   *  "Sign in with Microsoft") is a federated-login button on a genuine
   *  page, not evidence. */
  names: string[];
  /** Lowercased names counted only in the title (short names such as "dhl",
   *  which in body text are too often part of something else). */
  titleNames: string[];
  /** A BRAND target whose names count like an IdP vendor's: title or
   *  off-site form host only, never body text (the brand IS the threat's
   *  IdP vendor — "Continue with Google" on a genuine login). */
  noBody?: boolean;
  /** The target's own hosts (registrable domains or hosts). A final page on
   *  one of them (or a subdomain) is the real thing, not an impersonation. */
  officialHosts: string[];
  /** IdP vendor: its own sign-in infrastructure (isOfficialIdpSignInHost /
   *  isIdpVendorOfficialHost) also counts as official. */
  idpVendor?: boolean;
}

export interface ImpersonationContext {
  targets: ImpersonationTarget[];
}

export interface PageStateVerdict {
  state: PageState;
  /** Short machine reason, e.g. `password_field`, `cf_phishing_interstitial`, `http_404`. */
  reason: string;
}

/** Characters that continue a word for the impersonation name match. */
function isWordChar(c: string | undefined): boolean {
  return c !== undefined && ((c >= "a" && c <= "z") || (c >= "0" && c <= "9"));
}

/**
 * Federated / social sign-in button phrases: an occurrence of a brand name
 * directly after one of these ("Continue with Google", "Sign in with Apple",
 * "Log in with Facebook") is a third-party login button on a genuine page,
 * not impersonation. Lowercased; matched against the text just before the
 * name with whitespace collapsed.
 */
export const FEDERATED_SIGNIN_PHRASES: readonly string[] = [
  "sign in with", "sign-in with", "signin with", "log in with", "log-in with", "login with",
  "continue with", "sign up with", "sign-up with", "connect with",
];
/** Characters before an occurrence inspected for a federated phrase. */
const FEDERATED_WINDOW = 24;

function afterFederatedPhrase(text: string, at: number): boolean {
  const before = text.slice(Math.max(0, at - FEDERATED_WINDOW), at).replace(/\s+/g, " ").trimEnd();
  return FEDERATED_SIGNIN_PHRASES.some((p) => before.endsWith(p));
}

/** Like containsWord, but an occurrence right after a federated sign-in
 *  phrase (FEDERATED_SIGNIN_PHRASES) does not count. */
export function containsWordOutsideFederated(text: string, term: string): boolean {
  if (!term) return false;
  let i = text.indexOf(term);
  for (let n = 0; i !== -1 && n < 50; n++) {
    if (!isWordChar(text[i - 1]) && !isWordChar(text[i + term.length]) && !afterFederatedPhrase(text, i)) return true;
    i = text.indexOf(term, i + 1);
  }
  return false;
}

/** `term` occurs in `text` with no letter / digit directly before or after it
 *  ("pendo" in "sign in to pendo.io-test", not "pure" in "purevpn" nor
 *  "script" in "javascript"). Bounded plain indexOf — no regex over attacker
 *  text. */
export function containsWord(text: string, term: string): boolean {
  if (!term) return false;
  let i = text.indexOf(term);
  for (let n = 0; i !== -1 && n < 50; n++) {
    if (!isWordChar(text[i - 1]) && !isWordChar(text[i + term.length])) return true;
    i = text.indexOf(term, i + 1);
  }
  return false;
}

function includesAny(text: string, phrases: readonly string[]): boolean {
  for (const p of phrases) if (text.includes(p)) return true;
  return false;
}

function pathOf(url: string | null): string {
  if (!url) return "";
  try {
    return new URL(url).pathname.toLowerCase().replace(/\/+$/, "");
  } catch {
    return "";
  }
}

function parseUrl(url: string | null | undefined): URL | null {
  if (!url) return null;
  try {
    const u = new URL(url);
    return u.protocol === "http:" || u.protocol === "https:" ? u : null;
  } catch {
    return null;
  }
}

const hostOf = (u: URL): string => u.hostname.toLowerCase().replace(/\.+$/, "");
const onHost = (host: string, base: string): boolean => host === base || host.endsWith(`.${base}`);

/** True when the final URL is a domain marketplace / aftermarket page. */
export function isDomainMarketplaceUrl(finalUrl: string | null | undefined): boolean {
  const u = parseUrl(finalUrl);
  if (!u) return false;
  const host = hostOf(u);
  if (DOMAIN_MARKETPLACE_HOSTS.some((b) => onHost(host, b))) return true;
  if (host === GODADDY_HOST || host === `www.${GODADDY_HOST}`) {
    const path = u.pathname.toLowerCase();
    return GODADDY_SALE_PATHS.some((p) => path.startsWith(p));
  }
  return false;
}

/** Sign-in hosts of IdP vendors outside lib/idp-impersonation's lists:
 *  Google, and Zoho's account service incl. its regional data centres (a
 *  Zoho-hosted helpdesk / SDP portal bounces to it — 2026-12-05). */
export const EXTRA_OFFICIAL_SIGNIN_HOSTS: readonly string[] = [
  "accounts.google.com",
  "accounts.zoho.com", "accounts.zoho.eu", "accounts.zoho.in", "accounts.zoho.com.au",
  "accounts.zoho.jp", "accounts.zoho.com.cn", "accounts.zoho.sa", "accounts.zoho.uk",
  "accounts.zohocloud.ca",
];

/** Microsoft's own sign-in hosts, sovereign clouds included — the only
 *  Microsoft hosts the redirect rule accepts (not all of *.microsoft.com,
 *  which carries customer content). Also the Microsoft half of the consent
 *  plane (CONSENT_PLANE_HOSTS ⊆ official sign-in hosts). */
export const MICROSOFT_SIGNIN_HOSTS: readonly string[] = [
  "login.microsoftonline.com", "login.microsoftonline.us", "login.microsoftonline.de",
  "login.partner.microsoftonline.cn", "login.chinacloudapi.cn", "login.usgovcloudapi.net", "login.windows.net",
  "login.microsoft.com", "login.live.com", "account.live.com", "account.microsoft.com",
];
/** Microsoft identity / content domains: a host under one of these counts as
 *  official only when it is in MICROSOFT_SIGNIN_HOSTS. */
const MICROSOFT_DOMAINS: readonly string[] = [
  "microsoft.com", "microsoft.us", "microsoftonline.com", "microsoftonline-p.com", "microsoftonline.cn",
  "microsoftonline.us", "microsoftonline.de", "msauth.net", "msftauth.net", "msidentity.com", "live.com",
  "windows.net", "chinacloudapi.cn", "usgovcloudapi.net",
];
const isMicrosoftHost = (h: string): boolean => MICROSOFT_DOMAINS.some((b) => onHost(h, b));

/**
 * Multi-tenant consent planes: there an attacker can register an OAuth app of
 * their own, so a `client_id` on the final URL is an oauth_consent_phishing
 * landing (evidence), never "just the vendor's sign-in". Microsoft's identity
 * plane, Google accounts and Zoho accounts (any Zoho user can register an
 * OAuth client) — Okta / Auth0 / OneLogin / Ping client ids belong to the
 * tenant the page is on. Every EXTRA_OFFICIAL_SIGNIN_HOSTS entry is one.
 */
export const CONSENT_PLANE_HOSTS: readonly string[] = [...MICROSOFT_SIGNIN_HOSTS, ...EXTRA_OFFICIAL_SIGNIN_HOSTS];

/**
 * An IdP vendor's OWN sign-in infrastructure: isIdpVendorOfficialHost (okta.com
 * and its corp subdomains, pingone.*, duosecurity.com …) except that a
 * Microsoft host counts only when it is one of MICROSOFT_SIGNIN_HOSTS, plus
 * EXTRA_OFFICIAL_SIGNIN_HOSTS (accounts.google.com, accounts.zoho.*). NEVER a customer / attacker tenant on an IdP platform
 * (`*.okta.com`, `*.oktapreview.com`, `*.auth0.com` incl. regional,
 * `*.onelogin.com`, `*.forgeblocks.com`): free tenants carry custom
 * attacker login pages, so they go through the normal rules.
 */
export function isOfficialIdpSignInHost(host: string): boolean {
  const h = host.toLowerCase().replace(/\.+$/, "");
  if (!h) return false;
  if (EXTRA_OFFICIAL_SIGNIN_HOSTS.includes(h) || MICROSOFT_SIGNIN_HOSTS.includes(h)) return true;
  if (isMicrosoftHost(h)) return false;
  if (idpTenantLabel(h) !== null) return false;
  return isIdpVendorOfficialHost(h);
}

/** Two official hosts belong to the same vendor: same registrable domain, or
 *  both Microsoft. */
function sameVendor(a: string, b: string): boolean {
  if (a === b) return true;
  if (isMicrosoftHost(a) && isMicrosoftHost(b)) return true;
  return (registrableDomain(a) ?? a) === (registrableDomain(b) ?? b);
}

/** Every http(s) form action (resolved against the final URL; empty = the page
 *  itself) posts to the final host or the same vendor. A non-http(s) action
 *  (javascript:, data:) posts nowhere and is ignored; an unparseable one fails. */
function formsPostToVendor(formActions: readonly string[], fin: URL): boolean {
  const finHost = hostOf(fin);
  for (const raw of formActions.slice(0, 200)) {
    const a = (raw ?? "").trim();
    if (a === "") continue;
    let u: URL;
    try {
      u = new URL(a, fin);
    } catch {
      return false;
    }
    if (u.protocol !== "http:" && u.protocol !== "https:") continue;
    const h = hostOf(u);
    if (h === finHost) continue;
    if (!isOfficialIdpSignInHost(h) || !sameVendor(h, finHost)) return false;
  }
  return true;
}

/**
 * The capture was sent to the vendor's OWN sign-in page on another site: the
 * final host is official IdP sign-in infrastructure (isOfficialIdpSignInHost —
 * never a tenant), its registrable domain differs from the target's, every
 * form on the page posts to that host or the same vendor, and the final URL is
 * not an OAuth consent request on a multi-tenant consent plane
 * (CONSENT_PLANE_HOSTS + `client_id` — the oauth_consent_phishing landing
 * stays evidence and is classified as before). Example: a lookalike bouncing
 * to accounts.google.com/signin or login.okta.com. A redirect to a TENANT
 * (diligent.cloudflaresso.com → diligent.okta.com, an Okta login reached from
 * a lookalike) is NOT this rule: it is classified normally (a password field →
 * live_login).
 */
export function isOfficialIdpRedirect(
  targetUrl: string | null | undefined,
  finalUrl: string | null | undefined,
  formActions: readonly string[] = [],
): boolean {
  const fin = parseUrl(finalUrl);
  const tgt = parseUrl(targetUrl);
  if (!fin || !tgt) return false;
  const finHost = hostOf(fin);
  if (!isOfficialIdpSignInHost(finHost)) return false;
  const finReg = registrableDomain(finHost) ?? finHost;
  const tgtHost = hostOf(tgt);
  const tgtReg = registrableDomain(tgtHost) ?? tgtHost;
  if (finReg === tgtReg) return false;
  if (fin.searchParams.has("client_id") && CONSENT_PLANE_HOSTS.includes(finHost)) return false;
  return formsPostToVendor(formActions, fin);
}

/** Lowercased hostnames (no `www.`, no trailing dot) of the target and the
 *  final URL — a sale page names its own domain ("example.com is for sale"). */
function pageHostNames(targetUrl: string | null | undefined, finalUrl: string | null | undefined): string[] {
  const out: string[] = [];
  for (const raw of [targetUrl, finalUrl]) {
    const u = parseUrl(raw);
    if (!u) continue;
    const h = hostOf(u).replace(/^www\./, "");
    if (h.includes(".") && !out.includes(h)) out.push(h);
  }
  return out;
}

/** Characters that can continue a hostname (lowercased text). */
function isHostChar(c: string | undefined): boolean {
  return c !== undefined && ((c >= "a" && c <= "z") || (c >= "0" && c <= "9") || c === "-" || c === ".");
}

/** Max occurrences inspected per needle (bounded scan over attacker text). */
const MAX_OCCURRENCES = 50;
/** "make an offer" counts only with "domain" or the host within this many
 *  characters on either side. */
export const OFFER_PROXIMITY_CHARS = 80;

/**
 * Index of `host` in `text` as a whole hostname (not inside a longer one:
 * `ample.com` is not in "example.com"), at or after `from`; -1 if none.
 * Before it: start or a non-hostname character. After it: end, a
 * non-hostname character, or a `.` that ends the hostname (sentence end).
 * Plain indexOf — no regex over attacker text.
 */
function indexOfHost(text: string, host: string, from = 0): number {
  let i = text.indexOf(host, from);
  for (let n = 0; i !== -1 && n < MAX_OCCURRENCES; n++) {
    const before = i === 0 ? undefined : text[i - 1];
    const a = text[i + host.length];
    const afterOk = a === undefined || !isHostChar(a) || (a === "." && !isHostChar(text[i + host.length + 1]) && text[i + host.length + 1] !== ".");
    if (!isHostChar(before) && afterOk) return i;
    i = text.indexOf(host, i + 1);
  }
  return -1;
}

/** "<host> is for sale" with the host word-bounded. */
function hasHostForSale(text: string, hosts: readonly string[]): boolean {
  for (const h of hosts) {
    const needle = `${h} is for sale`;
    let i = text.indexOf(needle);
    for (let n = 0; i !== -1 && n < MAX_OCCURRENCES; n++) {
      if (i === 0 || !isHostChar(text[i - 1])) return true;
      i = text.indexOf(needle, i + 1);
    }
  }
  return false;
}

/** "make an offer" with "domain" or a word-bounded host within
 *  OFFER_PROXIMITY_CHARS on either side. */
function hasOfferNearDomain(text: string, hosts: readonly string[]): boolean {
  for (const phrase of FOR_SALE_WITH_DOMAIN_PHRASES) {
    let i = text.indexOf(phrase);
    for (let n = 0; i !== -1 && n < MAX_OCCURRENCES; n++) {
      const w = text.slice(Math.max(0, i - OFFER_PROXIMITY_CHARS), i + phrase.length + OFFER_PROXIMITY_CHARS);
      if (w.includes("domain") || hosts.some((h) => indexOfHost(w, h) !== -1)) return true;
      i = text.indexOf(phrase, i + 1);
    }
  }
  return false;
}

/**
 * Domain-anchored for-sale wording, by how much the page could be a kit:
 *   - page with an identity / credential input (`hasInputs`; the caller has
 *     already excluded a password field): ONLY "<target or final host> is for
 *     sale" (word-bounded) — a kit can carry a one-line "This domain may be
 *     for sale" to dodge evidence, so generic phrases do not count there;
 *   - page with no input: also FOR_SALE_PHRASES, and "make an offer" with
 *     "domain" or the host within OFFER_PROXIMITY_CHARS.
 * A shop clone's "Make an offer" (host only in its footer) or a car "is for
 * sale" never counts.
 */
function isForSaleText(title: string, body: string, hosts: readonly string[], hasInputs: boolean): boolean {
  if (hasHostForSale(title, hosts) || hasHostForSale(body, hosts)) return true;
  if (hasInputs) return false;
  if (includesAny(title, FOR_SALE_PHRASES) || includesAny(body, FOR_SALE_PHRASES)) return true;
  return hasOfferNearDomain(title, hosts) || hasOfferNearDomain(body, hosts);
}

/** The final host is the target's own (official host, or its own IdP
 *  sign-in infrastructure). */
function isTargetOwnHost(t: ImpersonationTarget, host: string): boolean {
  if (t.officialHosts.some((o) => o && onHost(host, o))) return true;
  return t.idpVendor === true && (isOfficialIdpSignInHost(host) || isIdpVendorOfficialHost(host));
}

/**
 * Impersonation evidence for a page with a login form: it names one of the
 * threat's impersonation targets (target brand / IdP vendor) in its title,
 * visible text (brand targets only, not `noBody`, and never right after a
 * federated sign-in phrase such as "continue with"; titleNames: title only)
 * or the host of a form that posts off the page's own host — the page's own host never counts, it is how the
 * threat was found — and the final host is not that target's own.
 */
export function pageShowsImpersonation(input: PageStateInput): boolean {
  const targets = input.impersonation?.targets ?? [];
  if (targets.length === 0) return false;
  const fin = parseUrl(input.finalUrl) ?? parseUrl(input.targetUrl);
  const finHost = fin ? hostOf(fin) : "";
  const ownHosts = new Set<string>();
  for (const raw of [input.targetUrl, input.finalUrl]) {
    const u = parseUrl(raw);
    if (u) ownHosts.add(hostOf(u));
  }
  const offsiteFormHosts: string[] = [];
  for (const raw of input.formActions.slice(0, 50)) {
    const a = (raw ?? "").trim();
    if (!a || !fin) continue;
    try {
      const u = new URL(a, fin);
      if (u.protocol !== "http:" && u.protocol !== "https:") continue;
      const h = hostOf(u);
      if (!ownHosts.has(h) && !offsiteFormHosts.includes(h)) offsiteFormHosts.push(h);
    } catch { /* unparseable action: no host */ }
  }
  const title = input.title.toLowerCase().slice(0, MAX_TITLE_CHARS);
  const body = input.bodyText.toLowerCase().slice(0, MAX_BODY_CHARS);
  for (const t of targets.slice(0, 10)) {
    if (finHost && isTargetOwnHost(t, finHost)) continue;
    for (const n of t.names.slice(0, 10)) {
      if (n.length < 3) continue;
      if (containsWord(title, n) || offsiteFormHosts.some((h) => containsWord(h, n))) return true;
      if (t.kind === "brand" && !t.noBody && containsWordOutsideFederated(body, n)) return true;
    }
    for (const n of t.titleNames.slice(0, 10)) {
      if (n.length >= 2 && containsWord(title, n)) return true;
    }
  }
  return false;
}

/** 2xx / 3xx final response, or no status at all (the page committed but the
 *  load event never fired — it still rendered). */
function renderedOk(status: number | null): boolean {
  return status === null || (status >= 200 && status < 400);
}

/** Cloudflare's phishing interstitial shape (see CF_PHISHING_* above). The
 *  caller has already checked that the page has no credential input. */
function isCfInterstitial(title: string, body: string, status: number | null): boolean {
  if (includesAny(body, CF_PHISHING_BODY_PHRASES)) return true;
  return includesAny(title, CF_PHISHING_TITLE_PHRASES) && (title.trimEnd().endsWith(CF_TITLE_SUFFIX) || status === 403);
}

/**
 * Classify one stored capture. Precedence (first match wins):
 *   1. off-site decoy redirect                               → blocked
 *   2. final host is a domain marketplace (any inputs — a
 *      marketplace's own login is never the kit)              → parked_or_empty (domain_for_sale)
 *   3. final page is the vendor's OWN sign-in infrastructure
 *      on another registrable domain, forms post to it
 *      (isOfficialIdpRedirect; never a tenant; not an OAuth
 *      consent request on a multi-tenant plane)              → other (redirected_to_official_idp)
 *   4. no credential input + Cloudflare phishing interstitial → takedown
 *   5. no wall + visible password field (ANY HTTP status —
 *      kits serve the login with 403 / 404 too):
 *        the page names an impersonation target off its own
 *        host (pageShowsImpersonation)                       → live_login (password_field)
 *        else an IOK kit match                               → live_login (kit_match)
 *        else (a real login, nobody impersonated)            → other (login_page)
 *   6. no wall + rendered OK + IOK kit match                  → live_login (kit_match)
 *   7. suspension / removal notice                            → takedown
 *   8. HTTP 404/410/451 with no credential field              → takedown (http_<status>, not definitive)
 *   9. anti-bot wall (cf_challenge / blank_page)              → blocked
 *  10. no password field + for-sale text (isForSaleText): with
 *      an identity input only "<host> is for sale"; with no
 *      input also the generic domain-anchored phrases         → parked_or_empty (domain_for_sale)
 *  11. parking phrase / lander path                           → parked_or_empty
 *  12. no wall + rendered OK + email/username input in a form
 *      with its own submit (or beside a password step)        → other (identity_field)
 *  13. near-empty page with no form, input or large iframe    → parked_or_empty (empty_page)
 *  14. anything else                                          → other
 * Parking / suspension text wins over an identity-only signal, never over a
 * password field or a kit match. An identity-only page is never live_login
 * (2026-12-03); nor is a password page without impersonation evidence
 * (2026-12-05: most CertStream lure-word hits were genuine VPN portals,
 * webmail and SaaS tenant sign-ins).
 */
export function classifyCapturePage(input: PageStateInput): PageStateVerdict {
  const title = input.title.toLowerCase().slice(0, MAX_TITLE_CHARS);
  const body = input.bodyText.toLowerCase().slice(0, MAX_BODY_CHARS);
  const wall = input.antiBotWall;
  const pw = Math.max(0, input.passwordFields ?? 0);
  const ident = Math.max(0, input.identityInputs ?? 0);
  const frames = Math.max(0, input.largeIframes ?? 0);

  if (wall === OFFSITE_WALL) return { state: "blocked", reason: OFFSITE_WALL };

  if (isDomainMarketplaceUrl(input.finalUrl)) return { state: "parked_or_empty", reason: DOMAIN_FOR_SALE_REASON };

  if (isOfficialIdpRedirect(input.targetUrl, input.finalUrl, input.formActions)) {
    return { state: "other", reason: OFFICIAL_IDP_REDIRECT_REASON };
  }

  if (pw === 0 && ident === 0 && isCfInterstitial(title, body, input.httpStatus)) {
    return { state: "takedown", reason: "cf_phishing_interstitial" };
  }

  if (wall === null && pw > 0) {
    if (pageShowsImpersonation(input)) return { state: "live_login", reason: "password_field" };
    if (input.kitMatched) return { state: "live_login", reason: "kit_match" };
    return { state: "other", reason: LOGIN_PAGE_REASON };
  }
  if (wall === null && renderedOk(input.httpStatus) && input.kitMatched) return { state: "live_login", reason: "kit_match" };

  if (includesAny(title, SUSPENSION_PHRASES) || includesAny(body, SUSPENSION_PHRASES) || includesAny(title, SUSPENSION_TITLE_PHRASES)) {
    return { state: "takedown", reason: "suspension_notice" };
  }

  if (input.httpStatus !== null && TAKEDOWN_HTTP_STATUSES.includes(input.httpStatus) && pw === 0 && ident === 0) {
    return { state: "takedown", reason: `http_${input.httpStatus}` };
  }

  if (wall) return { state: "blocked", reason: wall };

  if (pw === 0 && isForSaleText(title, body, pageHostNames(input.targetUrl, input.finalUrl), ident > 0)) {
    return { state: "parked_or_empty", reason: DOMAIN_FOR_SALE_REASON };
  }
  if (includesAny(title, PARKED_PHRASES) || includesAny(body, PARKED_PHRASES)) {
    return { state: "parked_or_empty", reason: "parking_page" };
  }
  const path = pathOf(input.finalUrl);
  if (PARKED_PATHS.some((p) => path === p || path.endsWith(p))) {
    return { state: "parked_or_empty", reason: "lander_path" };
  }

  if (renderedOk(input.httpStatus) && ident > 0 && input.identityNearForm) {
    return { state: "other", reason: IDENTITY_ONLY_REASON };
  }

  const visible = body.replace(/\s+/g, "").length;
  if (visible <= EMPTY_TEXT_MAX && input.formActions.length === 0 && pw === 0 && ident === 0 && frames === 0) {
    return { state: "parked_or_empty", reason: "empty_page" };
  }
  return { state: "other", reason: frames > 0 ? "iframe_content" : "rendered" };
}

/**
 * Error fragments of a dead target (the browser or our DNS pre-check could not
 * reach it at all). A timeout or a crash is NOT dead — the row's page_state
 * stays NULL.
 */
export const DEAD_TARGET_ERRORS: readonly string[] = [
  "err_name_not_resolved",
  "err_name_resolution_failed",
  "err_connection_reset",
  "err_connection_refused",
  "err_connection_closed",
  "err_connection_failed",
  "err_address_unreachable",
  "err_address_invalid",
  "err_empty_response",
  "target unresolvable",
  "navigation unresolvable",
];

/** page_state for a capture that ended `failed`: `unreachable` for a dead
 *  target, else null (timeouts, refusals, crashes stay unclassified). */
export function classifyCaptureFailure(error: string, refused: boolean): PageState | null {
  if (refused) return null;
  const e = error.toLowerCase().slice(0, 2000);
  return includesAny(e, DEAD_TARGET_ERRORS) ? "unreachable" : null;
}

export interface RecaptureInput {
  /** Manual captures never start or continue a chain. */
  requestedBy: string | null;
  /** 0 = the first capture, 1..3 = re-captures. */
  seq: number;
  /** The capture's state (null = failed but not a dead target, or unclassified). */
  state: PageState | null;
  /** page_state_reason — decides whether a `takedown` is definitive. */
  reason: string | null;
  /** When the threat's FIRST capture was created. */
  baseAt: Date;
  now: Date;
}

/**
 * When the next automatic re-capture is due, or null when the chain stops:
 * manual capture, live_login or a DEFINITIVE takedown (endsRecaptureChain —
 * an http_404/410/451 takedown keeps the schedule), or all three re-captures
 * spent. A dead target (`unreachable`) gets at most ONE re-check: a dead
 * first capture is re-checked at max(first capture + DEAD_TARGET_RECHECK_HOURS
 * (24 h), finish + RECAPTURE_MIN_GAP_HOURS), and a re-capture that finds the target dead ends the chain. Offsets already in the past are SKIPPED (a late first capture does
 * not fire its +6h and +24h re-captures back to back), and a due time is
 * never sooner than RECAPTURE_MIN_GAP_HOURS after `now` (the finish time).
 * The chain still holds at most three re-captures: offset index ≥ seq.
 */
export function nextRecaptureAt(input: RecaptureInput): Date | null {
  if (input.requestedBy !== null) return null;
  if (endsRecaptureChain(input.state, input.reason)) return null;
  const now = input.now.getTime();
  if (input.state === "unreachable") {
    // Dead target: one re-check of a dead FIRST capture, none after a
    // re-capture that found the target dead.
    if (Math.floor(input.seq) > 0) return null;
    // Always one re-check, even when the first capture finished after +24 h.
    const due = input.baseAt.getTime() + DEAD_TARGET_RECHECK_HOURS * 3_600_000;
    return new Date(Math.max(due, now + RECAPTURE_MIN_GAP_HOURS * 3_600_000));
  }
  for (let i = Math.max(0, Math.floor(input.seq)); i < RECAPTURE_OFFSETS_HOURS.length; i++) {
    const due = input.baseAt.getTime() + RECAPTURE_OFFSETS_HOURS[i]! * 3_600_000;
    if (due <= now) continue;
    return new Date(Math.max(due, now + RECAPTURE_MIN_GAP_HOURS * 3_600_000));
  }
  return null;
}
