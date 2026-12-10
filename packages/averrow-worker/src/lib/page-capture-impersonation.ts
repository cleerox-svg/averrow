// Averrow — who a captured page would have to name to be a FAKE login
// (docs/PHISH_PAGE_CAPTURE_SPEC_2026-10.md "Page state and re-captures",
// 2026-12-05).
//
// A visible password field alone is not a phishing kit: most CertStream
// lure-word captures turned out to be genuine VPN portals, webmail and SaaS
// tenant sign-ins. lib/page-capture-state.ts classifies a password page as
// live_login only when it ALSO names an impersonation target off that
// target's own hosts (pageShowsImpersonation). This module builds those
// targets for one capture from its threat:
//   - the threat's target brand (threats.target_brand_id → brands): its name
//     and canonical domain; the canonical counts as the brand's own host only
//     when trusted (TRUSTED_BRAND_CANONICAL_SQL), plus its trusted safe
//     domains (manual / csv_upload);
//   - the impersonated IdP vendor of an IdP-family threat (technique in
//     IDP_FAMILY_TECHNIQUES, impersonated_idp a named vendor — never
//     generic_sso): Microsoft / Okta / Google / … page names.
// One indexed lookup per capture (threats PK → brands PK →
// idx_safe_domains_brand, ≤ 20 rows). No monitored-brand scan: the brand set
// is not cached anywhere the capture job can reach.
//
// Loaded by lib/page-capture.ts through a dynamic import: this module pulls in
// lib/brandDetect.ts, which itself imports lib/page-capture.ts.

import { isGenericBrandName } from "./brandDetect";
import { IDP_FAMILY_TECHNIQUES, type IdpProvider } from "./idp-impersonation";
import type { ImpersonationContext, ImpersonationTarget } from "./page-capture-state";
import { TRUSTED_BRAND_CANONICAL_SQL, TRUSTED_SAFE_DOMAIN_SOURCES } from "./safeDomains";

/** Names a page must show to impersonate an IdP vendor — in its TITLE or an
 *  off-site form-action host only, never body text (pageShowsImpersonation:
 *  "Continue with Google" buttons sit on genuine logins). The vendor's own
 *  sign-in hosts are official via ImpersonationTarget.idpVendor (tenants on
 *  the vendor's platform — acme.okta.com — are NOT official). */
export const IDP_VENDOR_PAGE_NAMES: Readonly<Record<Exclude<IdpProvider, "generic_sso">, { names: string[]; titleNames: string[] }>> = {
  entra: { names: ["microsoft", "office 365", "microsoft 365", "outlook", "onedrive", "sharepoint", "entra", "azure"], titleNames: [] },
  okta: { names: ["okta"], titleNames: [] },
  onelogin: { names: ["onelogin"], titleNames: [] },
  auth0: { names: ["auth0"], titleNames: [] },
  ping: { names: ["ping identity", "pingone", "pingid", "pingfederate", "forgerock"], titleNames: [] },
  duo: { names: ["duo security", "duo mobile"], titleNames: ["duo"] },
  google: { names: ["google", "gmail"], titleNames: [] },
};

/**
 * Brand names that are also platform / product words common on ordinary
 * login pages ("Windows domain credentials", "Powered by Apache", "Get it on
 * Android"): counted only in the title (their canonical domain still counts
 * anywhere). Keep short.
 */
export const TITLE_ONLY_BRAND_WORDS: ReadonlySet<string> = new Set([
  "windows", "apache", "android", "docker", "unity", "example",
]);

/** Brand names at or below this many letters/digits count only in the title
 *  (or as the full canonical domain anywhere): "dhl", "bbc", "pure". */
export const SHORT_BRAND_NAME_MAX = 4;
const MAX_SAFE_DOMAINS = 20;

export interface ImpersonationRow {
  technique: string | null;
  impersonated_idp: string | null;
  brand_name: string | null;
  canonical_domain: string | null;
  /** 1 when the canonical is a trusted official domain. */
  canonical_trusted: number | null;
  /** Space-separated trusted safe domains of the brand. */
  safe_domains: string | null;
}

