/**
 * Brand matcher for the CertStream CT monitor (durableObjects/
 * CertStreamMonitor.ts). Pure; unit-tested in test/ct-brand-matcher.test.ts.
 *
 * Redesigned 2026-12-01 after measuring the calidog-era substring matcher on
 * real CT traffic: with the prod brand set it matched ~360 of every 1,000
 * unique certificates (workers.dev tenants via "workers", *.chatgpt.site,
 * *.workdaysuv.com, every `*.online` via "line", …). Now:
 *
 *   1. Brand set = the platform's typosquat scope (MONITORED_BRAND_PREDICATE_SQL,
 *      tier monitored/customer — CLAUDE.md §8 standing decision), keywords
 *      and rules from the NRD combosquat matcher (lib/nrd-brand-match.ts:
 *      buildBrandKeywords + BrandMatcher — distinctive keywords as delimited /
 *      lure-glued tokens, generic ones only beside a STRONG lure word,
 *      generic-word brands only via brandDetect.creditGenericBrand). Reused,
 *      not re-implemented; brand_keywords / aliases are not used (the NRD
 *      matcher's measured precision does not include them).
 *   2. Only the right label is matched: the registrable domain
 *      (lib/registrable-domain.ts) with its public suffix dropped — or, on a
 *      shared-hosting / SaaS tenant suffix (SHARED_HOSTING_DOMAINS ∪
 *      TENANT_HOST_SUFFIXES), the tenant label directly under it. The
 *      hosting suffix itself never matches.
 *   3. Trusted domains never match: a trusted official canonical
 *      (TRUSTED_BRAND_CANONICAL_SQL — incl. trusted monitored brands) or a
 *      trusted safe domain, at the host or any parent. An UNTRUSTED brand's
 *      canonical is only excluded for that brand's own keyword (the NRD
 *      matcher's own-domain rule), never globally.
 *   4. The candidate key (registrable domain, or `<tenant>.<suffix>`) is the
 *      dedupe and threat-id key, so a wildcard / multi-SAN cert or many
 *      subdomains of one domain yield one match.
 *   5. Lure gate (CT-local, 2026-12-01): every brand keyword is matched
 *      under the NRD GENERIC rule — it must sit next to a STRONG lure word
 *      (nrd-brand-match STRONG_WORDS). Measured on 170 s of Let's Encrypt
 *      2027h1 traffic, the distinctive rule matched ~5 per 1,000 unique
 *      certificates, mostly dictionary-word brands of the monitored tier
 *      (portfolio, paris, salon, …). The NRD feed itself is unchanged.
 *   6. IdP-family is tightened for CT only (ctIdpQualifies): see below.
 *   7. "vpn" is not, by itself, an IdP lure in CT (ctIdpTag, 2026-12-05):
 *      `<brand>vpn` names are overwhelmingly VPN products, resellers and
 *      self-hosted portals (purevpn, protonvpn, guardvpn, bbcvpn), not
 *      login impersonation.
 */

import { BrandMatcher as NrdBrandMatcher, STRONG_WORDS, buildBrandKeywords } from './nrd-brand-match';
import { IDP_TENANT_HOSTS, IDP_VENDOR_CANONICAL_DOMAINS, isIdpVendorOfficialHost, splitIdpLureToken } from './idp-impersonation';
import { registrableDomain, TENANT_HOST_SUFFIXES } from './registrable-domain';
import { tagThreat, isIdpFamilyTag, type IdpTag } from './idp-tagging';
import { hasCredentialLure } from './ct-capture-priority';
import { SHARED_HOSTING_DOMAINS, findHostSuffix, hostAndParents } from './safeDomains';

export interface CtBrandRow {
  id: string;
  name: string | null;
  canonical_domain: string | null;
  /**
   * 1 when the brand's canonical is a trusted official domain
   * (TRUSTED_BRAND_CANONICAL_SQL). Only trusted canonicals are exempted
   * platform-wide: an untrusted monitored brand's canonical can BE the
   * phishing domain (source 'ai_attributed' — 78 monitored-tier rows in prod,
   * 2026-12-02), so it only stops that brand matching its own canonical.
   */
  trusted?: number | boolean | null;
}

