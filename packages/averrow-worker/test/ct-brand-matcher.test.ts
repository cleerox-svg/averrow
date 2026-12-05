// lib/ct-brand-matcher.ts — the CertStream CT matcher (redesigned
// 2026-12-01 after the calidog-era substring matcher hit ~360 of every 1,000
// real certificates). Pins the new rules: monitored-brand keywords via the
// NRD combosquat rules, matched only in the registrable label (or the tenant
// label under shared hosting), never the hosting suffix, never own/trusted
// domains, keyed by registrable domain. The phishing score rules are
// unchanged (reference copy below).

import { describe, it, expect } from "vitest";
import { CtBrandMatcher, ctIdpQualifies, ctIdpTag, normalizeOwnDomain, scorePhishingPatterns } from "../src/lib/ct-brand-matcher";
import { tagThreat } from "../src/lib/idp-tagging";
import { registrableDomain } from "../src/lib/registrable-domain";

/** Deterministic PRNG so the fuzz case is reproducible. */
function rng(seed: number) {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 4294967296;
  };
}

const BRANDS = [
  { id: "b1", name: "Microsoft", canonical_domain: "microsoft.com", trusted: 1 },
  { id: "b2", name: "Coinbase", canonical_domain: "coinbase.com", trusted: 1 },
  { id: "b3", name: "Mail", canonical_domain: "mail.ru", trusted: 1 },            // generic-word brand
  { id: "b4", name: "Workers", canonical_domain: "workers.dev", trusted: 1 },      // a hosting platform as a "brand"
  { id: "b5", name: "Pages", canonical_domain: "pages.dev", trusted: 1 },
  { id: "b6", name: "Line", canonical_domain: "line.me", trusted: 1 },
];
const TRUSTED = ["google.com", "*.trusted-example.org", "https://www.official-coinbase-partner.com/"];

function m() { return new CtBrandMatcher(BRANDS, TRUSTED); }
function hit(name: string): { key: string; brandId: string | null } | null {
  const mm = m();
  const c = mm.candidate(name);
  if (!c) return null;
  const b = mm.match(c);
  return { key: c.key, brandId: b?.brandId ?? null };
}

describe("CtBrandMatcher — candidates", () => {
  it("keys on the registrable domain, so subdomains / wildcards share one key", () => {
    const mm = m();
    expect(mm.candidate("a.b.coinbase-login.com")?.key).toBe("coinbase-login.com");
    expect(mm.candidate("*.coinbase-login.com")?.key).toBe("coinbase-login.com");
    expect(mm.candidate("WWW.Coinbase-Login.COM.")?.key).toBe("coinbase-login.com");
    expect(mm.candidate("x.coinbase-help.co.uk")?.key).toBe("coinbase-help.co.uk");
    expect(mm.candidate("cpanel.webtouch.gr")?.key).toBe("webtouch.gr");
  });

  it("shared hosting: the tenant label directly under the suffix is the candidate", () => {
    const c = m().candidate("deep.login-microsoftonline-42.pages.dev")!;
    expect(c).toMatchObject({ key: "login-microsoftonline-42.pages.dev", matchDomain: "login-microsoftonline-42.ct", sharedSuffix: "pages.dev" });
    expect(m().candidate("acme.github.io")?.key).toBe("acme.github.io");
  });

  it("the hosting suffix itself is never a candidate", () => {
    for (const h of ["pages.dev", "workers.dev", "github.io", "amazonaws.com", "r2.dev", "vercel.app"]) {
      expect(m().candidate(h)).toBeNull();
    }
  });

  it("an untrusted brand's canonical (e.g. ai_attributed = the phishing domain) is not exempted platform-wide", () => {
    const rows = [
      { id: "a1", name: "PayPal", canonical_domain: "paypal-login-secure.com", trusted: 0 }, // ai_attributed row
      { id: "p1", name: "PayPal", canonical_domain: "paypal.com", trusted: 1 },
    ];
    const mm = new CtBrandMatcher(rows, []);
    const c = mm.candidate("www.paypal-login-secure.com");
    expect(c?.key).toBe("paypal-login-secure.com");          // still a candidate
    expect(mm.match(c!)?.brandId).toBe("p1");                // credited to the trusted PayPal row
    expect(mm.candidate("login.paypal.com")).toBeNull();     // the trusted canonical is exempt
    // Alone, the untrusted brand only skips its OWN canonical for its own keyword.
    const lone = new CtBrandMatcher([rows[0]!], []);
    expect(lone.match(lone.candidate("paypal-login-secure.com")!)).toBeNull();
    expect(lone.match(lone.candidate("paypal-account-verify.com")!)?.brandId).toBe("a1");
  });

  it("strips a leading www. before keying", () => {
    expect(m().candidate("www.coinbase-login.com")?.key).toBe("coinbase-login.com");
    expect(m().candidate("www.pages.dev")).toBeNull();
  });

  it("own (trusted monitored canonical) and trusted domains are skipped at the host or any parent", () => {
    expect(m().candidate("login.microsoft.com")).toBeNull();
    expect(m().candidate("microsoft.com")).toBeNull();
    expect(m().candidate("accounts.google.com")).toBeNull();
    expect(m().candidate("x.trusted-example.org")).toBeNull();
    expect(m().candidate("official-coinbase-partner.com")).toBeNull();
  });

  it("a platform's own canonical never exempts its tenants", () => {
    // pages.dev / workers.dev are monitored "brands" here; their tenants still match.
    expect(hit("coinbase-wallet.workers.dev")).toEqual({ key: "coinbase-wallet.workers.dev", brandId: "b2" });
  });

  it("IPs and single labels are not candidates", () => {
    expect(m().candidate("10.0.0.1")).toBeNull();
    expect(m().candidate("localhost")).toBeNull();
  });
});