const clean = (s: string | null | undefined): string => (s ?? "").trim().toLowerCase().replace(/\s+/g, " ");
const flat = (s: string): string => s.replace(/[^a-z0-9]/g, "");

/** A bare domain (lowercase; `*.`, `www.`, trailing dot removed), or null for
 *  junk / an IP / a single label. */
function domainOf(raw: string | null | undefined): string | null {
  const d = clean(raw).replace(/^[a-z][a-z0-9+.-]*:\/\//, "").replace(/[/?#:].*$/, "")
    .replace(/^(\*\.)+/, "").replace(/^www\./, "").replace(/\.+$/, "");
  if (!d.includes(".") || /^[\d.]+$/.test(d) || /\s/.test(d)) return null;
  return d;
}

/**
 * The brand's target. Generic-word brands (isGenericBrandName: "Mail",
 * "Login", …) count only by their canonical domain; short names (≤
 * SHORT_BRAND_NAME_MAX) only in the title or by canonical; other names (and
 * the canonical's owner label) in the title, visible text or an off-site form
 * host. The NRD matcher's GENERIC_KEYWORDS (apple, amazon, dropbox, stripe…)
 * are NOT canonical-only here: the threat is already attributed to the brand
 * and matching is word-bounded, so "Apple ID" on a non-Apple host is evidence.
 */
export function brandImpersonationTarget(
  name: string | null,
  canonical: string | null,
  canonicalTrusted: boolean,
  safeDomains: readonly string[] = [],
): ImpersonationTarget | null {
  const n = clean(name);
  const canon = domainOf(canonical);
  const names: string[] = [];
  const titleNames: string[] = [];
  const add = (list: string[], v: string): void => { if (v && !list.includes(v)) list.push(v); };
  if (canon) add(names, canon);
  const nf = flat(n);
  const generic = nf.length > 0 && isGenericBrandName(name);
  if (nf.length > 0 && !generic) {
    if (nf.length <= SHORT_BRAND_NAME_MAX || TITLE_ONLY_BRAND_WORDS.has(nf)) add(titleNames, n);
    else add(names, n);
    const owner = canon ? canon.split(".")[0] ?? "" : "";
    if (owner && owner !== n && !isGenericBrandName(owner)) {
      if (owner.length <= SHORT_BRAND_NAME_MAX || TITLE_ONLY_BRAND_WORDS.has(owner)) add(titleNames, owner);
      else add(names, owner);
    }
  }
  if (names.length === 0 && titleNames.length === 0) return null;
  const officialHosts: string[] = [];
  if (canon && canonicalTrusted) officialHosts.push(canon);
  for (const s of safeDomains.slice(0, MAX_SAFE_DOMAINS)) {
    const d = domainOf(s);
    if (d && !officialHosts.includes(d)) officialHosts.push(d);
  }
  return { kind: "brand", names, titleNames, officialHosts };
}

/** The IdP vendor's target, or null (not IdP-family, generic_sso, unknown). */
export function idpImpersonationTarget(technique: string | null, impersonatedIdp: string | null): ImpersonationTarget | null {
  if (!technique || !IDP_FAMILY_TECHNIQUES.includes(technique)) return null;
  const v = (impersonatedIdp ?? "") as Exclude<IdpProvider, "generic_sso">;
  if (!Object.hasOwn(IDP_VENDOR_PAGE_NAMES, v)) return null;
  const p = IDP_VENDOR_PAGE_NAMES[v];
  return { kind: "idp", names: [...p.names], titleNames: [...p.titleNames], officialHosts: [], idpVendor: true };
}

export function buildImpersonationContext(row: ImpersonationRow | null): ImpersonationContext {
  if (!row) return { targets: [] };
  const targets: ImpersonationTarget[] = [];
  const brand = brandImpersonationTarget(
    row.brand_name, row.canonical_domain, row.canonical_trusted === 1,
    (row.safe_domains ?? "").split(/\s+/).filter((s) => s.length > 0),
  );
  const idp = idpImpersonationTarget(row.technique, row.impersonated_idp);
  // A brand target that names the threat's own IdP vendor (brandDetect
  // credits okta-login-secure.com to Okta, a Google lure to Google) follows
  // the IdP rule: title / off-site form host only, never body text.
  if (brand && idp && [...brand.names, ...brand.titleNames].some((n) => idp.names.includes(n) || idp.titleNames.includes(n))) {
    brand.noBody = true;
  }
  if (brand) targets.push(brand);
  if (idp) targets.push(idp);
  return { targets };
}

/** The brand's trusted-canonical flag and up to 20 trusted safe domains
 *  (idx_safe_domains_brand), as columns over a `brands b` row. */
const BRAND_COLUMNS_SQL =
  `b.name AS brand_name, b.canonical_domain,
          CASE WHEN b.id IS NULL THEN 0 ELSE ${TRUSTED_BRAND_CANONICAL_SQL} END AS canonical_trusted,
          (SELECT group_concat(sd.domain, ' ')
             FROM (SELECT s.domain FROM brand_safe_domains s
                    WHERE s.brand_id = b.id AND s.source IN (${TRUSTED_SAFE_DOMAIN_SOURCES.map((x) => `'${x}'`).join(", ")})
                    LIMIT ${MAX_SAFE_DOMAINS}) sd) AS safe_domains`;

/** One row: the threat, its target brand (PK) and up to 20 trusted safe
 *  domains (idx_safe_domains_brand). 1 bind. */
export const IMPERSONATION_SQL =
  `SELECT t.technique, t.impersonated_idp, ${BRAND_COLUMNS_SQL}
     FROM threats t LEFT JOIN brands b ON b.id = t.target_brand_id
    WHERE t.id = ?`;

/** Brands a clone beacon points this TARGET-ONLY capture at: the brands of
 *  the clone_beacon_hosts rows and overflow slots whose capture it is (two
 *  seeks on the partial capture_id indexes; empty for any other capture).
 *  Normally one brand; ordered by brand id. 3 binds: capture id ×2, limit. */
export const BEACON_IMPERSONATION_SQL =
  `SELECT NULL AS technique, NULL AS impersonated_idp, ${BRAND_COLUMNS_SQL}
     FROM brands b
    WHERE b.id IN (SELECT h.brand_id FROM clone_beacon_hosts h WHERE h.capture_id = ?
                   UNION
                   SELECT o.brand_id FROM clone_beacon_overflow o WHERE o.capture_id = ?)
    ORDER BY b.id
    LIMIT ?`;
/** Brands read for one target-only capture (deterministic order; high
 *  enough that a host's victim brand is never dropped in practice). */
export const BEACON_IMPERSONATION_MAX_BRANDS = 20;

/** The capture's impersonation context: the threat's target brand / IdP
 *  vendor; for a TARGET-ONLY capture (no threat) the brand of the clone
 *  beacon that queued it, so a password field counts as a live login only
 *  when the page names that brand (or a kit rule matched). A capture with
 *  neither, or a failed read → no targets (the page can then only be live
 *  through a kit match). */
export async function loadImpersonationContext(
  db: D1Database,
  threatId: string | null,
  captureId: string | null = null,
): Promise<{ context: ImpersonationContext; error: string | null }> {
  if (!threatId && !captureId) return { context: { targets: [] }, error: null };
  try {
    if (threatId) {
      const row = await db.prepare(IMPERSONATION_SQL).bind(threatId).first<ImpersonationRow>();
      return { context: buildImpersonationContext(row ?? null), error: null };
    }
    const res = await db.prepare(BEACON_IMPERSONATION_SQL)
      .bind(captureId, captureId, BEACON_IMPERSONATION_MAX_BRANDS).all<ImpersonationRow>();
    const targets = (res.results ?? []).flatMap((r) => buildImpersonationContext(r).targets);
    return { context: { targets }, error: null };
  } catch (err) {
    return { context: { targets: [] }, error: err instanceof Error ? err.message : String(err) };
  }
}