export interface CtCandidate {
  /** The certificate name, normalized (lowercase, no `*.`, no trailing dot). */
  host: string;
  /** Dedupe + threat-id key: registrable domain, or `<tenant>.<shared suffix>`. */
  key: string;
  /** What the keyword matcher sees: the key, or `<tenant>.ct` on shared hosting. */
  matchDomain: string;
  /** The shared-hosting suffix the host sits under, or null. */
  sharedSuffix: string | null;
}

/** Shared hosting + SaaS tenant suffixes: a subdomain belongs to whoever signed up. */
const TENANT_SUFFIXES: ReadonlySet<string> = new Set([...SHARED_HOSTING_DOMAINS, ...TENANT_HOST_SUFFIXES]);

/** A bare canonical (lowercase; scheme, `*.`, `www.`, port, path and trailing dot removed). */
export function normalizeOwnDomain(raw: string | null | undefined): string | null {
  const d = (raw ?? '').trim().toLowerCase().replace(/^[a-z][a-z0-9+.-]*:\/\//, '')
    .replace(/^\*\./, '').replace(/[/?#:].*$/, '')
    .replace(/\.+$/, '').replace(/^www\./, '');
  return d.includes('.') ? d : null;
}

export class CtBrandMatcher {
  private readonly nrd: NrdBrandMatcher;
  private readonly own: Set<string>;
  readonly brandCount: number;
  readonly ownCount: number;

  constructor(brands: readonly CtBrandRow[], ownDomains: readonly string[]) {
    // Lure gate: every keyword on the GENERIC rule (needs a STRONG word).
    const entries = buildBrandKeywords(brands.map((b) => ({
      id: b.id, name: b.name ?? '', canonical_domain: b.canonical_domain ?? '',
    }))).map((e) => ({ ...e, keywords: e.keywords.map((k) => ({ ...k, generic: true })) }));
    this.nrd = new NrdBrandMatcher(entries);
    this.brandCount = entries.length;
    this.own = new Set<string>();
    for (const d of ownDomains) { const n = normalizeOwnDomain(d); if (n) this.own.add(n); }
    for (const b of brands) {
      if (!b.trusted) continue;
      const n = normalizeOwnDomain(b.canonical_domain);
      if (n) this.own.add(n);
    }
    this.ownCount = this.own.size;
  }

  /** Is the host, or any parent down to its registrable domain, an own / trusted domain? */
  isOwn(host: string): boolean {
    for (const h of hostAndParents(host)) if (this.own.has(h)) return true;
    return false;
  }

  /**
   * The candidate for one certificate name, or null when it can never
   * match: unparseable / IP, a hosting suffix itself, or own / trusted.
   */
  candidate(name: string): CtCandidate | null {
    const host = name.trim().toLowerCase().replace(/^\*\./, '').replace(/\.+$/, '').replace(/^www\./, '');
    if (!host.includes('.') || /^[\d.]+$/.test(host) || host.includes(':')) return null;
    const shared = findHostSuffix(host, TENANT_SUFFIXES);
    if (shared) {
      if (host === shared) return null;
      const rest = host.slice(0, host.length - shared.length - 1);
      const tenant = rest.slice(rest.lastIndexOf('.') + 1);
      if (!tenant) return null;
      const key = `${tenant}.${shared}`;
      // Own / trusted check stops at the tenant: the platform's own
      // canonical (pages.dev, github.io) must not exempt its tenants.
      const labels = host.split('.');
      const depth = key.split('.').length;
      for (let i = 0; labels.length - i >= depth; i++) {
        if (this.own.has(labels.slice(i).join('.'))) return null;
      }
      return { host, key, matchDomain: `${tenant}.ct`, sharedSuffix: shared };
    }
    if (this.isOwn(host)) return null;
    const reg = registrableDomain(host);
    if (!reg || this.own.has(reg)) return null;
    return { host, key: reg, matchDomain: reg, sharedSuffix: null };
  }

  /** Brand id + keyword for a candidate, or null. */
  match(c: CtCandidate): { brandId: string; keyword: string } | null {
    return this.nrd.match(c.matchDomain);
  }
}

// ─── CT-local IdP-family qualifier ──────────────────────────────────

/**
 * IdP vendors' own tenant / identity platforms. A name whose registrable
 * domain (or shared-hosting suffix) is one of these is the vendor's or a
 * customer's real tenant (openam-x.forgeblocks.com, acme.okta.com), never a
 * CT-sourced IdP lure. Reuses lib/idp-impersonation's lists; the extra
 * entries are vendor platforms those lists don't carry as tenant suffixes.
 */
export const CT_IDP_VENDOR_PLATFORMS: ReadonlySet<string> = new Set([
  ...Object.keys(IDP_TENANT_HOSTS),
  ...IDP_VENDOR_CANONICAL_DOMAINS,
  'oktapreview.com', 'pingone.com', 'pingone.eu', 'pingone.ca', 'pingone.asia',
  'pingidentity.com', 'forgerock.io', 'duosecurity.com', 'microsoftonline.com',
]);

/** Vendor-lure tokens that are not, alone, a lure WORD (`acme-okta`, `corp-sso`). */
const IDP_VENDOR_ONLY_TOKENS: ReadonlySet<string> = new Set(['okta', 'sso']);

/**
 * CT-only IdP-family gate (tagThreat / isIdpFamilyTag semantics elsewhere
 * are unchanged). Given that tagThreat already classified the host as
 * IdP-family, the name qualifies only when:
 *   - its registrable domain / shared suffix is not an IdP vendor platform
 *     (CT_IDP_VENDOR_PLATFORMS) and the host is not vendor-official; and
 *   - the candidate label (registrable domain's leftmost label, or the
 *     tenant label on shared hosting) carries a lure: a STRONG lure word
 *     (nrd-brand-match STRONG_WORDS, other than a bare vendor token), or an
 *     IdP vendor token glued to one (`oktalogin`, `microsoftonlinelogin`).
 * Bare vendor-tenant hostnames and sites whose name merely resembles an IdP
 * (eracommons.com, gov / edu portals) do not qualify.
 */
export function ctIdpQualifies(c: CtCandidate): boolean {
  if (c.sharedSuffix && CT_IDP_VENDOR_PLATFORMS.has(c.sharedSuffix)) return false;
  for (const p of CT_IDP_VENDOR_PLATFORMS) {
    if (c.key === p || c.key.endsWith(`.${p}`)) return false;
  }
  if (isIdpVendorOfficialHost(c.host)) return false;
  const label = c.sharedSuffix ? c.key.slice(0, c.key.length - c.sharedSuffix.length - 1) : c.key.split('.')[0] ?? '';
  const tokens = label.split(/[-_]+/).filter((t) => t.length > 0);
  for (const t of tokens) {
    if (STRONG_WORDS.has(t) && !IDP_VENDOR_ONLY_TOKENS.has(t)) return true;
    const split = splitIdpLureToken(t);
    if (split && split.rest && STRONG_WORDS.has(split.rest) && !IDP_VENDOR_ONLY_TOKENS.has(split.rest)) return true;
  }
  return false;
}

/** Lure that is not, on its own, IdP impersonation in CT (ctIdpTag). */
export const CT_NON_IDP_ALONE_LURE = 'vpn';

/**
 * CT-local IdP tag for a certificate name (what CertStream stamps on the
 * threat and uses for the `idp` capture tier). tagThreat as everywhere,
 * except: a `generic_sso` hit whose only IdP lure is "vpn" is NOT IdP-family
 * — the name must also carry an IdP vendor token (okta-vpn → okta, never
 * reaches here), another IdP lure (acme-vpn-sso, acme-vpn-helpdesk) or a
 * credential-lure word (acme-vpn-login; ct-capture-priority
 * hasCredentialLure). The brand keyword counts as a brand token only for
 * those other lures. "Only vpn" is tested by re-tagging the name with every
 * "vpn" removed (from the host and the brand token alike), so the lure
 * vocabulary stays in lib/idp-impersonation.ts. tagThreat itself, and every
 * other writer, is unchanged.
 */
export function ctIdpTag(
  c: Pick<CtCandidate, 'host' | 'key' | 'sharedSuffix'>,
  brandKeyword: string | null | undefined,
): IdpTag {
  const tokens = brandKeyword ? [brandKeyword] : undefined;
  const tag = tagThreat({ malicious_domain: c.host, malicious_url: `https://${c.host}` }, tokens);
  if (!isIdpFamilyTag(tag) || tag.impersonated_idp !== 'generic_sso' || !c.host.includes(CT_NON_IDP_ALONE_LURE)) return tag;
  const stripped = c.host.split(CT_NON_IDP_ALONE_LURE).join('-');
  const strippedTokens = tokens?.map((t) => t.toLowerCase().split(CT_NON_IDP_ALONE_LURE).join('')).filter((t) => t.length >= 3);
  const re = tagThreat({ malicious_domain: stripped, malicious_url: `https://${stripped}` }, strippedTokens);
  if (isIdpFamilyTag(re)) return tag;
  if (hasCredentialLure(c.host, c.key, c.sharedSuffix, brandKeyword)) return tag;
  return { technique: null, impersonated_idp: null };
}

const SUSPICIOUS_TLDS = ['.tk', '.ml', '.ga', '.cf', '.gq', '.xyz', '.top',
  '.click', '.loan', '.work', '.date', '.racing', '.win', '.bid', '.stream',
  '.download', '.gdn', '.review', '.accountant', '.science', '.party'];

const PHISH_KEYWORDS = ['login', 'signin', 'verify', 'update', 'secure',
  'account', 'banking', 'confirm', 'password', 'credential', 'wallet',
  'authenticate', 'authorize', 'validation', 'recovery', 'suspend',
  'invoice', 'payment', 'billing', 'refund', 'claim',
  // IdP-impersonation lures (docs/IDP_IMPERSONATION_PLAN_2026-10.md T5).
  'okta', 'helpdesk', 'servicedesk'];

/** Phishing-pattern score 0-100 for a lowercased domain (unchanged rules). */
export function scorePhishingPatterns(domain: string): number {
  let score = 0;
  const baseDomain = domain.split('.')[0] ?? '';

  // High-entropy domain (DGA-like)
  if (calculateEntropy(baseDomain) > 4.0) score += 20;

  // Suspicious TLD
  if (SUSPICIOUS_TLDS.some((tld) => domain.endsWith(tld))) score += 25;

  // Phishing keywords in domain
  let matched = 0;
  for (const kw of PHISH_KEYWORDS) if (domain.includes(kw)) matched++;
  // 'sso' is matched as a whole hyphen/dot-delimited token only: as a
  // substring it fires on ordinary words (association, lesson, classof).
  if (/(^|[.-])sso([.-]|$)/.test(domain)) matched++;
  score += matched * 15;

  // Multiple hyphens (common in phishing: secure-login-verify-account.com)
  let hyphens = 0;
  let dots = 0;
  for (let i = 0; i < domain.length; i++) {
    const c = domain.charCodeAt(i);
    if (c === 45) hyphens++;
    else if (c === 46) dots++;
  }
  if (hyphens >= 3) score += 20;
  else if (hyphens >= 2) score += 10;

  // Long subdomain chains
  if (dots >= 4) score += 15;

  // Homoglyph detection (basic: mixed letters and digits in base domain)
  if (/[0-9]/.test(baseDomain) && /[a-z]/.test(baseDomain)) {
    if (/[01][a-z]|[a-z][01]/.test(baseDomain)) score += 15;
  }

  return Math.min(score, 100);
}

export function calculateEntropy(str: string): number {
  if (str.length === 0) return 0;
  const freq: Record<string, number> = {};
  for (const c of str) freq[c] = (freq[c] || 0) + 1;
  const len = str.length;
  let entropy = 0;
  for (const c in freq) {
    const p = (freq[c] ?? 0) / len;
    entropy -= p * Math.log2(p);
  }
  return entropy;
}
