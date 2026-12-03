// Page capture classification + re-capture schedule (lib/page-capture-state.ts,
// migration 0342) — pure functions, no D1.

import { describe, it, expect } from "vitest";
import {
  DEFINITIVE_TAKEDOWN_REASONS,
  RECAPTURE_MIN_GAP_HOURS,
  RECAPTURE_OFFSETS_HOURS,
  endsRecaptureChain,
  isNonEvidence,
  classifyCaptureFailure,
  classifyCapturePage,
  nextRecaptureAt,
  effectivePageState,
  isStrongLive,
  isOfficialIdpRedirect,
  isOfficialIdpSignInHost,
  isDomainMarketplaceUrl,
  type PageStateInput,
} from "../src/lib/page-capture-state";
import { OFFSITE_REDIRECT_WALL, detectAntiBotWall } from "../src/lib/page-capture";

function input(over: Partial<PageStateInput> = {}): PageStateInput {
  return {
    httpStatus: 200,
    title: "Sign in to your account",
    bodyText: "Sign in with your Acme account. Email, phone, or Skype. Can't access your account? Next",
    formActions: [""],
    finalUrl: "https://acme-sso-login.com/signin",
    antiBotWall: null,
    passwordFields: 0,
    identityInputs: 0,
    identityNearForm: false,
    kitMatched: false,
    ...over,
  };
}