describe("ctIdpQualifies — CT-local IdP-family tightening", () => {
  const q = (name: string) => { const c = m().candidate(name); return c ? ctIdpQualifies(c) : null; };
  it("rejects IdP vendor tenant platforms and vendor-official hosts", () => {
    expect(q("openam-iga12.forgeblocks.com")).toBe(false);
    expect(q("acme-login.okta.com")).toBe(false);
    expect(q("acme.oktapreview.com")).toBe(false);
    expect(q("tenant-signin.pingone.com")).toBe(false);
    expect(q("login.microsoftonline.com")).toBe(false);
  });
  it("rejects lure-less names (gov / edu look-alikes, bare vendor tokens)", () => {
    expect(q("eracommons.com")).toBe(false);
    expect(q("acme-okta.com")).toBe(false);
    expect(q("corp-sso.com")).toBe(false);
  });
  it("accepts a lure-carrying label, incl. a shared-hosting tenant and a glued vendor lure", () => {
    expect(q("microsoftonline-login-verify.pages.dev")).toBe(true);
    expect(q("okta-acme-login.com")).toBe(true);
    expect(q("oktalogin-acme.net")).toBe(true);
  });
});

describe("ctIdpTag — \"vpn\" alone is not IdP impersonation in CT (2026-12-05)", () => {
  const m = new CtBrandMatcher([], []);
  const tag = (host: string, kw: string | null) => ctIdpTag(m.candidate(host)!, kw);

  it("<brand>vpn names (prod 2026-12-04: VPN products, resellers, self-hosted portals) are not IdP-family", () => {
    for (const [host, kw] of [
      ["guardvpn.top", "guard"], ["purevpn.es", "pure"], ["bbcvpn.cools.my", "bbc"], ["test-mango-vpn.duckdns.org", "mango"],
      ["protonvpn-5ja.pages.dev", "proton"], ["vpn-cloudflare.workers.dev", "cloudflare"], ["cdn1.chromevpn.cc", "chrome"],
      ["garcia-business-technology-zynq-vpn-zyxel-zynq-update.net.ph", "zyxel"], ["vpnproton.pro", "proton"],
    ] as const) {
      // tagThreat (every other writer) still says IdP-family …
      expect(tagThreat({ malicious_domain: host, malicious_url: `https://${host}` }, [kw]).technique, host).toBe("idp_lookalike");
      // … the CT-local tag does not.
      expect(tag(host, kw), host).toEqual({ technique: null, impersonated_idp: null });
    }
  });

  it("vpn with an IdP vendor token, another IdP lure or a credential lure stays IdP-family", () => {
    expect(tag("okta-vpn.com", null)).toEqual({ technique: "idp_lookalike", impersonated_idp: "okta" });
    expect(tag("acme-vpn-helpdesk.com", "acme").technique).toBe("idp_lookalike");
    expect(tag("acme-vpn-sso.com", "acme").technique).toBe("idp_lookalike");
    expect(tag("acme-vpn-login.com", "acme").technique).toBe("idp_lookalike");
  });

  it("names without vpn are tagged exactly like tagThreat", () => {
    for (const [host, kw] of [["acme-helpdesk.com", "acme"], ["sso-godaddy-x.pages.dev", "godaddy"], ["kraken-okta.com", "kraken"],
      ["sso-klrraken-login.pages.dev", null], ["example.com", null], ["acme-shop.com", "acme"]] as const) {
      expect(tag(host, kw), host).toEqual(tagThreat({ malicious_domain: m.candidate(host)!.host, malicious_url: `https://${m.candidate(host)!.host}` }, kw ? [kw] : undefined));
    }
  });

  it("a brand keyword that itself contains vpn does not count as the lure", () => {
    expect(tag("expressvpn-shop.com", "expressvpn")).toEqual({ technique: null, impersonated_idp: null });
    expect(tag("expressvpn-helpdesk.com", "expressvpn").technique).toBe("idp_lookalike");
  });
});

