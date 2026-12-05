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
  primaryRank,
  primaryRankSql,
  MICROSOFT_SIGNIN_HOSTS,
  CONSENT_PLANE_HOSTS,
  DEAD_TARGET_RECHECK_HOURS,
  LOGIN_PAGE_REASON,
  containsWord,
  pageShowsImpersonation,
  type ImpersonationContext,
  type PageStateInput,
} from "../src/lib/page-capture-state";
import { OFFSITE_REDIRECT_WALL, detectAntiBotWall } from "../src/lib/page-capture";
import { hasSqlite, openDerivedDb } from "./sqlite-d1-harness";

/** The default threat targets brand "Acme" (acme.com, trusted). */
const ACME: ImpersonationContext = { targets: [{ kind: "brand", names: ["acme.com", "acme"], titleNames: [], officialHosts: ["acme.com"] }] };
const NONE: ImpersonationContext = { targets: [] };

function input(over: Partial<PageStateInput> = {}): PageStateInput {
  return {
    impersonation: ACME,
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
      title: "Suspected phishing attempt detected – verify your Acme account",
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

  it("H2: a sale lander is parked — with or without an offer form's email box — unless it shows a password field", () => {
    expect(classifyCapturePage(input({
      title: "acme-sso-login.com is for sale",
      bodyText: "This domain may be for sale! Make an offer today.",
      formActions: [],
    }))).toEqual({ state: "parked_or_empty", reason: "domain_for_sale" });
    // An offer form's email box does not stop it (only a password field does)…
    expect(classifyCapturePage(input({
      title: "acme-sso-login.com is for sale",
      bodyText: "This domain may be for sale! Make an offer: enter your email below.",
      identityInputs: 1, identityNearForm: true, formActions: ["/offer"],
    }))).toEqual({ state: "parked_or_empty", reason: "domain_for_sale" });
    // …and the marketplace host wins regardless.
    expect(classifyCapturePage(input({
      finalUrl: "https://dan.com/buy-domain/acme-sso-login.com", title: "acme-sso-login.com is for sale",
      identityInputs: 1, identityNearForm: true, formActions: ["/offer"],
    }))).toEqual({ state: "parked_or_empty", reason: "domain_for_sale" });
    // A suspension notice wins over an identity-only box too.
    expect(classifyCapturePage(input({ title: "Account Suspended", bodyText: "This account has been suspended.", identityInputs: 1, identityNearForm: true })).state).toBe("takedown");
    // …but for-sale TEXT never wins over a password field.
    expect(classifyCapturePage(input({ title: "Domain for sale", bodyText: "This domain may be for sale. Acme sign-in", passwordFields: 1 })).state).toBe("live_login");
    expect(classifyCapturePage(input({ title: "Domain for sale", bodyText: "This domain may be for sale", passwordFields: 1 })))
      .toEqual({ state: "other", reason: LOGIN_PAGE_REASON });
    // "Make an offer" without "domain" is a shop listing, not a sale lander.
    expect(classifyCapturePage(input({ title: "Vintage camera", bodyText: "Make an offer — free shipping", formActions: [] })).reason).not.toBe("domain_for_sale");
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
      bodyText: "Your Acme account has been suspended. This account has been suspended until you verify.",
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
    expect(nextRecaptureAt({ requestedBy: null, seq: 0, state: "unreachable", reason: "dead_target", baseAt: base, now: at(0.2) })).toEqual(at(DEAD_TARGET_RECHECK_HOURS));
  });

  it("a dead target gets ONE re-check (+24h from the first capture), never three", () => {
    expect(DEAD_TARGET_RECHECK_HOURS).toBe(24);
    // First capture dead → +24h (not +6h).
    expect(nextRecaptureAt({ requestedBy: null, seq: 0, state: "unreachable", reason: "dead_target", baseAt: base, now: at(0.2) })).toEqual(at(24));
    // A late first capture still keeps the 3 h minimum gap.
    expect(nextRecaptureAt({ requestedBy: null, seq: 0, state: "unreachable", reason: "dead_target", baseAt: base, now: at(22) })).toEqual(at(25));
    // +24h already past → still one re-check, 3 h after it finished.
    expect(nextRecaptureAt({ requestedBy: null, seq: 0, state: "unreachable", reason: "dead_target", baseAt: base, now: at(30) })).toEqual(at(33));
    // The re-check (or any re-capture) finding it dead ends the chain.
    expect(nextRecaptureAt({ requestedBy: null, seq: 1, state: "unreachable", reason: "dead_target", baseAt: base, now: at(24.2) })).toBeNull();
    expect(nextRecaptureAt({ requestedBy: null, seq: 2, state: "unreachable", reason: "dead_target", baseAt: base, now: at(24.2) })).toBeNull();
    // A re-check that finds the site alive but not live continues the normal schedule.
    expect(nextRecaptureAt({ requestedBy: null, seq: 1, state: "parked_or_empty", reason: "parking_page", baseAt: base, now: at(24.2) })).toEqual(at(72));
  });

  it("the Cloudflare phishing interstitial on a FIRST capture ends the chain (nothing scheduled)", () => {
    expect(nextRecaptureAt({ requestedBy: null, seq: 0, state: "takedown", reason: "cf_phishing_interstitial", baseAt: base, now: at(0.2) })).toBeNull();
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

  it("GoDaddy aftermarket page with an email box → parked_or_empty / domain_for_sale (marketplace host)", () => {
    for (const d of ["ssoedge.com", "mfaedge.com"]) {
      const v = classifyCapturePage(input({
        targetUrl: `https://${d}/`,
        finalUrl: `https://forsale.godaddy.com/forsale/${d}`,
        title: `${d} is for sale — Get a price in 24 hours | GoDaddy`,
        bodyText: `${d} is for sale. Get a price in 24 hours. Enter your email and phone and a domain broker will contact you.`,
        identityInputs: 1, identityNearForm: true, formActions: ["/forsale/lead"],
      }));
      expect(v).toEqual({ state: "parked_or_empty", reason: "domain_for_sale" });
      expect(isNonEvidence(v.state, v.reason)).toBe(true);
      expect(endsRecaptureChain(v.state, v.reason)).toBe(false);
    }
    // A marketplace's own login page (password field) is never the kit.
    expect(classifyCapturePage(input({ finalUrl: "https://sso.godaddy.com/login", title: "Sign In | GoDaddy", passwordFields: 1 })).state).toBe("live_login");
    expect(classifyCapturePage(input({ finalUrl: "https://www.afternic.com/login", title: "Sign in", passwordFields: 1, identityInputs: 1, identityNearForm: true })))
      .toEqual({ state: "parked_or_empty", reason: "domain_for_sale" });
  });

  it("for-sale text is domain-anchored and only counts on a page without inputs", () => {
    // Plain-text GoDaddy-style lander on its own host, no inputs.
    expect(classifyCapturePage(input({ title: "x.com is for sale — Get a price in 24 hours", bodyText: "Interested?", formActions: [] })).reason).toBe("domain_for_sale");
    expect(classifyCapturePage(input({ title: "x.com", bodyText: "Make an offer on this domain", formActions: [] })).reason).toBe("domain_for_sale");
    // eBay-clone listing: "Make an offer" + a card form → not parked.
    const ebay = classifyCapturePage(input({
      finalUrl: "https://ebay-deals-checkout.shop/item/123", title: "Apple iPhone 15 Pro | eBay",
      bodyText: "Buy It Now or Make an offer. Card number Expiry CVV Pay now", formActions: ["/pay"],
      identityInputs: 1, identityNearForm: true,
    }));
    expect(ebay.reason).not.toBe("domain_for_sale");
    expect(ebay).toEqual({ state: "other", reason: "identity_field" });
    // "<host> is for sale" with an offer form (email box) on its own host → parked.
    expect(classifyCapturePage(input({
      targetUrl: "https://example.com/", finalUrl: "https://www.example.com/",
      title: "Example.com is for sale", bodyText: "Send us your best offer. Email Offer amount Submit",
      identityInputs: 1, identityNearForm: true, formActions: ["/offer"],
    }))).toEqual({ state: "parked_or_empty", reason: "domain_for_sale" });
    // Short page, no inputs: domain_for_sale, not empty_page.
    expect(classifyCapturePage(input({ targetUrl: "https://example.com/", finalUrl: "https://example.com/", title: "", bodyText: "example.com is for sale!", formActions: [] })))
      .toEqual({ state: "parked_or_empty", reason: "domain_for_sale" });
    // "Make an offer" with the host within ~80 chars counts (no inputs); a password field never yields to for-sale text.
    expect(classifyCapturePage(input({ targetUrl: "https://example.com/", finalUrl: "https://example.com/", title: "Welcome", bodyText: "Make an offer on example.com today", formActions: [] })).reason)
      .toBe("domain_for_sale");
    expect(classifyCapturePage(input({ targetUrl: "https://example.com/", finalUrl: "https://example.com/", title: "Welcome", bodyText: "Like example.com? Make an offer", formActions: [] })).reason)
      .toBe("domain_for_sale");
    expect(classifyCapturePage(input({ targetUrl: "https://example.com/", finalUrl: "https://example.com/", title: "example.com is for sale", passwordFields: 1 })).state).toBe("live_login");
    // "is for sale" alone (a car listing) is not a domain sale.
    expect(classifyCapturePage(input({ title: "This car is for sale", bodyText: "Low mileage. Call us.", formActions: [] })).reason).not.toBe("domain_for_sale");
  });

  it("re-verify fixes: proximity, kits with inputs, word-bounded hosts", () => {
    // Shop clone: "Make an offer" + card form, its own host only in the footer → not parked.
    const filler = " Item specifics Condition New Brand Apple Model iPhone 15 Pro Storage 256 GB Colour Natural Titanium Seller ships within 1 day.";
    const ebay = classifyCapturePage(input({
      targetUrl: "https://ebay-deals-checkout.shop/item/123", finalUrl: "https://ebay-deals-checkout.shop/item/123",
      title: "Apple iPhone 15 Pro | eBay", bodyText: `Buy It Now or Make an offer.${filler} Card number Expiry CVV Pay now © 2026 ebay-deals-checkout.shop`,
      formActions: ["/pay"], identityInputs: 1, identityNearForm: true,
    }));
    expect(ebay).toEqual({ state: "other", reason: "identity_field" });
    // …and the same page with NO inputs is not parked either (host is > 80 chars from the phrase).
    expect(classifyCapturePage(input({
      targetUrl: "https://ebay-deals-checkout.shop/item/123", finalUrl: "https://ebay-deals-checkout.shop/item/123",
      title: "Apple iPhone 15 Pro | eBay", bodyText: `Buy It Now or Make an offer.${filler} © 2026 ebay-deals-checkout.shop`, formActions: [],
    })).reason).not.toBe("domain_for_sale");
    // Host-anchored sale page with an offer form's email box → parked.
    expect(classifyCapturePage(input({
      targetUrl: "https://example.com/", finalUrl: "https://example.com/", title: "example.com is for sale — make an offer",
      bodyText: "Your email Offer Submit", identityInputs: 1, identityNearForm: true, formActions: ["/offer"],
    }))).toEqual({ state: "parked_or_empty", reason: "domain_for_sale" });
    // Email-first kit with one generic line → still identity_field (generic phrases need a page with no input).
    expect(classifyCapturePage(input({
      targetUrl: "https://acme-sso-login.com/", finalUrl: "https://acme-sso-login.com/signin", title: "Sign in",
      bodyText: "Sign in with your Acme account. Email Next. This domain may be for sale.", identityInputs: 1, identityNearForm: true,
    }))).toEqual({ state: "other", reason: "identity_field" });
    // Word-bounded host: "ample.com" is not in "example.com is for sale".
    expect(classifyCapturePage(input({
      targetUrl: "https://ample.com/", finalUrl: "https://ample.com/", title: "Sign in", bodyText: "Note: example.com is for sale.",
      identityInputs: 1, identityNearForm: true,
    }))).toEqual({ state: "other", reason: "identity_field" });
    expect(classifyCapturePage(input({
      targetUrl: "https://ample.com/", finalUrl: "https://ample.com/", title: "Welcome", bodyText: "Make an offer on example.com today", formActions: [],
    })).reason).not.toBe("domain_for_sale");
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

  it("a lookalike redirecting to an Okta TENANT (diligent.okta.com) is classified normally — a password field naming the target is live_login", () => {
    // Acceptable by design: it IS an Okta login reached from a lookalike, and
    // free IdP tenants carry custom attacker login pages.
    const page = input({
      targetUrl: "https://diligent.cloudflaresso.com/",
      finalUrl: "https://diligent.okta.com/oauth2/v1/authorize?client_id=0oa1b2c3d4&response_type=code",
      title: "Diligent Corporation - Sign In", bodyText: "Sign In Username Password Remember me",
      passwordFields: 1, identityInputs: 1, identityNearForm: true, formActions: [""],
    });
    const diligent: ImpersonationContext = { targets: [{ kind: "brand", names: ["diligent"], titleNames: [], officialHosts: ["diligent.com"] }] };
    expect(classifyCapturePage({ ...page, impersonation: diligent })).toEqual({ state: "live_login", reason: "password_field" });
    // An Okta-family threat: the tenant is not Okta's own sign-in, but this page never names Okta.
    const okta: ImpersonationContext = { targets: [{ kind: "idp", names: ["okta"], titleNames: [], officialHosts: [], idpVendor: true }] };
    expect(classifyCapturePage({ ...page, impersonation: okta })).toEqual({ state: "other", reason: LOGIN_PAGE_REASON });
    expect(classifyCapturePage({ ...page, impersonation: okta, title: "Diligent - Sign in with Okta" })).toEqual({ state: "live_login", reason: "password_field" });
  });

  it("attacker IdP tenants never count as official: password → live, kit match → live", () => {
    expect(classifyCapturePage(input({
      targetUrl: "https://acme-login-portal.com/", finalUrl: "https://acme-sso.us.auth0.com/u/login",
      title: "Log in | Acme", passwordFields: 1, identityInputs: 1, identityNearForm: true,
    }))).toEqual({ state: "live_login", reason: "password_field" });
    expect(classifyCapturePage(input({
      targetUrl: "https://acme-login-portal.com/", finalUrl: "https://acme-sso.okta.com/",
      title: "Acme", bodyText: "Loading your sign-in experience…", kitMatched: true,
    }))).toEqual({ state: "live_login", reason: "kit_match" });
  });

  it("the vendor's OWN sign-in reached from a lookalike → other / redirected_to_official_idp: NOT evidence, chain continues", () => {
    const google = input({
      targetUrl: "https://acme-drive-share.com/doc", finalUrl: "https://accounts.google.com/v3/signin/identifier?continue=https%3A%2F%2Fdrive.google.com",
      title: "Sign in - Google Accounts", bodyText: "Sign in Use your Google Account Email or phone Next",
      identityInputs: 1, identityNearForm: true, formActions: [""],
    });
    const v = classifyCapturePage(google);
    expect(v).toEqual({ state: "other", reason: "redirected_to_official_idp" });
    expect(isNonEvidence(v.state, v.reason)).toBe(true);
    expect(endsRecaptureChain(v.state, v.reason)).toBe(false);
    // A kit-rule match on the vendor's own page does not upgrade it.
    expect(classifyCapturePage({ ...google, kitMatched: true }).state).toBe("other");
    // login.okta.com (vendor, not a tenant) with a password box.
    expect(classifyCapturePage(input({ targetUrl: "https://okta-verify-acme.com/", finalUrl: "https://login.okta.com/", passwordFields: 1, formActions: ["/api/v1/authn"] })).reason)
      .toBe("redirected_to_official_idp");
    // A form on the vendor page posting to ANOTHER host → the rule does not apply.
    expect(classifyCapturePage({ ...google, passwordFields: 1, formActions: ["https://collect.acme-drive-share.com/p"] }))
      .toEqual({ state: "live_login", reason: "password_field" });
    // Without a target (old callers) the rule never fires.
    expect(classifyCapturePage({ ...google, targetUrl: undefined }).reason).toBe("identity_field");
  });

  it("an attacker page on its own host with a password field is live_login when it names the target brand (Blockify)", () => {
    const blockify: ImpersonationContext = { targets: [{ kind: "brand", names: ["blockify"], titleNames: [], officialHosts: ["blockify.io"] }] };
    const page = input({
      targetUrl: "https://login-blockify-sso.pages.dev/", finalUrl: "https://login-blockify-sso.pages.dev/",
      title: "Blockify Login | Secure Blockchain Access", bodyText: "Sign in", passwordFields: 1, identityInputs: 1, identityNearForm: true,
    });
    expect(classifyCapturePage({ ...page, impersonation: blockify })).toEqual({ state: "live_login", reason: "password_field" });
    // No known target (the threat has no brand / IdP vendor) → a login page, not a live fake.
    expect(classifyCapturePage({ ...page, impersonation: NONE })).toEqual({ state: "other", reason: LOGIN_PAGE_REASON });
    expect(classifyCapturePage({ ...page, impersonation: undefined })).toEqual({ state: "other", reason: LOGIN_PAGE_REASON });
    // ... unless a kit rule matched.
    expect(classifyCapturePage({ ...page, impersonation: NONE, kitMatched: true })).toEqual({ state: "live_login", reason: "kit_match" });
  });

  it("oauth_consent_phishing (email-first Microsoft sign-in with client_id): evidence, never redirected_to_official_idp", () => {
    const consent = "https://login.microsoftonline.com/common/oauth2/v2.0/authorize?client_id=4765445b-32c6-49b0-83e6-1d93765276ca&response_type=code&scope=Mail.Read";
    const page = { title: "Sign in to your account", bodyText: "Microsoft Sign in Email, phone, or Skype No account? Create one! Next",
      identityInputs: 1, identityNearForm: true, passwordFields: 0, formActions: [""] };
    for (const targetUrl of [consent, "https://docs-share-view.com/x"]) {
      const v = classifyCapturePage(input({ ...page, targetUrl, finalUrl: consent }));
      expect(v).toEqual({ state: "other", reason: "identity_field" });
      expect(isNonEvidence(v.state, v.reason)).toBe(false);
    }
    for (const fin of [consent, consent.replace("login.microsoftonline.com", "login.microsoft.com"),
      "https://accounts.google.com/o/oauth2/v2/auth?client_id=123.apps.googleusercontent.com"]) {
      expect(isOfficialIdpRedirect("https://docs-share-view.com/x", fin)).toBe(false);
    }
    // Microsoft login WITHOUT client_id stays the decoy rule (blocked offsite_redirect).
    const target = "https://docs-share-view.com/x";
    const fin = "https://login.microsoftonline.com/";
    expect(detectAntiBotWall({ title: "Sign in", bodyText: "Sign in", formActions: [""], targetUrl: target, finalUrl: fin })).toBe(OFFSITE_REDIRECT_WALL);
    expect(classifyCapturePage(input({ targetUrl: target, finalUrl: fin, antiBotWall: OFFSITE_REDIRECT_WALL, passwordFields: 1 }))).toEqual({ state: "blocked", reason: OFFSITE_REDIRECT_WALL });
  });

  it("every Microsoft sign-in host (sovereign clouds included): a lookalike redirect without client_id is redirected_to_official_idp; with client_id it stays consent evidence", () => {
    for (const h of ["login.microsoftonline.us", "login.windows.net", "login.chinacloudapi.cn", "login.usgovcloudapi.net",
      "login.partner.microsoftonline.cn", "login.microsoftonline.de", ...MICROSOFT_SIGNIN_HOSTS]) {
      const base = input({ targetUrl: "https://acme-office-verify.com/", title: "Sign in to your account", passwordFields: 1, formActions: [""] });
      if (h !== "login.microsoftonline.com") {
        // (login.microsoftonline.com without client_id is the offsite decoy, decided before classification.)
        expect(classifyCapturePage({ ...base, finalUrl: `https://${h}/common/login` }), h).toEqual({ state: "other", reason: "redirected_to_official_idp" });
      }
      expect(classifyCapturePage({ ...base, finalUrl: `https://${h}/common/oauth2/authorize?client_id=abc` }), `${h} consent`)
        .toEqual({ state: "live_login", reason: "password_field" });
    }
  });

  it("official IdP sign-in hosts: the vendors' own infrastructure only — never tenants, never all of *.microsoft.com", () => {
    for (const h of ["login.okta.com", "okta.com", "accounts.google.com", "auth.pingone.com", "api-123.duosecurity.com", ...MICROSOFT_SIGNIN_HOSTS]) {
      expect(isOfficialIdpSignInHost(h), h).toBe(true);
    }
    // Every consent-plane host is an official sign-in host.
    for (const h of CONSENT_PLANE_HOSTS) expect(isOfficialIdpSignInHost(h), h).toBe(true);
    for (const h of ["diligent.okta.com", "acme.oktapreview.com", "acme.auth0.com", "acme.us.auth0.com", "acme.onelogin.com",
      "openam-acme.forgeblocks.com", "learn.microsoft.com", "forms.microsoft.com", "www.microsoft.com", "diligent.cloudflaresso.com",
      "okta-login-verify.top", "google.com.evil.net", "acme.pages.dev", ""]) {
      expect(isOfficialIdpSignInHost(h), h).toBe(false);
    }
    expect(isOfficialIdpRedirect("https://acme-sso.okta.com/", "https://login.okta.com/")).toBe(false); // same registrable domain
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

  it("primaryRank and its SQL twin agree", () => {
    const cases: Array<[string, string | null, string | null, number]> = [
      ["captured", "live_login", "password_field", 0], ["blocked", "live_login", "kit_match", 0],
      ["captured", null, null, 1], ["captured", "other", "iframe_content", 1], ["captured", "live_login", null, 1],
      ["captured", "other", "login_page", 2],
      ["captured", "other", "identity_field", 3], ["captured", "live_login", "identity_field", 3],
      ["captured", "other", "rendered", 4], ["captured", "other", "redirected_to_official_idp", 5],
      ["captured", "takedown", "suspension_notice", 6], ["captured", "parked_or_empty", "empty_page", 6],
      ["captured", "blocked", "cf_challenge", 6], ["blocked", null, null, 6], ["captured", "unreachable", "dead_target", 6],
    ];
    for (const [st, ps, r, rank] of cases) expect(primaryRank(st, ps, r), `${st}/${ps}/${r}`).toBe(rank);
    if (!hasSqlite()) return;
    const db = openDerivedDb([]);
    for (const [st, ps, r, rank] of cases) {
      const row = db.prepare(`SELECT ${primaryRankSql("pc.")} AS rk FROM (SELECT ? AS status, ? AS page_state, ? AS page_state_reason) pc`)
        .get(st, ps, r) as { rk: number };
      expect(row.rk, `sql ${st}/${ps}/${r}`).toBe(rank);
    }
  });
});

describe("impersonation evidence (2026-12-05: a password field alone is not a live fake)", () => {
  const brand = (names: string[], officialHosts: string[], titleNames: string[] = []): ImpersonationContext =>
    ({ targets: [{ kind: "brand", names, titleNames, officialHosts }] });
  const login = (over: Partial<PageStateInput>): PageStateInput => input({ passwordFields: 1, identityInputs: 1, identityNearForm: true, formActions: [""], ...over });

  it("real prod logins without the target brand on the page → other / login_page (evidence-eligible, ranks above identity_field, chain continues)", () => {
    const cases: Array<[Partial<PageStateInput>, ImpersonationContext]> = [
      // guardvpn.top → NetBird (brand Guard / guard.io)
      [{ targetUrl: "https://guardvpn.top/", finalUrl: "https://guardvpn.top/oauth2/auth/local/login", title: "NetBird", bodyText: "Sign in to NetBird Email Password Continue" }, brand(["guard.io"], ["guard.io"])],
      // bbcvpn.cools.my → Pritunl (brand BBC: short name, title only)
      [{ targetUrl: "https://bbcvpn.cools.my/", finalUrl: "https://bbcvpn.cools.my/login", title: "Pritunl", bodyText: "Username Password Sign In" }, brand(["bbc.com"], ["bbc.com"], ["bbc"])],
      // paymentsteam…zendesk.com (brand Steam): "Payments Team" is not "steam"
      [{ targetUrl: "https://paymentsteam1796299917.zendesk.com/", finalUrl: "https://paymentsteam1796299917.zendesk.com/auth/v3/signin", title: "Sign in to Payments Team", bodyText: "Sign in to Payments Team Email Password" }, brand(["steam"], [])],
      // purevpn.es → purevpn.com order page (brand Pure): "purevpn" is not the word "pure"
      [{ targetUrl: "https://purevpn.es/", finalUrl: "https://www.purevpn.com/order-now.php", title: "Get PureVPN at amazing discounts", bodyText: "PureVPN Login Email Password" }, brand(["pure.cloud"], ["pure.cloud"], ["pure"])],
      // scriptverify.com → pciapply.com (brand Script): "javascript" is not "script"
      [{ targetUrl: "https://scriptverify.com/", finalUrl: "https://pciapply.com/demo", title: "PCI Login", bodyText: "Please enable JavaScript. Username Password" }, brand(["script.ac", "script"], [])],
      // phd-dhl-billing.pages.dev → dhl.phdlogistics.de (brand DHL): the page's OWN host never counts
      [{ targetUrl: "https://phd-dhl-billing.pages.dev/", finalUrl: "https://dhl.phdlogistics.de/login", title: "登录 | PHD Logistics Billing Control", bodyText: "PHD Logistics Username Password", formActions: ["https://dhl.phdlogistics.de/login"] }, brand(["dhlbnl.cfd"], [], ["dhl"])],
      // sso.ip-api.cn: no brand on the threat
      [{ targetUrl: "https://sso.ip-api.cn/", finalUrl: "https://sso.ip-api.cn/login", title: "SSO 统一登录", bodyText: "用户名 密码 登录" }, NONE],
    ];
    for (const [over, ctx] of cases) {
      const v = classifyCapturePage(login({ ...over, impersonation: ctx }));
      expect(v, String(over.finalUrl)).toEqual({ state: "other", reason: LOGIN_PAGE_REASON });
      expect(isNonEvidence(v.state, v.reason)).toBe(false);
      expect(endsRecaptureChain(v.state, v.reason)).toBe(false);
      expect(isStrongLive(v.state, v.reason)).toBe(false);
    }
    expect(primaryRank("captured", "other", LOGIN_PAGE_REASON)).toBeLessThan(primaryRank("captured", "other", "identity_field"));
    expect(primaryRank("captured", "other", LOGIN_PAGE_REASON)).toBeGreaterThan(primaryRank("captured", "live_login", "password_field"));
  });

  it("real fakes: the page names the target brand / IdP vendor on a host that is not its own → live_login", () => {
    // protonvpn-5ja.pages.dev "Proton VPN Custom — Manajemen Akun" (brand Proton)
    expect(classifyCapturePage(login({ targetUrl: "https://protonvpn-5ja.pages.dev/", finalUrl: "https://protonvpn-5ja.pages.dev/",
      title: "Proton VPN Custom — Manajemen Akun", bodyText: "Masuk", impersonation: brand(["proton.me", "proton"], ["proton.me"]) })))
      .toEqual({ state: "live_login", reason: "password_field" });
    // auth0-login-bs0.pages.dev (IdP auth0): an IdP vendor counts in the title or an off-site form host …
    const auth0: ImpersonationContext = { targets: [{ kind: "idp", names: ["auth0"], titleNames: [], officialHosts: [], idpVendor: true }] };
    const a0 = { targetUrl: "https://auth0-login-bs0.pages.dev/", finalUrl: "https://auth0-login-bs0.pages.dev/", impersonation: auth0 };
    expect(classifyCapturePage(login({ ...a0, title: "Log in | Auth0", bodyText: "Log in to continue" })))
      .toEqual({ state: "live_login", reason: "password_field" });
    expect(classifyCapturePage(login({ ...a0, title: "dpa-ID Login", bodyText: "Email Password", formActions: ["https://collect.auth0-verify.example/p"] })))
      .toEqual({ state: "live_login", reason: "password_field" });
    // … never in body text alone ("Secured by Auth0", "Continue with Google" on genuine logins).
    expect(classifyCapturePage(login({ ...a0, title: "dpa-ID Login", bodyText: "Log in to dpa-ID to continue. Secured by Auth0" })))
      .toEqual({ state: "other", reason: LOGIN_PAGE_REASON });
    const google: ImpersonationContext = { targets: [{ kind: "idp", names: ["google", "gmail"], titleNames: [], officialHosts: [], idpVendor: true }] };
    expect(classifyCapturePage(login({ title: "Sign in to Acme Portal", bodyText: "Email Password Continue with Google", impersonation: google })))
      .toEqual({ state: "other", reason: LOGIN_PAGE_REASON });
    // An Apple-targeted threat: "Apple ID" in the page text on a non-Apple host is evidence; on Apple's own hosts it is not.
    const apple: ImpersonationContext = { targets: [{ kind: "brand", names: ["apple.com", "apple"], titleNames: [], officialHosts: ["apple.com"] }] };
    const appleText = { title: "Sign in", bodyText: "Sign in with your Apple ID. Forgot password? Copyright © 2026 Apple Inc. All rights reserved.", impersonation: apple };
    expect(classifyCapturePage(login({ ...appleText, targetUrl: "https://appleid-verify-account.com/", finalUrl: "https://appleid-verify-account.com/signin" })))
      .toEqual({ state: "live_login", reason: "password_field" });
    for (const fin of ["https://apple.com/", "https://appleid.apple.com/sign-in"]) {
      expect(classifyCapturePage(login({ ...appleText, targetUrl: "https://appleid-verify-account.com/", finalUrl: fin })), fin)
        .toEqual({ state: "other", reason: LOGIN_PAGE_REASON });
    }
    // A short brand name counts in the title…
    expect(classifyCapturePage(login({ title: "DHL Express | Login", bodyText: "Track", impersonation: brand(["dhl.com"], ["dhl.com"], ["dhl"]) })).state).toBe("live_login");
    // …but not in body text.
    expect(classifyCapturePage(login({ title: "Login", bodyText: "Track your DHL parcel", impersonation: brand(["dhl.com"], ["dhl.com"], ["dhl"]) })).reason).toBe(LOGIN_PAGE_REASON);
    // A form posting OFF the page's host to a brand-named host counts.
    expect(classifyCapturePage(login({ title: "Sign in", bodyText: "Email Password", formActions: ["https://acme-verify.example/p"] })).state).toBe("live_login");
  });

  it("the brand's own trusted host (or a subdomain) is never an impersonation", () => {
    for (const fin of ["https://acme.com/login", "https://sso.acme.com/login"]) {
      expect(classifyCapturePage(login({ targetUrl: "https://acme-login.com/", finalUrl: fin, title: "Sign in to Acme" })))
        .toEqual({ state: "other", reason: LOGIN_PAGE_REASON });
    }
    // An IdP vendor's own sign-in is official for an idp target; a TENANT is not.
    const okta: ImpersonationContext = { targets: [{ kind: "idp", names: ["okta"], titleNames: [], officialHosts: [], idpVendor: true }] };
    expect(pageShowsImpersonation(login({ finalUrl: "https://login.okta.com/", title: "Okta", impersonation: okta }))).toBe(false);
    expect(pageShowsImpersonation(login({ finalUrl: "https://acme-hr.okta.com/", title: "Okta", impersonation: okta }))).toBe(true);
  });

  it("a kit match still makes a password page live without impersonation evidence; kit precedence is unchanged", () => {
    expect(classifyCapturePage(login({ impersonation: NONE, kitMatched: true }))).toEqual({ state: "live_login", reason: "kit_match" });
    expect(classifyCapturePage(login({ impersonation: NONE, kitMatched: true, httpStatus: 403 }))).toEqual({ state: "live_login", reason: "kit_match" });
  });

  it("containsWord is letter/digit-bounded", () => {
    expect(containsWord("sign in to pendo.io-test", "pendo")).toBe(true);
    expect(containsWord("get purevpn", "pure")).toBe(false);
    expect(containsWord("enable javascript", "script")).toBe(false);
    expect(containsWord("payments team", "steam")).toBe(false);
    expect(containsWord("crypto.com login", "crypto.com")).toBe(true);
    expect(containsWord("", "x")).toBe(false);
  });

  it("Zoho's own account service (all regions) is an official sign-in redirect and an OAuth consent plane", () => {
    for (const h of ["accounts.zoho.com", "accounts.zoho.eu", "accounts.zoho.in", "accounts.zoho.com.au", "accounts.zoho.jp",
      "accounts.zoho.com.cn", "accounts.zoho.sa", "accounts.zoho.uk", "accounts.zohocloud.ca"]) {
      expect(isOfficialIdpSignInHost(h), h).toBe(true);
      expect(CONSENT_PLANE_HOSTS.includes(h), h).toBe(true);
      expect(isOfficialIdpRedirect("https://helpdesk.att.qa/", `https://${h}/signin?servicename=SDPOnDemand`), h).toBe(true);
      expect(isOfficialIdpRedirect("https://helpdesk.att.qa/", `https://${h}/oauth/v2/auth?client_id=1000.ABC&scope=ZohoMail.messages.READ`), `${h} consent`).toBe(false);
    }
    // helpdesk.att.qa → accounts.zoho.com/signin (prod 2026-12-04): the vendor's own sign-in, not evidence.
    expect(classifyCapturePage(login({ targetUrl: "https://helpdesk.att.qa/", finalUrl: "https://accounts.zoho.com/signin?servicename=SDPOnDemand", title: "Zoho Accounts" })))
      .toEqual({ state: "other", reason: "redirected_to_official_idp" });
    // An OAuth client_id request there is consent phishing: classified normally, stays evidence.
    const consent = classifyCapturePage(login({ targetUrl: "https://zoho-docs-share.com/x",
      finalUrl: "https://accounts.zoho.com/oauth/v2/auth?client_id=1000.ABC&scope=ZohoMail.messages.READ", title: "Zoho Accounts" }));
    expect(consent.reason).not.toBe("redirected_to_official_idp");
    expect(isNonEvidence(consent.state, consent.reason)).toBe(false);
    expect(isOfficialIdpSignInHost("acme.zoho.com")).toBe(false);
  });
});