describe("classifyCapturePage", () => {
  it("a real-looking kit with a password field → live_login", () => {
    expect(classifyCapturePage(input({ passwordFields: 1, identityInputs: 1, identityNearForm: true })))
      .toEqual({ state: "live_login", reason: "password_field" });
  });

  it("an email/username step next to a form, with no password field → other / identity_field (never live_login)", () => {
    expect(classifyCapturePage(input({ identityInputs: 1, identityNearForm: true })))
      .toEqual({ state: "other", reason: "identity_field" });
    // A lone email box (newsletter field) with no form or submit control is not enough.
    expect(classifyCapturePage(input({ identityInputs: 1, identityNearForm: false })).state).toBe("other");
  });

  it("an IOK kit match makes a rendered page live_login even without a detected field (iframe / shadow DOM kits)", () => {
    expect(classifyCapturePage(input({ kitMatched: true }))).toEqual({ state: "live_login", reason: "kit_match" });
  });

  it("a password field with no wall is live_login at ANY HTTP status (kits serve the login with 403 / 404)", () => {
    for (const s of [200, 302, null, 403, 404, 500]) {
      expect(classifyCapturePage(input({ passwordFields: 1, httpStatus: s })).state).toBe("live_login");
    }
    expect(classifyCapturePage(input({ passwordFields: 1, antiBotWall: "cf_challenge" })).state).toBe("blocked");
    // Identity-only and kit-only signals still need a 2xx/3xx render.
    expect(classifyCapturePage(input({ identityInputs: 1, identityNearForm: true, httpStatus: 500 })).state).toBe("other");
    expect(classifyCapturePage(input({ kitMatched: true, httpStatus: 500 })).state).toBe("other");
  });

  it("Cloudflare's phishing interstitial (HTTP 403) → takedown, never blocked", () => {
    const cf = input({
      httpStatus: 403,
      title: "Suspected Phishing | Cloudflare",
      bodyText: "Warning: Suspected Phishing Site Ahead! This link has been flagged as phishing. We suggest you avoid it. Dismiss this warning and enter site",
      formActions: [""],
    });
    expect(classifyCapturePage(cf)).toEqual({ state: "takedown", reason: "cf_phishing_interstitial" });
    // The interstitial's wording is not an anti-bot challenge.
    expect(detectAntiBotWall({ title: cf.title, bodyText: cf.bodyText, formActions: cf.formActions })).toBeNull();
    // Even if a wall were detected, the interstitial still reads as a takedown.
    expect(classifyCapturePage({ ...cf, antiBotWall: "cf_challenge" }).state).toBe("takedown");
  });

  it("H1: a lure TITLED like a phishing warning but asking for a password is the kit, not a takedown", () => {
    expect(classifyCapturePage(input({
      title: "Suspected phishing attempt detected – verify your account",
      bodyText: "We detected suspected phishing activity. Sign in to verify your account.",
      passwordFields: 1, identityInputs: 1, identityNearForm: true,
    }))).toEqual({ state: "live_login", reason: "password_field" });
    // Same title, no Cloudflare shape (no "| Cloudflare" suffix, not 403, no CF body sentence) → not a takedown.
    expect(classifyCapturePage(input({ title: "Suspected phishing attempt detected", bodyText: "Please review this notice for details." })).state).toBe("other");
    // The title phrase counts with Cloudflare's suffix, or with HTTP 403.
    expect(classifyCapturePage(input({ title: "Suspected Phishing | Cloudflare", bodyText: "x".repeat(60) })).reason).toBe("cf_phishing_interstitial");
    expect(classifyCapturePage(input({ httpStatus: 403, title: "Suspected Phishing", bodyText: "x".repeat(60) })).reason).toBe("cf_phishing_interstitial");
    // Even Cloudflare's own body sentence is ignored on a page with a credential input.
    expect(classifyCapturePage(input({ bodyText: "This link has been flagged as phishing.", identityInputs: 1, identityNearForm: true })))
      .toEqual({ state: "other", reason: "identity_field" });
  });

  it("H2: a sale lander's 'make an offer' email box is parked, not live_login", () => {
    expect(classifyCapturePage(input({
      title: "acme-sso-login.com is for sale",
      bodyText: "This domain may be for sale! Make an offer: enter your email below.",
      identityInputs: 1, identityNearForm: true, formActions: ["/offer"],
    }))).toEqual({ state: "parked_or_empty", reason: "domain_for_sale" });
    // A suspension notice wins over an identity-only box too.
    expect(classifyCapturePage(input({ title: "Account Suspended", bodyText: "This account has been suspended.", identityInputs: 1, identityNearForm: true })).state).toBe("takedown");
    // …but never over a password field.
    expect(classifyCapturePage(input({ title: "Domain for sale", bodyText: "This domain may be for sale", passwordFields: 1 })).state).toBe("live_login");
  });

  it("H2: a footer newsletter box (own form with a submit) is other / identity_field — it does not end the chain", () => {
    const v = classifyCapturePage(input({ title: "Acme blog", bodyText: "Latest posts and news from Acme. Subscribe to our newsletter.", identityInputs: 1, identityNearForm: true }));
    expect(v).toEqual({ state: "other", reason: "identity_field" });
    expect(endsRecaptureChain(v.state, v.reason)).toBe(false);
  });

  it("M1: a near-empty page with a large iframe (login in a frame) is not empty; empty_page is evidence-neutral", () => {
    expect(classifyCapturePage(input({ title: "", bodyText: "", formActions: [], largeIframes: 1 })))
      .toEqual({ state: "other", reason: "iframe_content" });
    expect(classifyCapturePage(input({ title: "Home", bodyText: " ", formActions: [] })).reason).toBe("empty_page");
    expect(isNonEvidence("parked_or_empty", "empty_page")).toBe(false);
    expect(isNonEvidence("parked_or_empty", "parking_page")).toBe(true);
    expect(isNonEvidence("parked_or_empty", "lander_path")).toBe(true);
    expect(isNonEvidence("takedown", "http_404")).toBe(true);
    expect(isNonEvidence("takedown", "suspension_notice")).toBe(true);
    expect(isNonEvidence("unreachable", "dead_target")).toBe(true);
    expect(isNonEvidence("other", "rendered")).toBe(false);
    expect(isNonEvidence(null, null)).toBe(false);
  });

  it("registrar / host suspension pages → takedown", () => {
    expect(classifyCapturePage(input({ title: "Account Suspended", bodyText: "This Account has been suspended. Contact your hosting provider for more information." })))
      .toEqual({ state: "takedown", reason: "suspension_notice" });
    expect(classifyCapturePage(input({ title: "", bodyText: "This domain has been suspended by the registrar." })).state).toBe("takedown");
  });

  it("a lure that SAYS 'your account has been suspended' but asks for a password stays live_login", () => {
    expect(classifyCapturePage(input({
      title: "Account suspended - verify",
      bodyText: "Your account has been suspended. This account has been suspended until you verify.",
      passwordFields: 1,
    })).state).toBe("live_login");
    // Generic short phrases count only in the title, not in body text.
    expect(classifyCapturePage(input({ title: "Verify", bodyText: "Notice: account suspended, click below to restore access" })).state).toBe("other");
  });

  it("HTTP 404 / 410 / 451 with no credential field → takedown", () => {
    for (const s of [404, 410, 451]) {
      expect(classifyCapturePage(input({ httpStatus: s, title: "Not Found", bodyText: "The requested URL was not found on this server." })))
        .toEqual({ state: "takedown", reason: `http_${s}` });
    }
    // A 404 blank page is a takedown, not a blank_page wall.
    expect(classifyCapturePage(input({ httpStatus: 404, title: "", bodyText: "", formActions: [], antiBotWall: "blank_page" })).state).toBe("takedown");
    // A 404 that still carries a password field is the kit (served with 404).
    expect(classifyCapturePage(input({ httpStatus: 404, passwordFields: 1 })).state).toBe("live_login");
  });

  it("anti-bot walls and decoy redirects → blocked", () => {
    expect(classifyCapturePage(input({ antiBotWall: "cf_challenge", title: "Just a moment..." }))).toEqual({ state: "blocked", reason: "cf_challenge" });
    expect(classifyCapturePage(input({ antiBotWall: "blank_page", title: "", bodyText: "", formActions: [] }))).toEqual({ state: "blocked", reason: "blank_page" });
    // An off-site decoy wins over everything (the page is the decoy's).
    expect(classifyCapturePage(input({ antiBotWall: OFFSITE_REDIRECT_WALL, passwordFields: 1, title: "Suspected Phishing" })))
      .toEqual({ state: "blocked", reason: OFFSITE_REDIRECT_WALL });
  });

  it("parking / lander / empty pages → parked_or_empty", () => {
    expect(classifyCapturePage(input({ title: "mlcrosoft-online365.com", bodyText: "This domain may be for sale! Related searches", formActions: [] })))
      .toEqual({ state: "parked_or_empty", reason: "domain_for_sale" });
    expect(classifyCapturePage(input({ title: "mlcrosoft-online365.com", bodyText: "Related searches: cloud login, email", formActions: [] })))
      .toEqual({ state: "parked_or_empty", reason: "parking_page" });
    expect(classifyCapturePage(input({ title: "", bodyText: "Loading results for you", finalUrl: "https://mlcrosoft-online365.com/lander", formActions: [] })))
      .toEqual({ state: "parked_or_empty", reason: "lander_path" });
    expect(classifyCapturePage(input({ title: "Home", bodyText: "  Hello  ", formActions: [] })))
      .toEqual({ state: "parked_or_empty", reason: "empty_page" });
  });

  it("anything else rendered → other; unreported field counts are treated as none", () => {
    expect(classifyCapturePage(input({ passwordFields: null, identityInputs: null }))).toEqual({ state: "other", reason: "rendered" });
  });

  it("phrase matching is bounded — a huge body costs a bounded scan", () => {
    const huge = "x".repeat(2_000_000) + " this domain has been suspended";
    expect(classifyCapturePage(input({ title: "t", bodyText: huge })).state).toBe("other");
  });
});

