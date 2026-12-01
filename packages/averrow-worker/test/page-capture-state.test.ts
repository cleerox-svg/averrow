// Page capture classification + re-capture schedule (lib/page-capture-state.ts,
// migration 0342) — pure functions, no D1.

import { describe, it, expect } from "vitest";
import {
  DEFINITIVE_TAKEDOWN_REASONS,
  RECAPTURE_OFFSETS_HOURS,
  endsRecaptureChain,
  classifyCaptureFailure,
  classifyCapturePage,
  nextRecaptureAt,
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

  it("an email/username step next to a form (two-step Microsoft-style kit) → live_login", () => {
    expect(classifyCapturePage(input({ identityInputs: 1, identityNearForm: true })))
      .toEqual({ state: "live_login", reason: "identity_field" });
    // A lone email box (newsletter field) with no form or submit control is not enough.
    expect(classifyCapturePage(input({ identityInputs: 1, identityNearForm: false })).state).toBe("other");
  });

  it("an IOK kit match makes a rendered page live_login even without a detected field (iframe / shadow DOM kits)", () => {
    expect(classifyCapturePage(input({ kitMatched: true }))).toEqual({ state: "live_login", reason: "kit_match" });
  });

  it("live_login needs a 2xx/3xx (or unknown) final status and no wall", () => {
    expect(classifyCapturePage(input({ passwordFields: 1, httpStatus: 302 })).state).toBe("live_login");
    expect(classifyCapturePage(input({ passwordFields: 1, httpStatus: null })).state).toBe("live_login");
    expect(classifyCapturePage(input({ passwordFields: 1, httpStatus: 500 })).state).toBe("other");
    expect(classifyCapturePage(input({ passwordFields: 1, antiBotWall: "cf_challenge" })).state).toBe("blocked");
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
    // A 404 that still carries a login field is not a takedown.
    expect(classifyCapturePage(input({ httpStatus: 404, passwordFields: 1 })).state).toBe("other");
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

  it("a due time already past is clamped to now", () => {
    expect(nextRecaptureAt({ requestedBy: null, seq: 1, state: "other", reason: null, baseAt: base, now: at(30) })).toEqual(at(30));
  });
});