describe("CtBrandMatcher — matching (NRD combosquat rules)", () => {
  it("tenant label on pages.dev matches", () => {
    expect(hit("microsoft-login-42.pages.dev")?.brandId).toBe("b1");
  });

  it("the hosting suffix never matches its own platform 'brand'", () => {
    // workers / pages are monitored brands; their tenant hosts don't match them.
    expect(hit("joung-seungbum.workers.dev")).toEqual({ key: "joung-seungbum.workers.dev", brandId: null });
    expect(hit("amf.pages.dev")).toEqual({ key: "amf.pages.dev", brandId: null });
  });

  it("lure gate: a brand keyword matches only next to a STRONG lure word", () => {
    expect(hit("coinbase-secure.com")?.brandId).toBe("b2");
    expect(hit("coinbasevalidate.net")?.brandId).toBe("b2");
    expect(hit("microsoft-support.help")?.brandId).toBe("b1");
    expect(hit("my-coinbase-login.app")?.brandId).toBe("b2");
    // No lure word: not a match (the NRD distinctive rule would match these).
    expect(hit("coinbase.to")?.brandId).toBe(null);
    expect(hit("coinbase66.com")?.brandId).toBe(null);
    expect(hit("coinbase-shop.com")?.brandId).toBe(null);
    expect(hit("notmicrosoftish.com")?.brandId).toBe(null);
  });

  it("a match is only on the registrable label, never a subdomain label", () => {
    expect(hit("coinbase.attacker-cdn.com")?.brandId).toBe(null);
  });

  it("generic-word brands match only their full canonical spelling, never the bare word", () => {
    expect(hit("webmail.example.com")?.brandId).toBe(null);
    expect(hit("mail-login.com")?.brandId).toBe(null);
    expect(hit("trade-online.co.uk")?.brandId).toBe(null); // "line" inside "online"
    expect(hit("mailru-login.com")?.brandId).toBe("b3");
  });

  it("normalizeOwnDomain strips wildcard, www, path and trailing dot", () => {
    expect(normalizeOwnDomain("*.Example.com")).toBe("example.com");
    expect(normalizeOwnDomain("www.example.com/path")).toBe("example.com");
    expect(normalizeOwnDomain("localhost")).toBeNull();
  });

  it("counts brands and own domains", () => {
    const mm = m();
    expect(mm.brandCount).toBe(6);
    expect(mm.ownCount).toBeGreaterThanOrEqual(BRANDS.length + 3);
  });
});