describe("classifyCaptureFailure", () => {
  it("dead targets → unreachable", () => {
    for (const e of [
      "navigation failed: net::ERR_NAME_NOT_RESOLVED at https://x.com/",
      "navigation failed: net::ERR_CONNECTION_RESET at https://x.com/",
      "navigation failed: net::ERR_CONNECTION_REFUSED",
      "target unresolvable: no A/AAAA records",
    ]) expect(classifyCaptureFailure(e, false)).toBe("unreachable");
  });
  it("timeouts, crashes and policy refusals stay unclassified", () => {
    expect(classifyCaptureFailure("capture timed out after 20000ms", false)).toBeNull();
    expect(classifyCaptureFailure("navigation failed: Navigation timeout of 12000 ms exceeded", false)).toBeNull();
    expect(classifyCaptureFailure("refused target: private address", true)).toBeNull();
  });
});

describe("nextRecaptureAt", () => {
  const base = new Date("2026-12-01T00:00:00Z");
  const at = (h: number): Date => new Date(base.getTime() + h * 3_600_000);

  it("+6h, +24h, +72h from the FIRST capture, then stop", () => {
    expect(RECAPTURE_OFFSETS_HOURS).toEqual([6, 24, 72]);
    expect(nextRecaptureAt({ requestedBy: null, seq: 0, state: "other", reason: null, baseAt: base, now: at(0.1) })).toEqual(at(6));
    expect(nextRecaptureAt({ requestedBy: null, seq: 1, state: "parked_or_empty", reason: null, baseAt: base, now: at(6.2) })).toEqual(at(24));
    expect(nextRecaptureAt({ requestedBy: null, seq: 2, state: "blocked", reason: null, baseAt: base, now: at(24.2) })).toEqual(at(72));
    expect(nextRecaptureAt({ requestedBy: null, seq: 3, state: "other", reason: null, baseAt: base, now: at(72.2) })).toBeNull();
  });

  it("failed (unclassified) and unreachable captures re-capture too", () => {
    expect(nextRecaptureAt({ requestedBy: null, seq: 0, state: null, reason: null, baseAt: base, now: at(0.2) })).toEqual(at(6));
    expect(nextRecaptureAt({ requestedBy: null, seq: 0, state: "unreachable", reason: null, baseAt: base, now: at(0.2) })).toEqual(at(6));
  });

  it("live_login / a DEFINITIVE takedown stop the chain; manual captures never start one", () => {
    expect(nextRecaptureAt({ requestedBy: null, seq: 0, state: "live_login", reason: "password_field", baseAt: base, now: at(0) })).toBeNull();
    expect(nextRecaptureAt({ requestedBy: null, seq: 1, state: "takedown", reason: "cf_phishing_interstitial", baseAt: base, now: at(6) })).toBeNull();
    expect(nextRecaptureAt({ requestedBy: null, seq: 0, state: "takedown", reason: "suspension_notice", baseAt: base, now: at(0) })).toBeNull();
    expect(nextRecaptureAt({ requestedBy: "u1", seq: 0, state: "other", reason: null, baseAt: base, now: at(0) })).toBeNull();
  });

  it("an HTTP 404/410/451 takedown is NOT definitive (cloaking kits 404 scanners): the schedule continues", () => {
    for (const reason of ["http_404", "http_410", "http_451"]) {
      expect(nextRecaptureAt({ requestedBy: null, seq: 0, state: "takedown", reason, baseAt: base, now: at(0.1) })).toEqual(at(6));
      expect(nextRecaptureAt({ requestedBy: null, seq: 2, state: "takedown", reason, baseAt: base, now: at(24.1) })).toEqual(at(72));
      expect(endsRecaptureChain("takedown", reason)).toBe(false);
    }
    expect(endsRecaptureChain("takedown", "cf_phishing_interstitial")).toBe(true);
    expect(endsRecaptureChain("takedown", "suspension_notice")).toBe(true);
    expect(endsRecaptureChain("takedown", null)).toBe(false);
    expect(endsRecaptureChain("live_login", "kit_match")).toBe(true);
    expect(endsRecaptureChain("parked_or_empty", "parking_page")).toBe(false);
    expect(DEFINITIVE_TAKEDOWN_REASONS).toEqual(["cf_phishing_interstitial", "suspension_notice"]);
  });

  it("a late capture skips offsets already past (no back-to-back re-captures) and keeps a >= 3h gap", () => {
    expect(RECAPTURE_MIN_GAP_HOURS).toBe(3);
    // First capture finished 7h after it was queued: +6h is past -> +24h.
    expect(nextRecaptureAt({ requestedBy: null, seq: 0, state: "other", reason: null, baseAt: base, now: at(7) })).toEqual(at(24));
    // Re-capture 1 finished at +30h: +24h is past -> +72h.
    expect(nextRecaptureAt({ requestedBy: null, seq: 1, state: "other", reason: null, baseAt: base, now: at(30) })).toEqual(at(72));
    // Everything past -> the chain ends.
    expect(nextRecaptureAt({ requestedBy: null, seq: 0, state: "other", reason: null, baseAt: base, now: at(80) })).toBeNull();
    // Due in < 3h -> pushed to now + 3h.
    expect(nextRecaptureAt({ requestedBy: null, seq: 0, state: "other", reason: null, baseAt: base, now: at(4) })).toEqual(at(7));
  });

  it("identity_field alone does NOT end the chain; password_field / kit_match do", () => {
    expect(endsRecaptureChain("live_login", "identity_field")).toBe(false);
    expect(endsRecaptureChain("live_login", "password_field")).toBe(true);
    expect(endsRecaptureChain("live_login", "kit_match")).toBe(true);
    expect(nextRecaptureAt({ requestedBy: null, seq: 0, state: "live_login", reason: "identity_field", baseAt: base, now: at(0.1) })).toEqual(at(6));
  });
});

// Real captures from the first 24 h after PR #2007 (2026-12-02/03 prod).
describe("2026-12-03 precision fixes — real fixtures", () => {
  const at = (h: number): Date => new Date(Date.UTC(2026, 11, 2) + h * 3_600_000);

  it("GoDaddy aftermarket page with an email box → parked_or_empty / domain_for_sale (never evidence, never live)", () => {
    for (const d of ["ssoedge.com", "mfaedge.com"]) {
      const v = classifyCapturePage(input({
        finalUrl: `https://forsale.godaddy.com/forsale/${d}`,
        title: `${d} is for sale — Get a price in 24 hours | GoDaddy`,
        bodyText: `${d} is for sale. Get a price in 24 hours. Enter your email and phone and a domain broker will contact you.`,
        identityInputs: 1, identityNearForm: true, formActions: ["/forsale/lead"],
      }));
      expect(v).toEqual({ state: "parked_or_empty", reason: "domain_for_sale" });
      expect(isNonEvidence(v.state, v.reason)).toBe(true);
      expect(endsRecaptureChain(v.state, v.reason)).toBe(false);
    }
    // The marketplace host alone is enough (title / body in another language).
    expect(classifyCapturePage(input({ finalUrl: "https://forsale.godaddy.com/forsale/x.com", title: "x.com", bodyText: "Kaufen Sie diese Domain", identityInputs: 1, identityNearForm: true })).reason)
      .toBe("domain_for_sale");
    // …but a real password field still wins.
    expect(classifyCapturePage(input({ finalUrl: "https://forsale.godaddy.com/forsale/x.com", title: "x.com is for sale", passwordFields: 1 })))
      .toEqual({ state: "live_login", reason: "password_field" });
  });

  it("marketplace host list: aftermarket hosts and GoDaddy sale paths only", () => {
    for (const u of ["https://www.afternic.com/forsale/x.com", "https://sedo.com/search/details/?domain=x.com", "https://dan.com/buy-domain/x.com",
      "https://www.hugedomains.com/domain_profile.cfm?d=x.com", "https://www.atom.com/name/x", "https://www.squadhelp.com/name/x",
      "https://x.com.undeveloped.com/", "https://www.bodis.com/", "https://x.parkingcrew.net/", "https://www.sav.com/domains/x.com",
      "https://www.godaddy.com/domainsearch/find?domainToCheck=x.com", "https://godaddy.com/forsale/x.com"]) {
      expect(isDomainMarketplaceUrl(u)).toBe(true);
    }
    for (const u of ["https://www.godaddy.com/", "https://sso.godaddy.com/login", "https://acme.godaddysites.com/",
      "https://notsedo.com/", "https://sedo.com.evil.net/", null, "not a url"]) {
      expect(isDomainMarketplaceUrl(u)).toBe(false);
    }
  });

  it("IT-support / portfolio / newsletter sites with an email box → other / identity_field, the chain continues", () => {
    for (const [finalUrl, title] of [
      ["https://www.helpdeskondemand.com/", "Unlimited IT Support For Small Business"],
      ["https://makosso.pages.dev/", "Makosso — Consulting"],
      ["https://vpnreviews.ai/", "Best VPN reviews"],
    ] as const) {
      const v = classifyCapturePage(input({ finalUrl, title, bodyText: "Get in touch. Subscribe with your email for updates.", identityInputs: 1, identityNearForm: true }));
      expect(v).toEqual({ state: "other", reason: "identity_field" });
      expect(endsRecaptureChain(v.state, v.reason)).toBe(false);
      expect(isNonEvidence(v.state, v.reason)).toBe(false);
      expect(nextRecaptureAt({ requestedBy: null, seq: 0, state: v.state, reason: v.reason, baseAt: at(0), now: at(0.1) })).toEqual(at(6));
    }
  });

  it("self-hosted logins with a username box only (Vaultwarden, Palm ID) → other / identity_field", () => {
    expect(classifyCapturePage(input({ finalUrl: "https://sso.crypto.ba/#/login", title: "Vaultwarden Web", bodyText: "Log in or create a new account to access your secure vault. Email address Continue", identityInputs: 1, identityNearForm: true })))
      .toEqual({ state: "other", reason: "identity_field" });
    expect(classifyCapturePage(input({ finalUrl: "https://sso.palm-ad.cn/", title: "登录 Palm ID", bodyText: "账号 下一步", identityInputs: 1, identityNearForm: true })))
      .toEqual({ state: "other", reason: "identity_field" });
  });

  it("a lookalike that redirects to the GENUINE vendor IdP sign-in → other / redirected_to_official_idp (evidence-eligible, chain continues)", () => {
    const diligent = input({
      targetUrl: "https://diligent.cloudflaresso.com/",
      finalUrl: "https://diligent.okta.com/oauth2/v1/authorize?client_id=0oa1b2c3d4&response_type=code&scope=openid&redirect_uri=https%3A%2F%2Fdiligent.cloudflaresso.com%2Fcb",
      title: "Diligent Corporation - Sign In",
      bodyText: "Sign In Username Password Remember me Sign In Need help signing in?",
      passwordFields: 1, identityInputs: 1, identityNearForm: true,
    });
    const v = classifyCapturePage(diligent);
    expect(v).toEqual({ state: "other", reason: "redirected_to_official_idp" });
    expect(isNonEvidence(v.state, v.reason)).toBe(false);
    expect(endsRecaptureChain(v.state, v.reason)).toBe(false);
    // A kit-rule match on the vendor's own page does not upgrade it.
    expect(classifyCapturePage({ ...diligent, kitMatched: true }).state).toBe("other");
    // Without a target (old callers) the rule never fires.
    expect(classifyCapturePage({ ...diligent, targetUrl: undefined }).state).toBe("live_login");
  });

  it("an attacker page on its own host with a password field stays live_login (Blockify)", () => {
    expect(classifyCapturePage(input({
      targetUrl: "https://login-blockify-sso.pages.dev/", finalUrl: "https://login-blockify-sso.pages.dev/",
      title: "Blockify Login | Secure Blockchain Access", passwordFields: 1, identityInputs: 1, identityNearForm: true,
    }))).toEqual({ state: "live_login", reason: "password_field" });
  });

  it("oauth_consent_phishing on login.microsoftonline.com with client_id is unchanged (live / evidence)", () => {
    const consent = "https://login.microsoftonline.com/common/oauth2/v2.0/authorize?client_id=4765445b-32c6-49b0-83e6-1d93765276ca&response_type=code&scope=Mail.Read";
    // The threat URL IS the consent link (same registrable domain).
    expect(classifyCapturePage(input({ targetUrl: consent, finalUrl: consent, title: "Sign in to your account", passwordFields: 1 })))
      .toEqual({ state: "live_login", reason: "password_field" });
    // Delivered through a redirector: the consent plane + client_id keeps it evidence.
    expect(isOfficialIdpRedirect("https://docs-share-view.com/x", consent)).toBe(false);
    expect(classifyCapturePage(input({ targetUrl: "https://docs-share-view.com/x", finalUrl: consent, passwordFields: 1 })).state).toBe("live_login");
    expect(isOfficialIdpRedirect("https://docs-share-view.com/x", "https://accounts.google.com/o/oauth2/v2/auth?client_id=123.apps.googleusercontent.com")).toBe(false);
    // Microsoft login WITHOUT client_id stays the decoy rule (blocked offsite_redirect).
    const target = "https://docs-share-view.com/x";
    const fin = "https://login.microsoftonline.com/";
    expect(detectAntiBotWall({ title: "Sign in", bodyText: "Sign in", formActions: [""], targetUrl: target, finalUrl: fin })).toBe(OFFSITE_REDIRECT_WALL);
    expect(classifyCapturePage(input({ targetUrl: target, finalUrl: fin, antiBotWall: OFFSITE_REDIRECT_WALL, passwordFields: 1 }))).toEqual({ state: "blocked", reason: OFFSITE_REDIRECT_WALL });
  });

  it("official IdP sign-in hosts: vendor planes and IdP tenants; never the attacker's own lookalike", () => {
    for (const h of ["diligent.okta.com", "acme.oktapreview.com", "login.okta.com", "login.microsoftonline.com", "accounts.google.com",
      "acme.us.auth0.com", "acme.onelogin.com", "auth.pingone.com", "openam-acme.forgeblocks.com"]) {
      expect(isOfficialIdpSignInHost(h)).toBe(true);
    }
    for (const h of ["diligent.cloudflaresso.com", "okta-login-verify.top", "google.com.evil.net", "acme.pages.dev", ""]) {
      expect(isOfficialIdpSignInHost(h)).toBe(false);
    }
    // An IdP tenant reached from ITS OWN registrable domain is the threat itself, not a redirect.
    expect(isOfficialIdpRedirect("https://acme-sso.okta.com/", "https://acme-sso.okta.com/login/login.htm")).toBe(false);
    expect(classifyCapturePage(input({ targetUrl: "https://acme-sso.okta.com/", finalUrl: "https://acme-sso.okta.com/login/login.htm", passwordFields: 1 })).state).toBe("live_login");
  });

  it("legacy live_login / identity_field rows read as other; only password_field / kit_match are strong", () => {
    expect(effectivePageState("live_login", "identity_field")).toBe("other");
    expect(effectivePageState("live_login", "password_field")).toBe("live_login");
    expect(effectivePageState("takedown", "identity_field")).toBe("takedown");
    expect(effectivePageState(null, null)).toBeNull();
    expect(isStrongLive("live_login", "kit_match")).toBe(true);
    expect(isStrongLive("live_login", "identity_field")).toBe(false);
    expect(isStrongLive("live_login", null)).toBe(false);
    expect(isStrongLive("other", "password_field")).toBe(false);
  });
});