/** The original CertStreamMonitor.scorePhishingPatterns, verbatim logic. */
function referenceScore(domain: string): number {
  const entropyOf = (str: string) => {
    if (str.length === 0) return 0;
    const freq: Record<string, number> = {};
    for (const c of str) freq[c] = (freq[c] || 0) + 1;
    let e = 0;
    for (const c in freq) { const p = (freq[c] ?? 0) / str.length; e -= p * Math.log2(p); }
    return e;
  };
  let score = 0;
  const baseDomain = domain.split(".")[0] ?? "";
  if (entropyOf(baseDomain) > 4.0) score += 20;
  const suspiciousTLDs = [".tk", ".ml", ".ga", ".cf", ".gq", ".xyz", ".top", ".click", ".loan", ".work", ".date", ".racing", ".win", ".bid", ".stream", ".download", ".gdn", ".review", ".accountant", ".science", ".party"];
  if (suspiciousTLDs.some((tld) => domain.endsWith(tld))) score += 25;
  const phishKeywords = ["login", "signin", "verify", "update", "secure", "account", "banking", "confirm", "password", "credential", "wallet", "authenticate", "authorize", "validation", "recovery", "suspend", "invoice", "payment", "billing", "refund", "claim", "okta", "helpdesk", "servicedesk"];
  const matchedKeywords = phishKeywords.filter((kw) => domain.includes(kw));
  if (/(^|[.-])sso([.-]|$)/.test(domain)) matchedKeywords.push("sso");
  score += matchedKeywords.length * 15;
  const hyphenCount = (domain.match(/-/g) || []).length;
  if (hyphenCount >= 3) score += 20;
  else if (hyphenCount >= 2) score += 10;
  const dotCount = (domain.match(/\./g) || []).length;
  if (dotCount >= 4) score += 15;
  if (/[0-9]/.test(baseDomain) && /[a-z]/.test(baseDomain)) {
    if (baseDomain.match(/[01][a-z]|[a-z][01]/)) score += 15;
  }
  return Math.min(score, 100);
}

describe("scorePhishingPatterns (rules unchanged)", () => {
  it("spot checks", () => {
    expect(scorePhishingPatterns("paypal.com")).toBe(0);
    expect(scorePhishingPatterns("association.org")).toBe(0); // 'sso' only as a token
    expect(scorePhishingPatterns("sso.corp-helpdesk.xyz")).toBe(25 + 15 + 15);
    expect(scorePhishingPatterns("secure-login-verify-account-update-password.a.b.c.d.tk")).toBe(100);
  });

  it("fuzz: agrees with the original scorer", () => {
    const r = rng(7);
    const parts = ["login", "secure", "sso", "pay", "01", "x9", "okta", "a", "verify", "-", ".", "q7z", "helpdesk", "l0gin"];
    const tlds = [".com", ".tk", ".xyz", ".top", ".co.uk", ".party"];
    for (let i = 0; i < 5_000; i++) {
      let d = "";
      const n = 1 + Math.floor(r() * 6);
      for (let k = 0; k < n; k++) d += parts[Math.floor(r() * parts.length)];
      d += tlds[Math.floor(r() * tlds.length)];
      expect(scorePhishingPatterns(d)).toBe(referenceScore(d));
    }
  });
});

describe("registrableDomain — gr / ph second levels (shared helper)", () => {
  it("direct second-level registrations and category second levels both resolve", () => {
    expect(registrableDomain("cpanel.webtouch.gr")).toBe("webtouch.gr");
    expect(registrableDomain("a.gov.gr")).toBe("a.gov.gr");
    expect(registrableDomain("x.uni.edu.gr")).toBe("uni.edu.gr");
    expect(registrableDomain("cpanel.grainsandgreens.ph")).toBe("grainsandgreens.ph");
    expect(registrableDomain("paypal-login.org.ph")).toBe("paypal-login.org.ph");
    expect(registrableDomain("x.dept.gov.ph")).toBe("dept.gov.ph");
    expect(registrableDomain("shop.example.com.ph")).toBe("example.com.ph");
  });
  it("the CT key for a gr / ph second-level host is unchanged", () => {
    expect(m().candidate("www.paypal-login.org.ph")?.key).toBe("paypal-login.org.ph");
  });
});
